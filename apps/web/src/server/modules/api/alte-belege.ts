import { eq } from "drizzle-orm";
import { z } from "zod";
import { formatDate } from "../../../lib/format.ts";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Tx } from "../../db/index.ts";
import { UserError } from "../../errors.ts";
import { loadFile } from "../../storage.ts";
import { storeLegacyVoucher } from "../archiv/index.ts";
import { betriebeDerPositionen, loadPositionen, sperreOffenenBeleg, wirksameVorsteuer, type Belegposition } from "../belege/index.ts";
import { openBooks, stapelOpeningCovering } from "../buchhaltung/index.ts";
import { firmaDesBelegs } from "../stammdaten/index.ts";
import { eroeffnetAm, importlauf, passtNicht, QUELLE } from "./alte-rechnungen.ts";
import { documentBody } from "./documents.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Rechnungen von Lieferanten, die älter sind als die Bücher. Beginnen
 * diese mit einer Eröffnung aus einer Datei, stehen Aufwand und Verbindlichkeit schon darin. Der Beleg wird deshalb ohne
 * Buchung festgeschrieben, damit sich seine Zahlung zuordnen lässt. Gegenstück für eigene Rechnungen: alte-rechnungen.ts.
 *
 * Anders als dort entscheidet ein Mensch: Eine Rechnung mit altem Datum kann auch erst später gekommen sein und in der
 * früheren Buchhaltung fehlen. Dann bucht man sie wie jede andere.
 */

const NICHT_GEFUNDEN = "Beleg nicht gefunden.";
const GEAENDERT = "Der Beleg hat sich seit dem Lesen geändert. Übernommen ist nichts, bitte neu lesen.";
const SCHON_GEBUCHT = "Dieser Beleg ist schon gebucht oder zum Buchen freigegeben. Übernommen ist nichts.";
const NICHT_AELTER = "Die Bücher beginnen nicht mit einer Eröffnung, in der dieser Beleg stehen kann. Bitte wie jeden anderen buchen.";
/** So heißt die Seite in der Lane (old_bills.py, TITLE) */
const SEITE = "Lieferantenrechnungen aus früheren Büchern";

type Beleg = Awaited<ReturnType<typeof sperreOffenenBeleg>>;
type Firma = Awaited<ReturnType<typeof openBooks>>;

