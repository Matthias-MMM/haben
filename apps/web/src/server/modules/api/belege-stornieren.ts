import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../../db/index.ts";
import { documentBankAllocations } from "../bank/index.ts";
import {
  cancelDocument,
  cancellationIssues,
  documentCancellation,
  loadPositionen,
  plannedCancellationDate,
  reenterDocument,
  selfBillingNumber,
} from "../belege/index.ts";
import { documentSchema } from "./belege-schemas.ts";
import { documentBody } from "./documents.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import type { ApiRoute } from "./routes.ts";
import { isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: gebuchte Belege über die REST-API stornieren, mit dem eigenen Recht
 * belege:stornieren. Storniert wird mit cancelDocument wie in der Oberfläche. Wer storniert, nennt den Grund und genau
 * die Zuordnungen, die ein Mensch in der Vorschau gesehen hat; kam seither eine Zahlung dazu, ändert Haben nichts.
 * Ein stornierter Beleg lässt sich mit demselben Recht neu erfassen, mit reenterDocument wie in der Oberfläche.
 */

const NICHT_GEFUNDEN = "Beleg nicht gefunden.";

export const documentCancelSchema = z
  .object({
    reason: z.string().trim().min(1, "Grund fehlt").max(500).describe("Grund des Stornos, steht danach unveränderlich am Beleg"),
    allocationIds: z
      .array(z.uuid())
      .max(1000)
      .describe("Alle Zuordnungen aus der Stornovorschau, die mit aufgehoben werden; [] ohne. Weichen sie vom heutigen Stand ab, kommt 409"),
  })
  .strict()
  .register(requestSchemas, { id: "DocumentCancel" });

export const documentCancelledSchema = documentSchema
  .extend({
    cancelledNow: z.boolean().describe("true: mit diesem Aufruf storniert; false: war schon storniert, nichts geändert"),
  })
  .register(responseSchemas, { id: "DocumentCancelled" });

export const documentReenteredSchema = documentSchema
  .extend({
    enteredNow: z.boolean().describe("true: mit diesem Aufruf neu erfasst; false: war schon neu erfasst, nichts geändert"),
  })
  .register(responseSchemas, { id: "DocumentReentered" });

export const documentCancellationPreviewSchema = z
  .object({
    problem: z.string().nullable().describe("Warum sich der Beleg hier nicht stornieren lässt; dann ist date null und allocations leer"),
    date: isoDate.nullable().describe("Buchungstag, den ein Storno heute bekäme"),
    allocations: z
      .array(
        z.object({
          id: z.uuid().describe("Kennung der Zuordnung, für allocationIds und POST /zuordnungen/{id}/aufheben"),
          date: isoDate.describe("Tag, an dem die Zuordnung wirkt"),
          splitId: z.uuid().nullable().describe("Gleich bei allen Teilen einer Aufteilung; sie werden nur zusammen aufgehoben"),
        }),
      )
      .describe("Zahlungen, die am Beleg hängen und mit dem Storno wieder offen sind"),
  })
  .register(responseSchemas, { id: "DocumentCancellationPreview" });

type Vorschau = z.output<typeof documentCancellationPreviewSchema>;

/** Ob der Beleg schon storniert ist und was gegen ein Storno über die API spricht; null ohne Beleg */
async function stornoStand(id: string) {
  const d = schema.documents;
  const [beleg] = await db.select({ lockedAt: d.lockedAt, lexofficeVoucherId: d.lexofficeVoucherId, payment: d.payment }).from(d).where(eq(d.id, id));
  if (!beleg) return null;
  const { payment } = beleg;
  if ((await documentCancellation(id)).cancellation) return { payment, storniert: true, problem: "Der Beleg ist bereits storniert." };
  if (await selfBillingNumber(id)) {
    return { payment, storniert: false, problem: "Eine selbst ausgestellte Gutschrift lässt sich nur in Haben stornieren." };
  }
  return { payment, storniert: false, problem: cancellationIssues(beleg, await loadPositionen(id, db))[0] ?? null };
}

/** Geltende Bankzuordnungen; bar oder privat bezahlte Belege haben keine */
async function zuordnungen(id: string, payment: string): Promise<Vorschau["allocations"]> {
  if (payment !== "bank") return [];
  return (await documentBankAllocations(id, db)).map((a) => ({ id: a.id, date: a.date, splitId: a.splitId }));
}

async function previewCancellationHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  const stand = await stornoStand(id);
  if (!stand) return notFound(NICHT_GEFUNDEN);
  if (stand.problem) return ok({ problem: stand.problem, date: null, allocations: [] } satisfies Vorschau);
  return ok({
    problem: null,
    date: await plannedCancellationDate(id, request.today),
    allocations: await zuordnungen(id, stand.payment),
  } satisfies Vorschau);
}

