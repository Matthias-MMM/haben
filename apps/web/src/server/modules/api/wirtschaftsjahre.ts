import { createHash } from "node:crypto";
import { gewinnermittlungImJahr, inCents, inProzent, mindestHebesatz, steuerKontierung, wirtschaftsjahrZu, type Kontenrahmen } from "@haben/core";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { UserError } from "../../errors.ts";
import { STEUERFORDERUNG } from "../bank/index.ts";
import { bookDepreciationInTx, createManualEntry, ledgerRangeDerFirma, reverseManualEntry, saldenliste } from "../buchhaltung/index.ts";
import { closeYear, jahresabschluss } from "../jahresabschluss/index.ts";
import {
  abschlussAfa,
  bookSteuerrueckstellungen,
  gespeicherteKapgAngaben,
  kapgAngabenSchema,
  kapgSteuernJahr,
  saveKapgAngaben,
} from "../koerperschaft/index.ts";
import { loadCompany, wirtschaftsjahrDerFirma, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { anlagenProblem } from "./eroeffnung.ts";
import { fail, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";
import { stammkapitalBis } from "./stammkapital.ts";
import { abgeschlossene, steuerreste, taxRestSchema } from "./steuerrest.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: ein abgelaufenes Wirtschaftsjahr in einzelnen Schritten abschließen,
 * mit dem eigenen Recht jahr:abschliessen. Gebucht wird mit den Funktionen der Oberfläche: AfA, Steuerangaben,
 * Steuerrückstellungen, Abschluss.
 *
 * Strenger als dort: closeYear prüft keine Steuern, kennt die gesetzliche Rücklage einer UG nicht und nimmt auch ein Jahr ohne
 * Stammkapital an. Ein Abschluss lässt sich nicht zurücknehmen, deshalb lehnt der Aufruf ab, solange eines davon fehlt.
 *
 * Jeder Schritt nennt die Marke, die der Aufrufer gelesen hat. Sie ändert sich mit jeder Buchung des Jahres und mit den
 * Steuerangaben; so schließt niemand ein anderes Jahr ab, als er gesehen hat.
 */

const GEAENDERT = "Das Jahr hat sich inzwischen geändert. Geändert oder gebucht wurde jetzt nichts, bitte neu lesen.";

/** Bricht eine Transaktion ab, in der sich das Jahr als geändert erweist */
class Geaendert extends Error {}

const cents = inCents(z.number().int());
const anzahl = z.number().int().min(0);

/** Konten des Eigenkapitals: Ergebnis früherer Jahre, wie Haben es vorträgt, und gesetzliche Rücklage */
const EIGENKAPITAL: Record<Kontenrahmen, { gewinnvortrag: string; verlustvortrag: string; ruecklage: string }> = {
  SKR03: { gewinnvortrag: "0860", verlustvortrag: "0868", ruecklage: "0846" },
  SKR04: { gewinnvortrag: "2970", verlustvortrag: "2978", ruecklage: "2930" },
};

const jahrFelder = {
  year: z.number().int().describe("Wirtschaftsjahr, benannt nach dem Jahr, in dem es endet"),
  from: isoDate,
  to: isoDate.describe("Bilanzstichtag"),
  mark: z.string().describe("Stand des Jahres, für den nächsten Schritt mitzuschicken"),
  result: cents.describe(`Jahresüberschuss, negativ bei einem Fehlbetrag. ${CENTS}`),
  balanceTotal: cents.describe(`Bilanzsumme. ${CENTS}`),
  issues: z
    .array(
      z.object({
        blocking: z.boolean().describe("true: hindert den Abschluss; false: nur ein Hinweis"),
        about: z.enum(["books", "depreciation", "taxes", "reserve"]).describe("Worum es geht, damit der Aufrufer den passenden Schritt anbietet"),
        text: z.string(),
      }),
    )
    .describe("Offene Punkte; ohne einen, der hindert, lässt sich das Jahr abschließen"),
  depreciation: z
    .object({
      assets: anzahl.describe("Anlagen, deren AfA fehlt"),
      vehicles: anzahl.describe("Gemietete oder geleaste Fahrzeuge, deren Privatnutzung fehlt"),
      amount: cents.describe(`Fehlende AfA. ${CENTS}`),
      disposals: cents.describe(`Restbuchwert der Abgänge, der mit ausgebucht wird. ${CENTS}`),
      problem: z.string().nullable().describe("Warum sie sich jetzt nicht buchen lässt, sonst null"),
    })
    .nullable()
    .describe("Fehlende AfA des Jahres; null, wenn keine fehlt"),
  taxes: z
    .object({
      saved: z.boolean().describe("false: Die Angaben sind nur ein Vorschlag aus dem Vorjahr oder fehlen"),
      multiplier: inProzent(z.number().int()).nullable().describe("Hebesatz der Gewerbesteuer in Prozent"),
      minimumMultiplier: inProzent(z.number().int()).describe("Mindesthebesatz des Jahres in Prozent"),
      corporateLoss: cents.nullable().describe(`Verlustvortrag Körperschaftsteuer. ${CENTS}`),
      tradeLoss: cents.nullable().describe(`Verlustvortrag Gewerbesteuer. ${CENTS}`),
      corporateTax: cents.nullable().describe(`Körperschaftsteuer des Jahres. ${CENTS}`),
      solidarity: cents.nullable().describe(`Solidaritätszuschlag des Jahres. ${CENTS}`),
      tradeTax: cents.nullable().describe(`Gewerbesteuer des Jahres. ${CENTS}`),
      corporateProvision: cents.nullable().describe(`Noch zu buchen für Körperschaftsteuer und Solidaritätszuschlag, negativ bei zu viel. ${CENTS}`),
      tradeProvision: cents.nullable().describe(`Noch zu buchen für Gewerbesteuer, negativ bei zu viel. ${CENTS}`),
    })
    .nullable()
    .describe("Steuern einer GmbH oder UG; null bei anderen Rechtsformen"),
  reserve: z
    .object({
      lossCarried: cents.describe(`Verlustvortrag aus dem Vorjahr, der vorher abgeht. ${CENTS}`),
      required: cents.describe(`Ein Viertel des geminderten Jahresüberschusses. ${CENTS}`),
      booked: cents.describe(`In diesem Jahr eingestellt. ${CENTS}`),
      missing: cents.describe(`Noch einzustellen, negativ bei zu viel. ${CENTS}`),
    })
    .nullable()
    .describe("Gesetzliche Rücklage einer UG (§ 5a Abs. 3 GmbHG); steht erst fest, wenn die Steuern gebucht sind. Sonst null"),
  next: z
    .enum(["cancelProvision", "depreciation", "taxFacts", "provision", "taxClaim", "reserve", "close"])
    .nullable()
    .describe("Der nächste Schritt; null, wenn vorher etwas zu klären ist, das kein Aufruf hier erledigt"),
};

export const fiscalYearsSchema = z
  .object({
    data: z.array(z.object(jahrFelder)).describe("Abgelaufene Jahre mit Bilanz, die nicht abgeschlossen sind, das älteste zuerst"),
    taxRests: z.array(taxRestSchema).describe("Was von den Steuern abgeschlossener Jahre noch zurückgestellt oder gefordert ist, das älteste zuerst"),
  })
  .register(responseSchemas, { id: "FiscalYears" });

export const fiscalYearSchema = z.object(jahrFelder).register(responseSchemas, { id: "FiscalYear" });

export const fiscalYearClosedSchema = z
  .object({ closedNow: z.boolean().describe("true: mit diesem Aufruf abgeschlossen; false: war es schon, nichts geändert") })
  .register(responseSchemas, { id: "FiscalYearClosed" });

const schritt = {
  year: z.number().int().min(2000).max(2100),
  mark: z.string().regex(/^[0-9a-f]{64}$/, "Marke des Jahres, wie GET /wirtschaftsjahre sie nennt"),
  person,
};

/** Für alle Schritte, die nur das gesehene Jahr brauchen */
export const fiscalYearStepSchema = z.object(schritt).strict().register(requestSchemas, { id: "FiscalYearStep" });

export const fiscalYearDepreciationSchema = z
  .object({
    ...schritt,
    assets: anzahl,
    vehicles: anzahl,
    amount: inCents(anzahl).describe(`Gesehene AfA; weicht sie ab, wird nichts gebucht. ${CENTS}`),
    disposals: inCents(anzahl).describe(`Gesehener Restbuchwert der Abgänge. ${CENTS}`),
  })
  .strict()
  .register(requestSchemas, { id: "FiscalYearDepreciation" });

export const fiscalYearTaxFactsSchema = z
  .object({
    ...schritt,
    multiplier: kapgAngabenSchema.shape.hebesatz.describe("Hebesatz der Gewerbesteuer in ganzen Prozent, laut Gemeinde"),
    corporateLoss: kapgAngabenSchema.shape.verlustvortragKst.describe(`Verlustvortrag Körperschaftsteuer laut Bescheid, sonst 0. ${CENTS}`),
    tradeLoss: kapgAngabenSchema.shape.verlustvortragGewst.describe(`Verlustvortrag Gewerbesteuer laut Bescheid, sonst 0. ${CENTS}`),
  })
  .strict()
  .register(requestSchemas, { id: "FiscalYearTaxFacts" });

type Jahr = z.output<typeof fiscalYearSchema>;
type Afa = NonNullable<Awaited<ReturnType<typeof abschlussAfa>>>;
type Steuern = NonNullable<Awaited<ReturnType<typeof kapgSteuernJahr>>>;

/** Prüfwert über die Buchungen des Jahres, derselbe wie beim Abschluss, und über die Steuerangaben */
async function marke(year: number, q: Db | Tx = db): Promise<string> {
  const [buecher] = await q.execute<{ entries: number; digest: string | null }>(sql`select entries, digest from haben_year_digest(${year})`);
  const angaben = await gespeicherteKapgAngaben(year, q);
  return createHash("sha256")
    .update([year, buecher?.entries, buecher?.digest, JSON.stringify(angaben)].join("|"))
    .digest("hex");
}

/** Abgelaufene Wirtschaftsjahre mit Bilanz ab der ersten Buchung, die nicht abgeschlossen sind, das älteste zuerst */
async function offeneJahre(today: string): Promise<number[]> {
  const [erste] = await db.select({ date: schema.journalEntries.date }).from(schema.journalEntries).orderBy(asc(schema.journalEntries.date)).limit(1);
  if (!erste) return [];
  const [company, geschlossen] = await Promise.all([loadCompany(), abgeschlossene()]);
  const jahre: number[] = [];
  let year = wirtschaftsjahrZu(erste.date, wirtschaftsjahrEinstellung(company)).jahr;
  while (wirtschaftsjahrDerFirma(company, year).bis < today) {
    if (!geschlossen.has(year) && gewinnermittlungImJahr(company, year) === "bilanz") jahre.push(year);
    year += 1;
  }
  return jahre;
}

function afaProblem(year: number, afa: Afa): string | null {
  // Die Rückstellung wäre danach zu hoch, und bookSteuerrueckstellungen bucht nur Fehlendes nach
  if (afa.steuern === "rueckstellung") return `Für ${year} ist schon eine Steuerrückstellung gebucht. Sie muss vor der AfA storniert werden.`;
  if (!afa.buchbar) return "Zuerst ist die AfA früherer Jahre zu buchen oder ein Abschreibungsplan zu berichtigen.";
  return null;
}

type Steuerzeile = { id: string; account: string };

/** Text einer Forderung, an dem steuerZeilen sie wiederfindet */
const forderungstext = (year: number) => `Steuerforderung ${year}`;

/** Zeilen der Rückstellungen (bookSteuerrueckstellungen) und Forderungen (taxClaimHandler) des Jahres, die nicht storniert sind */
async function steuerZeilen(year: number, bis: string): Promise<Steuerzeile[]> {
  const e = schema.journalEntries;
  const l = schema.journalLines;
  const storno = alias(schema.journalEntries, "storno");
  return db
    .select({ id: e.id, account: l.account })
    .from(e)
    .innerJoin(l, eq(l.entryId, e.id))
    .leftJoin(storno, eq(storno.reversesId, e.id))
    .where(
      and(
        eq(e.sourceType, "manuell"),
        eq(e.date, bis),
        inArray(e.description, [`Steuerrückstellungen ${year}`, forderungstext(year)]),
        isNull(e.reversesId),
        isNull(storno.id),
      ),
    );
}

/**
 * Ob eine gebuchte Rückstellung oder Forderung zu hoch ist. Ohne eine solche Buchung liegt es an den Vorauszahlungen, daran
 * ändert ein Storno nichts
 */
function steuernUeberholt({ steuern, konten }: Steuern, kontenrahmen: Kontenrahmen, zeilen: Steuerzeile[]): boolean {
  if (!steuern) return false;
  const { kst, gewst } = steuern.rueckstellung;
  const forderung = STEUERFORDERUNG[kontenrahmen];
  const gebucht = (account: string) => zeilen.some((zeile) => zeile.account === account);
  return (
    (kst < 0 && gebucht(konten.rueckstellungKst)) ||
    (kst > 0 && gebucht(forderung.kst)) ||
    (gewst < 0 && gebucht(konten.rueckstellungGewst)) ||
    (gewst > 0 && gebucht(forderung.gewst))
  );
}

/** Warum die Steuern des Jahres den Abschluss hindern; null, wenn sie stimmen */
function steuerProblem(year: number, { gespeichert, steuern }: Steuern, ueberholt: boolean): string | null {
  if (!gespeichert || !steuern) return `Hebesatz und Verlustvorträge für ${year} sind noch nicht gespeichert.`;
  if (ueberholt) return `Die gebuchten Steuern für ${year} passen nicht mehr zum Ergebnis. Sie müssen storniert und neu gebucht werden.`;
  const { kst, gewst } = steuern.rueckstellung;
  if (kst > 0 || gewst > 0) return `Für ${year} fehlt noch eine Steuerrückstellung.`;
  if (kst < 0 || gewst < 0) return `Für ${year} ist mehr Steuer vorausgezahlt, als nach der Berechnung anfällt. Es fehlt die Forderung auf die Erstattung.`;
  return null;
}

/**
 * Ob Zahlungen oder Erstattungen für die Steuern des Jahres schon im Ergebnis des Folgejahres stehen. Dorthin bucht Haben
 * sie, solange es keine Rückstellung oder Forderung gibt. Käme die jetzt noch dazu, zählte derselbe Betrag doppelt.
 */
async function vorabGebucht(year: number, company: Awaited<ReturnType<typeof loadCompany>>): Promise<boolean> {
  const danach = wirtschaftsjahrDerFirma(company, year + 1).von;
  const einstellung = wirtschaftsjahrEinstellung(company);
  // Nachzahlung und Erstattung haben eigene Konten
  const kontierungen = (["kst", "soli", "gewst"] as const).flatMap((art) =>
    [-1, 1].map((betrag) =>
      steuerKontierung({ art, jahr: year, posten: "steuer" }, betrag, danach, company.kontenrahmen, company.rechtsform, false, einstellung),
    ),
  );
  const konten = kontierungen.flatMap((eine) => (eine.ok ? [eine.konto] : []));
  const e = schema.journalEntries;
  const l = schema.journalLines;
  const a = schema.allocations;
  // Eine aufgehobene Zuordnung und ihre Gegenbuchung ergeben zusammen 0
  const offen = await db
    .select({ account: l.account })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .innerJoin(a, and(eq(e.sourceType, "allocation"), eq(e.sourceId, a.id)))
    .where(and(eq(a.taxYear, year), inArray(l.account, konten)))
    .groupBy(l.account)
    .having(sql`sum(${l.debit} - ${l.credit}) <> 0`);
  return offen.length > 0;
}

function steuerAngaben(year: number, { angaben, gespeichert, steuern }: Steuern): Jahr["taxes"] {
  return {
    saved: gespeichert,
    multiplier: angaben?.hebesatz ?? null,
    minimumMultiplier: mindestHebesatz(year),
    corporateLoss: angaben?.verlustvortragKst ?? null,
    tradeLoss: angaben?.verlustvortragGewst ?? null,
    corporateTax: steuern?.kst ?? null,
    solidarity: steuern?.soli ?? null,
    tradeTax: steuern?.gewst ?? null,
    corporateProvision: steuern?.rueckstellung.kst ?? null,
    tradeProvision: steuern?.rueckstellung.gewst ?? null,
  };
}

/**
 * Gesetzliche Rücklage einer UG (§ 5a Abs. 3 GmbHG): ein Viertel des Jahresüberschusses, vorher gemindert um einen
 * Verlustvortrag aus dem Vorjahr. Aufgerundet, denn ein Cent weniger wäre kein Viertel.
 */
async function ruecklageDerUg(year: number, kontenrahmen: Kontenrahmen, result: number): Promise<NonNullable<Jahr["reserve"]>> {
  const konten = EIGENKAPITAL[kontenrahmen];
  const salden = (await saldenliste(await ledgerRangeDerFirma(year, undefined, db), { aufgeloest: true })).filter(
    (zeile) => zeile.kontenrahmen === kontenrahmen,
  );
  // Salden im Soll sind positiv. Gewinn- und Verlustvortrag können nebeneinander stehen, erst ihre Summe zählt
  const vortrag = salden
    .filter((zeile) => zeile.account === konten.gewinnvortrag || zeile.account === konten.verlustvortrag)
    .reduce((summe, zeile) => summe + zeile.vortrag, 0);
  const lossCarried = Math.max(vortrag, 0);
  const required = Math.ceil(Math.max(result - lossCarried, 0) / 4);
  const booked = salden.filter((zeile) => zeile.account === konten.ruecklage).reduce((summe, zeile) => summe + zeile.haben - zeile.soll, 0);
  return { lossCarried, required, booked, missing: required - booked };
}

/** Was zu tun ist, wenn einer GmbH oder UG am Bilanzstichtag das Stammkapital in den Büchern fehlt; sonst null */
async function kapitalProblem(year: number, bis: string, rechtsform: string): Promise<string | null> {
  if ((rechtsform !== "gmbh" && rechtsform !== "ug") || (await stammkapitalBis(bis)) > 0) return null;
  return (
    `Für ${year} steht kein Stammkapital in den Büchern. Buchen Sie seine Einzahlung als „Einzahlung auf das Stammkapital“. ` +
    "Ist sie schon anders gebucht, heben Sie diese Zuordnung vorher auf. " +
    "Kam das Geld erst im Jahr danach, geben Sie dabei den Tag der Gründung an. " +
    "Gab es die Firma schon vor dem Beginn dieser Bücher, fehlt die Eröffnungsbilanz. Sie entsteht aus der Saldenliste des früheren Programms."
  );
}

/** Die Reihenfolge: Zuerst kommt, was das Ergebnis noch ändert, dann Steuern, dann Rücklage */
function naechsterSchritt(jahr: Omit<Jahr, "next">, stornieren: boolean): Jahr["next"] {
  const hindert = (about: Jahr["issues"][number]["about"]) => jahr.issues.some((punkt) => punkt.blocking && punkt.about === about);
  if (stornieren) return "cancelProvision";
  if (jahr.depreciation) return jahr.depreciation.problem ? null : "depreciation";
  if (hindert("books") || hindert("depreciation")) return null;
  if (hindert("taxes")) {
    if (!jahr.taxes?.saved) return "taxFacts";
    return (jahr.taxes.corporateProvision ?? 0) > 0 || (jahr.taxes.tradeProvision ?? 0) > 0 ? "provision" : "taxClaim";
  }
  return hindert("reserve") ? "reserve" : "close";
}

async function beschreibe(year: number, today: string): Promise<Jahr> {
  // Zuerst die Marke: Ändert sich beim Lesen etwas, passt sie nicht mehr, und der nächste Schritt lehnt ab
  const mark = await marke(year);
  const stand = await jahresabschluss(year, today);
  if (!stand.bilanzierend) throw new UserError(`Für ${year} gibt es keinen Jahresabschluss mit Bilanz.`);
  const [afa, steuern, company] = await Promise.all([abschlussAfa(year, today, stand.issues), kapgSteuernJahr(year), loadCompany()]);
  const issues: Jahr["issues"] = stand.issues.map((punkt) => ({
    blocking: punkt.tone === "fehler",
    about: punkt.afa ? "depreciation" : "books",
    text: punkt.text,
  }));
  const { von, bis } = wirtschaftsjahrDerFirma(company, year);
  const ohneKapital = await kapitalProblem(year, bis, stand.rechtsform);
  // Als Punkt der Bücher: Damit warten Steuern, Rücklage und Abschluss von selbst
  if (ohneKapital) issues.push({ blocking: true, about: "books", text: ohneKapital });
  const ohneAngaben = await anlagenProblem(bis);
  if (ohneAngaben) issues.push({ blocking: true, about: "books", text: ohneAngaben });
  const zeilen = steuern ? await steuerZeilen(year, bis) : [];
  const ueberholt = steuern !== null && steuernUeberholt(steuern, company.kontenrahmen, zeilen);
  // Auch fehlende AfA wartet auf den Storno, siehe afaProblem
  const stornieren = ueberholt || (zeilen.length > 0 && afa?.steuern === "rueckstellung");
  const offeneSteuer = steuern && steuerProblem(year, steuern, ueberholt);
  if (offeneSteuer) issues.push({ blocking: true, about: "taxes", text: offeneSteuer });
  if (offeneSteuer && !ueberholt && steuern?.gespeichert && steuern.steuern && (await vorabGebucht(year, company))) {
    // Als Punkt der Bücher: Damit warten Rückstellung, Forderung und Abschluss von selbst
    issues.push({
      blocking: true,
      about: "books",
      text:
        `Eine Zahlung oder Erstattung für die Steuern ${year} ist schon zugeordnet, bevor diese Steuern gebucht sind. Sie zählte sonst doppelt. ` +
        `Heben Sie die Zuordnung auf, buchen Sie dann die Steuern für ${year} und ordnen Sie die Zahlung danach neu zu.`,
    });
  }
  const result = stand.report.jahresergebnis;
  const reserve = stand.rechtsform === "ug" ? await ruecklageDerUg(year, stand.kontenrahmen, result) : null;
  if (reserve && reserve.missing !== 0) {
    const text =
      reserve.missing > 0
        ? `Für ${year} fehlt noch die gesetzliche Rücklage der UG (§ 5a Abs. 3 GmbHG).`
        : `Für ${year} steht zu viel in der gesetzlichen Rücklage der UG (§ 5a Abs. 3 GmbHG).`;
    issues.push({ blocking: true, about: "reserve", text });
  }
  const jahr: Omit<Jahr, "next"> = {
    year,
    from: von,
    to: bis,
    mark,
    result,
    balanceTotal: stand.report.aktiva,
    issues,
    depreciation: afa && {
      assets: afa.anlagen,
      vehicles: afa.fahrzeuge.length,
      amount: afa.summe,
      disposals: afa.restbuchwert,
      problem: afaProblem(year, afa),
    },
    taxes: steuern && steuerAngaben(year, steuern),
    reserve,
  };
  return { ...jahr, next: naechsterSchritt(jahr, stornieren) };
}

/** Das Jahr eines Schritts, wenn es an der Reihe ist und noch so dasteht, wie der Aufrufer es gelesen hat */
async function wieGesehen(request: ApiRequest, year: number, mark: string): Promise<{ failure: ApiResult } | { jahr: Jahr }> {
  const [aeltestes] = await offeneJahre(request.today);
  if (aeltestes === undefined) return { failure: fail("unprocessable", "Kein abgelaufenes Jahr ist offen.") };
  if (aeltestes !== year) return { failure: fail("unprocessable", `Zuerst ist das Jahr ${aeltestes} abzuschließen.`) };
  const jahr = await beschreibe(year, request.today);
  return jahr.mark === mark ? { jahr } : { failure: fail("conflict", GEAENDERT) };
}

/** Führt einen Schritt in einer Transaktion aus; stellt sie eine Änderung fest, ist nichts gebucht */
async function oderGeaendert(arbeit: () => Promise<unknown>, danach: () => Promise<ApiResult>): Promise<ApiResult> {
  try {
    await arbeit();
  } catch (error) {
    if (error instanceof Geaendert) return fail("conflict", GEAENDERT);
    throw error;
  }
  return danach();
}

async function neuerStand(request: ApiRequest, year: number): Promise<ApiResult> {
  return ok((await beschreibe(year, request.today)) satisfies Jahr);
}

async function listHandler(request: ApiRequest): Promise<ApiResult> {
  const data: Jahr[] = [];
  for (const year of await offeneJahre(request.today)) data.push(await beschreibe(year, request.today));
  return ok({ data, taxRests: await steuerreste(request.today) } satisfies z.output<typeof fiscalYearsSchema>);
}

async function depreciationHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearDepreciationSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark, assets, vehicles, amount, disposals } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  const { depreciation } = gesehen.jahr;
  if (!depreciation) return fail("unprocessable", `Für ${year} fehlt keine AfA.`);
  if (depreciation.problem) return fail("unprocessable", depreciation.problem);
  const buchen = () =>
    withActor(akteur(request, parsed.data.person), async (tx) => {
      const gebucht = await bookDepreciationInTx(tx, year, request.today);
      const wieBestaetigt = gebucht.booked === assets && gebucht.vehicles === vehicles && gebucht.summe === amount && gebucht.restbuchwert === disposals;
      if (!wieBestaetigt) throw new Geaendert();
    });
  return oderGeaendert(buchen, () => neuerStand(request, year));
}

