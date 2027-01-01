import { createHash } from "node:crypto";
import {
  abschluss,
  ACCOUNTS,
  datevOpeningIssues,
  datevOpeningLines,
  formatEuro,
  gewinnermittlungImJahr,
  inCents,
  manualPosting,
  schlussbilanzIssues,
  wirtschaftsjahrZu,
} from "@haben/core";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { formatDate } from "../../../lib/format.ts";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { sha256Of, storeFile } from "../../storage.ts";
import { archiviereDatei } from "../archiv/index.ts";
import { checkCashReversal, lockCash } from "../bank/index.ts";
import { accountName, activeOpenings, firstEntryBefore, lockOpenings, openBooks, post, reverseManualEntry } from "../buchhaltung/index.ts";
import { loadCompany, wirtschaftsjahrDerFirma, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { uebernommeneForderungen, uebernommeneVerbindlichkeiten } from "./alte-rechnungen.ts";
import { anlagenStand } from "./eroeffnung-anlagen.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";
import { KAPITAL, stammkapitalBis } from "./stammkapital.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: die Eröffnungsbilanz einer GmbH oder UG, die vorher mit einem anderen
 * Programm gebucht hat, aus deren Saldenliste. Mit dem Recht jahr:abschliessen.
 *
 * Gerechnet und gebucht wird wie bei der Eröffnung aus dem DATEV-Stapel (archiv/datev-eroeffnung.ts): Bestandskonten wie sie
 * sind, das Ergebnis in den Gewinn- oder Verlustvortrag. Auch hier ist die Datei der Beleg und liegt im Archiv. Daran
 * erkennen Kassenbuch und Anlagenverzeichnis, dass ihre Bestände schon in der Eröffnung stehen.
 *
 * Die Liste wartet im Archiv, bis ein Mensch sie bucht. Die gelesenen Salden stehen neben der Datei in meta und ändern sich
 * nicht mehr: Gebucht wird genau, was abgegeben und gezeigt wurde.
 */

type Q = Db | Tx;
type Firma = Awaited<ReturnType<typeof loadCompany>>;

const cents = inCents(z.number().int());
/** Zeichen in base64, das sind etwa 300 KB */
const MAX_DATEI = 400_000;
const MAX_KONTEN = 2000;
/** Wartende Listen in einer Antwort, die neuesten zuerst */
const MAX_LISTEN = 10;
const NUR_KAPITALGESELLSCHAFT = "Eine Eröffnungsbilanz aus einer Saldenliste gibt es hier nur für eine GmbH oder UG.";
const GEAENDERT = "Die Eröffnung sieht inzwischen anders aus. Gebucht wurde nichts, bitte neu lesen.";

export const balanceListSchema = z
  .object({
    file: z
      .object({
        name: z.string().trim().min(1).max(200),
        content: z.base64().min(4).max(MAX_DATEI).describe("Die Datei in base64, höchstens etwa 300 KB. Sie wird unverändert archiviert"),
      })
      .strict(),
    balances: z
      .array(
        z
          .object({
            account: z.string().regex(/^\d{4}$/, "Kontonummer mit vier Ziffern"),
            balance: cents.describe(`Saldo am Stichtag, im Soll positiv, im Haben negativ. ${CENTS}`),
            name: z.string().trim().min(1).max(100).optional().describe("Name des Kontos in der Datei, nur zum Vergleich"),
          })
          .strict(),
      )
      .min(2)
      .max(MAX_KONTEN)
      .describe("Was in der Datei steht: jedes Sachkonto mit Saldo genau einmal, auch die Erfolgskonten"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "BalanceList" });

export const openingOrderSchema = z
  .object({
    listId: z.uuid().describe("Kennung der abgegebenen Liste"),
    asOf: isoDate.describe("Stichtag der Liste: der letzte Tag eines Geschäftsjahres. Die Bücher beginnen am Tag danach"),
    mark: z.string().regex(/^[0-9a-f]{64}$/, "Marke der Liste, wie GET /wirtschaftsjahre/eroeffnung sie nennt"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "OpeningOrder" });

export const openingCancellationSchema = z.object({ person }).strict().register(requestSchemas, { id: "OpeningCancellation" });

export const balanceListStoredSchema = z
  .object({ id: z.uuid(), added: z.boolean().describe("false: Diese Datei war schon da, nichts geändert") })
  .register(responseSchemas, { id: "BalanceListStored" });

const listSchema = z.object({
  id: z.uuid(),
  file: z.string(),
  asOf: isoDate.describe("Vorschlag für den Stichtag: der letzte Tag des letzten abgelaufenen Geschäftsjahres"),
  date: isoDate.describe("Tag der Eröffnung bei diesem Stichtag"),
  mark: z.string().describe("Prüfwert über die Zeilen, zum Buchen mitzuschicken; der Stichtag geht nicht ein"),
  lines: z
    .array(
      z.object({
        account: z.string(),
        name: z.string(),
        listName: z
          .string()
          .nullable()
          .describe("Name des Kontos in der Datei, null ohne. Passt er nicht zu name, nutzte das frühere Programm einen anderen Kontenrahmen"),
        debit: cents,
        credit: cents,
      }),
    )
    .describe("Was gebucht würde"),
  result: cents.describe(`Ergebnis des letzten Jahres laut Liste, es steht schon im Vortrag. ${CENTS}`),
  balanceTotal: cents.describe(`Bilanzsumme, zum Vergleich mit dem Abschluss der Steuerberatung. ${CENTS}`),
  assets: cents.describe(`Anlagevermögen. Kaufdatum und Nutzungsdauer kennt haben danach noch nicht. ${CENTS}`),
  receivables: cents.describe(`Offene Forderungen aus Lieferungen und Leistungen. ${CENTS}`),
  payables: cents.describe(`Offene Verbindlichkeiten aus Lieferungen und Leistungen. ${CENTS}`),
  issues: z.array(z.string()).describe("Was das Buchen hindert, ein Satz je Punkt ohne Schlusspunkt"),
});

export const openingsSchema = z
  .object({
    openings: z
      .array(z.object({ id: z.uuid(), date: isoDate, file: z.string().nullable().describe("null bei einer Eröffnung von Hand") }))
      .describe("Gebuchte Eröffnungen, die nicht storniert sind"),
    lists: z.array(listSchema).describe(`Abgegebene Listen, die neuesten ${MAX_LISTEN}; leer, sobald eine Eröffnung gebucht ist`),
  })
  .register(responseSchemas, { id: "Openings" });

export const openingBookedSchema = z
  .object({ bookedNow: z.boolean().describe("true: mit diesem Aufruf gebucht; false: war es schon, nichts geändert") })
  .register(responseSchemas, { id: "OpeningBooked" });

export const openingCancelledSchema = z.object({ cancelled: z.literal(true) }).register(responseSchemas, { id: "OpeningCancelled" });

/** So stehen die Salden in archive_files.meta */
const gespeichert = z.object({
  juristaSaldenliste: z.array(z.object({ account: z.string(), balance: z.number().int(), name: z.string().optional() })),
});
type Salden = z.output<typeof gespeichert>["juristaSaldenliste"];

const istKapitalgesellschaft = (rechtsform: string) => rechtsform === "gmbh" || rechtsform === "ug";

/** Das letzte abgelaufene Geschäftsjahr und sein letzter Tag */
function letztesJahr(company: Firma, today: string): { jahr: number; asOf: string } {
  const jahr = wirtschaftsjahrZu(today, wirtschaftsjahrEinstellung(company)).jahr - 1;
  return { jahr, asOf: wirtschaftsjahrDerFirma(company, jahr).bis };
}

/** Abgegebene Listen, die neuesten zuerst, oder nur die eine */
async function saldenlisten(q: Q, listId?: string): Promise<{ id: string; file: string; balances: Salden }[]> {
  const f = schema.archiveFiles;
  const hatSalden = sql`${f.meta} ? 'juristaSaldenliste'`;
  const zeilen = await q
    .select({ id: f.id, file: f.filename, meta: f.meta })
    .from(f)
    .where(listId === undefined ? hatSalden : and(eq(f.id, listId), hatSalden))
    .orderBy(desc(f.uploadedAt), desc(f.id))
    .limit(MAX_LISTEN);
  return zeilen.map((zeile) => ({ id: zeile.id, file: zeile.file, balances: gespeichert.parse(zeile.meta).juristaSaldenliste }));
}

/** Eröffnungen, die gelten, mit der Datei, aus der sie entstanden */
async function eroeffnungen(q: Q) {
  const e = schema.journalEntries;
  const f = schema.archiveFiles;
  const gueltig = new Set((await activeOpenings(q)).map((one) => one.id));
  const zeilen = await q
    .select({ id: e.id, date: e.date, file: f.filename, listId: f.id })
    .from(e)
    .leftJoin(f, eq(f.id, e.sourceId))
    .where(eq(e.sourceType, "eroeffnung"))
    .orderBy(asc(e.date));
  return zeilen.filter((zeile) => gueltig.has(zeile.id));
}

/** Rechnet die Eröffnung zu einem Stichtag und nennt, was dagegen spricht; bucht nichts */
async function rechne(q: Q, balances: Salden, asOf: string, today: string) {
  const company = await loadCompany(q);
  const { kontenrahmen, rechtsform } = company;
  const schlussjahr = wirtschaftsjahrZu(asOf, wirtschaftsjahrEinstellung(company)).jahr;
  const date = wirtschaftsjahrDerFirma(company, schlussjahr + 1).von;
  const salden = balances.map(({ account, balance }) => ({ account, saldo: balance }));
  const report = abschluss(kontenrahmen, salden);
  const lines = datevOpeningLines(kontenrahmen, salden, [], rechtsform);
  const name = (account: string) => accountName(kontenrahmen, account);
  const inListe = new Map(balances.map((one) => [one.account, one.name ?? null]));
  const kapitalkonto = KAPITAL[kontenrahmen];
  const [davor, [offen], kapital] = await Promise.all([firstEntryBefore(q, date), activeOpenings(q), stammkapitalBis("9999-12-31", q)]);
  const issues = [
    ...(wirtschaftsjahrDerFirma(company, schlussjahr).bis === asOf ? [] : [`Der ${formatDate(asOf)} ist nicht der letzte Tag eines Geschäftsjahres`]),
    ...(date > today ? [`Das Geschäftsjahr nach dem ${formatDate(asOf)} hat noch nicht begonnen`] : []),
    ...(offen ? [`Es gibt schon eine Eröffnung vom ${formatDate(offen.date)}; vor einer anderen ist sie zu stornieren`] : []),
    ...(davor ? [`Vor dem ${formatDate(date)} gibt es schon Buchungen, die erste vom ${formatDate(davor)}`] : []),
    ...(!offen && kapital !== 0 ? [`Das Stammkapital steht schon mit ${formatEuro(kapital)} in den Büchern und zählte sonst doppelt`] : []),
    // Ohne es ließe wirtschaftsjahre.ts das Jahr später nicht abschließen
    ...(salden.some((one) => one.account === kapitalkonto && one.saldo < 0) ? [] : [`In der Liste fehlt das Stammkapital auf Konto ${kapitalkonto}`]),
    ...schlussbilanzIssues(report, name),
    ...datevOpeningIssues(lines, kontenrahmen, rechtsform, gewinnermittlungImJahr(company, schlussjahr + 1)),
  ];
  const stehtAuf = (account: string) => lines.filter((l) => l.account === account).reduce((summe, l) => summe + l.debit - l.credit, 0);
  return {
    date,
    mark: createHash("sha256")
      .update(JSON.stringify({ kontenrahmen, lines: lines.map((l) => [l.account, l.debit, l.credit]) }))
      .digest("hex"),
    lines: lines.map(({ account, debit, credit }) => ({
      account,
      name: name(account),
      listName: inListe.get(account) ?? null,
      debit,
      credit,
    })),
    result: report.jahresergebnis,
    balanceTotal: report.aktiva,
    assets: report.bilanz["aktiva.A"],
    receivables: stehtAuf(ACCOUNTS[kontenrahmen].forderungen),
    payables: 0 - stehtAuf(ACCOUNTS[kontenrahmen].verbindlichkeiten),
    issues,
  };
}

/**
 * Warum übernommene Anlagen den Abschluss hindern, sonst null. Die Eröffnung bucht nur ihren Wert. Abgeschrieben wird nur,
 * was im Anlagenverzeichnis steht; ohne diesen Punkt fehlte die AfA in jedem Jahr, und niemand würde gewarnt.
 * Geprüft wird je Konto, denn die AfA mindert das Konto, auf dem der Wert steht. Was sich nicht abnutzt, zählt nicht.
 */
export async function anlagenProblem(bis: string): Promise<string | null> {
  const stand = await anlagenStand();
  if (!stand || stand.date > bis) return null;
  const offen = stand.accounts.filter((konto) => konto.depreciable && konto.open !== 0);
  if (offen.length === 0) return null;
  const fehlt = offen.reduce((summe, konto) => summe + konto.open, 0);
  return (
    `Aus der Eröffnungsbilanz stehen Anlagen mit ${formatEuro(fehlt)} in den Büchern, zu denen Kaufdatum und Nutzungsdauer fehlen. ` +
    "Ohne diese Angaben fehlt ihre Abschreibung. Bitte tragen Sie sie unter „Anlagen aus früheren Büchern“ nach."
  );
}

async function listHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(balanceListSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { file, balances } = parsed.data;
  const company = await loadCompany();
  if (!istKapitalgesellschaft(company.rechtsform)) return fail("unprocessable", NUR_KAPITALGESELLSCHAFT);
  if (new Set(balances.map((one) => one.account)).size !== balances.length) {
    return fail("unprocessable", "Ein Konto steht mehrmals in der Liste.");
  }
  const bytes = Buffer.from(file.content, "base64");
  const sha256 = sha256Of(bytes);
  return withActor(akteur(request, parsed.data.person), async (tx): Promise<ApiResult> => {
    const f = schema.archiveFiles;
    const [vorher] = await tx.select({ id: f.id, meta: f.meta }).from(f).where(eq(f.sha256, sha256));
    if (vorher) {
      return gespeichert.safeParse(vorher.meta).success
        ? ok({ id: vorher.id, added: false } satisfies z.output<typeof balanceListStoredSchema>)
        : fail("unprocessable", "Diese Datei liegt schon im Archiv, aber nicht als Saldenliste.");
    }
    await storeFile(bytes, tx);
    const id = await archiviereDatei(tx, {
      bytes,
      sha256,
      filename: file.name,
      kind: "sonstiges",
      year: letztesJahr(company, request.today).jahr,
      note: "Saldenliste der früheren Buchhaltung",
      meta: { juristaSaldenliste: balances },
    });
    return ok({ id, added: true } satisfies z.output<typeof balanceListStoredSchema>);
  });
}

async function openingsHandler(request: ApiRequest): Promise<ApiResult> {
  const openings = (await eroeffnungen(db)).map(({ id, date, file }) => ({ id, date, file }));
  const company = await loadCompany();
  const lists: z.output<typeof listSchema>[] = [];
  if (openings.length === 0 && istKapitalgesellschaft(company.rechtsform)) {
    const { asOf } = letztesJahr(company, request.today);
    for (const { id, file, balances } of await saldenlisten(db)) {
      lists.push({ id, file, asOf, ...(await rechne(db, balances, asOf, request.today)) });
    }
  }
  return ok({ openings, lists } satisfies z.output<typeof openingsSchema>);
}

async function bookHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(openingOrderSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { listId, asOf, mark } = parsed.data;
  return withActor(akteur(request, parsed.data.person), async (tx): Promise<ApiResult> => {
    // Reihenfolge der Sperren wie bei der Eröffnung aus dem DATEV-Stapel: erst die Kasse, dann die Hash-Kette
    await lockCash(tx);
    await lockOpenings(tx);
    const [liste] = await saldenlisten(tx, listId);
    if (!liste) return notFound("Saldenliste nicht gefunden.");
    // Ohne Antwort wiederholt der Aufrufer
    if ((await eroeffnungen(tx)).some((one) => one.listId === listId)) {
      return ok({ bookedNow: false } satisfies z.output<typeof openingBookedSchema>);
    }
    const books = await openBooks(tx);
    if (!istKapitalgesellschaft(books.rechtsform)) return fail("unprocessable", NUR_KAPITALGESELLSCHAFT);
    const stand = await rechne(tx, liste.balances, asOf, request.today);
    if (stand.mark !== mark) return fail("conflict", GEAENDERT);
    if (stand.issues.length > 0) return fail("unprocessable", `${stand.issues.join(". ")}.`);
    await post(tx, books, {
      date: stand.date,
      description: `Eröffnung aus der Saldenliste zum ${formatDate(asOf)}`,
      sourceType: "eroeffnung",
      sourceId: liste.id,
      lines: manualPosting(stand.lines.map(({ account, debit, credit }) => ({ account, debit, credit }))),
    });
    return ok({ bookedNow: true } satisfies z.output<typeof openingBookedSchema>);
  });
}

async function cancelHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(openingCancellationSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  if (!(await activeOpenings()).some((one) => one.id === id)) return notFound("Eröffnung nicht gefunden oder schon storniert.");
  const anlagen = await anlagenStand();
  // Sie blieben sonst ohne Gegenwert stehen, und ihre erste AfA buchte den Wert von selbst wieder ein
  if (anlagen?.id === id && anlagen.accounts.some((konto) => konto.entered !== 0)) {
    return fail("unprocessable", "Zu dieser Eröffnung sind schon Anlagen erfasst. Bitte entfernen Sie diese zuerst.");
  }
  // Ihre Forderung oder Verbindlichkeit stünde danach in keiner Buchung mehr
  if ((await uebernommeneForderungen()) !== 0 || (await uebernommeneVerbindlichkeiten()) !== 0) {
    return fail("unprocessable", "Aus der Zeit vor dieser Eröffnung sind schon Rechnungen übernommen. Sie lässt sich deshalb nicht mehr zurücknehmen.");
  }
  // Wie die Oberfläche: Enthält die Eröffnung einen Kassenbestand, muss das Kassenbuch auch ohne ihn aufgehen (B7980)
  await reverseManualEntry(akteur(request, parsed.data.person), id, checkCashReversal, request.today);
  return ok({ cancelled: true } satisfies z.output<typeof openingCancelledSchema>);
}

export const OPENING_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/wirtschaftsjahre/saldenlisten",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Saldenliste der früheren Buchhaltung abgeben",
    description:
      "Nur für GmbH und UG: legt die Datei mit ihren gelesenen Salden ins Archiv. Dort wartet sie, bis ein Mensch die Eröffnung bucht. " +
      "Gebucht wird nichts, und dieselbe Datei noch einmal ändert nichts. Für berichtigte Salden braucht es eine neue Datei.",
    requestBody: "BalanceList",
    responses: { 200: { schema: "BalanceListStored", description: "Archiviert (oder war es schon)" } },
    errors: { 422: "Keine GmbH oder UG, oder ein Konto steht mehrmals in der Liste; nichts archiviert" },
    handler: listHandler,
  },
  {
    method: "GET",
    path: "/wirtschaftsjahre/eroeffnung",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Eröffnungsbilanz und wartende Saldenlisten",
    description:
      "Nennt gebuchte Eröffnungen. Gibt es keine, nennt der Aufruf zu jeder abgegebenen Liste die Zeilen, die gebucht würden, und was dagegen spricht. Liest nur.",
    responses: { 200: { schema: "Openings", description: "Eröffnungen und Listen" } },
    handler: openingsHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/eroeffnung",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Eröffnungsbilanz aus einer Saldenliste buchen",
    description:
      "Bucht alle Bestandskonten der Liste am ersten Tag des folgenden Geschäftsjahres, das Ergebnis steht im Gewinn- oder Verlustvortrag. " +
      "Gebucht wird nur, was die Marke beschreibt. Zu übernommenen Anlagen fehlen danach Kaufdatum und Nutzungsdauer, bis dahin lässt sich das Jahr nicht abschließen.",
    requestBody: "OpeningOrder",
    responses: { 200: { schema: "OpeningBooked", description: "Gebucht (oder war es schon)" } },
    errors: {
      409: "Die Zeilen haben sich seit dem Lesen geändert; nichts gebucht",
      422: "Etwas hindert die Eröffnung, die Antwort nennt jeden Punkt; nichts gebucht",
    },
    handler: bookHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/eroeffnung/{id}/stornieren",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Eröffnungsbilanz stornieren",
    description: "Bucht die Eröffnung mit einer Gegenbuchung am selben Tag zurück. Danach lässt sich eine andere Liste buchen.",
    requestBody: "OpeningCancellation",
    responses: { 200: { schema: "OpeningCancelled", description: "Storniert" } },
    errors: {
      422: "Ohne ihren Kassenbestand würde die Kasse negativ, Anlagen oder alte Rechnungen bauen auf ihr auf oder das Jahr ist abgeschlossen; nichts gebucht",
    },
    handler: cancelHandler,
  },
];
