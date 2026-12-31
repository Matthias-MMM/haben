import { inCents, STEUER_POSTEN_KEYS } from "@haben/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/index.ts";
import { allocateForApi, reverseAllocation, umsatzMitStand } from "../bank/index.ts";
import { listInvoices } from "../rechnungen/index.ts";
import { transactionOut } from "./bankumsaetze.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Bankumsätze über die REST-API Belegen und Rechnungen zuordnen, ohne
 * Beleg oder als Steuerzahlung buchen und alles aufheben, mit dem eigenen Recht bank:zuordnen. Gebucht wird mit
 * allocateForApi (bank/allocation-api.ts) und reverseAllocation
 * wie im Bankabgleich. Der offene Betrag, den ein Mensch vor sich hatte, ist Pflicht: Nach der ersten Zuordnung stimmt er
 * nicht mehr, eine Wiederholung bucht also nicht doppelt.
 *
 * Für Geldeingänge nennt dasselbe Recht offene eigene Rechnungen, nur mit Nummer, Kunde, Tag und offenem Betrag. Wer
 * zuordnen darf, braucht dafür nicht rechnungen:lesen und sieht keine Rechnung ganz.
 *
 * Haben kennt nur das Token, und eine Zuordnung zu einem Beleg hat keine Notiz. Die Person, die entschieden hat, ist
 * deshalb ebenfalls Pflicht und steht danach neben dem Token als Akteur im Audit-Log.
 */

const cents = inCents(z.number().int());
const UMSATZ_FEHLT = "Bankumsatz nicht gefunden.";
const STAND_GEAENDERT = "Der offene Betrag des Umsatzes hat sich geändert. Lies ihn neu; gebucht wurde nichts.";

const offen = cents.describe("open des Umsatzes, wie er dem Menschen gezeigt wurde. Weicht er vom heutigen ab, kommt 409 und nichts wird gebucht");

export const bankAllocationSchema = z
  .object({
    documentId: z.uuid().optional().describe("Gebuchter Beleg, den der Umsatz bezahlt; genau eins von documentId und invoiceId"),
    invoiceId: z.uuid().optional().describe("Festgeschriebene Rechnung, die der Umsatz bezahlt"),
    amount: cents.describe(`Zuzuordnender Betrag mit dem Vorzeichen des Umsatzes. ${CENTS}`),
    open: offen,
    person,
  })
  .strict()
  .refine((d) => (d.documentId === undefined) !== (d.invoiceId === undefined), {
    message: "Entweder documentId oder invoiceId angeben.",
    path: ["documentId"],
  })
  .register(requestSchemas, { id: "BankAllocationCreate" });

/**
 * Arten ohne Beleg, die mit einer Auswahl vollständig beschrieben sind. Lohn setzt eine Lohnabrechnung voraus, Zinsen oft
 * eine Kapitalertragsteuer, Darlehen weitere Angaben; sie bleiben im Bankabgleich. Steuern eines Jahres: bankTaxPaymentSchema.
 */
const OHNE_BELEG = ["gebuehren", "geldtransit", "privat", "ustVorauszahlung", "sondervorauszahlung"] as const;

export const bankDirectBookingSchema = z
  .object({
    kind: z.enum(OHNE_BELEG).describe("Was die Zahlung war, wie im Bankabgleich ohne Beleg"),
    open: offen,
    person,
  })
  .strict()
  .register(requestSchemas, { id: "BankDirectBooking" });

/**
 * Steuern, die eine Firma oder ihr Inhaber selbst zahlt. Kapitalertragsteuer behält die Bank ein: Sie ist nur ein Teil einer
 * Zinsgutschrift und nie eine eigene Zahlung.
 */
const STEUERN = ["kst", "soli", "gewst", "ust", "est", "kist"] as const;

