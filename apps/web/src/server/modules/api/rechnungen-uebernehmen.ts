import { TAX_TREATMENT_KEYS } from "@haben/core";
import { z } from "zod";
import { loadFile } from "../../storage.ts";
import { wartendeAusgangsrechnungen, type OutgoingRow } from "../belege/index.ts";
import { foreignDeliveryCheck } from "../rechnungen/index.ts";
import { loadCompany } from "../stammdaten/index.ts";
import { eroeffnetAm } from "./alte-rechnungen.ts";
import { ok, type ApiResult } from "./http.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, responseSchemas, timestamp } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Ausgangsrechnungen, die auf das Übernehmen warten, über die REST-API
 * lesen, mit dem eigenen Recht rechnungen:uebernehmen. Eingeliefert werden sie mit POST /rechnungen/extern
 * (fremdrechnungen.ts). Die Werte sind der Vorschlag, mit dem Haben sonst sein Formular füllt (foreignDeliveryCheck).
 */

/** Haben liest dafür jede PDF noch einmal; was übernommen oder verworfen ist, macht der nächsten Platz */
export const WARTENDE_HOECHSTENS = 20;

const cents = z.number().int();
const text = z.string().nullable();

export const waitingInvoiceSchema = z
  .object({
    id: z.uuid().describe("Kennung wie in GET /rechnungen/extern/{id}"),
    art: z
      .enum(["rechnung", "storno", "korrektur", "unbekannt"])
      .describe("unbekannt: keine lesbare E-Rechnung in der Datei, dann ist es eine Rechnung und ein Mensch prüft jede Angabe"),
    filename: z.string(),
    herkunft: z.enum(["email", "api", "beleg", "upload"]),
    createdAt: timestamp,
    eInvoice: z.boolean().describe("true, wenn die Werte aus der E-Rechnung in der Datei stammen; andere nimmt Haben beim Übernehmen dann nicht an"),
    documentType: z.enum(["rechnung", "gutschrift"]).describe("gutschrift: vom Kunden ausgestellt (Gutschriftverfahren)"),
    number: text.describe("Rechnungsnummer aus dem Programm, das sie geschrieben hat"),
    issueDate: z.iso.date().nullable(),
    dueDate: z.iso.date().nullable(),
    serviceFrom: z.iso.date().nullable(),
    serviceTo: z.iso.date().nullable(),
    taxTreatment: z.enum(TAX_TREATMENT_KEYS),
    taxes: z.array(z.object({ rate: z.number().int().describe("Steuersatz in Basispunkten"), net: cents, tax: cents })),
    gross: cents.nullable().describe(`Summe aus taxes, null ohne Beträge. ${CENTS}`),
    contactId: z.uuid().nullable().describe("Kunde in Haben, wenn genau ein Kontakt passt"),
    customer: z
      .object({ name: text, ustId: text, strasse: text, plz: text, ort: text, land: text, email: text })
      .nullable()
      .describe("Kunde, wie ihn Datei oder Angaben nennen; eine E-Rechnung nennt höchstens Name und USt-IdNr."),
    refersTo: z
      .object({ id: z.uuid(), number: z.string(), problem: text.describe("Was schon jetzt gegen das Übernehmen spricht") })
      .nullable()
      .describe("Bei Storno und Korrektur die übernommene Rechnung; null, solange Haben sie nicht kennt"),
    hinweise: z.array(z.string()).describe("Was ein Mensch vor dem Übernehmen prüfen muss, wie im Formular"),
  })
  .register(responseSchemas, { id: "WaitingInvoice" });

export const waitingInvoicesSchema = z
  .object({
    data: z.array(waitingInvoiceSchema).describe(`Die ältesten zuerst, höchstens ${WARTENDE_HOECHSTENS}`),
    total: z.number().int().describe("Alle wartenden"),
    booksBegin: z.iso
      .date()
      .nullable()
      .describe(
        "Erster Tag der Bücher, wenn sie mit einer Eröffnung aus einer Datei beginnen, sonst null. Eine ältere Rechnung legt Haben an, ohne sie zu buchen",
      ),
  })
  .register(responseSchemas, { id: "WaitingInvoices" });