async function taxFactsHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearTaxFactsSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark, multiplier, corporateLoss, tradeLoss } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  if (!gesehen.jahr.taxes) return fail("unprocessable", "Diese Angaben braucht nur eine GmbH oder UG.");
  const vorher = await gespeicherteKapgAngaben(year);
  await saveKapgAngaben(akteur(request, parsed.data.person), year, {
    hebesatz: multiplier,
    verlustvortragKst: corporateLoss,
    verlustvortragGewst: tradeLoss,
    // Danach fragt dieser Aufruf nicht; ein vorhandener darf nicht still auf 0 fallen
    verlustruecktrag: vorher?.verlustruecktrag ?? 0,
  });
  return neuerStand(request, year);
}

async function provisionHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearStepSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  // Alles, was das Ergebnis noch ändert, kommt vorher: Eine zu hohe Rückstellung nimmt haben nicht von selbst zurück
  const vorher = gesehen.jahr.issues.filter((punkt) => punkt.blocking && (punkt.about === "books" || punkt.about === "depreciation"));
  if (vorher.length > 0) return fail("unprocessable", `Vor der Steuerrückstellung zu klären: ${vorher.map((punkt) => punkt.text).join(" ")}`);
  // Sonst stünden Forderung und Rückstellung für dieselbe Steuer nebeneinander
  if (gesehen.jahr.next === "cancelProvision") return fail("unprocessable", `Zuerst sind die gebuchten Steuern für ${year} zu stornieren.`);
  await bookSteuerrueckstellungen(akteur(request, parsed.data.person), year, request.today);
  return neuerStand(request, year);
}

