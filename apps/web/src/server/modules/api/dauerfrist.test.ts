import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

const PERSON = "Erika Muster (user_7)";
const PFAD = "/voranmeldungen/dauerfrist";
/** Die Liste nennt das laufende Jahr und seine Nachbarn */
const JAHR = new Date().getFullYear();

/** Zusatz von JuristaLabs: Dauerfristverlängerung nennen und eintragen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Dauerfristverlängerung über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let dauerfrist: typeof import("./dauerfrist.ts");
  let vat: typeof import("../umsatzsteuer/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    dauerfrist = await import("./dauerfrist.ts");
    vat = await import("../umsatzsteuer/index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, vat_frequencies, audit_log, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen) values (1, 'Testfirma', 'ist', 'SKR03')`;
    await mcp.setMcpEnabled(actor, true);
  });

  afterEach(async () => {
    await vat.saveDauerfrist(actor, { year: JAHR, active: false, sondervorauszahlung: null });
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Dauerfrist", days: 30, scopes }, new Date(), actor);
    return async (method: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${PFAD}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }

  type Rufen = Awaited<ReturnType<typeof aufrufer>>;
  const imJahr = async (rufen: Rufen) => dauerfrist.vatExtensionsSchema.parse((await rufen("GET")).json).data.find((eintrag) => eintrag.year === JAHR);
  const eintrag = { year: JAHR, active: true, prepayment: 120_000, person: PERSON };

  it("trägt eine Verlängerung ein, nennt sie und beendet sie wieder", async () => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    expect(await imJahr(rufen)).toEqual({ year: JAHR, period: "monthly", active: false, prepayment: 0 });

    // Ohne Antwort wiederholt der Aufrufer; das darf nichts ändern
    for (let versuch = 0; versuch < 2; versuch++) {
      const antwort = await rufen("POST", eintrag);
      expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
      expect(dauerfrist.vatExtensionSchema.parse(antwort.json)).toMatchObject({ year: JAHR, active: true, prepayment: 120_000 });
    }
    expect(await imJahr(rufen)).toEqual({ year: JAHR, period: "monthly", active: true, prepayment: 120_000 });
    const [protokoll] = await sql`select count(*)::int as n from audit_log where actor like ${`api:%, für ${PERSON}`}`;
    expect(protokoll!.n).toBeGreaterThan(0);

    const ende = await rufen("POST", { ...eintrag, active: false, prepayment: null });
    expect(ende.status, JSON.stringify(ende.json)).toBe(200);
    expect(await imJahr(rufen)).toMatchObject({ active: false, prepayment: 0 });
  }, 30_000);

  it("nimmt sie bei vierteljährlicher Abgabe ohne Sondervorauszahlung", async () => {
    await sql`insert into vat_frequencies (year, from_month, frequency) values (${JAHR - 1}, 1, 'vierteljaehrlich')`;
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    const antwort = await rufen("POST", { ...eintrag, prepayment: null });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toMatchObject({ period: "quarterly", active: true, prepayment: 0 });
  });

  it.each([
    { fall: "bei monatlicher Abgabe ohne Sondervorauszahlung", abgabe: "monatlich", prepayment: null },
    { fall: "bei vierteljährlicher Abgabe mit Sondervorauszahlung", abgabe: "vierteljaehrlich", prepayment: 120_000 },
    { fall: "ohne Voranmeldung", abgabe: "keine", prepayment: null },
  ])("422 $fall, nichts geändert", async ({ abgabe, prepayment }) => {
    await sql`insert into vat_frequencies (year, from_month, frequency) values (${JAHR - 1}, 1, ${abgabe})`;
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    const antwort = await rufen("POST", { ...eintrag, prepayment });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(await imJahr(rufen)).toMatchObject({ active: false, prepayment: 0 });
  });

  it.each([
    { fall: "mit Cent in der Sondervorauszahlung", aendern: { prepayment: 120_050 } },
    { fall: "ohne Angabe zur Sondervorauszahlung", aendern: { prepayment: undefined } },
    { fall: "ohne Person", aendern: { person: undefined } },
  ])("400 $fall", async ({ aendern }) => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    expect((await rufen("POST", { ...eintrag, ...aendern })).status).toBe(400);
  });

  it("verlangt das eigene Recht", async () => {
    const rufen = await aufrufer(["uebersicht:lesen"]);
    expect((await rufen("GET")).status).toBe(403);
    expect((await rufen("POST", eintrag)).status).toBe(403);
  });
});
