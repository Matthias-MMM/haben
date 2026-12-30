import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/** Bekannte Beispielnummern, keine echten Konten */
const IBAN = "DE89370400440532013000";
const ANDERE = "DE02120300000000202051";
const PFAD = "/kontoauszuege";

type Zahlung = [tag: string, cent: number, zweck: string];

const betrag = (cent: number) => `<Amt Ccy="EUR">${(Math.abs(cent) / 100).toFixed(2)}</Amt><CdtDbtInd>${cent < 0 ? "DBIT" : "CRDT"}</CdtDbtInd>`;
const saldo = (art: string, cent: number, tag: string) => `<Bal><Tp><CdOrPrtry><Cd>${art}</Cd></CdOrPrtry></Tp>${betrag(cent)}<Dt><Dt>${tag}</Dt></Dt></Bal>`;

/** Ein Auszug als CAMT.053, der Endsaldo passt zu den Zahlungen */
function stmt(iban: string, von: string, bis: string, anfang: number, zahlungen: Zahlung[]) {
  const ende = zahlungen.reduce((summe, [, cent]) => summe + cent, anfang);
  const umsaetze = zahlungen.map(
    ([tag, cent, zweck]) =>
      `<Ntry>${betrag(cent)}<Sts>BOOK</Sts><BookgDt><Dt>${tag}</Dt></BookgDt><ValDt><Dt>${tag}</Dt></ValDt>` +
      `<NtryDtls><TxDtls><RmtInf><Ustrd>${zweck}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`,
  );
  return (
    `<Stmt><Id>${von}</Id><FrToDt><FrDtTm>${von}T00:00:00+02:00</FrDtTm><ToDtTm>${bis}T23:59:59+02:00</ToDtTm></FrToDt>` +
    `<Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>EUR</Ccy></Acct>${saldo("OPBD", anfang, von)}${saldo("CLBD", ende, bis)}${umsaetze.join("")}</Stmt>`
  );
}

const camt = (...auszuege: string[]) =>
  '<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt>' +
  `<GrpHdr><MsgId>1</MsgId></GrpHdr>${auszuege.join("")}</BkToCstmrStmt></Document>`;

const AUGUST = stmt(IBAN, "2026-08-01", "2026-08-31", 100_000, [
  ["2026-08-10", -11_900, "Rechnung R-1"],
  ["2026-08-20", 50_000, "Rechnung 7"],
]);
const SEPTEMBER = stmt(IBAN, "2026-09-01", "2026-09-30", 138_100, [["2026-09-10", -10_000, "Miete"]]);
const OKTOBER = stmt(IBAN, "2026-10-01", "2026-10-31", 128_100, [["2026-10-12", -5_000, "Strom"]]);