/** Zeilen einer Forderung: das Gegenstück zu bookSteuerrueckstellungen, für jede Steuer, von der zu viel gebucht ist */
function forderungsZeilen(steuern: NonNullable<Steuern["steuern"]>, konten: Steuern["konten"], kontenrahmen: Kontenrahmen) {
  const { gebucht, rueckstellung } = steuern;
  const forderung = STEUERFORDERUNG[kontenrahmen];
  const zeile = (account: string, betrag: number) => (betrag === 0 ? [] : [{ account, debit: Math.max(betrag, 0), credit: Math.max(-betrag, 0) }]);
  return [
    ...(rueckstellung.kst < 0
      ? [...zeile(konten.kst, steuern.kst - gebucht.kst), ...zeile(konten.soli, steuern.soli - gebucht.soli), ...zeile(forderung.kst, -rueckstellung.kst)]
      : []),
    ...(rueckstellung.gewst < 0 ? [...zeile(konten.gewst, rueckstellung.gewst), ...zeile(forderung.gewst, -rueckstellung.gewst)] : []),
  ];
}

async function taxClaimHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearStepSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  const [jahr, { kontenrahmen }] = await Promise.all([kapgSteuernJahr(year), loadCompany()]);
  if (gesehen.jahr.next !== "taxClaim" || !jahr?.steuern) {
    return fail("unprocessable", `Für ${year} ist jetzt keine Forderung aus Vorauszahlungen zu buchen.`);
  }
  const lines = forderungsZeilen(jahr.steuern, jahr.konten, kontenrahmen);
  await createManualEntry(
    akteur(request, parsed.data.person),
    { kind: "umbuchung", date: gesehen.jahr.to, description: forderungstext(year), lines },
    request.today,
  );
  return neuerStand(request, year);
}

