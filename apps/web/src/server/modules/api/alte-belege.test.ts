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
const SEITE = "Lieferantenrechnungen aus früheren Büchern";
const VERBINDLICHKEITEN: string = ACCOUNTS.SKR03.verbindlichkeiten;
/** Saldenliste einer erfundenen UG: Sie schuldet einem Lieferanten noch 119,00 €. Zusammen null */
const SALDEN: Record<string, number> = { "0800": -100_000, "1200": 211_900, [VERBINDLICHKEITEN]: -11_900, "8400": -100_000 };

/** Kleinste Datei, die Haben als JPEG erkennt; das letzte Byte macht jede Datei einzigartig */
const jpeg = (marker: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 9, 7, 9, marker]);

type Liste = { id: string; mark: string; issues: string[] };

/** Zusatz von JuristaLabs: Rechnungen von Lieferanten von vor dem Beginn der Bücher. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Alte Belege über die REST-API übernehmen (Postgres)", () => {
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
  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[] = ["jahr:abschliessen", "belege:buchen", "bank:zuordnen"]) {
    const { token } = await mcp.createMcpToken({ name: "Alte Belege", days: 30, scopes }, new Date(), actor);
    return async (path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const init = body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Bucht die Eröffnung zum 01.01.2026 aus einer Saldenliste und nennt ihre Kennung */
  async function eroeffnen(rufen: Rufen) {
    const balances = Object.entries(SALDEN).map(([account, balance]) => ({ account, balance }));
    const text = balances.map(({ account, balance }) => `${account};${balance}`).join("\n");
    const file = { name: "Saldenliste.csv", content: Buffer.from(text).toString("base64") };
    const abgabe = await rufen("/wirtschaftsjahre/saldenlisten", { file, balances, person: PERSON });
    expect(abgabe.status, JSON.stringify(abgabe.json)).toBe(200);
    const liste = ((await rufen(EROEFFNUNG)).json.lists as Liste[]).find((one) => one.id === abgabe.json.id);
    const gebucht = await rufen(EROEFFNUNG, { listId: liste!.id, asOf: "2025-12-31", mark: liste!.mark, person: PERSON });
    expect(gebucht.status, JSON.stringify(gebucht.json)).toBe(200);
    return ((await rufen(EROEFFNUNG)).json.openings as { id: string }[])[0]!.id;
  }

  /** Ein offener Beleg über 119,00 €, wie ihn die Oberfläche gespeichert hat */
  async function beleg(documentDate = "2025-12-10") {
    marker++;
    const { id } = await belege.uploadDocument(actor, { bytes: jpeg(marker), filename: `alt-${marker}.jpg` });
    await belege.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: LIEFERANT,
        supplierUstId: "",
        invoiceNumber: `ALT-${marker}`,
        documentDate,
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      } as Parameters<typeof mitKontierung>[0]),
    );
    return id;
  }

  const version = async (rufen: Rufen, id: string) => (await rufen(`/belege/${id}`)).json.version as string;

  async function uebernehmen(rufen: Rufen, id: string) {
    const auftrag = { version: await version(rufen, id), person: PERSON };
    const senden = () => rufen(`/belege/${id}/uebernehmen`, auftrag);
    return { antwort: await senden(), nochmal: senden };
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

  it("übernimmt sie ohne zweite Buchung und nimmt ihre Zahlung an", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg();
    const vorher = await salden();
    const buchungen = await zeilen("journal_entries");

    const { antwort, nochmal } = await uebernehmen(rufen, id);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toEqual({ takenOverNow: true });
    expect((await nochmal()).json).toEqual({ takenOverNow: false });
    expect(await salden()).toEqual(vorher);
    expect(await zeilen("journal_entries")).toBe(buchungen);
    expect(await zeilen("lexoffice_vouchers")).toBe(1);
    expect((await rufen(`/belege/${id}`)).json).toMatchObject({ status: "gebucht", gross: 11_900 });

    await bank.importStatement(actor, dkbCsv([["15.01.26", LIEFERANT, `Alte Rechnung ALT-${marker}`, "-119,00"]]), null);
    const [umsatz] = await sql`select id from bank_transactions`;
    const bezahlt = await rufen(`/bankumsaetze/${umsatz!.id}/zuordnen`, { documentId: id, amount: -11_900, open: -11_900, person: PERSON });
    expect(bezahlt.status, JSON.stringify(bezahlt.json)).toBe(200);
    expect((await salden())[VERBINDLICHKEITEN]).toBeUndefined();
  });

  it("nimmt nicht mehr an, als laut Eröffnung offen war, und lässt dabei nichts zurück", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    expect((await uebernehmen(rufen, await beleg())).antwort.status).toBe(200);
    const zweiter = await beleg();
    const { antwort } = await uebernehmen(rufen, zweiter);
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("passt nicht mehr hinein");
    expect(await zeilen("lexoffice_vouchers")).toBe(1);
    expect(await zeilen("lexoffice_imports")).toBe(1);
    expect((await rufen(`/belege/${zweiter}`)).json).toMatchObject({ status: "neu" });
  });

  it("lehnt einen Beleg vom ersten Tag der Bücher ab, ebenso jeden ohne Eröffnung", async () => {
    const rufen = await aufrufer();
    const ohne = await uebernehmen(rufen, await beleg());
    expect(ohne.antwort.status).toBe(422);
    await eroeffnen(rufen);
    const { antwort } = await uebernehmen(rufen, await beleg("2026-01-01"));
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("wie jeden anderen buchen");
    expect(await zeilen("lexoffice_vouchers")).toBe(0);
  });

  it("übernimmt nur, was der Mensch gesehen hat", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg();
    const antwort = await rufen(`/belege/${id}/uebernehmen`, { version: "alt", person: PERSON });
    expect(antwort.status).toBe(409);
    expect(await zeilen("lexoffice_vouchers")).toBe(0);
  });

  it.each([
    { fall: "aus der Kasse bezahlt", spalte: "payment", wert: "kasse", grund: "bar oder privat" },
    { fall: "nach § 13b", spalte: "reverse_charge", wert: "eu", grund: "13b" },
    { fall: "ohne Lieferant", spalte: "supplier_name", wert: "", grund: "Lieferant" },
  ])("lehnt ab: $fall", async ({ spalte, wert, grund }) => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const id = await beleg();
    await sql`update documents set ${sql({ [spalte]: wert })} where id = ${id}`;
    const { antwort } = await uebernehmen(rufen, id);
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(grund);
    expect(await zeilen("lexoffice_vouchers")).toBe(0);
  });

  it("warnt in der Buchungsvorschau vor doppeltem Aufwand, aber nur bei alten Belegen", async () => {
    const rufen = await aufrufer();
    await eroeffnen(rufen);
    const vorschau = async (id: string) => (await rufen(`/belege/${id}/buchungsvorschau`)).json.hint;
    expect(await vorschau(await beleg())).toContain(SEITE);
    expect((await vorschau(await beleg("2026-01-15"))) ?? "").not.toContain(SEITE);
  });

  it("hält die Eröffnung fest, solange ein Beleg auf ihr aufbaut", async () => {
    const rufen = await aufrufer();
    const eroeffnung = await eroeffnen(rufen);
    expect((await uebernehmen(rufen, await beleg())).antwort.status).toBe(200);
    const vorher = await salden();
    const antwort = await rufen(`${EROEFFNUNG}/${eroeffnung}/stornieren`, { person: PERSON });
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain("Rechnungen übernommen");
    expect(await salden()).toEqual(vorher);
  });

  it("verlangt das Recht zum Buchen", async () => {
    const id = await beleg();
    const lesen = await aufrufer(["belege:lesen"]);
    expect((await uebernehmen(lesen, id)).antwort.status).toBe(403);
  });
});
