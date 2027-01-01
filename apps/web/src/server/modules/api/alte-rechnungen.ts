import { ACCOUNTS, formatEuro, type Cents, type Kontenrahmen, type TaxTreatment } from "@haben/core";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { formatDate } from "../../../lib/format.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { storeLegacyVoucher } from "../archiv/index.ts";
import { activeOpenings, openBooks, stapelOpeningCovering } from "../buchhaltung/index.ts";
import {
  createTakenOverInvoice,
  InvoiceError,
  invoicePostingMode,
  pruefeERechnung,
  pruefeRechnungsangaben,
  uebernimmFremdrechnung,
  type ForeignInvoiceInput,
  type NachDemBuchen,
} from "../rechnungen/index.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: eigene Rechnungen, die älter sind als die Bücher. Beginnen diese mit
 * einer Eröffnung aus einer Datei, stehen Erlös und Forderung schon darin. Die Rechnung wird deshalb nur angelegt, damit
 * sich ihre Zahlung zuordnen lässt, wie beim Umzug aus einem anderen Programm (archiv/legacy-open-uebernahme.ts).
 *
 * Dazu gehört ein Beleg im Archiv: An ihm erkennt Haben, dass die Rechnung nicht zu den laufenden Umsätzen zählt.
 */

export const QUELLE = "Frühere Buchhaltung";

/** Steuerart des Archivbelegs; Gegenstück zu IMPORT_TAX_TREATMENTS in archiv/legacy-import-tax.ts */
const STEUERARTEN: Partial<Record<TaxTreatment, string>> = {
  regulaer: "net",
  kleinunternehmer: "vatfree",
  ausfuhr: "thirdPartyCountryDelivery",
  drittland: "thirdPartyCountryService",
  ig_lieferung: "intraCommunitySupply",
  reverse_charge: "externalService13b",
  bauleistung_13b: "constructionService13b",
};
/** Diese meldet Haben auch bei Ist mit der Rechnung; ob das frühere Programm es tat, weiß niemand (assertIstMeldung) */
const BEI_IST_UNKLAR: readonly TaxTreatment[] = ["drittland", "bauleistung_13b"];

/** Erster Tag der Bücher, wenn sie mit einer Eröffnung aus einer Datei beginnen, sonst null */
export async function eroeffnetAm(q: Db | Tx = db): Promise<string | null> {
  return (await activeOpenings(q)).find((one) => one.ausStapel)?.date ?? null;
}

/** Brutto aller Rechnungen, die ohne eigene Buchung auf der Eröffnung aufbauen */
export async function uebernommeneForderungen(q: Db | Tx = db): Promise<Cents> {
  const i = schema.invoices;
  const [zeile] = await q
    .select({ summe: sql<number>`coalesce(sum(${i.gross}), 0)`.mapWith(Number) })
    .from(i)
    .where(isNotNull(i.lexofficeVoucherId));
  return zeile?.summe ?? 0;
}

/** Dasselbe für Belege von Lieferanten (alte-belege.ts) */
export async function uebernommeneVerbindlichkeiten(q: Db | Tx = db): Promise<Cents> {
  const d = schema.documents;
  const [zeile] = await q
    .select({ summe: sql<number>`coalesce(sum(${d.gross}), 0)`.mapWith(Number) })
    .from(d)
    .where(isNotNull(d.lexofficeVoucherId));
  return zeile?.summe ?? 0;
}

function steuerart(behandlung: TaxTreatment, steuer: Cents): string {
  const art = STEUERARTEN[behandlung];
  if (!art) throw new InvoiceError("Eine Rechnung aus früheren Büchern mit dieser Steuerbehandlung lässt sich hier nicht übernehmen.");
  if (behandlung !== "regulaer" && steuer !== 0) throw new InvoiceError("Steuerbehandlung und Steuerbeträge der Rechnung widersprechen sich.");
  return art;
}

/**
 * Warum eine alte Rechnung nicht mehr zur Eröffnung passt, sonst null. Ihre Zahlung mindert später das Konto der Forderungen
 * bzw. Verbindlichkeiten. Mehr, als die Eröffnung dort nennt, darf deshalb nicht dazukommen. So fällt auch eine Rechnung
 * auf, die vor dem Beginn der Bücher schon ganz oder teilweise bezahlt war.
 */
export async function passtNicht(
  tx: Tx,
  eroeffnung: { id: string; date: string },
  kontenrahmen: Kontenrahmen,
  seite: "forderungen" | "verbindlichkeiten",
  brutto: Cents,
): Promise<string | null> {
  const l = schema.journalLines;
  const [zeile] = await tx
    .select({ saldo: sql<number>`coalesce(sum(${l.debit} - ${l.credit}), 0)`.mapWith(Number) })
    .from(l)
    .where(and(eq(l.entryId, eroeffnung.id), eq(l.account, ACCOUNTS[kontenrahmen][seite])));
  const saldo = zeile?.saldo ?? 0;
  const kunden = seite === "forderungen";
  const offen = kunden ? saldo : 0 - saldo;
  const frueher = kunden ? await uebernommeneForderungen(tx) : await uebernommeneVerbindlichkeiten(tx);
  if (frueher + brutto <= offen) return null;
  return (
    `Laut Eröffnung waren am ${formatDate(eroeffnung.date)} noch ${formatEuro(offen)} ${kunden ? "von Kunden" : "bei Lieferanten"} offen, davon sind ${formatEuro(frueher)} schon übernommen. ` +
    `Diese Rechnung über ${formatEuro(brutto)} passt nicht mehr hinein. War sie an diesem Tag schon ganz oder teilweise bezahlt, gehört sie nicht hierher.`
  );
}