async function cancelProvisionHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearStepSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  if (gesehen.jahr.next !== "cancelProvision") return fail("unprocessable", `Für ${year} sind keine gebuchten Steuern zu stornieren.`);
  const buchungen = new Set((await steuerZeilen(year, gesehen.jahr.to)).map((zeile) => zeile.id));
  // Je Buchung eine Transaktion. Bricht es dazwischen ab, bleibt das Jahr gesperrt und nennt den nächsten Schritt neu
  for (const id of buchungen) await reverseManualEntry(akteur(request, parsed.data.person), id, undefined, request.today);
  return neuerStand(request, year);
}

async function reserveHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearStepSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark } = parsed.data;
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  const { reserve, issues, to } = gesehen.jahr;
  if (!reserve) return fail("unprocessable", "Eine gesetzliche Rücklage bildet nur eine UG.");
  // Sie hängt am Ergebnis nach Steuern
  const vorher = issues.filter((punkt) => punkt.blocking && punkt.about !== "reserve");
  if (vorher.length > 0) return fail("unprocessable", `Vor der Rücklage zu klären: ${vorher.map((punkt) => punkt.text).join(" ")}`);
  if (reserve.missing === 0) return fail("unprocessable", `Die gesetzliche Rücklage für ${year} stimmt schon.`);
  const { gewinnvortrag, ruecklage } = EIGENKAPITAL[(await loadCompany()).kontenrahmen];
  const [soll, haben]: [string, string] = reserve.missing > 0 ? [gewinnvortrag, ruecklage] : [ruecklage, gewinnvortrag];
  const betrag = Math.abs(reserve.missing);
  // Nicht über 2496 bzw. 7765: Diese Konten führt Haben in keinem Posten, die Bilanz ginge nicht auf
  await createManualEntry(
    akteur(request, parsed.data.person),
    {
      kind: "umbuchung",
      date: to,
      description: `Gesetzliche Rücklage ${year}`,
      lines: [
        { account: soll, debit: betrag, credit: 0 },
        { account: haben, debit: 0, credit: betrag },
      ],
    },
    request.today,
  );
  return neuerStand(request, year);
}

