import { ACCOUNTS } from "@haben/core";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

// Die KI liest nichts aus: Die Belege füllt der Test wie die Oberfläche
vi.mock("../belege/extraction.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/extraction.ts")>()),
  extractionAvailable: () => false,
}));

const PERSON = "Erika Muster (user_7)";
const LIEFERANT = "Beispiel Hosting GmbH";
const EROEFFNUNG = "/wirtschaftsjahre/eroeffnung";
const SEITE = "Verspätete Rechnungen";
const VERBINDLICHKEITEN: string = ACCOUNTS.SKR03.verbindlichkeiten;
/** Saldenliste einer erfundenen UG, zusammen null. Die verspätete Rechnung steht nicht darin */
const SALDEN: Record<string, number> = { "0800": -100_000, "1200": 211_900, [VERBINDLICHKEITEN]: -11_900, "8400": -100_000 };
const EINGANG = "2026-01-12";
/** 100,00 € Aufwand und 19,00 € Vorsteuer an 119,00 € Verbindlichkeiten, im Haben positiv */
const GANZ = [-10_000, -1_900, 11_900];

/** Kleinste Datei, die Haben als JPEG erkennt; das letzte Byte macht jede Datei einzigartig */
const jpeg = (marker: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 9, 7, 8, marker]);

type Liste = { id: string; mark: string };
type Salden = Record<string, number>;

/** Was sich zwischen zwei Ständen geändert hat, der Größe nach */
const unterschied = (vorher: Salden, nachher: Salden) =>
  [...new Set([...Object.keys(vorher), ...Object.keys(nachher)])]
    .map((konto) => (nachher[konto] ?? 0) - (vorher[konto] ?? 0))
    .filter((betrag) => betrag !== 0)
    .sort((a, b) => a - b);