const sortiert = (ids: readonly string[]) => [...ids].sort().join();

async function cancelDocumentHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(documentCancelSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  const stand = await stornoStand(id);
  if (!stand) return notFound(NICHT_GEFUNDEN);
  if (!stand.storniert) {
    if (stand.problem) return fail("unprocessable", stand.problem);
    const heute = (await zuordnungen(id, stand.payment)).map((a) => a.id);
    if (sortiert(heute) !== sortiert(parsed.data.allocationIds)) {
      return fail("conflict", "Die Zahlungen am Beleg haben sich geändert. Lies die Stornovorschau neu; storniert wurde nichts.");
    }
    // Prüft den Umfang unter der Sperre noch einmal
    await cancelDocument(request.actor, id, parsed.data, request.today);
  }
  const body = await documentBody(id, request);
  return body ? ok({ ...body, cancelledNow: !stand.storniert }) : notFound(NICHT_GEFUNDEN);
}

async function reenterDocumentHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  const stand = await stornoStand(id);
  if (!stand) return notFound(NICHT_GEFUNDEN);
  if (!stand.storniert) return fail("unprocessable", "Neu erfassen geht nur bei einem stornierten Beleg.");
  if (await selfBillingNumber(id)) {
    return fail("unprocessable", "Eine stornierte Gutschrift behält ihre Nummer. Eine neue schreibst du in Haben.");
  }
  const { reentryId } = await documentCancellation(id);
  const body = await documentBody(reentryId ?? (await reenterDocument(request.actor, id)), request);
  return body ? ok({ ...body, enteredNow: reentryId === null }) : notFound(NICHT_GEFUNDEN);
}

export const DOCUMENT_CANCELLATION_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/belege/{id}/stornovorschau",
    scope: "belege:stornieren",
    alternativeScopes: ["bank:zuordnen"],
    tag: "Belege",
    summary: "Vorschau auf den Storno eines Belegs",
    description: "Ob sich der Beleg stornieren lässt, mit welchem Buchungstag und welche Zahlungen dabei wieder offen werden. Liest nur.",
    responses: { 200: { schema: "DocumentCancellationPreview", description: "Die Vorschau oder der Grund in problem" } },
    handler: previewCancellationHandler,
  },
  {
    method: "POST",
    path: "/belege/{id}/stornieren",
    scope: "belege:stornieren",
    tag: "Belege",
    summary: "Beleg stornieren",
    description:
      "Storniert einen gebuchten Beleg wie „Stornieren“ in Haben: Gegenbuchung, die alte Buchung bleibt stehen, die genannten Zahlungen sind wieder offen. " +
      "Belege zu Anlagegütern und selbst ausgestellte Gutschriften gehen nur in Haben. Eine Wiederholung ändert nichts und kommt mit cancelledNow: false zurück.",
    requestBody: "DocumentCancel",
    responses: { 200: { schema: "DocumentCancelled", description: "Storniert (oder schon storniert)" } },
    errors: {
      409: "Die Zahlungen am Beleg sind andere als in allocationIds; nichts geändert",
      422: "Nicht gebucht, Anlagegut, verrechnet, abgeschlossenes Jahr oder ein anderer Grund, aus dem auch Haben ablehnt; nichts geändert",
    },
    handler: cancelDocumentHandler,
  },
  {
    method: "POST",
    path: "/belege/{id}/neu-erfassen",
    scope: "belege:stornieren",
    tag: "Belege",
    summary: "Stornierten Beleg neu erfassen",
    description:
      "Legt zu einem stornierten Beleg einen ungebuchten mit derselben Datei und denselben Angaben an, wie „Neu erfassen“ in Haben. " +
      "Je storniertem Beleg gibt es einen. Eine Wiederholung liefert ihn mit enteredNow: false und ändert nichts.",
    responses: { 200: { schema: "DocumentReentered", description: "Der neue Beleg (oder der schon vorhandene)" } },
    errors: { 422: "Der Beleg ist nicht storniert oder eine selbst ausgestellte Gutschrift; nichts geändert" },
    handler: reenterDocumentHandler,
  },
];