async function closeHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(fiscalYearStepSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { year, mark } = parsed.data;
  // Ohne Antwort wiederholt der Aufrufer
  if ((await abgeschlossene()).has(year)) return ok({ closedNow: false } satisfies z.output<typeof fiscalYearClosedSchema>);
  const gesehen = await wieGesehen(request, year, mark);
  if ("failure" in gesehen) return gesehen.failure;
  const offen = gesehen.jahr.issues.filter((punkt) => punkt.blocking);
  if (offen.length > 0) return fail("unprocessable", `Noch nicht bereit: ${offen.map((punkt) => punkt.text).join(" ")}`);
  const abschliessen = () =>
    closeYear(akteur(request, parsed.data.person), year, request.today, async (tx) => {
      // Dieselbe Sperre nimmt closeYear gleich noch einmal; ab hier kommt keine Buchung mehr dazwischen
      await tx.execute(sql`select haben_lock_audit_chain()`);
      if ((await marke(year, tx)) !== mark) throw new Geaendert();
    });
  return oderGeaendert(abschliessen, async () => ok({ closedNow: true } satisfies z.output<typeof fiscalYearClosedSchema>));
}

const GEAENDERT_409 = "Das Jahr hat sich seit dem Lesen geändert; nichts gebucht oder gespeichert";