const steuerteil = z
  .object({
    tax: z.enum(STEUERN).describe("Steuerart; ust nur für frühere Jahre, est und kist nur im Einzelunternehmen"),
    year: z.number().int().describe("Jahr, für das die Steuer festgesetzt ist, höchstens das Jahr der Zahlung"),
    item: z.enum(STEUER_POSTEN_KEYS).describe("steuer für die Steuer selbst, sonst die steuerliche Nebenleistung"),
    amount: cents.describe(`Teil des Umsatzes mit seinem Vorzeichen. ${CENTS}`),
  })
  .strict();

/** Mehrere Teile, weil eine Abbuchung oft Körperschaftsteuer und Solidaritätszuschlag enthält und beide eigene Konten haben */
export const bankTaxPaymentSchema = z
  .object({
    parts: z.array(steuerteil).min(1).max(6).describe("Steuern in dieser Zahlung; zusammen genau der offene Betrag"),
    open: offen,
    person,
  })
  .strict()
  .refine((d) => d.parts.reduce((summe, teil) => summe + teil.amount, 0) === d.open, {
    message: "Die Teile müssen zusammen den offenen Betrag ergeben.",
    path: ["parts"],
  })
  .register(requestSchemas, { id: "BankTaxPayment" });

const bankAllocationReversalSchema = z.object({ person }).strict().register(requestSchemas, { id: "BankAllocationReversal" });

/** So viele Rechnungen nennt eine Antwort höchstens; total zählt alle */
const RECHNUNGEN_HOECHSTENS = 500;

type Rechnungszeile = Awaited<ReturnType<typeof listInvoices>>[number];

export const payableInvoiceSchema = z
  .object({
    id: z.uuid().describe("Kennung der Rechnung, für invoiceId in POST /bankumsaetze/{id}/zuordnen"),
    number: z.string().nullable().describe("Rechnungsnummer"),
    customer: z.string().describe("Name des Kunden"),
    issueDate: isoDate.nullable().describe("Rechnungsdatum"),
    open: cents.describe(`Offener Betrag wie in der Rechnungsliste. ${CENTS}`),
  })
  .register(responseSchemas, { id: "PayableInvoice" });

export const payableInvoiceListSchema = z
  .object({
    data: z.array(payableInvoiceSchema).describe(`Höchstens ${RECHNUNGEN_HOECHSTENS}, die neueste zuerst`),
    total: z.number().int().describe("Anzahl aller offenen Rechnungen, auch der nicht genannten"),
  })
  .register(responseSchemas, { id: "PayableInvoiceList" });

/**
 * Ob ein Geldeingang diese Rechnung bezahlen kann. Storno und Korrektur mindern nur, eine stornierte Rechnung fordert
 * nichts mehr, und eine abgetretene bezahlt der Kunde beim Factor.
 */
export function wartetAufGeld({
  status,
  kind,
  abgetreten,
  cancelledBy,
  open,
}: Pick<Rechnungszeile, "status" | "kind" | "abgetreten" | "cancelledBy" | "open">): boolean {
  return status === "final" && kind === "rechnung" && !abgetreten && cancelledBy === null && open > 0;
}

function rechnungOut({ id, number, customer, issueDate, open }: Rechnungszeile): z.input<typeof payableInvoiceSchema> {
  return { id, number, customer, issueDate, open };
}

async function listPayableInvoicesHandler(request: ApiRequest): Promise<ApiResult> {
  const offene = (await listInvoices(request.today)).filter(wartetAufGeld);
  return ok({ data: offene.slice(0, RECHNUNGEN_HOECHSTENS).map(rechnungOut), total: offene.length });
}

async function getPayableInvoiceHandler(request: ApiRequest): Promise<ApiResult> {
  const [rechnung] = await listInvoices(request.today, request.params.id!);
  return rechnung?.status === "final" && rechnung.kind === "rechnung" ? ok(rechnungOut(rechnung)) : notFound("Rechnung nicht gefunden.");
}

async function umsatzNachher(id: string): Promise<ApiResult> {
  const umsatz = await umsatzMitStand(id);
  return umsatz ? ok(transactionOut(umsatz)) : notFound(UMSATZ_FEHLT);
}

