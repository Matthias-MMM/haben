import { inCents } from "@haben/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/index.ts";
import { allocate, reverseAllocation, umsatzMitStand } from "../bank/index.ts";
import { transactionOut } from "./bankumsaetze.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, requestSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Bankumsätze über die REST-API Belegen und Rechnungen zuordnen, ohne
 * Beleg buchen und beides aufheben, mit dem eigenen Recht bank:zuordnen. Gebucht wird mit allocate und reverseAllocation
 * wie im Bankabgleich. Der offene Betrag, den ein Mensch vor sich hatte, ist Pflicht: Nach der ersten Zuordnung stimmt er
 * nicht mehr, eine Wiederholung bucht also nicht doppelt.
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
 * eine Kapitalertragsteuer, Steuern und Darlehen weitere Angaben; sie bleiben im Bankabgleich.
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

const bankAllocationReversalSchema = z.object({ person }).strict().register(requestSchemas, { id: "BankAllocationReversal" });

async function umsatzNachher(id: string): Promise<ApiResult> {
  const umsatz = await umsatzMitStand(id);
  return umsatz ? ok(transactionOut(umsatz)) : notFound(UMSATZ_FEHLT);
}

async function allocateHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankAllocationSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { documentId, invoiceId, amount, open } = parsed.data;
  const transactionId = request.params.id!;
  const umsatz = await umsatzMitStand(transactionId);
  if (!umsatz) return notFound(UMSATZ_FEHLT);
  if (umsatz.open !== open) return fail("conflict", STAND_GEAENDERT);
  const ziel = documentId ? { kind: "document" as const, documentId } : { kind: "invoice" as const, invoiceId: invoiceId! };
  // Vergleicht offen unter der Sperre noch einmal, falls zwei Anfragen gleichzeitig kommen
  await allocate(akteur(request, parsed.data.person), { ...ziel, transactionId, amount, offen: open });
  return umsatzNachher(transactionId);
}

/** Bucht immer den ganzen offenen Betrag; einen Teil davon ohne Beleg zu buchen, bleibt im Bankabgleich */
async function directBookingHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankDirectBookingSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { kind, open } = parsed.data;
  const transactionId = request.params.id!;
  const umsatz = await umsatzMitStand(transactionId);
  if (!umsatz) return notFound(UMSATZ_FEHLT);
  if (umsatz.open !== open) return fail("conflict", STAND_GEAENDERT);
  await allocate(akteur(request, parsed.data.person), { kind, transactionId, amount: open, offen: open });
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
      "Lohn, Zinsen, Spenden, Darlehen und andere Steuern gehen nur in Haben. Aufheben lässt es sich wie jede Zuordnung.",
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