export const oldBillSchema = z
  .object({
    version: z.string().min(1).max(40).describe("version aus GET /belege/{id}, wie der Mensch den Beleg gesehen hat"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "OldBill" });

export const oldBillTakenSchema = z
  .object({ takenOverNow: z.boolean().describe("true: mit diesem Aufruf übernommen; false: war es schon, nichts geändert") })
  .register(responseSchemas, { id: "OldBillTaken" });

/** Was den Beleg hindert, als offene Verbindlichkeit der Eröffnung zu gelten, sonst null */
function hindernis(doc: Beleg, positionen: readonly Belegposition[]): string | null {
  if (doc.payment !== "bank") return "Der Beleg ist als bar oder privat bezahlt erfasst. Dann war er nicht mehr offen.";
  if (doc.currency !== "EUR") return "Rechnungen in fremder Währung aus früheren Büchern lassen sich hier nicht übernehmen.";
  if (doc.reverseCharge) return "Rechnungen nach § 13b UStG aus früheren Büchern lassen sich hier nicht übernehmen.";
  if (doc.gross <= 0) return "Nur Rechnungen mit einem Betrag über 0 lassen sich übernehmen, Gutschriften nicht.";
  if (!doc.supplierName) return "Der Lieferant fehlt noch.";
  if (positionen.length === 0 || positionen.some((p) => !p.category)) return "Nicht jede Position hat schon eine Kategorie.";
  return null;
}

function rolle(mimeType: string): "pdf" | "xml" | "anhang" {
  if (mimeType === "application/pdf") return "pdf";
  return mimeType.endsWith("xml") ? "xml" : "anhang";
}

/** Legt den Archivbeleg an: An ihm erkennt Haben, dass Aufwand und Vorsteuer nicht zum laufenden Zeitraum zählen */
async function archivbeleg(tx: Tx, doc: Beleg, datum: string, taxes: { rate: number; net: number; tax: number }[]): Promise<string> {
  const bytes = new Uint8Array(await loadFile(doc.sha256));
  const beleg = await storeLegacyVoucher(
    tx,
    {
      source: "import",
      lexofficeId: `jurista:${doc.id}`,
      importId: await importlauf(tx),
      type: "purchaseinvoice",
      direction: "ausgabe",
      number: doc.invoiceNumber,
      date: datum,
      dueDate: doc.dueDate,
      serviceFrom: doc.serviceFrom,
      serviceTo: doc.serviceTo,
      status: "open",
      contactId: doc.supplierContactId,
      contactName: doc.supplierName,
      net: doc.net,
      tax: doc.tax,
      gross: doc.gross,
      taxes,
      categories: [],
      payment: { status: "open", openAmount: doc.gross, paidDate: null, items: [] },
      raw: { taxType: "net", sourceName: QUELLE },
    },
    [{ role: rolle(doc.mimeType), sourceFileId: null, filename: doc.filename, mimeType: doc.mimeType, bytes }],
  );
  // Als Ausnahme, damit auch der Importlauf verschwindet
  if (!beleg) throw new UserError("Dieser Beleg liegt schon im Archiv der früheren Buchhaltung.");
  return beleg.id;
}

/** Schreibt den Beleg fest wie beleg-buchen.ts, aber ohne Buchung */
async function festschreiben(tx: Tx, doc: Beleg, datum: string, positionen: Belegposition[], company: Firma): Promise<void> {
  const betraege = await tx.select().from(schema.documentAmounts).where(eq(schema.documentAmounts.documentId, doc.id));
  const betriebe = await betriebeDerPositionen(tx, positionen, company);
  const firma = await firmaDesBelegs(tx, company, doc);
  const { vorsteuerAnteil, wirksameBetraege, vorsteuerAbzug } = wirksameVorsteuer(firma, doc, betraege, positionen, betriebe);
  const voucherId = await archivbeleg(
    tx,
    doc,
    datum,
    betraege.map(({ taxRate, net, tax }) => ({ rate: taxRate, net, tax })),
  );
  for (const a of wirksameBetraege)
    await tx.update(schema.documentAmounts).set({ vorsteuerAnteil: a.vorsteuerAnteil }).where(eq(schema.documentAmounts.id, a.id));
  const now = new Date();
  await tx
    .update(schema.documents)
    .set({
      status: "gebucht",
      lexofficeVoucherId: voucherId,
      vorsteuerAbzug,
      vorsteuerAnteil,
      note: [doc.note, "Aus früheren Büchern übernommen, ohne Buchung."].filter(Boolean).join("\n"),
      lockedAt: now,
      updatedAt: now,
    })
    .where(eq(schema.documents.id, doc.id));
}

async function takeOverHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(oldBillSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { version, person: wer } = parsed.data;
  const id = request.params.id!;
  const gezeigt = await documentBody(id, request);
  if (!gezeigt) return notFound(NICHT_GEFUNDEN);
  const d = schema.documents;
  const [stand] = await db.select({ status: d.status, voucherId: d.lexofficeVoucherId }).from(d).where(eq(d.id, id));
  // Ohne Antwort wiederholt der Aufrufer, dann mit der alten Version
  if (stand?.voucherId) return ok({ takenOverNow: false } satisfies z.output<typeof oldBillTakenSchema>);
  if (stand?.status !== "neu") return fail("conflict", SCHON_GEBUCHT);
  if (gezeigt.version !== version) return fail("conflict", GEAENDERT);

  return withActor(akteur(request, wer), async (tx): Promise<ApiResult> => {
    const doc = await sperreOffenenBeleg(tx, id, version);
    const datum = doc.documentDate;
    if (!datum) return fail("unprocessable", "Das Belegdatum fehlt noch.");
    // Nimmt auch die Sperre, unter der Eröffnungen gebucht und storniert werden
    const eroeffnung = await stapelOpeningCovering(tx, datum);
    if (!eroeffnung || datum >= eroeffnung.date) return fail("unprocessable", NICHT_AELTER);
    const company = await openBooks(tx);
    const positionen = await loadPositionen(id, tx);
    const grund = hindernis(doc, positionen) ?? (await passtNicht(tx, eroeffnung, company.kontenrahmen, "verbindlichkeiten", doc.gross));
    if (grund) return fail("unprocessable", grund);
    await festschreiben(tx, doc, datum, positionen, company);
    return ok({ takenOverNow: true } satisfies z.output<typeof oldBillTakenSchema>);
  });
}

/**
 * Der Hinweis der Buchungsvorschau, bei einem Beleg von vor den Büchern mit einer Warnung davor: Stand er schon in der
 * früheren Buchhaltung, zählte sein Aufwand nach dem Buchen doppelt.
 */
export async function mitWarnungVorDoppeltem(id: string, hinweis: string | null): Promise<string | null> {
  const beginn = await eroeffnetAm();
  if (beginn === null) return hinweis;
  const d = schema.documents;
  const [beleg] = await db.select({ datum: d.documentDate }).from(d).where(eq(d.id, id));
  if (!beleg?.datum || beleg.datum >= beginn) return hinweis;
  const warnung =
    `Diese Rechnung ist älter als Ihre Bücher, die am ${formatDate(beginn)} beginnen. Stand sie schon in der früheren Buchhaltung, bitte nicht buchen: ` +
    `War sie an diesem Tag noch offen, gehört sie unter „${SEITE}“, war sie bezahlt, unter „Belege aussortieren“.`;
  return hinweis ? `${warnung} ${hinweis}` : warnung;
}

export const OLD_BILL_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/belege/{id}/uebernehmen",
    scope: "belege:buchen",
    tag: "Belege",
    summary: "Offene Rechnung eines Lieferanten aus früheren Büchern übernehmen",
    description:
      "Nur für einen Beleg, der älter ist als eine Eröffnung aus einer Datei und in ihr als Verbindlichkeit steht: schreibt ihn ohne Buchung fest, damit sich seine Zahlung zuordnen lässt. " +
      "Alle solchen zusammen dürfen die Verbindlichkeiten der Eröffnung nicht übersteigen. Das lässt sich nicht zurücknehmen. Eine Wiederholung ändert nichts.",
    requestBody: "OldBill",
    responses: { 200: { schema: "OldBillTaken", description: "Übernommen (oder war es schon)" } },
    errors: {
      409: "Der Beleg hat sich seit dem Lesen geändert oder ist schon gebucht; nichts übernommen",
      422: "Der Beleg kann nicht in der Eröffnung stehen, ist unvollständig oder übersteigt ihre Verbindlichkeiten; nichts übernommen",
    },
    handler: takeOverHandler,
  },
];