/** Warum nichts gebucht wird: Der Umsatz fehlt, oder offen ist inzwischen ein anderer Betrag als gezeigt; sonst null */
async function abweichung(id: string, open: number): Promise<ApiResult | null> {
  const umsatz = await umsatzMitStand(id);
  if (!umsatz) return notFound(UMSATZ_FEHLT);
  return umsatz.open === open ? null : fail("conflict", STAND_GEAENDERT);
}

async function allocateHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankAllocationSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { documentId, invoiceId, amount, open } = parsed.data;
  const transactionId = request.params.id!;
  const anders = await abweichung(transactionId, open);
  if (anders) return anders;
  const ziel = documentId ? { kind: "document" as const, documentId } : { kind: "invoice" as const, invoiceId: invoiceId! };
  // Vergleicht offen unter der Sperre noch einmal, falls zwei Anfragen gleichzeitig kommen
  await allocateForApi(akteur(request, parsed.data.person), { transactionId, offen: open, parts: [{ ...ziel, amount }] });
  return umsatzNachher(transactionId);
}

/** Bucht immer den ganzen offenen Betrag; einen Teil davon ohne Beleg zu buchen, bleibt im Bankabgleich */
async function directBookingHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankDirectBookingSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { kind, open } = parsed.data;
  const transactionId = request.params.id!;
  const anders = await abweichung(transactionId, open);
  if (anders) return anders;
  await allocateForApi(akteur(request, parsed.data.person), { transactionId, offen: open, parts: [{ kind, amount: open }] });
  return umsatzNachher(transactionId);
}

/** Bucht immer den ganzen offenen Betrag. Die Rückstellung des Jahres verbraucht steuerbuchung wie im Bankabgleich */
async function taxPaymentHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankTaxPaymentSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { parts, open } = parsed.data;
  const transactionId = request.params.id!;
  const anders = await abweichung(transactionId, open);
  if (anders) return anders;
  const teile = parts.map(({ tax, year, item, amount }) => ({
    kind: "steuer" as const,
    amount,
    steuer: { art: tax, jahr: year, posten: item },
  }));
  await allocateForApi(akteur(request, parsed.data.person), { transactionId, offen: open, parts: teile });
  return umsatzNachher(transactionId);
}

async function reverseAllocationHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankAllocationReversalSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  const a = schema.allocations;
  const [zuordnung] = await db.select({ transactionId: a.transactionId }).from(a).where(eq(a.id, id));
  // Vor dem Buchen: Fehlt der Umsatz, etwa bei einem ausgeschlossenen Konto, hieße es sonst 404, obwohl gebucht ist
  if (!zuordnung || !(await umsatzMitStand(zuordnung.transactionId))) return notFound("Zuordnung nicht gefunden.");
  await reverseAllocation(akteur(request, parsed.data.person), id, request.today);
  return umsatzNachher(zuordnung.transactionId);
}

