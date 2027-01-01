import { ACCOUNTS } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

const PERSON = "Erika Muster (user_7)";
const KUNDE = "Muster Bau GmbH";
const EROEFFNUNG = "/wirtschaftsjahre/eroeffnung";
const FORDERUNGEN: string = ACCOUNTS.SKR03.forderungen;
const NICHT_FAELLIG: string = ACCOUNTS.SKR03.ustNichtFaellig[1900];
const FAELLIG: string = ACCOUNTS.SKR03.ust[1900];
/** Saldenliste einer erfundenen UG: Eine Rechnung über 119,00 € ist noch offen. Zusammen null */
const SALDEN: Record<string, number> = { "0800": -100_000, "1200": 188_100, [FORDERUNGEN]: 11_900, "8400": -100_000 };
/** Bei Ist-Versteuerung ist die Steuer der offenen Rechnung noch nicht fällig */
const SALDEN_IST: Record<string, number> = { ...SALDEN, "8400": -98_100, [NICHT_FAELLIG]: -1_900 };
const REGULAER = { taxTreatment: "regulaer", taxes: [{ rate: 1900, net: 10_000, tax: 1_900 }] };
const OHNE_STEUER = { taxTreatment: "kleinunternehmer", taxes: [{ rate: 0, net: 11_900, tax: 0 }] };
const FAELLE = [
  { fall: "bei Soll-Versteuerung", versteuerung: "soll", klein: false, salden: SALDEN, steuer: REGULAER, faellig: undefined },
  { fall: "bei Ist-Versteuerung", versteuerung: "ist", klein: false, salden: SALDEN_IST, steuer: REGULAER, faellig: 1_900 },
  { fall: "als Kleinunternehmer", versteuerung: "soll", klein: true, salden: SALDEN, steuer: OHNE_STEUER, faellig: undefined },
];

type Liste = { id: string; mark: string; issues: string[] };

