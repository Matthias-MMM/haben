import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

const FEHLT = "00000000-0000-4000-8000-000000000000";
const PERSON = "Erika Muster (user_7)";
const LISTEN = "/wirtschaftsjahre/saldenlisten";
const EROEFFNUNG = "/wirtschaftsjahre/eroeffnung";
/** Saldenliste einer erfundenen UG vor dem Abschluss: 8.095,00 € Gewinn, zusammen null */
const SALDEN: Record<string, number> = {
  "0420": 150_000,
  "0800": -100_000,
  "0860": -200_000,
  "1200": 900_000,
  "1400": 119_000,
  "1600": -59_500,
  "4930": 190_500,
  "8400": -1_000_000,
};
/** Was daraus gebucht wird, im Haben positiv */
const EROEFFNET = { "0420": -150_000, "0800": 100_000, "0860": 1_009_500, "1200": -900_000, "1400": -119_000, "1600": 59_500 };
/** Mit eigenem Typ: Jeder Fall ändert andere Konten, sonst hielte TypeScript die übrigen für undefined */
const HINDERNISSE: { fall: string; mehr: Record<string, number>; asOf: string; grund: string }[] = [
  { fall: "Soll und Haben sind nicht gleich", mehr: { "1200": 900_100 }, asOf: "2025-12-31", grund: "geht nicht auf" },
  { fall: "das Stammkapital fehlt", mehr: { "0800": 0, "0860": -300_000 }, asOf: "2025-12-31", grund: "fehlt das Stammkapital" },
  { fall: "der Stichtag liegt mitten im Jahr", mehr: {}, asOf: "2025-06-30", grund: "letzte Tag" },
  { fall: "das neue Jahr hat noch nicht begonnen", mehr: {}, asOf: "2098-12-31", grund: "noch nicht begonnen" },
];

type Zeile = { account: string; name: string; listName: string | null };
type Liste = { id: string; asOf: string; date: string; mark: string; lines: Zeile[]; issues: string[] };
type Stand = { openings: { id: string; date: string; file: string | null }[]; lists: Liste[] };

