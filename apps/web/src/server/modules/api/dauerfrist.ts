import { dauerfristActive, dauerfristFrequency, inCents, kalenderjahr, sondervorauszahlungFor } from "@haben/core";
import { z } from "zod";
import { loadCompany } from "../stammdaten/index.ts";
import { loadDauerfrist, loadFrequencies, saveDauerfrist } from "../umsatzsteuer/index.ts";
import { fail, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Dauerfristverlängerung nennen und eintragen, die der Betrieb in Mein
 * ELSTER beantragt hat, mit dem Recht umsatzsteuer:vermerken. Gesendet wird nichts. Eingetragen wird mit saveDauerfrist wie
 * in der Oberfläche.
 *
 * Strenger als dort: Bei monatlicher Abgabe gehört die Sondervorauszahlung dazu (§ 47 UStDV). Fehlte sie, zöge die letzte
 * Voranmeldung des Jahres nichts ab, und niemand bemerkte es.
 */

/** Abgabe im Jahr, wie sie die Schnittstelle nennt */
const ABGABE = { monatlich: "monthly", vierteljaehrlich: "quarterly", keine: "none" } as const;

const felder = {
  year: z.number().int(),
  period: z.enum(["monthly", "quarterly", "none"]).describe("Abgabe der Voranmeldungen im Jahr; none: keine Voranmeldung"),
  active: z.boolean().describe("Ob die Verlängerung im Jahr gilt; sie gilt weiter, bis jemand sie beendet"),
  prepayment: inCents(z.number().int()).describe(`Für das Jahr eingetragene Sondervorauszahlung, 0 ohne. ${CENTS}`),
};

export const vatExtensionsSchema = z
  .object({ data: z.array(z.object(felder)).describe("Das vorige, das laufende und das nächste Jahr") })
  .register(responseSchemas, { id: "VatExtensions" });

export const vatExtensionSchema = z
  .object({ ...felder, hint: z.string().nullable().describe("Folge für die EÜR, wenn sich eine Fälligkeit verschiebt; sonst null") })
  .register(responseSchemas, { id: "VatExtension" });

export const vatExtensionNoteSchema = z
  .object({
    year: z.number().int().min(2000).max(2100),
    active: z.boolean().describe("true: beantragt; false: zurückgenommen oder vom Finanzamt widerrufen"),
    prepayment: inCents(z.number().int().min(0).max(1_000_000_000_00).multipleOf(100, "Sondervorauszahlung in vollen Euro"))
      .nullable()
      .describe(`Angemeldete Sondervorauszahlung in vollen Euro: Pflicht bei monatlicher Abgabe, notfalls 0; sonst null. ${CENTS}`),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "VatExtensionNote" });

async function stand(jahre: number[]) {
  const [eintraege, abgabe, firma] = await Promise.all([loadDauerfrist(), loadFrequencies(), loadCompany()]);
  return jahre.map((year) => ({
    year,
    period: ABGABE[dauerfristFrequency(abgabe, year, firma.foundedOn)],
    active: dauerfristActive(eintraege, year),
    prepayment: sondervorauszahlungFor(eintraege, year),
  }));
}

async function listHandler(request: ApiRequest): Promise<ApiResult> {
  const jahr = kalenderjahr(request.today);
  return ok({ data: await stand([jahr - 1, jahr, jahr + 1]) } satisfies z.output<typeof vatExtensionsSchema>);
}

/** Was gegen die Verlängerung spricht, als Satz; null, wenn sie zur Abgabe des Jahres passt */
function problem(year: number, period: (typeof ABGABE)[keyof typeof ABGABE], prepayment: number | null): string | null {
  if (period === "none") return `Für ${year} ist keine Voranmeldung eingestellt; eine Dauerfristverlängerung braucht es dann nicht.`;
  if (period === "monthly" && prepayment === null) return "Bei monatlicher Abgabe gehört die Sondervorauszahlung dazu, notfalls 0 €.";
  if (period === "quarterly" && prepayment !== null) return "Bei vierteljährlicher Abgabe gibt es keine Sondervorauszahlung.";
  return null;
}

async function saveHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(vatExtensionNoteSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, active, prepayment } = parsed.data;
  const [vorher] = await stand([year]);
  const satz = active ? problem(year, vorher!.period, prepayment) : null;
  if (satz) return fail("unprocessable", satz);
  const { euerHinweis } = await saveDauerfrist(akteur(request, parsed.data.person), { year, active, sondervorauszahlung: prepayment });
  const [nachher] = await stand([year]);
  return ok({ ...nachher!, hint: euerHinweis } satisfies z.output<typeof vatExtensionSchema>);
}

export const VAT_EXTENSION_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/voranmeldungen/dauerfrist",
    scope: "umsatzsteuer:vermerken",
    tag: "Übersicht",
    summary: "Dauerfristverlängerung je Jahr",
    description: "Ob Voranmeldungen einen Monat später fällig sind (§ 46 UStDV), für das vorige, das laufende und das nächste Jahr. Liest nur.",
    responses: { 200: { schema: "VatExtensions", description: "Stand je Jahr" } },
    handler: listHandler,
  },
  {
    method: "POST",
    path: "/voranmeldungen/dauerfrist",
    scope: "umsatzsteuer:vermerken",
    tag: "Übersicht",
    summary: "Dauerfristverlängerung eintragen oder beenden",
    description:
      "Hält fest, dass eine Dauerfristverlängerung in Mein ELSTER beantragt ist oder nicht mehr gilt, wie der Eintrag von Hand in Haben. " +
      "Gesendet wird nichts. Eine Wiederholung mit denselben Angaben ändert nichts.",
    requestBody: "VatExtensionNote",
    responses: { 200: { schema: "VatExtension", description: "Stand des Jahres nach dem Eintrag" } },
    errors: {
      422: "Sondervorauszahlung fehlt oder passt nicht zur Abgabe, keine Voranmeldung eingestellt, oder Haben lehnt das Ende ab; nichts geändert",
    },
    handler: saveHandler,
  },
];