type Proposal = Awaited<ReturnType<typeof foreignDeliveryCheck>>["proposal"];
type Out = z.output<typeof waitingInvoiceSchema>;

function customerOut({ buyerContact, buyerName }: Proposal): Out["customer"] {
  if (!buyerContact && !buyerName) return null;
  return {
    name: buyerContact?.name ?? buyerName,
    ustId: buyerContact?.ustId ?? null,
    strasse: buyerContact?.strasse ?? null,
    plz: buyerContact?.plz ?? null,
    ort: buyerContact?.ort ?? null,
    land: buyerContact?.land ?? null,
    email: buyerContact?.email ?? null,
  };
}

/** Die Datei eines Eintrags und was Haben über sie sagt; auch fürs Übernehmen (rechnungen-uebernehmen-buchen.ts) */
export async function gelesen(row: OutgoingRow) {
  const file = { bytes: new Uint8Array(await loadFile(row.sha256)), filename: row.filename, mimeType: row.mimeType };
  return { file, ...(await foreignDeliveryCheck(file, row.angaben ?? null)) };
}

/**
 * Ohne lesbare E-Rechnung steht im Vorschlag immer „regulaer“, auch bei einem Kleinunternehmer. Damit lehnt Haben das
 * Übernehmen ab, deshalb nennt die Liste dann § 19 UStG. Eine Angabe des Fremdsystems geht vor.
 */
function behandlung(row: OutgoingRow, proposal: Proposal, kleinunternehmer: boolean): Out["taxTreatment"] {
  const ohneAngabe = proposal.from === null && row.angaben?.taxTreatment === undefined;
  return ohneAngabe && kleinunternehmer ? "kleinunternehmer" : proposal.taxTreatment;
}

async function waitingOut(row: OutgoingRow, kleinunternehmer: boolean): Promise<Out> {
  const { art, proposal } = await gelesen(row);
  const original = proposal.cancels ?? proposal.korrigiert;
  return {
    id: row.id,
    art,
    filename: row.filename,
    herkunft: row.herkunft,
    createdAt: row.createdAt.toISOString(),
    eInvoice: proposal.from !== null,
    documentType: proposal.art,
    // Ohne E-Rechnung und ohne Angaben sind Nummer und Daten im Vorschlag leer
    number: proposal.number || null,
    issueDate: proposal.issueDate || null,
    dueDate: proposal.dueDate || null,
    serviceFrom: proposal.serviceFrom,
    serviceTo: proposal.serviceTo,
    taxTreatment: behandlung(row, proposal, kleinunternehmer),
    taxes: proposal.taxes.map(({ rate, net, tax }) => ({ rate, net, tax })),
    gross: proposal.taxes.length > 0 ? proposal.taxes.reduce((summe, t) => summe + t.net + t.tax, 0) : null,
    contactId: proposal.contactId,
    customer: customerOut(proposal),
    refersTo: original ? { id: original.invoiceId, number: original.number, problem: original.problem || null } : null,
    hinweise: proposal.warnings,
  };
}

async function waitingHandler(): Promise<ApiResult> {
  const rows = await wartendeAusgangsrechnungen();
  const { kleinunternehmer } = await loadCompany();
  const data: Out[] = [];
  // Nacheinander: Jede Datei darf bis zu 20 MB groß sein
  for (const row of rows.slice(0, WARTENDE_HOECHSTENS)) data.push(await waitingOut(row, kleinunternehmer));
  return ok({ data, total: rows.length, booksBegin: await eroeffnetAm() });
}

export const INVOICE_ADOPTION_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/rechnungen/extern",
    scope: "rechnungen:uebernehmen",
    tag: "Rechnungen",
    summary: "Wartende Ausgangsrechnungen lesen",
    description:
      "Alle Ausgangsrechnungen, die in Haben unter „Zu übernehmen“ warten, gleich auf welchem Weg sie kamen, mit den Werten, die das Formular vorschlägt. " +
      `Die Antwort nennt die ältesten ${WARTENDE_HOECHSTENS}. Gebucht wird nichts.`,
    responses: { 200: { schema: "WaitingInvoices", description: "Die wartenden Rechnungen" } },
    handler: waitingHandler,
  },
];