/** Zusatz von JuristaLabs: Rechnungen, die erst eintreffen, wenn ihr Tag gesperrt ist. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Verspätete Rechnungen über die REST-API buchen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let apiDocuments: typeof import("./documents.ts");
  let bank: typeof import("../bank/index.ts");
  let belege: typeof import("../belege/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  let marker = 0;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    apiDocuments = await import("./documents.ts");
    bank = await import("../bank/index.ts");
    belege = await import("../belege/index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await apiDocuments?.drainDocumentBackgroundForTests();
    await sql?.end();
  });

  beforeEach(async () => {
    await apiDocuments.drainDocumentBackgroundForTests();
    mcpServer.resetRateLimitForTests();
    await leeren(
      sql,
    )`truncate mcp_calls, mcp_tokens, contacts, document_splits, document_amounts, documents, lexoffice_vouchers, lexoffice_imports, bank_transactions, archive_files, journal_lines, journal_entries, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, ust_id, bundesland, versteuerung, kontenrahmen, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', 'DE123456789', 'BY', 'soll', 'SKR03', 'ug')`;
    await mcp.setMcpEnabled(actor, true);
  });

  /** Ohne `body` ein GET, sonst ein POST */
  async function aufrufer(
    scopes: import("../mcp/index.ts").TokenScope[] = ["jahr:abschliessen", "belege:buchen", "belege:stornieren", "bank:zuordnen", "umsatzsteuer:vermerken"],
  ) {
    const { token } = await mcp.createMcpToken({ name: "Späte Belege", days: 30, scopes }, new Date(), actor);
    return async (path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Die Bücher beginnen am 01.01.2026, davor lässt sich nichts buchen */
  async function eroeffnen(rufen: Rufen) {
    const balances = Object.entries(SALDEN).map(([account, balance]) => ({ account, balance }));
    const text = balances.map(({ account, balance }) => `${account};${balance}`).join("\n");
    const file = { name: "Saldenliste.csv", content: Buffer.from(text).toString("base64") };
    const abgabe = await rufen("/wirtschaftsjahre/saldenlisten", { file, balances, person: PERSON });
    expect(abgabe.status, JSON.stringify(abgabe.json)).toBe(200);
    const liste = ((await rufen(EROEFFNUNG)).json.lists as Liste[]).find((one) => one.id === abgabe.json.id);
    const gebucht = await rufen(EROEFFNUNG, { listId: liste!.id, asOf: "2025-12-31", mark: liste!.mark, person: PERSON });
    expect(gebucht.status, JSON.stringify(gebucht.json)).toBe(200);
  }

  /** Ein offener Beleg über 119,00 €, wie ihn die Oberfläche gespeichert hat */
  async function beleg(anders: Record<string, unknown> = {}) {
    marker++;
    const { id } = await belege.uploadDocument(actor, { bytes: jpeg(marker), filename: `spaet-${marker}.jpg` });
    const angaben = {
      supplierName: LIEFERANT,
      supplierUstId: "",
      invoiceNumber: `SPAET-${marker}`,
      documentDate: "2025-12-10",
      dueDate: null,
      category: "software",
      payment: "bank",
      note: "",
      amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      ...anders,
    };
    await belege.updateDocument(actor, id, mitKontierung(angaben as unknown as Parameters<typeof mitKontierung>[0]));
    return id;
  }

  const version = async (rufen: Rufen, id: string) => (await rufen(`/belege/${id}`)).json.version as string;

  const buchen = async (rufen: Rufen, id: string, arrivedOn = EINGANG, dazu: Record<string, unknown> = {}) =>
    rufen(`/belege/${id}/eingang`, { version: await version(rufen, id), arrivedOn, person: PERSON, ...dazu });

  /** Konten mit Saldo, im Haben positiv */
  async function salden(): Promise<Salden> {
    const rows = await sql`select account, sum(credit - debit)::int as betrag from journal_lines group by account having sum(credit - debit) <> 0`;
    return Object.fromEntries(rows.map((row) => [row.account as string, row.betrag as number]));
  }

  const buchungstage = async (id: string, herkunft: string) =>
    (await sql`select date::text as tag from journal_entries where source_type = ${herkunft} and source_id = ${id}`).map((row) => row.tag as string);

  it("bucht sie am Tag ihres Eingangs, zeigt das vorher und bucht nicht zweimal", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg();
    const stand = (await rufen(`/belege/${id}/eingang`)).json;
    expect(stand).toMatchObject({ locked: expect.stringContaining("01.01.2026"), problem: null, duplicates: [] });
    expect(stand.entries).toHaveLength(1);

    const vorher = await salden();
    const auftrag = { version: await version(rufen, id), arrivedOn: EINGANG, person: PERSON };
    const antwort = await rufen(`/belege/${id}/eingang`, auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toEqual({ bookedNow: true });
    expect((await rufen(`/belege/${id}/eingang`, auftrag)).json).toEqual({ bookedNow: false });

    expect(unterschied(vorher, await salden())).toEqual(GANZ);
    expect(await buchungstage(id, "document")).toEqual([EINGANG]);
    const gebucht = (await rufen(`/belege/${id}`)).json;
    expect(gebucht).toMatchObject({ status: "gebucht", documentDate: "2025-12-10" });
    const [notiz] = await sql`select note from documents where id = ${id}`;
    expect(notiz!.note).toContain("Eingegangen am 12.01.2026");
  });

  it("zählt ihre Vorsteuer in der Voranmeldung des Eingangs und in keiner anderen", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    expect((await buchen(rufen, await beleg())).status).toBe(200);
    const zeitraeume = (await rufen("/voranmeldungen")).json.data as { year: number; month: number; payable: number }[];
    const betroffen = zeitraeume.filter((one) => one.payable !== 0);
    expect(betroffen.map((one) => [one.year, Math.abs(one.payable)])).toEqual([[2026, 1_900]]);
    // Januar oder erstes Quartal, je nach Turnus der Firma
    expect([1, 41]).toContain(betroffen[0]!.month);
  });

  it("parkt keine Vorsteuer, wenn die Leistung zwischen Rechnung und Eingang lag, und nimmt ihre Zahlung an", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const vorher = await salden();
    const id = await beleg({ serviceFrom: "2025-12-01", serviceTo: "2025-12-31" });
    const antwort = await buchen(rufen, id);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(unterschied(vorher, await salden())).toEqual(GANZ);
    expect(await buchungstage(id, "freigabe")).toEqual([]);

    await bank.importStatement(actor, dkbCsv([["15.01.26", LIEFERANT, `Rechnung SPAET-${marker}`, "-119,00"]]), null);
    const [umsatz] = await sql`select id from bank_transactions`;
    const bezahlt = await rufen(`/bankumsaetze/${umsatz!.id}/zuordnen`, { documentId: id, amount: -11_900, open: -11_900, person: PERSON });
    expect(bezahlt.status, JSON.stringify(bezahlt.json)).toBe(200);
    // Übrig bleibt die Schuld aus der Eröffnung, und die Zahlung hat an der Vorsteuer nichts geändert
    const danach = await salden();
    expect(danach[VERBINDLICHKEITEN]).toBe(vorher[VERBINDLICHKEITEN]);
    expect(unterschied(vorher, danach)).toEqual(GANZ);
  });

  it("lässt die Vorsteuer warten, wenn die Leistung erst nach dem Eingang endet", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const vorher = await salden();
    const id = await beleg({ serviceFrom: "2026-01-01", serviceTo: "2026-03-31" });
    const antwort = await buchen(rufen, id);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    const freigaben = await buchungstage(id, "freigabe");
    expect(freigaben.length).toBeGreaterThan(0);
    expect(freigaben.every((tag) => tag > EINGANG)).toBe(true);
    expect(unterschied(vorher, await salden())).toEqual(GANZ);
  });

  it("lässt sich wieder stornieren", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const vorher = await salden();
    const id = await beleg();
    expect((await buchen(rufen, id)).status).toBe(200);
    expect((await rufen(`/belege/${id}/stornovorschau`)).json.problem).toBeNull();
    const storno = await rufen(`/belege/${id}/stornieren`, { reason: "Probelauf", allocationIds: [] });
    expect(storno.status, JSON.stringify(storno.json)).toBe(200);
    expect(await salden()).toEqual(vorher);
  });

  it.each([
    { fall: "vor dem Rechnungsdatum", tag: "2025-12-09", grund: "vor dem Rechnungsdatum" },
    { fall: "vor dem Beginn der Bücher", tag: "2025-12-20", grund: "davor lässt sich nichts buchen" },
    { fall: "in der Zukunft", tag: "2099-01-01", grund: "in der Zukunft" },
  ])("lehnt einen Tag des Eingangs ab: $fall", async ({ tag, grund }) => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const vorher = await salden();
    const id = await beleg();
    const antwort = await buchen(rufen, id, tag);
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
    expect(await salden()).toEqual(vorher);
    expect((await rufen(`/belege/${id}`)).json).toMatchObject({ status: "neu" });
  });

  it.each([
    { fall: "aus der Kasse bezahlt", anders: { payment: "kasse" }, grund: "Bar oder privat" },
    { fall: "ein Anlagegut", anders: { category: "anlage" }, grund: "Anlagegüter" },
  ])("lehnt ab und sagt es schon vorher: $fall", async ({ anders, grund }) => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg(anders);
    const stand = (await rufen(`/belege/${id}/eingang`)).json;
    expect(stand.locked).not.toBeNull();
    expect(stand.problem).toContain(grund);
    const antwort = await buchen(rufen, id);
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
  });

  it("lässt jede Rechnung, deren Tag offen ist, ihren üblichen Weg gehen", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg({ documentDate: "2026-01-15" });
    expect((await rufen(`/belege/${id}/eingang`)).json).toMatchObject({ locked: null, problem: null, entries: [] });
    const antwort = await buchen(rufen, id, "2026-02-01");
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("wie jeden anderen Beleg");
  });

  it("nennt den Weg in der Buchungsvorschau, aber nur, wenn der Tag gesperrt ist", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const hinweis = async (id: string) => String((await rufen(`/belege/${id}/buchungsvorschau`)).json.hint ?? "");
    expect(await hinweis(await beleg())).toContain(SEITE);
    expect(await hinweis(await beleg({ documentDate: "2026-01-15" }))).not.toContain(SEITE);
  });

  it("bucht eine mögliche Dublette erst mit Bestätigung", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const gleich = { invoiceNumber: "DOPPELT-1" };
    const erster = await beleg(gleich);
    expect((await buchen(rufen, erster)).status).toBe(200);
    const zweiter = await beleg(gleich);
    expect((await rufen(`/belege/${zweiter}/eingang`)).json.duplicates).toEqual([{ id: erster }]);
    expect((await buchen(rufen, zweiter)).status).toBe(409);
    expect((await buchen(rufen, zweiter, EINGANG, { duplicateConfirmed: true })).json).toEqual({ bookedNow: true });
  });

  it("bucht nur, was der Mensch gesehen hat", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg();
    const antwort = await rufen(`/belege/${id}/eingang`, { version: "alt", arrivedOn: EINGANG, person: PERSON });
    expect(antwort.status).toBe(409);
    expect(await buchungstage(id, "document")).toEqual([]);
  });

  it("verlangt das Recht zum Buchen", async () => {
    const id = await beleg();
    const lesen = await aufrufer(["belege:lesen"]);
    expect((await lesen(`/belege/${id}/eingang`)).status).toBe(403);
    expect((await buchen(lesen, id)).status).toBe(403);
  });
});
