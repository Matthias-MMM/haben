import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

const FEHLT = "00000000-0000-4000-8000-000000000000";
const PERSON = "Erika Muster (user_7)";

/** Zusatz von JuristaLabs: Einzahlung auf das Stammkapital einer GmbH oder UG. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Stammkapital über die REST-API einzahlen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let bank: typeof import("../bank/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    bank = await import("../bank/index.ts");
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
    await sql`insert into company (id, name, versteuerung, kontenrahmen, rechtsform) values (1, 'Testfirma', 'soll', 'SKR03', 'ug')`;
    await mcp.setMcpEnabled(actor, true);
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Stammkapital", days: 30, scopes }, new Date(), actor);
    return async (path: string, body: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const init = { method: "POST", headers, body: JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }

  /** Zahlungen an aufeinanderfolgenden Tagen, Beträge wie „1000,00“ */
  async function zahlungen(...betraege: string[]) {
    const zeilen = betraege.map((betrag, i): [string, string, string, string] => [`${15 + i}.09.26`, `Erika Muster ${i}`, "Stammeinlage", betrag]);
    await bank.importStatement(actor, dkbCsv(zeilen), null);
    const rows = await sql`select id from bank_transactions order by booking_date`;
    return rows.map((row) => row.id as string);
  }

  const pfad = (id: string) => `/bankumsaetze/${id}/stammkapital`;

  /** Saldo eines Kontos, im Haben positiv */
  async function saldo(konto: string) {
    const [row] = await sql`select coalesce(sum(credit - debit), 0)::int as betrag from journal_lines where account = ${konto}`;
    return row!.betrag as number;
  }

  /** Stammkapital, das bis zu einem Tag in den Büchern steht */
  async function kapitalBis(tag: string) {
    const [row] = await sql`select coalesce(sum(l.credit - l.debit), 0)::int as betrag from journal_lines l
      join journal_entries e on e.id = l.entry_id where l.account = '0800' and e.date <= ${tag}`;
    return row!.betrag as number;
  }

  async function kapitalbuchungen() {
    const [row] = await sql`select count(*)::int as n from journal_entries where description = 'Stammkapital laut Satzung'`;
    return row!.n as number;
  }

  it("bucht Stammkapital und Einzahlung einer UG genau einmal, auch nach dem Aufheben", async () => {
    const [id = ""] = await zahlungen("1000,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const auftrag = { open: 100_000, person: PERSON };

    expect((await rufen(pfad(id), { ...auftrag, open: 100_001 })).status).toBe(409);
    expect(await kapitalbuchungen()).toBe(0);
    const erste = await rufen(pfad(id), auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toMatchObject({ id, open: 0, allocations: [{ kind: "privat", amount: 100_000 }] });
    expect([await saldo("0800"), await saldo("0730"), await saldo("1200")]).toEqual([100_000, 0, -100_000]);
    expect((await rufen(pfad(id), auftrag)).status).toBe(409);

    const [zuordnung] = erste.json.allocations as { id: string }[];
    expect((await rufen(`/zuordnungen/${zuordnung!.id}/aufheben`, { person: PERSON })).status).toBe(200);
    // Das Stammkapital bleibt und steht als Forderung an die Gesellschafter da
    expect([await saldo("0800"), await saldo("0730")]).toEqual([100_000, -100_000]);
    const wieder = await rufen(pfad(id), auftrag);
    expect(wieder.status, JSON.stringify(wieder.json)).toBe(200);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([100_000, 0]);
    expect(await kapitalbuchungen()).toBe(1);
  });

  it("fragt bei der halben Einzahlung einer GmbH nach dem Betrag laut Satzung", async () => {
    await sql`update company set rechtsform = 'gmbh'`;
    const [id = ""] = await zahlungen("12500,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const auftrag = { open: 1_250_000, person: PERSON };
    const ohne = await rufen(pfad(id), auftrag);
    expect(ohne.status).toBe(422);
    expect(JSON.stringify(ohne.json)).toContain("laut Satzung");
    expect(await kapitalbuchungen()).toBe(0);

    const mit = await rufen(pfad(id), { ...auftrag, capital: 2_500_000 });
    expect(mit.status, JSON.stringify(mit.json)).toBe(200);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([2_500_000, -1_250_000]);
  });

  it("berichtigt das Stammkapital, wenn erst die zweite Zahlung zeigt, dass es höher ist", async () => {
    const [erste = "", zweite = ""] = await zahlungen("500,00", "500,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const auftrag = { open: 50_000, person: PERSON };
    expect((await rufen(pfad(erste), auftrag)).status).toBe(200);
    expect((await rufen(pfad(zweite), auftrag)).status).toBe(422);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([50_000, 0]);

    const berichtigt = await rufen(pfad(zweite), { ...auftrag, capital: 100_000 });
    expect(berichtigt.status, JSON.stringify(berichtigt.json)).toBe(200);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([100_000, 0]);
  });

  it("bucht das Stammkapital am Tag der Gründung im Jahr davor", async () => {
    const [id = ""] = await zahlungen("1000,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const antwort = await rufen(pfad(id), { open: 100_000, person: PERSON, foundedOn: "2025-12-10" });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect([await kapitalBis("2025-12-09"), await kapitalBis("2025-12-31")]).toEqual([0, 100_000]);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([100_000, 0]);
    expect(await kapitalbuchungen()).toBe(1);
  });

  it("verlegt ein gebuchtes Stammkapital auf den Tag der Gründung, wenn er erst später genannt wird", async () => {
    const [id = ""] = await zahlungen("1000,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const auftrag = { open: 100_000, person: PERSON };
    const erste = await rufen(pfad(id), auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(await kapitalBis("2025-12-31")).toBe(0);
    const [zuordnung] = erste.json.allocations as { id: string }[];
    expect((await rufen(`/zuordnungen/${zuordnung!.id}/aufheben`, { person: PERSON })).status).toBe(200);

    const verlegt = await rufen(pfad(id), { ...auftrag, foundedOn: "2025-12-10" });
    expect(verlegt.status, JSON.stringify(verlegt.json)).toBe(200);
    expect(await kapitalBis("2025-12-31")).toBe(100_000);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([100_000, 0]);
  });

  it.each([
    { fall: "nach der Zahlung", foundedOn: "2026-09-16", status: 422 },
    { fall: "zwei Jahre vor der Zahlung", foundedOn: "2024-12-31", status: 422 },
    { fall: "ohne die Form eines Tages", foundedOn: "10.12.2025", status: 400 },
  ])("lehnt einen Tag der Gründung ab: $fall", async ({ foundedOn, status }) => {
    const [id = ""] = await zahlungen("1000,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const antwort = await rufen(pfad(id), { open: 100_000, person: PERSON, foundedOn });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(status);
    expect(await kapitalbuchungen()).toBe(0);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([0, 0]);
  });

  it("nimmt das Stammkapital zurück, wenn die Einzahlung danach scheitert", async () => {
    const [id = ""] = await zahlungen("1000,00");
    // Auf einem privaten Konto lehnt der Bankabgleich die Art privat ab
    await sql`update bank_accounts set purpose = 'privat'`;
    const rufen = await aufrufer(["bank:zuordnen"]);
    const antwort = await rufen(pfad(id), { open: 100_000, person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(await kapitalbuchungen()).toBe(1);
    expect([await saldo("0800"), await saldo("0730")]).toEqual([0, 0]);
  });

  it.each([
    { fall: "bei einer Zahlung nach draußen", betrag: "-1000,00", cent: -100_000, mehr: {} },
    { fall: "mit weniger Stammkapital als eingezahlt", betrag: "1000,00", cent: 100_000, mehr: { capital: 50_000 } },
    { fall: "mit Cent im Stammkapital", betrag: "1000,00", cent: 100_000, mehr: { capital: 100_050 } },
    { fall: "mit dem Stammkapital einer GmbH", betrag: "1000,00", cent: 100_000, mehr: { capital: 2_500_000 } },
  ])("422 $fall, gebucht ist nichts", async ({ betrag, cent, mehr }) => {
    const [id = ""] = await zahlungen(betrag);
    const rufen = await aufrufer(["bank:zuordnen"]);
    expect((await rufen(pfad(id), { open: cent, person: PERSON, ...mehr })).status).toBe(422);
    expect(await kapitalbuchungen()).toBe(0);
  });

  it("lehnt andere Rechtsformen, fremde Rechte, fehlende Angaben und unbekannte Umsätze ab", async () => {
    await sql`update company set rechtsform = 'einzelunternehmen'`;
    const [id = ""] = await zahlungen("1000,00");
    const rufen = await aufrufer(["bank:zuordnen"]);
    const auftrag = { open: 100_000, person: PERSON };
    expect((await rufen(pfad(id), auftrag)).status).toBe(422);
    expect((await rufen(pfad(id), { open: 100_000 })).status).toBe(400);
    expect((await rufen(pfad(FEHLT), auftrag)).status).toBe(404);
    const lesen = await aufrufer(["bank:lesen"]);
    expect((await lesen(pfad(id), auftrag)).status).toBe(403);
    expect(await kapitalbuchungen()).toBe(0);
  });
});
