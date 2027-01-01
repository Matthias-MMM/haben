import { abschluss, ASSET_ACCOUNTS, ASSET_KIND_KEYS, assetAccount, formatEuro, inCents, wirtschaftsjahrZu, type Kontenrahmen } from "@haben/core";
import { asc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import { formatDate } from "../../../lib/format.ts";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { UserError } from "../../errors.ts";
import { accountName, activeOpenings, deleteAsset, listAssets, lockOpenings, uebernehmeAnlage } from "../buchhaltung/index.ts";
import { loadCompany, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Kaufdatum, Kosten und Nutzungsdauer zu Anlagen, deren Wert mit der
 * Eröffnungsbilanz aus einer Saldenliste kam (eroeffnung.ts). Mit dem Recht jahr:abschliessen.
 *
 * Gebucht wird hier nichts. Weil die Eröffnung auf eine archivierte Datei zeigt und nach dem Kauf liegt, verweist Haben bei der
 * ersten AfA auf sie, statt den Wert noch einmal gegen 9000 zu buchen (stapelOpeningCovering).
 *
 * Die Anlage behält das Konto, auf dem ihr Wert steht. Haben kennt je Art nur ein Konto; mit diesem schriebe es sonst auf einem
 * Konto ab, das in der Eröffnung leer ist.
 */

type Q = Db | Tx;
type Art = (typeof ASSET_KIND_KEYS)[number];

const cents = inCents(z.number().int());
const positiv = inCents(z.number().int().min(1).max(100_000_000_00));
/** Davor ist es ein Tippfehler */
const FRUEHESTENS = "1950-01-01";
const GEAENDERT = "Zu diesem Konto ist inzwischen etwas anderes erfasst. Geändert wurde nichts, bitte neu lesen.";

/** Lkw haben ein eigenes Konto, Haben ordnet Fahrzeugen nur das für Pkw zu */
const LKW: Record<Kontenrahmen, string> = { SKR03: "0350", SKR04: "0540" };

/** Grund und Boden, unbebaute Grundstücke und Finanzanlagen nutzen sich nicht ab (§ 253 Abs. 3 HGB) */
const OHNE_AFA: Record<Kontenrahmen, (konto: number) => boolean> = {
  SKR03: (konto) => konto === 65 || konto === 85 || (konto >= 500 && konto <= 599),
  SKR04: (konto) => konto === 215 || konto === 235 || (konto >= 800 && konto <= 999),
};

export const takenOverAssetSchema = z
  .object({
    account: z
      .string()
      .regex(/^\d{4}$/, "Kontonummer mit vier Ziffern")
      .describe("Anlagekonto aus der Eröffnung, auf dem der Wert steht"),
    name: z.string().trim().min(1).max(200),
    acquiredOn: isoDate.describe("Tag des Kaufs, vor dem Beginn der Bücher"),
    cost: positiv.describe(`Anschaffungskosten ohne abziehbare Vorsteuer. ${CENTS}`),
    lifeMonths: z.number().int().min(1).max(600).optional().describe("Nutzungsdauer in Monaten ab dem Kauf; nur beim Sammelposten nicht nötig"),
    method: z.enum(["linear", "degressiv"]).describe("degressiv: mit dem Höchstsatz für den Tag des Kaufs. Beim Sammelposten ohne Wirkung"),
    bookValue: positiv.describe(`Restbuchwert zum Beginn der Bücher, höchstens open des Kontos. ${CENTS}`),
    open: cents.describe("open des Kontos, wie es dem Menschen gezeigt wurde. Weicht es vom heutigen ab, kommt 409 und nichts wird erfasst"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "TakenOverAsset" });

export const takenOverAssetRemovalSchema = z.object({ person }).strict().register(requestSchemas, { id: "TakenOverAssetRemoval" });

export const takenOverAssetsSchema = z
  .object({
    date: isoDate.nullable().describe("Tag der Eröffnung; null, solange keine aus einer Saldenliste gebucht ist"),
    accounts: z
      .array(
        z.object({
          account: z.string(),
          name: z.string(),
          balance: cents.describe(`Wert laut Eröffnung. ${CENTS}`),
          entered: cents.describe(`Davon mit Angaben erfasst. ${CENTS}`),
          open: cents.describe(`Noch ohne Angaben. ${CENTS}`),
          depreciable: z.boolean().describe("false: nutzt sich nicht ab, Angaben sind nicht nötig"),
          pool: z.boolean().describe("true: Sammelposten, ohne Nutzungsdauer"),
        }),
      )
      .describe("Anlagekonten der Eröffnung"),
    assets: z
      .array(
        z.object({
          id: z.uuid(),
          account: z.string(),
          name: z.string(),
          acquiredOn: isoDate,
          cost: cents,
          lifeMonths: z.number().int().nullable(),
          bookValue: cents,
          firstYear: cents.nullable().describe(`Abschreibung im ersten Jahr dieser Bücher, zum Vergleich mit dem früheren Verzeichnis. ${CENTS}`),
          removable: z.boolean().describe("false: Es ist schon eine Abschreibung gebucht"),
        }),
      )
      .describe("Erfasste Anlagen"),
  })
  .register(responseSchemas, { id: "TakenOverAssets" });

export const takenOverAssetStoredSchema = z.object({ id: z.uuid() }).register(responseSchemas, { id: "TakenOverAssetStored" });

export const takenOverAssetRemovedSchema = z.object({ removed: z.literal(true) }).register(responseSchemas, { id: "TakenOverAssetRemoved" });

/** Anlagekonten der geltenden Eröffnung aus einer Datei und was dazu erfasst ist; null ohne eine solche Eröffnung */
export async function anlagenStand(q: Q = db) {
  const eroeffnung = (await activeOpenings(q)).find((one) => one.ausStapel);
  if (!eroeffnung) return null;
  const l = schema.journalLines;
  const a = schema.assets;
  const company = await loadCompany(q);
  const { kontenrahmen } = company;
  const zeilen = await q
    .select({ account: l.account, saldo: sql<number>`sum(${l.debit} - ${l.credit})`.mapWith(Number) })
    .from(l)
    .where(eq(l.entryId, eroeffnung.id))
    .groupBy(l.account)
    .orderBy(asc(l.account));
  const erfasst = await q
    .select({ account: a.account, betrag: sql<number>`sum(${a.openingBookValue})`.mapWith(Number) })
    .from(a)
    .where(isNotNull(a.openingDate))
    .groupBy(a.account);
  const betraege = new Map(erfasst.map((one) => [one.account, one.betrag]));
  const accounts = zeilen.flatMap((zeile) => {
    const balance = abschluss(kontenrahmen, [zeile]).bilanz["aktiva.A"];
    if (balance === 0) return [];
    const entered = betraege.get(zeile.account) ?? 0;
    return [
      {
        account: zeile.account,
        name: accountName(kontenrahmen, zeile.account),
        balance,
        entered,
        open: balance - entered,
        depreciable: !OHNE_AFA[kontenrahmen](Number(zeile.account)),
        pool: zeile.account === ASSET_ACCOUNTS[kontenrahmen].sammelposten,
      },
    ];
  });
  return {
    id: eroeffnung.id,
    date: eroeffnung.date,
    jahr: wirtschaftsjahrZu(eroeffnung.date, wirtschaftsjahrEinstellung(company)).jahr,
    kontenrahmen,
    accounts,
  };
}

/** Art der Anlage zu ihrem Konto; davon hängt ab, auf welches Aufwandskonto die AfA geht */
function artZuKonto(kontenrahmen: Kontenrahmen, account: string): Art {
  if (account === LKW[kontenrahmen]) return "kfz";
  return ASSET_KIND_KEYS.find((art) => assetAccount(art, "linear", kontenrahmen) === account) ?? "sonstiges";
}

type Auftrag = z.output<typeof takenOverAssetSchema>;

/** Woran die Angaben scheitern, sonst null */
function hindernis(auftrag: Auftrag, date: string, sammelposten: boolean): string | null {
  const { acquiredOn, bookValue, cost, open, lifeMonths } = auftrag;
  if (acquiredOn >= date) return `Der Kauf muss vor dem Beginn der Bücher am ${formatDate(date)} liegen. Spätere Käufe kommen mit ihrem Beleg.`;
  if (acquiredOn < FRUEHESTENS) return "Das Kaufdatum liegt zu weit zurück. Bitte prüfen Sie das Jahr.";
  if (bookValue > cost) return "Der Restbuchwert ist höher als die Anschaffungskosten.";
  if (bookValue > open) return `Auf diesem Konto sind nur noch ${formatEuro(open)} ohne Angaben. Der Restbuchwert darf nicht höher sein.`;
  if (!sammelposten && lifeMonths === undefined) return "Es fehlt die Nutzungsdauer.";
  return null;
}

async function listHandler(): Promise<ApiResult> {
  const stand = await anlagenStand();
  if (!stand) return ok({ date: null, accounts: [], assets: [] } satisfies z.output<typeof takenOverAssetsSchema>);
  const assets = (await listAssets(stand.jahr))
    .filter((one) => one.openingDate !== null)
    .map((one) => ({
      id: one.id,
      account: one.account,
      name: one.name,
      acquiredOn: one.acquisitionDate,
      cost: one.cost,
      lifeMonths: one.usefulLifeMonths,
      bookValue: one.openingBookValue ?? 0,
      firstYear: one.year?.depreciation ?? null,
      removable: one.editable,
    }));
  return ok({ date: stand.date, accounts: stand.accounts, assets } satisfies z.output<typeof takenOverAssetsSchema>);
}

async function addHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(takenOverAssetSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const auftrag = parsed.data;
  return withActor(akteur(request, auftrag.person), async (tx): Promise<ApiResult> => {
    // Zwei Aufrufe im selben Moment sähen sonst beide denselben offenen Betrag
    await lockOpenings(tx);
    const stand = await anlagenStand(tx);
    if (!stand) return fail("unprocessable", "Es ist keine Eröffnungsbilanz aus einer Saldenliste gebucht.");
    const { kontenrahmen } = stand;
    const konto = stand.accounts.find((one) => one.account === auftrag.account);
    if (!konto) return fail("unprocessable", `Auf Konto ${auftrag.account} steht in der Eröffnungsbilanz keine Anlage.`);
    if (!konto.depreciable) return fail("unprocessable", `Was auf Konto ${auftrag.account} steht, nutzt sich nicht ab. Angaben sind nicht nötig.`);
    if (konto.open !== auftrag.open) return fail("conflict", GEAENDERT);
    const sammelposten = konto.pool;
    const grund = hindernis(auftrag, stand.date, sammelposten);
    if (grund) return fail("unprocessable", grund);

    const kind = artZuKonto(kontenrahmen, auftrag.account);
    const method = sammelposten ? "sammelposten" : auftrag.method;
    const { id } = await uebernehmeAnlage(tx, {
      name: auftrag.name,
      kind,
      method,
      acquisitionDate: auftrag.acquiredOn,
      cost: auftrag.cost,
      usefulLifeMonths: sammelposten ? null : (auftrag.lifeMonths ?? null),
      degressiveRate: null,
      linearFromYear: null,
      memoValue: false,
      openingDate: stand.date,
      openingBookValue: auftrag.bookValue,
      disposalDate: null,
      disposalWithdrawal: null,
      privateUse: null,
      note: "Aus der Eröffnungsbilanz übernommen",
    });
    if (assetAccount(kind, method, kontenrahmen) !== auftrag.account) {
      await tx.update(schema.assets).set({ account: auftrag.account }).where(eq(schema.assets.id, id));
    }
    // Ohne Plan bräche die AfA des ganzen Jahres ab, und zwar erst beim Abschluss. Der Fehler nimmt die Anlage wieder heraus.
    const plan = (await listAssets(stand.jahr, tx)).find((one) => one.id === id);
    if (plan?.afaPlanFehler) throw new UserError(`Mit diesen Angaben lässt sich keine Abschreibung berechnen: ${plan.afaPlanFehler}`);
    return ok({ id } satisfies z.output<typeof takenOverAssetStoredSchema>);
  });
}

async function removeHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(takenOverAssetRemovalSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const id = request.params.id!;
  const a = schema.assets;
  const [anlage] = await db.select({ openingDate: a.openingDate }).from(a).where(eq(a.id, id));
  if (!anlage?.openingDate) return notFound("Übernommene Anlage nicht gefunden.");
  // Lehnt selbst ab, sobald eine Abschreibung gebucht ist
  await deleteAsset(akteur(request, parsed.data.person), id);
  return ok({ removed: true } satisfies z.output<typeof takenOverAssetRemovedSchema>);
}

export const OPENING_ASSET_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/wirtschaftsjahre/eroeffnung/anlagen",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Anlagen aus der Eröffnungsbilanz",
    description: "Nennt je Anlagekonto der Eröffnung, welcher Wert noch ohne Kaufdatum und Nutzungsdauer ist, und die schon erfassten Anlagen. Liest nur.",
    responses: { 200: { schema: "TakenOverAssets", description: "Konten und Anlagen" } },
    handler: listHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/eroeffnung/anlagen",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Übernommene Anlage erfassen",
    description:
      "Trägt eine Anlage mit Kaufdatum, Kosten und Restbuchwert ins Anlagenverzeichnis ein. Gebucht wird nichts, ihr Wert steht schon in der Eröffnung. " +
      "Solange auf einem Konto etwas ohne Angaben ist, lässt sich das Jahr nicht abschließen.",
    requestBody: "TakenOverAsset",
    responses: { 200: { schema: "TakenOverAssetStored", description: "Erfasst" } },
    errors: {
      409: "Zu dem Konto ist inzwischen etwas anderes erfasst; nichts geändert",
      422: "Keine Eröffnung, oder die Angaben passen nicht; nichts geändert",
    },
    handler: addHandler,
  },
  {
    method: "POST",
    path: "/wirtschaftsjahre/eroeffnung/anlagen/{id}/entfernen",
    scope: "jahr:abschliessen",
    tag: "Übersicht",
    summary: "Übernommene Anlage entfernen",
    description: "Nimmt eine falsch erfasste Anlage aus dem Verzeichnis, solange keine Abschreibung für sie gebucht ist.",
    requestBody: "TakenOverAssetRemoval",
    responses: { 200: { schema: "TakenOverAssetRemoved", description: "Entfernt" } },
    errors: { 422: "Für die Anlage ist schon gebucht; nichts geändert" },
    handler: removeHandler,
  },
];
