import { inCents } from "@haben/core";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db, schema } from "../../db/index.ts";
import { listInvoices, offeneKorrekturen, reverseInvoiceSettlement, settleInvoices } from "../rechnungen/index.ts";
import { payableInvoice } from "./bank-zuordnen.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: eine eigene Rechnung ohne Zahlung mit ihren Korrekturen verrechnen und
 * das wieder aufheben, mit dem Recht bank:zuordnen. Gebucht wird mit settleInvoices und reverseInvoiceSettlement wie in der
 * Oberfläche.
 *
 * Verrechnet wird nur, wenn die Korrekturen alles decken, was auf der Rechnung offen ist. Bleibt ein Rest, zahlt ihn der
 * Kunde, und POST /bankumsaetze/{id}/zuordnen verrechnet die Korrekturen dabei mit.
 *
 * Eine einzige Korrektur über die ganze unbezahlte Rechnung nimmt der Aufruf so wenig an wie die Oberfläche: Haben verlangt
 * dafür ein Storno und schreibt eine solche Korrektur gar nicht erst fest.
 */

export const invoiceOffsetCreateSchema = z
  .object({
    reducedBy: inCents(z.number().int().positive()).describe(
      `reducedBy der Rechnung, wie es dem Menschen gezeigt wurde. Weicht es vom heutigen ab, kommt 409 und nichts wird gebucht. ${CENTS}`,
    ),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "InvoiceOffsetCreate" });

const invoiceOffsetReversalSchema = z.object({ person }).strict().register(requestSchemas, { id: "InvoiceOffsetReversal" });

/** So viele Verrechnungen nennt eine Antwort höchstens; total zählt alle */
const HOECHSTENS = 500;

export const invoiceOffsetSchema = z
  .object({
    id: z.uuid().describe("Kennung der Verrechnung, für POST /zuordnungen/verrechnungen/{id}/aufheben"),
    date: isoDate.describe("Tag der Verrechnung"),
    amount: inCents(z.number().int()).describe(`Verrechneter Betrag. ${CENTS}`),
    number: z.string().nullable().describe("Nummer der Rechnung"),
    customer: z.string().describe("Name des Kunden"),
    correctionNumber: z.string().nullable().describe("Nummer der Korrektur"),
  })
  .register(responseSchemas, { id: "InvoiceOffset" });

export const invoiceOffsetListSchema = z
  .object({
    data: z.array(invoiceOffsetSchema).describe(`Höchstens ${HOECHSTENS}, die neueste zuerst`),
    total: z.number().int().describe("Anzahl aller Verrechnungen, auch der nicht genannten"),
  })
  .register(responseSchemas, { id: "InvoiceOffsetList" });

async function offsetHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(invoiceOffsetCreateSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  const [rechnung] = await listInvoices(request.today, id);
  if (rechnung?.status !== "final" || rechnung.kind !== "rechnung") return notFound("Rechnung nicht gefunden.");
  const korrekturen = await offeneKorrekturen(id);
  const gedeckt = Math.min(
    rechnung.open,
    korrekturen.reduce((bisher, { open }) => bisher - open, 0),
  );
  if (gedeckt !== parsed.data.reducedBy) {
    return fail("conflict", "Von der Rechnung lässt sich inzwischen ein anderer Betrag verrechnen. Lies sie neu; gebucht wurde nichts.");
  }
  if (gedeckt < rechnung.open) {
    return fail(
      "unprocessable",
      "Die Korrekturen decken die Rechnung nicht ganz, der Kunde schuldet noch einen Rest. Verrechnet wird dann mit seiner Zahlung.",
    );
  }
  let rest = rechnung.open;
  for (const korrektur of korrekturen) {
    const amount = Math.min(rest, -korrektur.open);
    if (amount <= 0) break;
    // Prüft beide offenen Beträge unter ihrer Sperre noch einmal, eine Wiederholung bucht also nicht doppelt
    await settleInvoices(akteur(request, parsed.data.person), {
      invoiceId: id,
      counterInvoiceId: korrektur.id,
      amount,
      date: request.today,
      note: "Durch Korrektur ausgeglichen, ohne Zahlung",
    });
    rest -= amount;
  }
  return payableInvoice(id, request.today);
}

