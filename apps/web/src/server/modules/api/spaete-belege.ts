import { z } from "zod";
import { today } from "../../today.ts";
import { belegBuchungsvorschau, belegMitVersionBuchen, ueblicherTagGesperrt } from "../belege/index.ts";
import { documentBookingPreviewSchema } from "./belege-bearbeiten-schemas.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Rechnungen, die erst nach dem Abschluss ihres Jahres oder nach dem
 * Beginn der Bücher eintreffen. Geprüft und gebucht wird wie jeder andere Beleg (belege/beleg-freigabe.ts), nur am Tag des
 * Eingangs statt am Belegdatum (belege/verspaetet.ts).
 */

const NICHT_GEFUNDEN = "Beleg nicht gefunden.";
/** So heißt die Seite in der Lane (late_bills.py, TITLE) */
const SEITE = "Verspätete Rechnungen";

export const lateBillSchema = z
  .object({
    version: z.string().min(1).max(40).describe("version aus GET /belege/{id}, wie der Mensch den Beleg gesehen hat"),
    arrivedOn: isoDate.describe("Tag, an dem die Rechnung einging; an ihm wird gebucht"),
    duplicateConfirmed: z.boolean().optional().describe("Wie bei POST /belege/{id}/buchen: nur mit true trotz möglicher Dublette"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "LateBill" });

export const lateBillStateSchema = z
  .object({
    version: z.string().describe("Version des Belegs, zu der diese Antwort gehört"),
    locked: z.string().nullable().describe("Warum sich am üblichen Tag nichts mehr buchen lässt; null: Der Beleg geht den üblichen Weg"),
    problem: z.string().nullable().describe("Was einer Buchung am Tag des Eingangs entgegensteht, sonst null"),
    entries: documentBookingPreviewSchema.shape.entries.describe("Die Buchung, wenn die Rechnung heute einginge; leer ohne locked oder mit problem"),
    duplicates: z.array(z.object({ id: z.uuid() })).describe("Mögliche Dubletten wie in der Buchungsvorschau"),
  })
  .register(responseSchemas, { id: "LateBillState" });

export const lateBillBookedSchema = z
  .object({ bookedNow: z.boolean().describe("true: mit diesem Aufruf gebucht; false: war es schon, nichts geändert") })
  .register(responseSchemas, { id: "LateBillBooked" });

async function lateBillStateHandler(request: ApiRequest): Promise<ApiResult> {
  const id = request.params.id!;
  const locked = await ueblicherTagGesperrt(id);
  const vorschau = await belegBuchungsvorschau(id, locked === null ? undefined : today());
  if (!vorschau) return notFound(NICHT_GEFUNDEN);
  const { version } = vorschau;
  if (locked === null) return ok({ version, locked, problem: null, entries: [], duplicates: [] } satisfies z.output<typeof lateBillStateSchema>);
  const problem = "problem" in vorschau ? vorschau.problem : null;
  const buchungen = "problem" in vorschau ? [] : vorschau.buchungen;
  return ok({
    version,
    locked,
    problem,
    entries: buchungen.map((b) => ({ date: b.datum, type: b.art === "beleg" ? "document" : "payment", lines: b.zeilen })),
    duplicates: vorschau.gleicheNummer.map((gleiche) => ({ id: gleiche.id })),
  } satisfies z.output<typeof lateBillStateSchema>);
}

async function bookLateBillHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(lateBillSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { version, arrivedOn, duplicateConfirmed, person: wer } = parsed.data;
  const result = await belegMitVersionBuchen(akteur(request, wer), request.params.id!, version, {
    eingang: arrivedOn,
    dubletteBestaetigt: duplicateConfirmed === true,
  });
  if (!result.ok) return fail(result.code, result.message, result.issues ? { issues: result.issues } : {});
  return ok({ bookedNow: result.gebucht } satisfies z.output<typeof lateBillBookedSchema>);
}

/** Satz für die Buchungsvorschau, wenn sich ein Beleg an seinem Tag nicht mehr buchen lässt; sonst null */
export async function wegFuerSpaete(id: string): Promise<string | null> {
  if ((await ueblicherTagGesperrt(id)) === null) return null;
  return `Kam die Rechnung erst später an, lässt sie sich unter „${SEITE}“ am Tag ihres Eingangs buchen.`;
}

export const LATE_BILL_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/belege/{id}/eingang",
    scope: "belege:buchen",
    tag: "Belege",
    summary: "Prüfen, ob sich ein Beleg nur noch am Tag seines Eingangs buchen lässt",
    description:
      "locked nennt, warum am üblichen Tag nichts mehr geht: Das Jahr ist abgeschlossen, oder die Bücher beginnen erst danach. " +
      "entries zeigt die Buchung, wenn die Rechnung heute einginge. Liest nur.",
    responses: { 200: { schema: "LateBillState", description: "Sperre des üblichen Tags, Hindernis und Buchungszeilen" } },
    handler: lateBillStateHandler,
  },
  {
    method: "POST",
    path: "/belege/{id}/eingang",
    scope: "belege:buchen",
    tag: "Belege",
    summary: "Verspätete Rechnung am Tag ihres Eingangs buchen",
    description:
      "Nur wenn sich am üblichen Tag nichts mehr buchen lässt. Aufwand, Vorsteuer und Verbindlichkeit stehen am Tag des Eingangs, das Belegdatum bleibt. " +
      "Nicht für bar oder privat bezahlte Rechnungen, Anlagen, § 13b, Einfuhrumsatzsteuer, fremde Währung und Gutschriften. Eine Wiederholung ändert nichts.",
    requestBody: "LateBill",
    responses: { 200: { schema: "LateBillBooked", description: "Gebucht (oder war es schon)" } },
    errors: {
      409: "Der Beleg hat sich seit dem Lesen geändert, ist mit einem anderen Stand gebucht oder eine mögliche Dublette; nichts gebucht",
      422: "Der Beleg geht den üblichen Weg, ist noch nicht bereit, oder der Tag des Eingangs ist nicht möglich; nichts gebucht",
    },
    handler: bookLateBillHandler,
  },
];
