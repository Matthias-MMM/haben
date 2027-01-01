import { ASSET_ACCOUNTS } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

const FEHLT = "00000000-0000-4000-8000-000000000000";
const PERSON = "Erika Muster (user_7)";
const EROEFFNUNG = "/wirtschaftsjahre/eroeffnung";
const ANLAGEN = `${EROEFFNUNG}/anlagen`;
const POOL = ASSET_ACCOUNTS.SKR03.sammelposten;
/** Saldenliste einer erfundenen UG vor dem Abschluss: 7.500,00 € Gewinn, zusammen null */
const SALDEN: Record<string, number> = {
  "0420": 150_000,
  "0800": -100_000,
  "0860": -200_000,
  "1200": 900_000,
  "4930": 250_000,
  "8400": -1_000_000,
};
/** 3 von 13 Jahren sind um: 130.000 Cent zu 10.000 im Jahr lassen 100.000 übrig */
const TISCH = {
  account: "0420",
  name: "Schreibtisch",
  acquiredOn: "2023-01-01",
  cost: 130_000,
  lifeMonths: 156,
  method: "linear",
  bookValue: 100_000,
  open: 150_000,
  person: PERSON,
};
/** Die Hälfte von 5 Jahren ist um */
const REGAL = { ...TISCH, name: "Regal", acquiredOn: "2023-07-01", cost: 100_000, lifeMonths: 60, bookValue: 50_000, open: 50_000 };
const HINDERNISSE: { fall: string; auftrag: Record<string, unknown>; grund: string }[] = [
  { fall: "der Kauf liegt nach dem Beginn der Bücher", auftrag: { ...TISCH, acquiredOn: "2026-01-01" }, grund: "vor dem Beginn" },
  { fall: "der Restbuchwert übersteigt die Kosten", auftrag: { ...TISCH, cost: 99_999 }, grund: "höher als die Anschaffungskosten" },
  { fall: "der Restbuchwert übersteigt den Wert des Kontos", auftrag: { ...TISCH, cost: 200_000, bookValue: 150_001 }, grund: "nur noch" },
  { fall: "die Nutzungsdauer fehlt", auftrag: { ...TISCH, lifeMonths: undefined }, grund: "Nutzungsdauer" },
  { fall: "auf dem Konto steht keine Anlage", auftrag: { ...TISCH, account: "1200" }, grund: "keine Anlage" },
];

type Konto = { account: string; open: number; depreciable: boolean; pool: boolean };
type Stand = { date: string | null; accounts: Konto[]; assets: { id: string; account: string; firstYear: number | null; removable: boolean }[] };