/** Verrechnungen, die gelten: weder Gegenzeile noch durch eine aufgehoben. Der Betrag ist auf der Seite der Rechnung positiv */
async function listOffsetsHandler(request: ApiRequest): Promise<ApiResult> {
  const v = schema.invoiceSettlements;
  const gegenzeile = alias(v, "gegenzeile");
  const verrechnet = await db
    .select({ id: v.id, date: v.date, amount: v.amount, invoiceId: v.invoiceId, counterInvoiceId: v.counterInvoiceId })
    .from(v)
    .leftJoin(gegenzeile, eq(gegenzeile.reversesId, v.id))
    .where(and(isNull(v.reversesId), isNull(gegenzeile.id), gt(v.amount, 0)))
    .orderBy(desc(v.date), desc(v.createdAt));
  const rechnungen = new Map((await listInvoices(request.today)).map((zeile) => [zeile.id, zeile] as const));
  const data: z.input<typeof invoiceOffsetSchema>[] = verrechnet.slice(0, HOECHSTENS).map(({ id, date, amount, invoiceId, counterInvoiceId }) => ({
    id,
    date,
    amount,
    number: rechnungen.get(invoiceId)?.number ?? null,
    customer: rechnungen.get(invoiceId)?.customer ?? "",
    correctionNumber: rechnungen.get(counterInvoiceId)?.number ?? null,
  }));
  return ok({ data, total: verrechnet.length });
}

async function reverseOffsetHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(invoiceOffsetReversalSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  const v = schema.invoiceSettlements;
  const [zeile] = await db.select({ invoiceId: v.invoiceId }).from(v).where(eq(v.id, id));
  if (!zeile) return notFound("Verrechnung nicht gefunden.");
  await reverseInvoiceSettlement(akteur(request, parsed.data.person), id, request.today);
  return payableInvoice(zeile.invoiceId, request.today);
}

export const INVOICE_OFFSET_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/zuordnungen/rechnungen/{id}/verrechnen",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Ganz gekürzte Rechnung mit ihren Korrekturen verrechnen",
    description:
      "Gleicht eine Rechnung ohne Zahlung aus, wenn ihre offenen Korrekturen den ganzen offenen Betrag decken (open 0 und reducedBy über 0 in GET /zuordnungen/rechnungen). " +
      "Was eine Korrektur darüber hinaus nennt, bleibt als Guthaben des Kunden offen. Jede Korrektur wird einzeln gebucht; " +
      "scheitert der Aufruf bei mehreren, kann ein Teil schon verrechnet sein, GET /zuordnungen/rechnungen/{id} nennt dann den Rest.",
    requestBody: "InvoiceOffsetCreate",
    responses: { 200: { schema: "PayableInvoice", description: "Die Rechnung nach dem Verrechnen" } },
    errors: {
      404: "Keine festgeschriebene Rechnung mit dieser Kennung",
      409: "Verrechnen lässt sich ein anderer Betrag als in reducedBy; nichts gebucht",
      422: "Es bleibt ein Rest offen, oder abgelehnt wie in der Oberfläche, z. B. bei fremder Währung",
    },
    handler: offsetHandler,
  },
  {
    method: "GET",
    path: "/zuordnungen/verrechnungen",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Verrechnungen von Rechnungen mit Korrekturen auflisten",
    description: "Alle Verrechnungen, die gelten, die neueste zuerst, auch die aus der Oberfläche. Aufgehobene fehlen.",
    responses: { 200: { schema: "InvoiceOffsetList", description: "Die Verrechnungen" } },
    handler: listOffsetsHandler,
  },
  {
    method: "POST",
    path: "/zuordnungen/verrechnungen/{id}/aufheben",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Verrechnung aufheben",
    description: "Hebt eine Verrechnung mit einer Gegenbuchung am heutigen Tag auf. Rechnung und Korrektur sind danach wieder offen.",
    requestBody: "InvoiceOffsetReversal",
    responses: { 200: { schema: "PayableInvoice", description: "Die Rechnung nach dem Aufheben" } },
    errors: { 404: "Keine Verrechnung mit dieser Kennung", 422: "Schon aufgehoben; nichts gebucht" },
    handler: reverseOffsetHandler,
  },
];
