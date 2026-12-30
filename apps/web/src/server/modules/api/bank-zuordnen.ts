import { inCents } from "@haben/core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/index.ts";
import { allocate, reverseAllocation, umsatzMitStand } from "../bank/index.ts";
import { transactionOut } from "./bankumsaetze.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, requestSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Bankumsätze über die REST-API Belegen und Rechnungen zuordnen und
 * Zuordnungen aufheben, mit dem eigenen Recht bank:zuordnen. Gebucht wird mit allocate und reverseAllocation wie im
 * Bankabgleich. Der offene Betrag, den ein Mensch vor sich hatte, ist Pflicht: Nach der ersten Zuordnung stimmt er nicht
 * mehr, eine Wiederholung bucht also nicht doppelt.
 */

const cents = inCents(z.number().int());
const UMSATZ_FEHLT = "Bankumsatz nicht gefunden.";

export const bankAllocationSchema = z
  .object({
    documentId: z.uuid().optional().describe("Gebuchter Beleg, den der Umsatz bezahlt; genau eins von documentId und invoiceId"),
    invoiceId: z.uuid().optional().describe("Festgeschriebene Rechnung, die der Umsatz bezahlt"),
    amount: cents.describe(`Zuzuordnender Betrag mit dem Vorzeichen des Umsatzes. ${CENTS}`),
    open: cents.describe("open des Umsatzes, wie er dem Menschen gezeigt wurde. Weicht er vom heutigen ab, kommt 409 und nichts wird gebucht"),
  })
  .strict()
  .refine((d) => (d.documentId === undefined) !== (d.invoiceId === undefined), {
    message: "Entweder documentId oder invoiceId angeben.",
    path: ["documentId"],
  })
  .register(requestSchemas, { id: "BankAllocationCreate" });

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
  if (umsatz.open !== open) {
    return fail("conflict", "Der offene Betrag des Umsatzes hat sich geändert. Lies ihn neu; gebucht wurde nichts.");
  }
  const ziel = documentId ? { kind: "document" as const, documentId } : { kind: "invoice" as const, invoiceId: invoiceId! };
  // Vergleicht offen unter der Sperre noch einmal, falls zwei Anfragen gleichzeitig kommen
  await allocate(request.actor, { ...ziel, transactionId, amount, offen: open });
  return umsatzNachher(transactionId);
}

async function reverseAllocationHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  const a = schema.allocations;
  const [zuordnung] = await db.select({ transactionId: a.transactionId }).from(a).where(eq(a.id, id));
  // Vor dem Buchen: Fehlt der Umsatz, etwa bei einem ausgeschlossenen Konto, hieße es sonst 404, obwohl gebucht ist
  if (!zuordnung || !(await umsatzMitStand(zuordnung.transactionId))) return notFound("Zuordnung nicht gefunden.");
  await reverseAllocation(request.actor, id, request.today);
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
      "Buchungen ohne Beleg, Aufteilungen, Skonto und Kursdifferenzen gehen nur in Haben.",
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
    path: "/zuordnungen/{id}/aufheben",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Zuordnung aufheben",
    description:
      "Hebt eine Zuordnung mit einer Gegenbuchung am heutigen Tag auf; Teile einer Aufteilung und mit ihr ausgebuchte Reste immer zusammen. " +
      "Die Kennung steht in allocations des Umsatzes, die der Zahlungen eines Belegs nennt auch GET /belege/{id}/stornovorschau.",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach dem Aufheben" } },
    errors: { 422: "Schon aufgehoben, oder die Zahlung liegt in einem abgeschlossenen Jahr; nichts gebucht" },
    handler: reverseAllocationHandler,
  },
];
