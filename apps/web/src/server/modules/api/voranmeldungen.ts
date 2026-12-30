import { dueDate, inCents, periodLabel, type VatPeriod } from "@haben/core";
import { z } from "zod";
import { sniff } from "../../storage.ts";
import { loadDocumentFile, pdfEnthaeltText } from "../belege/index.ts";
import { type Company, loadCompany } from "../stammdaten/index.ts";
import { computedValues, dauerfristFor, offeneZeitraeume, returnsForPeriod, saveDraft, vermerkeAbgabe } from "../umsatzsteuer/index.ts";
import { fail, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: offene Voranmeldungen mit ihren Werten nennen und die Abgabe in Mein
 * ELSTER vermerken, mit dem eigenen Recht umsatzsteuer:vermerken. Gesendet wird nichts. Vermerkt wird mit vermerkeAbgabe wie
 * in der Oberfläche, das Übermittlungsprotokoll ist die Datei eines Belegs.
 *
 * Ein Vermerk schreibt die Voranmeldung fest. Deshalb muss das Transferticket im Text der Datei stehen: Eine versehentlich
 * gewählte Rechnung ist auch eine PDF, und zurücknehmen ließe sich das nicht.
 */

/** Felder in der Reihenfolge des Formulars, ohne das Ergebnis in Kz 83 */
const FELDER = ["81", "86", "87", "41", "43", "48", "89", "93", "46", "47", "84", "85", "60", "21", "45", "50", "66", "61", "62", "67", "64", "39"] as const;

/** Kürzere Angaben stehen zufällig in fast jeder PDF; ein Transferticket ist länger */
const KUERZESTES_TICKET = 10;

const cents = inCents(z.number().int());
const monat = z
  .number()
  .int()
  .refine((m) => (m >= 1 && m <= 12) || (m >= 41 && m <= 44), "Monat 1 bis 12 oder Quartal 41 bis 44.")
  .describe("Monat 1 bis 12, bei Quartalen 41 bis 44 wie bei ELSTER");

export const vatReturnsDueSchema = z
  .object({
    data: z
      .array(
        z.object({
          year: z.number().int(),
          month: z.number().int().describe("Monat 1 bis 12, bei Quartalen 41 bis 44 wie bei ELSTER"),
          label: z.string().describe("Zeitraum in Worten, z. B. „4. Quartal 2026“"),
          dueDate: isoDate.describe("Letzter Tag der Abgabe, mit Dauerfristverlängerung einen Monat später"),
          payable: cents.describe(`Ergebnis in Kz 83, negativ bei einer Erstattung. ${CENTS}`),
          fields: z
            .array(z.object({ number: z.string().describe("Nummer des Felds, z. B. 81"), amount: cents.describe(CENTS) }))
            .describe("Werte des Formulars ohne Kz 83, nur Felder ungleich 0"),
        }),
      )
      .describe("Abgelaufene Zeiträume ohne Abgabe, der älteste zuerst"),
  })
  .register(responseSchemas, { id: "VatReturnsDue" });

export const vatReturnNoteSchema = z
  .object({
    year: z.number().int().min(2000).max(2100),
    month: monat,
    filedOn: isoDate.describe("Tag der Abgabe laut Übermittlungsprotokoll"),
    transferTicket: z.string().trim().min(1, "Das Transferticket fehlt.").max(64).describe("Transferticket aus dem Übermittlungsprotokoll"),
    payable: cents.describe(`Kz 83 laut Protokoll, negativ bei einer Erstattung; muss der Voranmeldung entsprechen. ${CENTS}`),
    documentId: z.uuid().describe("Beleg, dessen Datei das Übermittlungsprotokoll ist; der Beleg bleibt unverändert"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "VatReturnNote" });

export const vatReturnNotedSchema = z
  .object({
    notedNow: z.boolean().describe("true: mit diesem Aufruf vermerkt; false: war mit diesem Transferticket schon vermerkt, nichts geändert"),
  })
  .register(responseSchemas, { id: "VatReturnNoted" });

/** Entwurf mit Werten von Hand: Sie gelten statt der berechneten, und ein Vermerk darf sie nicht neu rechnen */
async function entwurfVonHand(zeitraum: VatPeriod) {
  return (await returnsForPeriod(zeitraum)).find((r) => r.status === "draft" && r.source === "manuell");
}

async function faellig(zeitraum: VatPeriod, bundesland: Company["bundesland"]) {
  const werte = (await entwurfVonHand(zeitraum)) ?? (await computedValues(zeitraum));
  const fields = FELDER.flatMap((nummer) => {
    const amount = werte[`kz${nummer}` as const];
    return amount ? [{ number: nummer, amount }] : [];
  });
  return {
    year: zeitraum.year,
    month: zeitraum.month,
    label: periodLabel(zeitraum),
    dueDate: dueDate(zeitraum, bundesland, await dauerfristFor(zeitraum.year)),
    payable: werte.kz83,
    fields,
  };
}

async function dueHandler(request: ApiRequest): Promise<ApiResult> {
  const { bundesland } = await loadCompany();
  const data = await Promise.all((await offeneZeitraeume(request.today)).map((zeitraum) => faellig(zeitraum, bundesland)));
  return ok({ data } satisfies z.output<typeof vatReturnsDueSchema>);
}

/** Ob die Datei eine PDF mit diesem Transferticket ist */
async function istProtokoll(bytes: Uint8Array, ticket: string): Promise<boolean> {
  return ticket.length >= KUERZESTES_TICKET && sniff(bytes)?.kind === "pdf" && (await pdfEnthaeltText(bytes, ticket));
}

async function noteHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(vatReturnNoteSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, month, filedOn, transferTicket, payable, documentId } = parsed.data;
  const zeitraum: VatPeriod = { year, month };

  const abgegeben = (await returnsForPeriod(zeitraum)).filter((r) => r.status === "sent");
  if (abgegeben.some((r) => r.transferTicket === transferTicket)) return ok({ notedNow: false });
  if (abgegeben.length > 0) return fail("conflict", "Diese Voranmeldung ist schon abgegeben, mit einem anderen Transferticket.");
  if (!(await offeneZeitraeume(request.today)).some((z) => z.year === year && z.month === month)) {
    return fail("unprocessable", "Für diesen Zeitraum ist keine Voranmeldung offen.");
  }
  const datei = await loadDocumentFile(documentId);
  if (!datei) return fail("conflict", "Den Beleg mit dem Übermittlungsprotokoll gibt es nicht.");
  if (!(await istProtokoll(datei.bytes, transferTicket))) {
    return fail("unprocessable", "Das Transferticket steht nicht im Text der gewählten Datei. Vermerkt wurde nichts.");
  }

  const wer = akteur(request, parsed.data.person);
  const entwurf = (await entwurfVonHand(zeitraum)) ?? (await saveDraft(wer, zeitraum, { mode: "berechnet" }));
  const file = { bytes: datei.bytes, filename: datei.filename };
  await vermerkeAbgabe(wer, entwurf.id, { filedOn, transferTicket, kz83: payable, file }, request.today);
  return ok({ notedNow: true });
}

export const VAT_RETURN_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/voranmeldungen",
    scope: "umsatzsteuer:vermerken",
    tag: "Übersicht",
    summary: "Offene Umsatzsteuer-Voranmeldungen",
    description:
      "Abgelaufene Zeiträume, für die noch keine Voranmeldung abgegeben ist, mit den Werten für Mein ELSTER. " +
      "Gerechnet wird aus den Buchungen; hat jemand den Entwurf in Haben von Hand geändert, gelten dessen Werte. Liest nur.",
    responses: { 200: { schema: "VatReturnsDue", description: "Alle offenen Voranmeldungen" } },
    handler: dueHandler,
  },
  {
    method: "POST",
    path: "/voranmeldungen/abgabe",
    scope: "umsatzsteuer:vermerken",
    tag: "Übersicht",
    summary: "Abgabe einer Voranmeldung vermerken",
    description:
      "Hält fest, dass eine Voranmeldung in Mein ELSTER abgegeben ist, wie „Abgabe vermerken“ in Haben. Gesendet wird nichts. " +
      "Die Voranmeldung ist danach festgeschrieben. Eine Wiederholung mit demselben Transferticket ändert nichts und kommt mit notedNow: false zurück.",
    requestBody: "VatReturnNote",
    responses: { 200: { schema: "VatReturnNoted", description: "Vermerkt (oder schon vermerkt)" } },
    errors: {
      409: "Mit einem anderen Transferticket schon abgegeben, oder den Beleg gibt es nicht; nichts vermerkt",
      422: "Zeitraum nicht offen, Transferticket nicht im Text der Datei, oder Tag, Ticket oder Betrag lehnt auch Haben ab; nichts vermerkt",
    },
    handler: noteHandler,
  },
];