export const FISCAL_YEAR_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/wirtschaftsjahre",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Offene Wirtschaftsjahre",
    description:
      "Abgelaufene Jahre mit Bilanz, die noch nicht abgeschlossen sind: Ergebnis, offene Punkte, fehlende AfA und Steuern. " +
      "Bei einer Einnahmenüberschussrechnung bleibt die Liste leer. Liest nur.",
    responses: { 200: { schema: "FiscalYears", description: "Alle offenen Jahre" } },
    handler: listHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/afa",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Fehlende AfA des Jahres buchen",
    description: "Bucht die AfA aller Anlagen und die Privatnutzung von Fahrzeugen, aber nur in genau der gelesenen Höhe.",
    requestBody: "FiscalYearDepreciation",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr danach" } },
    errors: { 409: GEAENDERT_409, 422: "Keine AfA offen, ein früheres Jahr ist offen, oder sie lässt sich jetzt nicht buchen; nichts gebucht" },
    handler: depreciationHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/steuerangaben",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Hebesatz und Verlustvorträge speichern",
    description: "Speichert, woraus haben Körperschaft- und Gewerbesteuer des Jahres berechnet, wie das Formular in Haben. Bucht nichts.",
    requestBody: "FiscalYearTaxFacts",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr mit den berechneten Steuern" } },
    errors: { 409: GEAENDERT_409, 422: "Keine GmbH oder UG, Hebesatz zu niedrig, oder ein früheres Jahr ist offen; nichts gespeichert" },
    handler: taxFactsHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/steuerrueckstellung",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Fehlende Steuerrückstellungen buchen",
    description: "Bucht zum Bilanzstichtag, was nach der Berechnung an Rückstellungen fehlt. Vorher müssen Belege und AfA des Jahres gebucht sein.",
    requestBody: "FiscalYearStep",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr danach" } },
    errors: { 409: GEAENDERT_409, 422: "Angaben fehlen, Buchungen des Jahres sind offen, oder es fehlt keine Rückstellung; nichts gebucht" },
    handler: provisionHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/steuerforderung",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Zu hohe Vorauszahlungen als Forderung buchen",
    description:
      "Bucht zum Bilanzstichtag, was über die berechnete Körperschaft- und Gewerbesteuer hinaus vorausgezahlt ist, als Forderung auf die Erstattung. " +
      "Fehlende Rückstellungen kommen vorher.",
    requestBody: "FiscalYearStep",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr danach" } },
    errors: { 409: GEAENDERT_409, 422: "Es ist nicht zu viel vorausgezahlt, oder vorher kommt ein anderer Schritt; nichts gebucht" },
    handler: taxClaimHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/steuerrueckstellung/stornieren",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Überholte Steuerrückstellungen und Steuerforderungen stornieren",
    description:
      "Storniert Rückstellungen und Forderungen des Jahres, wenn eine davon nach einer späteren Buchung zu hoch ist oder fehlende AfA verhindert. Danach sind sie neu zu buchen.",
    requestBody: "FiscalYearStep",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr danach" } },
    errors: { 409: GEAENDERT_409, 422: "Nichts davon ist zu stornieren; nichts gebucht" },
    handler: cancelProvisionHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/ruecklage",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Gesetzliche Rücklage einer UG buchen",
    description: "Bucht zum Bilanzstichtag den Unterschied zur gesetzlichen Rücklage (§ 5a Abs. 3 GmbHG), auch wenn zu viel eingestellt ist.",
    requestBody: "FiscalYearStep",
    responses: { 200: { schema: "FiscalYear", description: "Das Jahr danach" } },
    errors: { 409: GEAENDERT_409, 422: "Keine UG, die Rücklage stimmt schon, oder vorher ist etwas zu klären; nichts gebucht" },
    handler: reserveHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/abschliessen",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Wirtschaftsjahr abschließen",
    description:
      "Schließt das älteste offene Jahr ab. Danach nimmt Haben keine Buchung mit Datum darin mehr an, das lässt sich nicht zurücknehmen. " +
      "Lehnt anders als die Oberfläche auch ab, solange Steuern, Stammkapital oder die gesetzliche Rücklage einer UG fehlen.",
    requestBody: "FiscalYearStep",
    responses: { 200: { schema: "FiscalYearClosed", description: "Abgeschlossen (oder war es schon)" } },
    errors: { 409: GEAENDERT_409, 422: "Etwas hindert den Abschluss, die Antwort nennt jeden Punkt; nichts abgeschlossen" },
    handler: closeHandler,
  },
];
