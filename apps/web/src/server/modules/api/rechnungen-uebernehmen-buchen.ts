import { inCents, TAX_TREATMENT_KEYS } from "@haben/core";
import { z } from "zod";
import { kleinunternehmerStand } from "../auswertungen/index.ts";
import { discardOutgoing, outgoingEntry, rechnungUebernommen, type OutgoingRow } from "../belege/index.ts";
import {
  adoptForeignCancellationFile,
  adoptForeignCorrectionFile,
  adoptForeignInvoiceFile,
  foreignCancellationSchema,
  foreignInvoiceSchema,
  UmsatzgrenzeError,
} from "../rechnungen/index.ts";
import { eroeffnetAm, uebernimmAlteRechnung } from "./alte-rechnungen.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import { gelesen } from "./rechnungen-uebernehmen.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: wartende Ausgangsrechnungen über die REST-API übernehmen oder
 * verwerfen, mit dem eigenen Recht rechnungen:uebernehmen. Geprüft und gebucht wird mit den Funktionen, die auch das
 * Formular in Haben nutzt. Die Liste der wartenden steht in rechnungen-uebernehmen.ts.
 *
 * Ein Eintrag wird höchstens einmal übernommen: Haben markiert ihn in der Transaktion, die bucht. Eine Wiederholung nennt
 * deshalb nur die Rechnung, die es schon gibt.
 */

const EINTRAG_FEHLT = "Eingelieferte Rechnung nicht gefunden.";
const VERWORFEN = "Diese Rechnung ist verworfen. Gebucht wurde nichts.";
const SCHON_UEBERNOMMEN = "Diese Rechnung ist schon übernommen und lässt sich nicht mehr verwerfen.";
const IST_MINDERUNG = "Die Datei ist ein Storno oder eine Korrektur. Dafür gibt es POST /rechnungen/extern/{id}/minderung-uebernehmen.";
const OHNE_ORIGINAL = "Die Datei bezieht sich auf keine Rechnung, die Haben übernommen hat. Übernimm zuerst die Rechnung.";
const ANDERES_ORIGINAL = "Die Datei bezieht sich auf eine andere Rechnung als gezeigt. Lies die wartenden neu; gebucht wurde nichts.";
const NUR_IN_HABEN = "Mit der Datei kamen Angaben zu einem Anlagenverkauf oder einem Privatkunden im EU-Ausland; sie lässt sich nur in Haben übernehmen.";