/** Zusatz von JuristaLabs: Angaben zu Anlagen aus der Eröffnungsbilanz. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Übernommene Anlagen über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, archive_files, assets, journal_lines, journal_entries, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen, rechtsform) values (1, 'Testfirma', 'soll', 'SKR03', 'ug')`;
    await mcp.setMcpEnabled(actor, true);
  });

  /** Ohne `body` ein GET, sonst ein POST */
  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[] = ["jahr:abschliessen"]) {
    const { token } = await mcp.createMcpToken({ name: "Anlagen", days: 30, scopes }, new Date(), actor);
    return async (path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Bucht die Eröffnung am Tag nach `asOf` */
  async function eroeffnet(rufen: Rufen, mehr: Record<string, number> = {}, asOf = "2025-12-31") {
    const balances = Object.entries({ ...SALDEN, ...mehr }).map(([account, balance]) => ({ account, balance }));
    const file = { name: "Saldenliste.csv", content: Buffer.from(JSON.stringify(balances)).toString("base64") };
    const abgabe = await rufen("/wirtschaftsjahre/saldenlisten", { file, balances, person: PERSON });
    expect(abgabe.status, JSON.stringify(abgabe.json)).toBe(200);
    const { lists } = (await rufen(EROEFFNUNG)).json as unknown as { lists: { id: string; mark: string }[] };
    const liste = lists[0]!;
    const gebucht = await rufen(EROEFFNUNG, { listId: liste.id, asOf, mark: liste.mark, person: PERSON });
    expect(gebucht.status, JSON.stringify(gebucht.json)).toBe(200);
  }

  async function stand(rufen: Rufen) {
    const { status, json } = await rufen(ANLAGEN);
    expect(status, JSON.stringify(json)).toBe(200);
    return json as unknown as Stand;
  }

  /** Was den Abschluss des Jahres 2025 hindert */
  async function hindert(rufen: Rufen) {
    const { json } = await rufen("/wirtschaftsjahre");
    const jahre = json.data as { year: number; issues: { blocking: boolean; text: string }[] }[];
    const jahr = jahre.find((one) => one.year === 2025);
    expect(jahr, JSON.stringify(json)).toBeDefined();
    return jahr!.issues
      .filter((punkt) => punkt.blocking)
      .map((punkt) => punkt.text)
      .join(" ");
  }

  it("erfasst Anlagen einzeln, jede nur einmal, und bucht dabei nichts", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen);
    const vorher = await stand(rufen);
    expect(vorher.date).toBe("2026-01-01");
    expect(vorher.accounts).toMatchObject([{ account: "0420", open: 150_000, depreciable: true, pool: false }]);
    expect(vorher.assets).toEqual([]);

    const erste = await rufen(ANLAGEN, TISCH);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect((await rufen(ANLAGEN, TISCH)).status).toBe(409);
    const zweite = await rufen(ANLAGEN, REGAL);
    expect(zweite.status, JSON.stringify(zweite.json)).toBe(200);

    const danach = await stand(rufen);
    expect(danach.accounts).toMatchObject([{ account: "0420", open: 0 }]);
    expect(danach.assets.map((one) => one.firstYear ?? 0).sort((a, b) => a - b)).toEqual([10_000, 20_000]);
    expect(danach.assets.every((one) => one.account === "0420" && one.removable)).toBe(true);
    const [buchungen] = await sql`select count(*)::int as n from journal_entries`;
    expect(buchungen!.n).toBe(1);
  });

  it.each(HINDERNISSE)("erfasst nichts, wenn gilt: $fall", async ({ auftrag, grund }) => {
    const rufen = await aufrufer();
    await eroeffnet(rufen);
    const antwort = await rufen(ANLAGEN, auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
    expect((await stand(rufen)).assets).toEqual([]);
  });

  it("nimmt einen Sammelposten ohne Nutzungsdauer", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen, { [POOL]: 48_000, "1200": 852_000 });
    const konto = (await stand(rufen)).accounts.find((one) => one.account === POOL);
    expect(konto).toMatchObject({ open: 48_000, pool: true });
    const { lifeMonths: _, ...ohneDauer } = TISCH;
    const auftrag = { ...ohneDauer, account: POOL, name: "Sammelposten 2024", acquiredOn: "2024-03-01", cost: 80_000, bookValue: 48_000, open: 48_000 };
    const antwort = await rufen(ANLAGEN, auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
  });

  it("gibt die Eröffnung erst frei, wenn ihre Anlagen entfernt sind", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen);
    expect((await rufen(ANLAGEN, TISCH)).status).toBe(200);
    const { openings } = (await rufen(EROEFFNUNG)).json as unknown as { openings: { id: string }[] };
    const storno = `${EROEFFNUNG}/${openings[0]!.id}/stornieren`;
    expect((await rufen(storno, { person: PERSON })).status).toBe(422);

    const [anlage] = (await stand(rufen)).assets;
    expect((await rufen(`${ANLAGEN}/${FEHLT}/entfernen`, { person: PERSON })).status).toBe(404);
    expect((await rufen(`${ANLAGEN}/${anlage!.id}/entfernen`, { person: PERSON })).json).toEqual({ removed: true });
    expect((await stand(rufen)).accounts).toMatchObject([{ account: "0420", open: 150_000 }]);
    expect((await rufen(storno, { person: PERSON })).status).toBe(200);
    expect(await stand(rufen)).toEqual({ date: null, accounts: [], assets: [] });
    expect((await rufen(ANLAGEN, TISCH)).status).toBe(422);
  });

  it("sperrt den Abschluss nur, solange Angaben fehlen", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen, {}, "2024-12-31");
    expect(await hindert(rufen)).toContain("Kaufdatum und Nutzungsdauer");
    // Die Hälfte von 10 Jahren ist um
    const auftrag = { ...TISCH, acquiredOn: "2020-01-01", cost: 300_000, lifeMonths: 120, bookValue: 150_000 };
    const antwort = await rufen(ANLAGEN, auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(await hindert(rufen)).not.toContain("Kaufdatum und Nutzungsdauer");
  });

  it("verlangt für ein unbebautes Grundstück keine Angaben", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen, { "0420": 0, "0065": 150_000 }, "2024-12-31");
    expect((await stand(rufen)).accounts).toMatchObject([{ account: "0065", open: 150_000, depreciable: false }]);
    expect(await hindert(rufen)).not.toContain("Kaufdatum und Nutzungsdauer");
    expect((await rufen(ANLAGEN, { ...TISCH, account: "0065" })).status).toBe(422);
  });

  it("lehnt fremde Rechte und unvollständige Aufträge ab", async () => {
    const rufen = await aufrufer();
    await eroeffnet(rufen);
    const lesen = await aufrufer(["bank:lesen"]);
    expect((await lesen(ANLAGEN)).status).toBe(403);
    expect((await lesen(ANLAGEN, TISCH)).status).toBe(403);
    expect((await rufen(ANLAGEN, { ...TISCH, person: undefined })).status).toBe(400);
    expect((await stand(rufen)).assets).toEqual([]);
  });
});
