import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

vi.mock("../belege/extraction.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/extraction.ts")>()),
  extractionAvailable: () => false,
}));

const FEHLT = "00000000-0000-4000-8000-000000000000";
const ZIEL = "00000000-0000-4000-8000-000000000001";
/** Zwei erfundene Personen, wie ein Programm sie nennt */
const PERSON = "Erika Muster (user_7)";
const ANDERE = "Max Beispiel (user_8)";

/** Zusatz von JuristaLabs: Bankumsätze mit dem Recht bank:zuordnen Belegen zuordnen und wieder lösen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Bankumsätze über die REST-API zuordnen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let stornieren: typeof import("./belege-stornieren.ts");
  let bank: typeof import("../bank/index.ts");
  let belege: typeof import("../belege/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    stornieren = await import("./belege-stornieren.ts");
    bank = await import("../bank/index.ts");
    belege = await import("../belege/index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, allocations, bank_transactions, bank_imports, bank_accounts,
      journal_lines, journal_entries, document_splits, document_amounts, documents, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen) values (1, 'Testfirma', 'ist', 'SKR03')`;
    await mcp.setMcpEnabled(actor, true);
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Bankabgleich", days: 30, scopes }, new Date(), actor);
    return async (method: string, path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Gebuchter Beleg über die Bank, 119,00 € brutto */
  async function beleg() {
    const { id } = await belege.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 5, 2]),
      filename: "beleg.jpg",
    });
    await belege.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Beispiel Hosting GmbH",
        supplierUstId: "",
        invoiceNumber: "R-1",
        documentDate: "2026-09-10",
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      }),
    );
    await belege.bookDocument(actor, id);
    return id;
  }

  /** Ausgang im Girokonto, Betrag wie „-119,00“ */
  async function umsatz(betrag: string) {
    await bank.importStatement(actor, dkbCsv([["15.09.26", "Beispiel Hosting GmbH", "Rechnung R-1", betrag]]), null);
    const [row] = await sql`select id from bank_transactions`;
    return row!.id as string;
  }

  /** Kennungen der Zahlungen am Beleg, wie die Stornovorschau sie nennt */
  async function zahlungen(rufen: Rufen, belegId: string) {
    const { json } = await rufen("GET", `/belege/${belegId}/stornovorschau`);
    return stornieren.documentCancellationPreviewSchema.parse(json).allocations.map((a) => a.id);
  }

  async function zeilen() {
    const [zahl] = await sql`select count(*)::int as n from allocations`;
    return zahl!.n as number;
  }

  async function buchungen() {
    const [zahl] = await sql`select count(*)::int as n from journal_entries`;
    return zahl!.n as number;
  }

  /** Einträge zu dieser Kennung unter dem Namen der Person, gesucht in jeder Tabelle mit einem Akteur */
  async function protokolliert(kennung: string, person: string) {
    const tabellen = await sql`select c.table_name as tabelle from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = current_schema() and c.column_name = 'actor' and t.table_type = 'BASE TABLE'`;
    const zahlen = await Promise.all(
      tabellen.map(async ({ tabelle }) => {
        const [row] = await sql`select count(*)::int as n from ${sql(tabelle as string)} z
          where z.actor like ${`api:%, für ${person}`} and to_jsonb(z)::text like ${`%${kennung}%`}`;
        return row!.n as number;
      }),
    );
    return zahlen.reduce((summe, n) => summe + n, 0);
  }

  it("bucht die Zahlung eines Belegs nur einmal, und sein Storno gibt den Umsatz wieder frei", async () => {
    const belegId = await beleg();
    const umsatzId = await umsatz("-119,00");
    const rufen = await aufrufer(["bank:zuordnen", "belege:stornieren"]);
    const auftrag = { documentId: belegId, amount: -11_900, open: -11_900, person: PERSON };

    const erste = await rufen("POST", `/bankumsaetze/${umsatzId}/zuordnen`, auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toMatchObject({ id: umsatzId, open: 0, allocations: [{ kind: "document", amount: -11_900, documentId: belegId }] });
    const [zuordnung] = erste.json.allocations as { id: string }[];
    expect(await protokolliert(zuordnung!.id, PERSON)).toBeGreaterThan(0);
    expect(await protokolliert(zuordnung!.id, ANDERE)).toBe(0);
    expect((await rufen("POST", `/bankumsaetze/${umsatzId}/zuordnen`, auftrag)).status).toBe(409);
    expect(await zeilen()).toBe(1);

    const allocationIds = await zahlungen(rufen, belegId);
    expect(allocationIds).toHaveLength(1);
    // Wer die Zahlung nicht nennt, hat sie nicht gesehen
    expect((await rufen("POST", `/belege/${belegId}/stornieren`, { reason: "Falsch erfasst", allocationIds: [] })).status).toBe(409);
    const storno = await rufen("POST", `/belege/${belegId}/stornieren`, { reason: "Falsch erfasst", allocationIds });
    expect(storno.status, JSON.stringify(storno.json)).toBe(200);
    expect(storno.json).toMatchObject({ id: belegId, cancelledNow: true });
    expect((await rufen("GET", `/bankumsaetze/${umsatzId}`)).json).toMatchObject({ open: -11_900, allocations: [] });
  });

  it("ordnet einen Teil zu, lehnt zu viel ab und hebt die Zuordnung genau einmal auf", async () => {
    const belegId = await beleg();
    const umsatzId = await umsatz("-150,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = `/bankumsaetze/${umsatzId}/zuordnen`;

    expect((await rufen("POST", pfad, { documentId: belegId, amount: -15_000, open: -15_000, person: PERSON })).status).toBe(422);
    expect(await zeilen()).toBe(0);
    const teil = await rufen("POST", pfad, { documentId: belegId, amount: -11_900, open: -15_000, person: PERSON });
    expect(teil.status, JSON.stringify(teil.json)).toBe(200);
    expect(teil.json).toMatchObject({ open: -3_100 });

    const [id] = await zahlungen(rufen, belegId);
    // Umsatz und Stornovorschau nennen dieselbe Kennung
    expect(teil.json).toMatchObject({ allocations: [{ id, documentId: belegId }] });
    expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, {})).status).toBe(400);
    expect(await zeilen()).toBe(1);
    const aufgehoben = await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: ANDERE });
    expect(aufgehoben.status, JSON.stringify(aufgehoben.json)).toBe(200);
    expect(aufgehoben.json).toMatchObject({ id: umsatzId, open: -15_000, allocations: [] });
    expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: ANDERE })).status).toBe(422);
    // Die alte Zeile und ihre Gegenzeile bleiben stehen
    expect(await zeilen()).toBe(2);
    const [gegenzeile] = await sql`select id from allocations where reverses_id = ${id!}`;
    expect(await protokolliert(gegenzeile!.id as string, ANDERE)).toBeGreaterThan(0);
    expect(await zahlungen(rufen, belegId)).toEqual([]);
  });

  it("ordnet nach einer aufgehobenen Teilzahlung den ganzen Umsatz demselben Beleg zu", async () => {
    const belegId = await beleg();
    const umsatzId = await umsatz("-119,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = `/bankumsaetze/${umsatzId}/zuordnen`;
    const teil = await rufen("POST", pfad, { documentId: belegId, amount: -5_000, open: -11_900, person: PERSON });
    expect(teil.status, JSON.stringify(teil.json)).toBe(200);
    const [erste] = teil.json.allocations as { id: string }[];
    expect((await rufen("POST", `/zuordnungen/${erste!.id}/aufheben`, { person: PERSON })).status).toBe(200);

    const ganz = await rufen("POST", pfad, { documentId: belegId, amount: -11_900, open: -11_900, person: PERSON });
    expect(ganz.status, JSON.stringify(ganz.json)).toBe(200);
    expect(ganz.json).toMatchObject({ open: 0 });
    // Ein Stück ersetzt die aufgehobene Zuordnung, der Rest war nie zugeordnet
    const betraege = (ganz.json.allocations as { amount: number }[]).map((a) => a.amount);
    expect(betraege.sort((a, b) => a - b)).toEqual([-6_900, -5_000]);
  });

  it.each([
    { kind: "gebuehren", betrag: "-5,90", cent: -590 },
    { kind: "geldtransit", betrag: "-500,00", cent: -50_000 },
    { kind: "geldtransit", betrag: "500,00", cent: 50_000 },
    { kind: "privat", betrag: "-20,00", cent: -2_000 },
    { kind: "ustVorauszahlung", betrag: "-285,00", cent: -28_500 },
    { kind: "ustVorauszahlung", betrag: "285,00", cent: 28_500 },
    { kind: "sondervorauszahlung", betrag: "-100,00", cent: -10_000 },
  ])("bucht $kind über $betrag ohne Beleg genau einmal und hebt es wieder auf", async ({ kind, betrag, cent }) => {
    const umsatzId = await umsatz(betrag);
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = `/bankumsaetze/${umsatzId}/ohne-beleg`;
    const auftrag = { kind, open: cent, person: PERSON };
    const vorher = await buchungen();

    expect((await rufen("POST", pfad, { ...auftrag, open: cent + 1 })).status).toBe(409);
    expect(await zeilen()).toBe(0);
    const erste = await rufen("POST", pfad, auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toMatchObject({ id: umsatzId, open: 0, allocations: [{ kind, amount: cent }] });
    const gebucht = await buchungen();
    expect(gebucht).toBeGreaterThan(vorher);
    const [zuordnung] = erste.json.allocations as { id: string }[];
    expect(await protokolliert(zuordnung!.id, PERSON)).toBeGreaterThan(0);
    expect((await rufen("POST", pfad, auftrag)).status).toBe(409);
    expect(await buchungen()).toBe(gebucht);

    const aufgehoben = await rufen("POST", `/zuordnungen/${zuordnung!.id}/aufheben`, { person: ANDERE });
    expect(aufgehoben.status, JSON.stringify(aufgehoben.json)).toBe(200);
    expect(aufgehoben.json).toMatchObject({ id: umsatzId, open: cent, allocations: [] });
    expect(await buchungen()).toBeGreaterThan(gebucht);
  });

  const zuordnen = `/bankumsaetze/${FEHLT}/zuordnen`;
  const aufheben = `/zuordnungen/${FEHLT}/aufheben`;
  const ohneBeleg = `/bankumsaetze/${FEHLT}/ohne-beleg`;

  it("verlangt das eigene Recht, Lesen und Liefern genügen nicht", async () => {
    for (const scope of ["bank:lesen", "bank:importieren", "belege:stornieren"] as const) {
      const rufen = await aufrufer([scope]);
      expect((await rufen("POST", zuordnen, { documentId: ZIEL, amount: -4760, open: -4760 })).status, scope).toBe(403);
      expect((await rufen("POST", aufheben)).status, scope).toBe(403);
      expect((await rufen("POST", ohneBeleg, { kind: "privat", open: -4760, person: PERSON })).status, scope).toBe(403);
    }
  });

  it.each([
    { fall: "ohne Ziel", body: { amount: -4760, open: -4760, person: PERSON } },
    { fall: "mit zwei Zielen", body: { documentId: ZIEL, invoiceId: ZIEL, amount: -4760, open: -4760, person: PERSON } },
    { fall: "ohne den gezeigten offenen Betrag", body: { documentId: ZIEL, amount: -4760, person: PERSON } },
    { fall: "mit einem Betrag in Euro statt Cent", body: { documentId: ZIEL, amount: -47.6, open: -4760, person: PERSON } },
    { fall: "ohne Person", body: { documentId: ZIEL, amount: -4760, open: -4760 } },
    { fall: "mit leerer Person", body: { documentId: ZIEL, amount: -4760, open: -4760, person: "  " } },
    { fall: "mit einem Zeilenumbruch in der Person", body: { documentId: ZIEL, amount: -4760, open: -4760, person: "Erika\nMax" } },
  ])("400 $fall", async ({ body }) => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    expect((await rufen("POST", zuordnen, body)).status).toBe(400);
  });

  it.each([
    { fall: "mit einer Art, die mehr Angaben braucht", body: { kind: "lohn", open: -590, person: PERSON } },
    { fall: "ohne Art", body: { open: -590, person: PERSON } },
    { fall: "ohne den gezeigten offenen Betrag", body: { kind: "gebuehren", person: PERSON } },
    { fall: "mit einem Teilbetrag", body: { kind: "gebuehren", amount: -90, open: -590, person: PERSON } },
    { fall: "ohne Person", body: { kind: "gebuehren", open: -590 } },
  ])("400 ohne Beleg, $fall", async ({ body }) => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    expect((await rufen("POST", ohneBeleg, body)).status).toBe(400);
  });

  it("404 bei einem unbekannten Umsatz und einer unbekannten Zuordnung", async () => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    expect((await rufen("POST", zuordnen, { invoiceId: ZIEL, amount: 100, open: 100, person: PERSON })).status).toBe(404);
    expect((await rufen("POST", aufheben, { person: PERSON })).status).toBe(404);
    expect((await rufen("POST", ohneBeleg, { kind: "gebuehren", open: -590, person: PERSON })).status).toBe(404);
  });
});
