import { formatEuro, inCents, steuerKontierung, wirtschaftsjahrZu, type Steuerangabe } from "@haben/core";
import { and, between, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema, type Tx } from "../../db/index.ts";
import { offeneRueckstellung, STEUERFORDERUNG, steuerrestText, uebernommenBis } from "../bank/index.ts";
import { createManualEntry } from "../buchhaltung/index.ts";
import { loadCompany, wirtschaftsjahrDerFirma, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { fail, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: auflösen, was nach dem Steuerbescheid von der Rückstellung oder der
 * Forderung eines abgeschlossenen Jahres übrig bleibt, mit dem Recht jahr:abschliessen.
 *
 * Zahlt der Betrieb mehr als berechnet, bucht Haben den Unterschied schon mit der Zahlung. Setzt das Finanzamt weniger
 * fest oder erstattet es weniger, bleibt ein Rest in der Bilanz stehen, den keine Zahlung mehr verbraucht.
 *
 * Aufgelöst wird nur, wenn genau die festgesetzte Steuer gezahlt ist. Vorher wäre der Rest nur eine Zahlung, die noch
 * fehlt. Die Konten kommen aus steuerKontierung, also dieselben, die eine Zahlung oder Erstattung für das Jahr nähme.
 *
 * Beginnen die Bücher mit einer Eröffnung, gilt dasselbe für die Steuern, die darin übernommen sind, unter dem letzten
 * Jahr davor und für alle früheren zusammen. Was damals schon gezahlt war, steht in keiner Buchung hier; der Aufrufer nennt
 * es laut Bescheid (paidBefore).
 */

type Firma = Awaited<ReturnType<typeof loadCompany>>;
type Art = Steuerangabe["art"];

const GEAENDERT = "Von dieser Steuer ist inzwischen ein anderer Betrag offen. Gebucht wurde jetzt nichts, bitte neu lesen.";
const cents = inCents(z.number().int());
const steuer = z.enum(["corporate", "trade"]).describe("corporate: Körperschaftsteuer mit Solidaritätszuschlag; trade: Gewerbesteuer");
type Steuer = z.output<typeof steuer>;

const ARTEN: Record<Steuer, readonly Art[]> = { corporate: ["kst", "soli"], trade: ["gewst"] };
/** Von der Bank einbehalten und auf die Körperschaftsteuer angerechnet, also gezahlt */
const EINBEHALTEN: Record<Steuer, readonly Art[]> = { corporate: ["kapest", "kapestSoli"], trade: [] };
const NAMEN: Record<Steuer, string> = { corporate: "Körperschaftsteuer mit Solidaritätszuschlag", trade: "Gewerbesteuer" };

const restFelder = {
  year: z.number().int().describe("Abgeschlossenes Wirtschaftsjahr, für das die Steuer gilt"),
  tax: steuer,
  rest: cents.describe(`Was offen ist: positiv von einer Rückstellung, negativ von einer Forderung auf Erstattung. ${CENTS}`),
};

export const taxRestSchema = z
  .object({
    ...restFelder,
    takenOver: z.boolean().describe("true: aus der Eröffnung, für year und alle Jahre davor zusammen; zum Auflösen gehört dann paidBefore"),
  })
  .register(responseSchemas, { id: "FiscalYearTaxRest" });

export const taxRestSettledSchema = z
  .object({ settled: cents.describe(`Aufgelöster Betrag. ${CENTS}`), date: isoDate.describe("Tag der Buchung") })
  .register(responseSchemas, { id: "FiscalYearTaxRestSettled" });

export const taxRestSettleSchema = z
  .object({
    ...restFelder,
    assessed: inCents(z.number().int().min(0)).describe(`Laut Bescheid festgesetzte Steuer, bei corporate samt Solidaritätszuschlag, ohne Zinsen. ${CENTS}`),
    assessedOn: isoDate.describe("Tag des Bescheids"),
    paidBefore: inCents(z.number().int().min(0))
      .optional()
      .describe(`Nur bei takenOver, dort Pflicht: was davon vor Beginn der Bücher schon gezahlt oder einbehalten war, sonst 0. ${CENTS}`),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "FiscalYearTaxRestSettle" });

export async function abgeschlossene(): Promise<Set<number>> {
  const zeilen = await db.select({ year: schema.yearClosings.year }).from(schema.yearClosings);
  return new Set(zeilen.map((zeile) => zeile.year));
}

/** Konten einer Steuer des Jahres; null, wo es keine Rückstellung gibt, also außerhalb von GmbH und UG */
function steuerkonten(company: Firma, year: number, tax: Steuer) {
  const einstellung = wirtschaftsjahrEinstellung(company);
  const { bis } = wirtschaftsjahrDerFirma(company, year);
  const danach = wirtschaftsjahrDerFirma(company, year + 1).von;
  const kontierung = (art: Art, betrag: number, datum: string) => {
    const eine = steuerKontierung({ art, jahr: year, posten: "steuer" }, betrag, datum, company.kontenrahmen, company.rechtsform, false, einstellung);
    return eine.ok ? eine : null;
  };
  const haupt = tax === "corporate" ? "kst" : "gewst";
  const nachzahlung = kontierung(haupt, -1, danach);
  const erstattung = kontierung(haupt, 1, danach);
  if (!nachzahlung?.rueckstellung || !erstattung) return null;
  const alle = (arten: readonly Art[], datum: string) => arten.flatMap((art) => [-1, 1].flatMap((betrag) => kontierung(art, betrag, datum)?.konto ?? []));
  const rueckstellung = nachzahlung.rueckstellung;
  const forderung = STEUERFORDERUNG[company.kontenrahmen][haupt];
  return {
    aufwand: nachzahlung.konto,
    ertrag: erstattung.konto,
    rueckstellung,
    forderung,
    laufend: alle([...ARTEN[tax], ...EINBEHALTEN[tax]], bis),
    spaeter: [...alle(ARTEN[tax], danach), rueckstellung, forderung],
  };
}
type Konten = NonNullable<ReturnType<typeof steuerkonten>>;

/** Rückstellung abzüglich Forderung, die Zahlungen und frühere Auflösungen für das Jahr übrig gelassen haben */
async function offenerRest(tx: Tx, company: Firma, year: number, konten: Konten, today: string): Promise<number> {
  const zurueckgestellt = await offeneRueckstellung(tx, konten.rueckstellung, year, today, company.kontenrahmen);
  return zurueckgestellt - (await offeneRueckstellung(tx, konten.forderung, year, today, company.kontenrahmen, true));
}

/**
 * Was für die Steuer des Jahres gezahlt ist, abzüglich Erstattungen: alle Zuordnungen zu diesem Steuerjahr und dazu, was
 * im Jahr selbst anders gebucht ist. Rückstellung und Forderung vom Bilanzstichtag heben sich mit ihrem Gegenkonto auf,
 * ebenso ein Rest eines früheren Jahres, der an diesem Tag aufgelöst wurde.
 * Mit `vorBeginn` sind es die Zuordnungen für das Jahr und alle davor; andere Buchungen gibt es aus dieser Zeit nicht.
 */
async function gezahlteSteuer(tx: Tx, company: Firma, year: number, konten: Konten, vorBeginn: boolean): Promise<number> {
  const { von, bis } = wirtschaftsjahrDerFirma(company, year);
  const e = schema.journalEntries;
  const l = schema.journalLines;
  const a = schema.allocations;
  const [summe] = await tx
    .select({ betrag: sql<number>`coalesce(sum(${l.debit} - ${l.credit}), 0)`.mapWith(Number) })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .leftJoin(a, and(eq(e.sourceType, "allocation"), eq(e.sourceId, a.id)))
    .where(
      and(
        eq(e.kontenrahmen, company.kontenrahmen),
        inArray(l.account, [...konten.laufend, ...konten.spaeter]),
        vorBeginn
          ? lte(a.taxYear, year)
          : or(eq(a.taxYear, year), and(isNull(a.taxYear), or(eq(e.date, bis), and(inArray(l.account, konten.laufend), between(e.date, von, bis))))),
      ),
    );
  return summe?.betrag ?? 0;
}

/** Offene Reste aus der Eröffnung und aller abgeschlossenen Jahre, das älteste zuerst; auch solche, deren Bescheid noch aussteht */
export async function steuerreste(today: string): Promise<z.output<typeof taxRestSchema>[]> {
  const [company, geschlossen] = await Promise.all([loadCompany(), abgeschlossene()]);
  return db.transaction(async (tx) => {
    const uebernommen = await uebernommenBis(tx);
    const jahre = new Set(uebernommen === null ? geschlossen : [uebernommen, ...geschlossen]);
    const reste: z.output<typeof taxRestSchema>[] = [];
    for (const year of [...jahre].sort((a, b) => a - b)) {
      for (const tax of steuer.options) {
        const konten = steuerkonten(company, year, tax);
        const rest = konten ? await offenerRest(tx, company, year, konten, today) : 0;
        if (rest !== 0) reste.push({ year, tax, rest, takenOver: year === uebernommen });
      }
    }
    return reste;
  });
}

/**
 * Heute. Kam der Bescheid in einem früheren Wirtschaftsjahr, das noch offen ist, gehört der Rest dorthin, an den Tag, an
 * dem auch die Steuern jenes Jahres gebucht werden.
 */
function buchungstag(company: Firma, assessedOn: string, today: string, geschlossen: Set<number>): string {
  const einstellung = wirtschaftsjahrEinstellung(company);
  const { jahr } = wirtschaftsjahrZu(assessedOn, einstellung);
  if (geschlossen.has(jahr) || jahr === wirtschaftsjahrZu(today, einstellung).jahr) return today;
  return wirtschaftsjahrDerFirma(company, jahr).bis;
}

/** Warum die Angabe zu früheren Zahlungen nicht passt; null, wenn sie genau dort steht, wo sie hingehört */
function vorzahlungProblem(year: number, vorBeginn: boolean, paidBefore: number | undefined): string | null {
  if (vorBeginn && paidBefore === undefined) {
    return `Für die Jahre bis ${year} fehlt, was vor Beginn der Bücher schon gezahlt war. Diese Zahlungen stehen hier in keiner Buchung.`;
  }
  if (!vorBeginn && paidBefore !== undefined) return `Für ${year} steht jede Zahlung schon in den Büchern, frühere sind hier nicht anzugeben.`;
  return null;
}

async function aufloesen(request: ApiRequest, auftrag: z.output<typeof taxRestSettleSchema>): Promise<ApiResult> {
  const { year, tax, rest, assessed, assessedOn, paidBefore } = auftrag;
  const [company, geschlossen, uebernommen] = await Promise.all([loadCompany(), abgeschlossene(), db.transaction(uebernommenBis)]);
  const vorBeginn = year === uebernommen;
  const konten = steuerkonten(company, year, tax);
  if (!konten || !(vorBeginn || geschlossen.has(year))) {
    return fail("unprocessable", `Für ${year} gibt es hier nichts aufzulösen, das Jahr ist nicht abgeschlossen.`);
  }
  const vorzahlung = vorzahlungProblem(year, vorBeginn, paidBefore);
  if (vorzahlung) return fail("unprocessable", vorzahlung);
  const { offen, gezahlt } = await db.transaction(async (tx) => ({
    offen: await offenerRest(tx, company, year, konten, request.today),
    gezahlt: (await gezahlteSteuer(tx, company, year, konten, vorBeginn)) + (paidBefore ?? 0),
  }));
  if (rest === 0 || offen !== rest) return fail("conflict", GEAENDERT);
  if (assessedOn <= wirtschaftsjahrDerFirma(company, year).bis || assessedOn > request.today) {
    return fail("unprocessable", `Der Bescheid für ${year} muss nach dem Ende dieses Jahres und spätestens heute ergangen sein.`);
  }
  if (gezahlt !== assessed) {
    const zeitraum = vorBeginn ? `die Jahre bis ${year}` : `${year}`;
    return fail(
      "unprocessable",
      `Laut Ihrer Angabe sind ${formatEuro(assessed)} festgesetzt, gezahlt sind für ${zeitraum} bisher ${formatEuro(gezahlt)}. ` +
        "Beides muss gleich sein, also jede Zahlung und Erstattung zugeordnet.",
    );
  }
  const date = buchungstag(company, assessedOn, request.today, geschlossen);
  const [soll, haben]: [string, string] = rest > 0 ? [konten.rueckstellung, konten.ertrag] : [konten.aufwand, konten.forderung];
  const betrag = Math.abs(rest);
  await createManualEntry(
    akteur(request, auftrag.person),
    {
      kind: "umbuchung",
      date,
      description: `${steuerrestText(year)} ${NAMEN[tax]} laut Bescheid vom ${assessedOn.split("-").reverse().join(".")}`,
      lines: [
        { account: soll, debit: betrag, credit: 0 },
        { account: haben, debit: 0, credit: betrag },
      ],
    },
    request.today,
  );
  return ok({ settled: rest, date } satisfies z.output<typeof taxRestSettledSchema>);
}

/** Steuern, die gerade aufgelöst werden: Zwischen Prüfen und Buchen darf kein zweiter Klick kommen, Haben ist ein Prozess */
const inArbeit = new Set<string>();

async function settleHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(taxRestSettleSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const schluessel = `${parsed.data.year} ${parsed.data.tax}`;
  if (inArbeit.has(schluessel)) return fail("conflict", GEAENDERT);
  inArbeit.add(schluessel);
  try {
    return await aufloesen(request, parsed.data);
  } finally {
    inArbeit.delete(schluessel);
  }
}

export const TAX_REST_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/wirtschaftsjahre/steuerrest",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Rest einer Steuer nach dem Bescheid auflösen",
    description:
      "Löst auf, was von der Rückstellung oder Forderung eines abgeschlossenen Jahres übrig ist (taxRests in GET /wirtschaftsjahre), " +
      "sobald genau die festgesetzte Steuer gezahlt ist. Gebucht wird heute, oder zum Bilanzstichtag des noch offenen Jahres, in dem der Bescheid kam. " +
      "Steuern aus der Eröffnung (takenOver) gelten für alle Jahre davor zusammen, assessed und paidBefore sind dann Summen.",
    requestBody: "FiscalYearTaxRestSettle",
    responses: { 200: { schema: "FiscalYearTaxRestSettled", description: "Aufgelöst" } },
    errors: {
      409: "Offen ist inzwischen ein anderer Betrag als in rest; nichts gebucht",
      422: "Das Jahr ist nicht abgeschlossen, Tag oder paidBefore passen nicht, oder festgesetzte und gezahlte Steuer sind verschieden; nichts gebucht",
    },
    handler: settleHandler,
  },
];