/** Zusatz von JuristaLabs: Kontoauszüge über die REST-API einlesen und Lücken nennen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Kontoauszüge über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let auszuege: typeof import("./kontoauszuege.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    auszuege = await import("./kontoauszuege.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, allocations, bank_transactions, bank_imports, bank_accounts,
      journal_lines, journal_entries, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen) values (1, 'Testfirma', 'ist', 'SKR03')`;
    await mcp.setMcpEnabled(actor, true);
  });

  /** Sendet mit einem neuen Token; `inhalt` geht als Datei, ohne ihn ist das Formular leer */
  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Kontoauszug", days: 30, scopes }, new Date(), actor);
    return async (method: "GET" | "POST", inhalt?: string) => {
      const form = new FormData();
      form.append("dateiname", "Auszug.xml");
      if (inhalt !== undefined) form.append("datei", new File([inhalt], "beleg"));
      const init = { method, headers: { Authorization: `Bearer ${token}` }, ...(method === "POST" ? { body: form } : {}) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${PFAD}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }

  async function anzahl(tabelle: "allocations" | "bank_accounts" | "bank_imports" | "bank_transactions") {
    const [zeile] = await sql`select count(*)::int as n from ${sql(tabelle)}`;
    return zeile!.n as number;
  }

  it("liest einen Auszug ein, kennt ihn beim zweiten Mal und ordnet nichts von selbst zu", async () => {
    const rufen = await aufrufer(["bank:auszug"]);
    const erste = await rufen("POST", camt(AUGUST));
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toMatchObject({ added: 2, known: 0, periodFrom: "2026-08-01", periodTo: "2026-08-31" });
    const zweite = await rufen("POST", camt(AUGUST));
    expect(zweite.status, JSON.stringify(zweite.json)).toBe(200);
    expect(zweite.json).toMatchObject({ added: 0, known: 2 });
    expect(await anzahl("bank_transactions")).toBe(2);
    expect(await anzahl("allocations")).toBe(0);

    // Jede Zuordnung braucht einen Menschen: Auch der stündliche Lauf darf an einem neuen Konto nichts finden
    const [zeile] = await sql`select to_jsonb(k) as konto from bank_accounts k`;
    const automatik = Object.entries(zeile!.konto as Record<string, unknown>).filter(([name]) => name.startsWith("auto_"));
    expect(automatik.length).toBeGreaterThan(0);
    expect(automatik.filter(([, wert]) => wert !== false)).toEqual([]);
  });

  it("meldet einen fehlenden Monat, bis sein Auszug da ist", async () => {
    const rufen = await aufrufer(["bank:auszug", "bank:lesen"]);
    expect((await rufen("GET")).json).toEqual({ data: [] });
    await rufen("POST", camt(AUGUST));
    const oktober = await rufen("POST", camt(OKTOBER));
    expect(oktober.status, JSON.stringify(oktober.json)).toBe(200);
    expect((oktober.json.remarks as string[]).length).toBeGreaterThan(0);

    const vorher = await rufen("GET");
    expect(vorher.status, JSON.stringify(vorher.json)).toBe(200);
    expect(vorher.json).toMatchObject({
      data: [{ iban: IBAN, periodFrom: "2026-08-01", periodTo: "2026-10-31", gaps: [{ from: "2026-09-01", to: "2026-09-30" }] }],
    });
    await rufen("POST", camt(SEPTEMBER));
    expect((await rufen("GET")).json).toMatchObject({ data: [{ periodTo: "2026-10-31", gaps: [] }] });
  });

  it.each([
    { fall: "mit zwei Konten", inhalt: camt(AUGUST, stmt(ANDERE, "2026-08-01", "2026-08-31", 0, [])) },
    { fall: "mit abgeschnittenem XML", inhalt: camt(AUGUST).slice(0, -30) },
  ])("422 $fall, nichts übernommen", async ({ inhalt }) => {
    const rufen = await aufrufer(["bank:auszug"]);
    const antwort = await rufen("POST", inhalt);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(await anzahl("bank_imports")).toBe(0);
    expect(await anzahl("bank_accounts")).toBe(0);
  });

  it("400 ohne Datei und bei einer leeren Datei", async () => {
    const rufen = await aufrufer(["bank:auszug"]);
    expect((await rufen("POST")).status).toBe(400);
    expect((await rufen("POST", "")).status).toBe(400);
  });

  it("verlangt je Aufruf sein eigenes Recht", async () => {
    for (const scope of ["bank:lesen", "bank:importieren", "bank:zuordnen"] as const) {
      const rufen = await aufrufer([scope]);
      expect((await rufen("POST", camt(AUGUST))).status, scope).toBe(403);
    }
    expect((await (await aufrufer(["bank:auszug"]))("GET")).status).toBe(403);
    expect(await anzahl("bank_imports")).toBe(0);
  });

  const auszug = (von: string | null, bis: string | null, anfang: number | null = null, ende: number | null = null) => ({ von, bis, anfang, ende });

  it.each([
    { fall: "Tage direkt nacheinander", liste: [auszug("2026-03-01", "2026-03-31"), auszug("2026-04-01", "2026-04-30")], erwartet: [] },
    {
      fall: "Reihenfolge des Einlesens ist egal",
      liste: [auszug("2026-05-01", "2026-05-31"), auszug("2026-03-01", "2026-03-31")],
      erwartet: [{ from: "2026-04-01", to: "2026-04-30" }],
    },
    { fall: "anschließende Salden", liste: [auszug("2026-03-02", "2026-03-27", 0, 500), auszug("2026-04-03", "2026-04-29", 500, 900)], erwartet: [] },
    {
      fall: "andere Salden",
      liste: [auszug("2026-03-02", "2026-03-27", 0, 500), auszug("2026-04-03", "2026-04-29", 501, 900)],
      erwartet: [{ from: "2026-03-28", to: "2026-04-02" }],
    },
    {
      fall: "ein Jahr deckt den Monat darin ab",
      liste: [auszug("2026-01-01", "2026-12-31"), auszug("2026-03-01", "2026-03-31"), auszug("2027-01-01", "2027-01-31")],
      erwartet: [],
    },
    { fall: "ohne Zeitraum", liste: [auszug(null, null), auszug(null, "2026-03-31"), auszug("2026-04-01", null)], erwartet: [] },
  ])("Lücken: $fall", ({ liste, erwartet }) => {
    expect(auszuege.luecken(liste)).toEqual(erwartet);
  });
});