/** Zusatz von JuristaLabs: Eröffnungsbilanz aus der Saldenliste der früheren Buchhaltung. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Eröffnungsbilanz über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    buchhaltung = await import("../buchhaltung/index.ts");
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
    const { token } = await mcp.createMcpToken({ name: "Eröffnung", days: 30, scopes }, new Date(), actor);
    return async (path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  function abgabe(salden = SALDEN) {
    const balances = Object.entries(salden).map(([account, balance]) => ({ account, balance, name: `Name ${account}` }));
    const text = balances.map(({ account, balance }) => `${account};${balance}`).join("\n");
    return { file: { name: "Saldenliste.csv", content: Buffer.from(text).toString("base64") }, balances, person: PERSON };
  }

  async function stand(rufen: Rufen) {
    const { status, json } = await rufen(EROEFFNUNG);
    expect(status, JSON.stringify(json)).toBe(200);
    return json as unknown as Stand;
  }

  /** Gibt eine Liste ab und liefert, was haben daraus buchen würde */
  async function abgegeben(rufen: Rufen, salden = SALDEN) {
    const antwort = await rufen(LISTEN, abgabe(salden));
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    const liste = (await stand(rufen)).lists.find((one) => one.id === antwort.json.id);
    expect(liste).toBeDefined();
    return liste!;
  }

  const auftrag = ({ id, mark }: Liste, asOf = "2025-12-31") => ({ listId: id, asOf, mark, person: PERSON });

  /** Konten mit Saldo, im Haben positiv */
  async function salden() {
    const rows = await sql`select account, sum(credit - debit)::int as betrag from journal_lines group by account having sum(credit - debit) <> 0`;
    return Object.fromEntries(rows.map((row) => [row.account as string, row.betrag as number]));
  }

  it("zeigt die Zeilen, bucht sie genau einmal und archiviert die Datei", async () => {
    const rufen = await aufrufer();
    const liste = await abgegeben(rufen);
    expect((await rufen(LISTEN, abgabe())).json).toEqual({ id: liste.id, added: false });
    expect(liste.issues).toEqual([]);
    expect(liste).toMatchObject({ result: 809_500, balanceTotal: 1_169_000, assets: 150_000, receivables: 119_000, payables: 59_500 });
    // Object.keys stellt „1200“ vor „0420“, deshalb zählt hier keine Reihenfolge
    expect(liste.lines.map((line) => line.account).sort()).toEqual(Object.keys(EROEFFNET).sort());
    expect(liste.lines.every((line) => line.name !== "")).toBe(true);
    expect(liste.lines.every((line) => line.listName === `Name ${line.account}`)).toBe(true);

    expect((await rufen(EROEFFNUNG, { ...auftrag(liste), mark: "0".repeat(64) })).status).toBe(409);
    expect(await salden()).toEqual({});
    const erste = await rufen(EROEFFNUNG, auftrag(liste));
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toEqual({ bookedNow: true });
    expect((await rufen(EROEFFNUNG, auftrag(liste))).json).toEqual({ bookedNow: false });
    expect(await salden()).toEqual(EROEFFNET);

    const danach = await stand(rufen);
    expect(danach.lists).toEqual([]);
    expect(danach.openings).toMatchObject([{ date: "2026-01-01", file: "Saldenliste.csv" }]);
    // Nur so gilt sie in haben als eine, die Anlagen und offene Posten schon enthält
    expect(await buchhaltung.activeOpenings()).toMatchObject([{ date: "2026-01-01", ausStapel: true }]);
  });

  it("macht nach dem Stornieren Platz für eine berichtigte Liste", async () => {
    const rufen = await aufrufer();
    expect((await rufen(EROEFFNUNG, auftrag(await abgegeben(rufen)))).status).toBe(200);
    const [eroeffnung] = (await stand(rufen)).openings;
    const storno = `${EROEFFNUNG}/${eroeffnung!.id}/stornieren`;
    const antwort = await rufen(storno, { person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(await salden()).toEqual({});
    expect((await rufen(storno, { person: PERSON })).status).toBe(404);

    const berichtigt = await abgegeben(rufen, { ...SALDEN, "1200": 910_000, "8400": -1_010_000 });
    expect(berichtigt.issues).toEqual([]);
    expect((await rufen(EROEFFNUNG, auftrag(berichtigt))).json).toEqual({ bookedNow: true });
    expect(await salden()).toMatchObject({ "1200": -910_000, "0860": 1_019_500 });
  });

  it("storniert auch eine Eröffnung mit Kassenbestand", async () => {
    const rufen = await aufrufer();
    const liste = await abgegeben(rufen, { ...SALDEN, "1000": 50_000, "1200": 850_000 });
    expect((await rufen(EROEFFNUNG, auftrag(liste))).json).toEqual({ bookedNow: true });
    expect(await salden()).toMatchObject({ "1000": -50_000 });
    const [eroeffnung] = (await stand(rufen)).openings;
    const antwort = await rufen(`${EROEFFNUNG}/${eroeffnung!.id}/stornieren`, { person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(await salden()).toEqual({});
  });

  it.each(HINDERNISSE)("bucht nichts, wenn gilt: $fall", async ({ mehr, asOf, grund }) => {
    const rufen = await aufrufer();
    const liste = await abgegeben(rufen, { ...SALDEN, ...mehr });
    const antwort = await rufen(EROEFFNUNG, auftrag(liste, asOf));
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
    expect(await salden()).toEqual({});
  });

  it("nennt frühere Buchungen und ein Stammkapital, das schon in den Büchern steht", async () => {
    const lines = [
      { account: "0730", debit: 100_000, credit: 0 },
      { account: "0800", debit: 0, credit: 100_000 },
    ];
    await buchhaltung.createManualEntry(actor, { date: "2025-06-30", description: "Stammkapital von Hand", lines }, "2026-01-02");
    const rufen = await aufrufer();
    const liste = await abgegeben(rufen);
    const antwort = await rufen(EROEFFNUNG, auftrag(liste));
    expect(antwort.status).toBe(422);
    const gruende = JSON.stringify(antwort.json);
    expect(gruende).toContain("schon Buchungen");
    expect(gruende).toContain("doppelt");
  });

  it("lässt ein Jahr nicht abschließen, solange Angaben zu übernommenen Anlagen fehlen", async () => {
    const rufen = await aufrufer();
    expect((await rufen(EROEFFNUNG, auftrag(await abgegeben(rufen), "2024-12-31"))).json).toEqual({ bookedNow: true });
    const { json } = await rufen("/wirtschaftsjahre");
    const jahre = json.data as { year: number; next: string | null; issues: { blocking: boolean; text: string }[] }[];
    // Ab 2027 ist auch 2026 offen und stünde vielleicht zuerst
    const jahr = jahre.find((one) => one.year === 2025);
    expect(jahr).toMatchObject({ year: 2025, next: null });
    const punkte = jahr!.issues.filter((punkt) => punkt.blocking).map((punkt) => punkt.text);
    expect(punkte.join(" ")).toContain("Kaufdatum und Nutzungsdauer");
    expect(punkte.join(" ")).not.toContain("kein Stammkapital");
  });

  it("lehnt doppelte Konten, andere Rechtsformen, fremde Rechte und unbekannte Listen ab", async () => {
    const rufen = await aufrufer();
    const doppelt = abgabe();
    doppelt.balances.push({ account: "1200", balance: 0, name: "Bank" });
    expect((await rufen(LISTEN, doppelt)).status).toBe(422);
    expect(
      (
        await rufen(LISTEN, {
          ...abgabe(),
          balances: [
            { account: "10001", balance: 1 },
            { account: "1200", balance: -1 },
          ],
        })
      ).status,
    ).toBe(400);
    expect((await rufen(LISTEN, { ...abgabe(), person: undefined })).status).toBe(400);
    expect((await rufen(EROEFFNUNG, { listId: FEHLT, asOf: "2025-12-31", mark: "0".repeat(64), person: PERSON })).status).toBe(404);
    expect((await rufen(`${EROEFFNUNG}/${FEHLT}/stornieren`, { person: PERSON })).status).toBe(404);
    const lesen = await aufrufer(["bank:lesen"]);
    expect((await lesen(LISTEN, abgabe())).status).toBe(403);
    await sql`update company set rechtsform = 'einzelunternehmen'`;
    expect((await rufen(LISTEN, abgabe())).status).toBe(422);
    const [archiv] = await sql`select count(*)::int as n from archive_files`;
    expect(archiv!.n).toBe(0);
  });
});