/** Zusatz von JuristaLabs: eigene Rechnungen von vor dem Beginn der Bücher. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Alte Rechnungen über die REST-API übernehmen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let bank: typeof import("../bank/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  let kunde: string;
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
    await leeren(
      sql,
    )`truncate mcp_calls, mcp_tokens, contacts, invoices, lexoffice_vouchers, lexoffice_imports, bank_transactions, archive_files, journal_lines, journal_entries, company cascade`;
    const [kontakt] = await sql`insert into contacts (name, is_customer, strasse, plz, ort)
      values (${KUNDE}, true, 'Hafenweg 3', '20457', 'Hamburg') returning id`;
    kunde = kontakt!.id as string;
    await firma();
  });

  /** Ohne IBAN: Eine laufende Rechnung lehnt Haben damit ab, eine alte nicht */
  async function firma(versteuerung = "soll", klein = false) {
    await sql`delete from company`;
    await sql`insert into company (id, name, strasse, plz, ort, email, ust_id, bundesland, versteuerung, kontenrahmen, rechtsform, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', 'DE123456789', 'BY', ${versteuerung}, 'SKR03', 'ug', ${klein})`;
    // Mit der alten Firma verschwindet auch der Schalter für die API
    await mcp.setMcpEnabled(actor, true);
  }

  /** Ohne `body` ein GET, sonst ein POST */
  async function aufrufer() {
    const scopes: import("../mcp/index.ts").TokenScope[] = [
      "jahr:abschliessen",
      "rechnungen:extern",
      "rechnungen:uebernehmen",
      "rechnungen:lesen",
      "bank:zuordnen",
    ];
    const { token } = await mcp.createMcpToken({ name: "Alte Rechnungen", days: 30, scopes }, new Date(), actor);
    return async (path: string, body?: unknown) => {
      const form = body instanceof FormData;
      const headers = { Authorization: `Bearer ${token}`, ...(form ? {} : { "Content-Type": "application/json" }) };
      const init = body === undefined ? { headers } : { method: "POST", headers, body: form ? body : JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Bucht die Eröffnung zum 01.01.2026 aus einer Saldenliste und nennt ihre Kennung */
  async function eroeffnen(rufen: Rufen, konten = SALDEN) {
    const balances = Object.entries(konten).map(([account, balance]) => ({ account, balance }));
    const text = balances.map(({ account, balance }) => `${account};${balance}`).join("\n");
    const file = { name: "Saldenliste.csv", content: Buffer.from(text).toString("base64") };
    const abgabe = await rufen("/wirtschaftsjahre/saldenlisten", { file, balances, person: PERSON });
    expect(abgabe.status, JSON.stringify(abgabe.json)).toBe(200);
    const liste = ((await rufen(EROEFFNUNG)).json.lists as Liste[]).find((one) => one.id === abgabe.json.id);
    const gebucht = await rufen(EROEFFNUNG, { listId: liste!.id, asOf: "2025-12-31", mark: liste!.mark, person: PERSON });
    expect(gebucht.status, JSON.stringify(gebucht.json)).toBe(200);
    return ((await rufen(EROEFFNUNG)).json.openings as { id: string }[])[0]!.id;
  }

  /** Liefert eine PDF ohne E-Rechnung ein und übernimmt sie mit diesen Angaben */
  async function uebernehmen(rufen: Rufen, number: string, mehr: Record<string, unknown> = {}) {
    const form = new FormData();
    form.set("datei", new File([`%PDF-1.7\n% ${number}\n%%EOF\n`], `${number}.pdf`, { type: "application/pdf" }));
    const { json } = await rufen("/rechnungen/extern", form);
    const angaben = { documentType: "rechnung", contactId: kunde, number, issueDate: "2025-12-10", dueDate: "2025-12-24", ...REGULAER };
    const auftrag = () => rufen(`/rechnungen/extern/${json.id}/uebernehmen`, { ...angaben, ...mehr, person: PERSON });
    return { antwort: await auftrag(), nochmal: auftrag };
  }

  /** Konten mit Saldo, im Haben positiv */
  async function salden() {
    const rows = await sql`select account, sum(credit - debit)::int as betrag from journal_lines group by account having sum(credit - debit) <> 0`;
    return Object.fromEntries(rows.map((row) => [row.account as string, row.betrag as number]));
  }

  async function zeilen(tabelle: string) {
    const [zahl] = await sql`select count(*)::int as n from ${sql(tabelle)}`;
    return zahl!.n as number;
  }

  it.each(FAELLE)("übernimmt sie $fall ohne zweite Buchung und nimmt ihre Zahlung an", async ({ versteuerung, klein, salden: konten, steuer, faellig }) => {
    await firma(versteuerung, klein);
    const rufen = await aufrufer();
    await eroeffnen(rufen, konten);
    const vorher = await salden();
    const buchungen = await zeilen("journal_entries");

    const { antwort, nochmal } = await uebernehmen(rufen, "ALT-1", steuer);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toMatchObject({ status: "uebernommen", adoptedNow: true });
    const { invoiceId } = antwort.json;
    expect((await nochmal()).json).toMatchObject({ adoptedNow: false, invoiceId });
    expect(await salden()).toEqual(vorher);
    expect(await zeilen("journal_entries")).toBe(buchungen);
    expect((await rufen(`/rechnungen/${invoiceId}`)).json).toMatchObject({ number: "ALT-1", issueDate: "2025-12-10", gross: 11_900, open: 11_900 });

    await bank.importStatement(actor, dkbCsv([["15.01.26", KUNDE, `Rechnung ALT-1 ${versteuerung} ${klein}`, "119,00"]]), null);
    const [umsatz] = await sql`select id from bank_transactions`;
    const bezahlt = await rufen(`/bankumsaetze/${umsatz!.id}/zuordnen`, { invoiceId, amount: 11_900, open: 11_900, person: PERSON });
    expect(bezahlt.status, JSON.stringify(bezahlt.json)).toBe(200);
    expect((await rufen(`/rechnungen/${invoiceId}`)).json).toMatchObject({ open: 0 });
    const danach = await salden();
    expect(danach[FORDERUNGEN]).toBeUndefined();
    expect(danach[NICHT_FAELLIG]).toBeUndefined();
    expect(danach[FAELLIG]).toBe(faellig);
  });

  it("nimmt nicht mehr an, als laut Eröffnung offen war, und lässt dabei nichts zurück", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    expect((await uebernehmen(rufen, "ALT-1")).antwort.status).toBe(200);
    const { antwort } = await uebernehmen(rufen, "ALT-2");
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("passt nicht mehr hinein");
    expect(await zeilen("lexoffice_vouchers")).toBe(1);
    expect(await zeilen("lexoffice_imports")).toBe(1);
    expect(await zeilen("invoices")).toBe(1);
  });

  it("nennt den Beginn der Bücher und bucht eine Rechnung von diesem Tag wie jede andere", async () => {
    const rufen = await aufrufer();
    expect((await rufen("/rechnungen/extern")).json).toMatchObject({ booksBegin: null });
    await eroeffnen(rufen);
    expect((await rufen("/rechnungen/extern")).json).toMatchObject({ booksBegin: "2026-01-01" });
    // Die fehlende IBAN prüft Haben nur auf diesem Weg
    const { antwort } = await uebernehmen(rufen, "NEU-1", { issueDate: "2026-01-01", dueDate: "2026-01-15" });
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("IBAN fehlt");
  });

  it("hält die Eröffnung fest, solange eine Rechnung auf ihr aufbaut", async () => {
    const rufen = await aufrufer();
    const eroeffnung = await eroeffnen(rufen);
    expect((await uebernehmen(rufen, "ALT-1")).antwort.status).toBe(200);
    const vorher = await salden();
    const antwort = await rufen(`${EROEFFNUNG}/${eroeffnung}/stornieren`, { person: PERSON });
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("Rechnungen übernommen");
    expect(await salden()).toEqual(vorher);
  });

  it.each([
    { fall: "eine Steuerbehandlung ohne Gegenstück", mehr: { ...OHNE_STEUER, taxTreatment: "steuerfrei" }, grund: "Steuerbehandlung" },
    { fall: "Steuer trotz Kleinunternehmer", mehr: { ...REGULAER, taxTreatment: "kleinunternehmer" }, grund: "widersprechen" },
  ])("lehnt ab: $fall", async ({ mehr, grund }) => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const { antwort } = await uebernehmen(rufen, "ALT-1", mehr);
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
    expect(await zeilen("invoices")).toBe(0);
  });
});