const betrag = inCents(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
const cents = z.number().int();
const felder = foreignInvoiceSchema.shape;

/** Was ein Mensch geprüft hat. Bestellnummer, Auftragsnummer und Verwendungszweck nimmt Haben aus der Datei */
export const invoiceAdoptionSchema = z
  .object({
    documentType: z.enum(["rechnung", "gutschrift"]).describe("gutschrift: vom Kunden ausgestellt (Gutschriftverfahren)"),
    contactId: z.uuid().describe("Kunde in Haben; einen neuen vorher mit POST /kontakte anlegen"),
    number: felder.number.describe("Rechnungsnummer, wie sie auf der Rechnung steht"),
    issueDate: z.iso.date().describe("Rechnungsdatum"),
    dueDate: z.iso.date().optional().describe("Fällig am; nur bei einer Gutschrift darf es fehlen"),
    serviceFrom: z.iso.date().nullable().default(null).describe("Leistungstag oder Beginn des Leistungszeitraums"),
    serviceTo: z.iso.date().nullable().default(null).describe("Leistung bis"),
    taxTreatment: z.enum(TAX_TREATMENT_KEYS),
    exemptionReason: z.string().trim().max(500).optional().describe("Befreiungsvorschrift, wie sie auf der Rechnung steht"),
    taxes: z
      .array(
        z.strictObject({
          rate: z.union([z.literal(0), z.literal(700), z.literal(1900)]).describe("Steuersatz in Basispunkten"),
          net: betrag.describe(`Netto. ${CENTS}`),
          tax: betrag.describe(`Umsatzsteuer. ${CENTS}`),
        }),
      )
      .min(1)
      .max(3)
      .describe("Beträge je Steuersatz, wie auf der Rechnung ausgewiesen, jeden Satz einmal"),
    umsatzgrenze: felder.bestaetigt.describe(
      "Nur nach der Antwort umsatzgrenze: dieselben Werte noch einmal, wenn der Mensch sie gesehen hat; vorjahresumsatz weglassen, wenn er null war",
    ),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "InvoiceAdoption" });

export const reductionAdoptionSchema = z
  .object({
    invoiceId: z.uuid().describe("refersTo.id, wie es dem Menschen gezeigt wurde. Weicht es vom heutigen ab, kommt 409 und nichts wird gebucht"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "InvoiceReductionAdoption" });

export const invoiceDiscardSchema = z.object({ person }).strict().register(requestSchemas, { id: "InvoiceDiscard" });

export const adoptedInvoiceSchema = z
  .object({
    status: z
      .enum(["uebernommen", "umsatzgrenze"])
      .describe("umsatzgrenze: nichts gebucht. Die Firma überschreitet die Grenze für Kleinunternehmer, ein Mensch muss die Beträge bestätigen"),
    adoptedNow: z.boolean().describe("false: nichts gebucht, auch wenn die Rechnung schon früher übernommen wurde; dann gelten die Angaben von damals"),
    invoiceId: z.uuid().nullable().describe("Die Rechnung in Haben, für GET /rechnungen/{id}; null, solange nichts gebucht ist"),
    umsatzgrenze: z
      .object({ umsatz: cents, rechnung: cents, grenze: cents, vorjahresumsatz: cents.nullable() })
      .nullable()
      .describe(`Die Beträge zur Bestätigung, sonst null. ${CENTS}`),
  })
  .register(responseSchemas, { id: "AdoptedInvoice" });

export const discardedInvoiceSchema = z
  .object({
    status: z.literal("verworfen"),
    discardedNow: z.boolean().describe("false, wenn sie schon vorher verworfen war"),
  })
  .register(responseSchemas, { id: "DiscardedInvoice" });

const uebernommen = (invoiceId: string | null, adoptedNow: boolean): ApiResult => ok({ status: "uebernommen", adoptedNow, invoiceId, umsatzgrenze: null });

/** Der wartende Eintrag, sonst die Antwort, die ohne ihn feststeht */
async function wartender(id: string): Promise<{ row: OutgoingRow } | { antwort: ApiResult }> {
  const row = await outgoingEntry(id);
  if (!row) return { antwort: notFound(EINTRAG_FEHLT) };
  if (row.status === "uebernommen") return { antwort: uebernommen(row.invoiceId, false) };
  if (row.status === "verworfen") return { antwort: fail("conflict", VERWORFEN) };
  return { row };
}

async function adoptInvoiceHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(invoiceAdoptionSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const stand = await wartender(request.params.id!);
  if ("antwort" in stand) return stand.antwort;
  const { file, art, proposal } = await gelesen(stand.row);
  if (art === "storno" || art === "korrektur") return fail("conflict", IST_MINDERUNG);
  // Diese Angaben kennt der Aufruf nicht; ohne sie stünde der Erlös an der falschen Stelle
  if (proposal.assetDisposal || proposal.euConsumer) return fail("unprocessable", NUR_IN_HABEN);

  const { person: wer, documentType, umsatzgrenze, ...angaben } = parsed.data;
  const actor = akteur(request, wer);
  const rechnung = {
    ...angaben,
    art: documentType,
    bestaetigt: umsatzgrenze,
    buyerOrderReference: proposal.buyerOrderReference,
    sellerOrderReference: proposal.sellerOrderReference,
    paymentReference: proposal.paymentReference,
    kost1Id: proposal.kost1Id,
    kost2Id: proposal.kost2Id,
  };
  try {
    const danach = rechnungUebernommen(actor, { postfach: stand.row.id, art: documentType });
    const beginn = await eroeffnetAm();
    // Älter als die Bücher: Erlös und Forderung stehen schon in der Eröffnung
    const alt = beginn !== null && angaben.issueDate < beginn;
    const { id } = alt
      ? await uebernimmAlteRechnung(actor, stand.row.id, rechnung, file, danach)
      : await adoptForeignInvoiceFile(actor, rechnung, file, kleinunternehmerStand, danach);
    return uebernommen(id, true);
  } catch (error) {
    // Wie im Formular keine Ablehnung, sondern eine Frage an den Menschen
    if (!(error instanceof UmsatzgrenzeError)) throw error;
    return ok({
      status: "umsatzgrenze",
      adoptedNow: false,
      invoiceId: null,
      umsatzgrenze: { umsatz: error.umsatz, rechnung: error.rechnung, grenze: error.grenze, vorjahresumsatz: error.vorjahresumsatz ?? null },
    });
  }
}

async function adoptReductionHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(reductionAdoptionSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const stand = await wartender(request.params.id!);
  if ("antwort" in stand) return stand.antwort;
  const { file, proposal } = await gelesen(stand.row);
  const original = proposal.cancels ?? proposal.korrigiert;
  if (!original) return fail("unprocessable", OHNE_ORIGINAL);
  if (original.invoiceId !== parsed.data.invoiceId) return fail("conflict", ANDERES_ORIGINAL);

  // Nummer und Datum stehen in der E-Rechnung; ohne sie übernimmt Haben weder Storno noch Korrektur
  const eingabe = validate(foreignCancellationSchema, { invoiceId: original.invoiceId, number: proposal.number, issueDate: proposal.issueDate });
  if ("failure" in eingabe) return eingabe.failure;
  const actor = akteur(request, parsed.data.person);
  const adopt = proposal.cancels ? adoptForeignCancellationFile : adoptForeignCorrectionFile;
  const { id } = await adopt(actor, eingabe.data, file, rechnungUebernommen(actor, { postfach: stand.row.id }));
  return uebernommen(id, true);
}

async function discardHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(invoiceDiscardSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  if (!(await outgoingEntry(id))) return notFound(EINTRAG_FEHLT);
  const discardedNow = await discardOutgoing(akteur(request, parsed.data.person), id);
  // Danach gelesen: Ein zweites Fenster kann sie inzwischen übernommen haben
  if (!discardedNow && (await outgoingEntry(id))?.status !== "verworfen") return fail("conflict", SCHON_UEBERNOMMEN);
  return ok({ status: "verworfen", discardedNow });
}

export const INVOICE_BOOKING_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/rechnungen/extern/{id}/uebernehmen",
    scope: "rechnungen:uebernehmen",
    tag: "Rechnungen",
    summary: "Wartende Rechnung übernehmen",
    description:
      "Legt die wartende Rechnung mit den geprüften Angaben festgeschrieben an und bucht sie, wie das Formular in Haben. Enthält die Datei eine E-Rechnung, müssen die Angaben zu ihr passen. " +
      "Ist sie älter als booksBegin, legt der Aufruf sie ohne Buchung an, damit sich ihre Zahlung zuordnen lässt. Alle solchen zusammen dürfen die Forderungen der Eröffnung nicht übersteigen. " +
      "Eine Wiederholung bucht nicht noch einmal.",
    requestBody: "InvoiceAdoption",
    responses: { 200: { schema: "AdoptedInvoice", description: "Übernommen, schon früher übernommen oder eine Frage zur Umsatzgrenze, siehe status" } },
    errors: {
      409: "Verworfen, oder die Datei ist ein Storno oder eine Korrektur; nichts gebucht",
      422: "Abgelehnt wie im Formular, z. B. fehlende Firmendaten, vergebene Nummer oder Abweichung von der E-Rechnung; nichts gebucht",
    },
    handler: adoptInvoiceHandler,
  },
  {
    method: "POST",
    path: "/rechnungen/extern/{id}/minderung-uebernehmen",
    scope: "rechnungen:uebernehmen",
    tag: "Rechnungen",
    summary: "Wartendes Storno oder wartende Korrektur übernehmen",
    description:
      "Bucht ein Storno oder eine Korrektur zu einer übernommenen Rechnung. Nummer, Datum und Beträge kommen aus der E-Rechnung in der Datei, der Mensch bestätigt nur, auf welche Rechnung sie sich bezieht. " +
      "Eine Wiederholung bucht nicht noch einmal.",
    requestBody: "InvoiceReductionAdoption",
    responses: { 200: { schema: "AdoptedInvoice", description: "Übernommen oder schon früher übernommen" } },
    errors: {
      409: "Verworfen, oder die Datei bezieht sich auf eine andere Rechnung als gezeigt; nichts gebucht",
      422: "Haben kennt die Rechnung nicht, oder sie lässt sich so nicht mindern; nichts gebucht",
    },
    handler: adoptReductionHandler,
  },
  {
    method: "POST",
    path: "/rechnungen/extern/{id}/verwerfen",
    scope: "rechnungen:uebernehmen",
    tag: "Rechnungen",
    summary: "Wartende Rechnung verwerfen",
    description:
      "Nimmt eine Datei aus den wartenden, die nicht in die Bücher gehört. Dieselbe Datei bleibt auch nach einer neuen Einlieferung verworfen. Gebucht wird nichts.",
    requestBody: "InvoiceDiscard",
    responses: { 200: { schema: "DiscardedInvoice", description: "Verworfen" } },
    errors: { 409: "Schon übernommen" },
    handler: discardHandler,
  },
];