export const BANK_ALLOCATION_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/bankumsaetze/{id}/zuordnen",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Bankumsatz zuordnen",
    description:
      "Ordnet den Umsatz oder einen Teil davon einem gebuchten Beleg oder einer festgeschriebenen Rechnung zu und bucht die Zahlung, wie im Bankabgleich. " +
      "Ohne Beleg bucht POST /bankumsaetze/{id}/ohne-beleg. Aufteilungen, Skonto und Kursdifferenzen gehen nur in Haben.",
    requestBody: "BankAllocationCreate",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach der Zuordnung" } },
    errors: {
      409: "Der offene Betrag ist ein anderer als in open; nichts gebucht",
      422: "Abgelehnt wie im Bankabgleich, z. B. Beleg nicht gebucht, Betrag zu groß oder falsches Vorzeichen; nichts gebucht",
    },
    handler: allocateHandler,
  },
  {
    method: "POST",
    path: "/bankumsaetze/{id}/ohne-beleg",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Bankumsatz ohne Beleg buchen",
    description:
      "Bucht den ganzen offenen Betrag des Umsatzes ohne Beleg, wie im Bankabgleich: Bankgebühren, Umbuchung zwischen eigenen Konten, privat oder Umsatzsteuer an das Finanzamt. " +
      "Steuern eines Jahres bucht POST /bankumsaetze/{id}/steuerzahlung. Lohn, Zinsen, Spenden und Darlehen gehen nur in Haben. Aufheben lässt es sich wie jede Zuordnung.",
    requestBody: "BankDirectBooking",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach der Buchung" } },
    errors: {
      409: "Der offene Betrag ist ein anderer als in open; nichts gebucht",
      422: "Abgelehnt wie im Bankabgleich, z. B. auf einem privaten Konto oder in einem abgeschlossenen Jahr; nichts gebucht",
    },
    handler: directBookingHandler,
  },
  {
    method: "POST",
    path: "/bankumsaetze/{id}/steuerzahlung",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Steuerzahlung oder Steuererstattung buchen",
    description:
      "Bucht den ganzen offenen Betrag des Umsatzes als eine oder mehrere Steuern mit ihrem Jahr, wie im Bankabgleich. Eine Zahlung für ein früheres Jahr verbraucht in GmbH und UG zuerst dessen Rückstellung, " +
      "eine Erstattung zuerst die Forderung aus POST /wirtschaftsjahre/steuerforderung. " +
      "Umsatzsteuer aus einer Voranmeldung bucht POST /bankumsaetze/{id}/ohne-beleg. Mehrere Teile lassen sich nur zusammen aufheben.",
    requestBody: "BankTaxPayment",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach der Buchung" } },
    errors: {
      409: "Der offene Betrag ist ein anderer als in open; nichts gebucht",
      422: "Abgelehnt wie im Bankabgleich, z. B. Steuerart passt nicht zur Rechtsform oder das Jahr liegt nach der Zahlung; nichts gebucht",
    },
    handler: taxPaymentHandler,
  },
  {
    method: "GET",
    path: "/zuordnungen/rechnungen",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Offene Rechnungen für Geldeingänge auflisten",
    description:
      "Festgeschriebene eigene Rechnungen mit offenem Betrag, die neueste zuerst, nur mit Nummer, Kunde, Tag und Betrag. " +
      "Storno, Korrektur, stornierte und abgetretene Rechnungen fehlen. Zugeordnet wird mit POST /bankumsaetze/{id}/zuordnen.",
    responses: { 200: { schema: "PayableInvoiceList", description: "Die offenen Rechnungen" } },
    handler: listPayableInvoicesHandler,
  },
  {
    method: "GET",
    path: "/zuordnungen/rechnungen/{id}",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Rechnung zu einem Geldeingang lesen",
    description:
      "Dieselben Felder wie in der Liste, auch für eine bezahlte Rechnung; open ist dann 0. " + "Die Kennung steht als invoiceId in allocations des Umsatzes.",
    responses: { 200: { schema: "PayableInvoice", description: "Die Rechnung" } },
    errors: { 404: "Keine festgeschriebene Rechnung mit dieser Kennung" },
    handler: getPayableInvoiceHandler,
  },
  {
    method: "POST",
    path: "/zuordnungen/{id}/aufheben",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Zuordnung aufheben",
    description:
      "Hebt eine Zuordnung mit einer Gegenbuchung am heutigen Tag auf; Teile einer Aufteilung und mit ihr ausgebuchte Reste immer zusammen. " +
      "Die Kennung steht in allocations des Umsatzes, die der Zahlungen eines Belegs nennt auch GET /belege/{id}/stornovorschau.",
    requestBody: "BankAllocationReversal",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach dem Aufheben" } },
    errors: { 422: "Schon aufgehoben, oder die Zahlung liegt in einem abgeschlossenen Jahr; nichts gebucht" },
    handler: reverseAllocationHandler,
  },
];