/** Ein abgeschlossener Importlauf; ohne ihn gibt es keinen Beleg im Archiv */
export async function importlauf(tx: Tx): Promise<string> {
  const [lauf] = await tx
    .insert(schema.lexofficeImports)
    .values({
      source: "import",
      status: "fertig",
      finishedAt: new Date(),
      progress: { phase: "fertig", contacts: 0, contactsLinked: 0, listed: 1, imported: 1, skipped: 0, files: 1, failed: [] },
    })
    .returning({ id: schema.lexofficeImports.id });
  return lauf!.id;
}

/**
 * Legt eine Rechnung von vor dem Beginn der Bücher festgeschrieben an und bucht nichts. Archivbeleg, Rechnung und `danach`
 * laufen in einer Transaktion. `postfach` ist die Kennung der wartenden Datei.
 */
export async function uebernimmAlteRechnung(
  actor: string,
  postfach: string,
  raw: ForeignInvoiceInput,
  file: { bytes: Uint8Array; filename: string; mimeType: string },
  danach: NachDemBuchen,
): Promise<{ id: string }> {
  const xml = await pruefeERechnung(raw, file);
  const { input, documentType, dueDate, priceMode, totals, lines } = pruefeRechnungsangaben(raw, file.bytes);
  const taxType = steuerart(input.taxTreatment, totals.tax);
  return uebernimmFremdrechnung(actor, file.bytes, async (tx) => {
    // Nimmt auch die Sperre, unter der Eröffnungen gebucht und storniert werden
    const eroeffnung = await stapelOpeningCovering(tx, input.issueDate);
    if (!eroeffnung) throw new InvoiceError("Die Eröffnung der Bücher ist inzwischen zurückgenommen. Bitte die Seite neu laden.");
    const company = await openBooks(tx);
    const [contact] = await tx.select().from(schema.contacts).where(eq(schema.contacts.id, input.contactId));
    if (!contact) throw new InvoiceError("Der Kunde fehlt.", { felder: ["contactId"] });
    const grund = await passtNicht(tx, eroeffnung, company.kontenrahmen, "forderungen", totals.gross);
    if (grund) throw new InvoiceError(grund);

    const beleg = await storeLegacyVoucher(
      tx,
      {
        source: "import",
        lexofficeId: `jurista:${postfach}`,
        importId: await importlauf(tx),
        type: "invoice",
        direction: "einnahme",
        number: input.number,
        date: input.issueDate,
        dueDate,
        serviceFrom: input.serviceFrom,
        serviceTo: input.serviceTo,
        status: "open",
        contactId: contact.id,
        contactName: contact.name,
        net: totals.net,
        tax: totals.tax,
        gross: totals.gross,
        taxes: input.taxes,
        categories: [],
        payment: { status: "open", openAmount: totals.gross, paidDate: null, items: [] },
        raw: { taxType, sourceName: QUELLE },
      },
      [{ role: "pdf", sourceFileId: null, filename: file.filename, mimeType: "application/pdf", bytes: file.bytes }],
    );
    if (!beleg) throw new InvoiceError("Diese Datei liegt schon als Rechnung aus früheren Büchern im Archiv.");

    const invoice = await createTakenOverInvoice(tx, {
      company,
      contact,
      documentType,
      number: input.number,
      issueDate: input.issueDate,
      dueDate,
      paymentTermDays: Math.round((Date.parse(dueDate) - Date.parse(input.issueDate)) / 86_400_000),
      serviceFrom: input.serviceFrom,
      serviceTo: input.serviceTo,
      taxTreatment: input.taxTreatment,
      exemptionReason: input.exemptionReason,
      note: "Aus früheren Büchern übernommen; das PDF ist das Original.",
      priceMode,
      totals,
      lines,
      pdf: file.bytes,
      xml,
      origin: { lexofficeVoucherId: beleg.id },
      referenzen: {
        buyerOrderReference: input.buyerOrderReference,
        sellerOrderReference: input.sellerOrderReference,
        paymentReference: input.paymentReference,
      },
    });
    if (BEI_IST_UNKLAR.includes(input.taxTreatment) && (await invoicePostingMode(invoice, tx)) === "ist") {
      throw new InvoiceError(
        "Eine solche Leistung aus früheren Büchern lässt sich bei Ist-Versteuerung nicht übernehmen, sie könnte in der Voranmeldung fehlen.",
      );
    }
    await danach(tx, invoice.id);
    return { id: invoice.id };
  });
}
