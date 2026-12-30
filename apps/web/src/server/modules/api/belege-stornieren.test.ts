import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

// Die KI wird nicht aufgerufen, sie liest hier immer dieselbe erfundene Telefonrechnung: 40,00 € netto zu 19 %
vi.mock("../belege/extraction.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/extraction.ts")>()),
  extractionAvailable: () => true,
  extractDocument: async () => ({
    extraction: { quelle: "test", empfaenger: "Testfirma" },
    fields: {
      ...{ supplierName: "Beispiel Telekom GmbH", supplierUstId: "", invoiceNumber: "T-1", documentDate: "2026-09-15", dueDate: null },
      ...{ currency: "EUR", category: "telefon", amounts: [{ taxRate: 1900, net: 4_000, tax: 760 }], warnings: [] },
    },
  }),
}));

/** Kleinste Datei, die Haben als JPEG erkennt; das letzte Byte macht jede Datei einzigartig */
const jpeg = (marker: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 3, 5, 7, marker]);
const FREMD = "00000000-0000-4000-8000-000000000000";

/** Zusatz von JuristaLabs: Storno gebuchter Belege mit dem Recht belege:stornieren */
describe.skipIf(!testDatabaseUrl)("Beleg über die REST-API stornieren (Postgres)", () => {
  let api: typeof import("./index.ts");
  let apiDocuments: typeof import("./documents.ts");
  let stornieren: typeof import("./belege-stornieren.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    apiDocuments = await import("./documents.ts");
    stornieren = await import("./belege-stornieren.ts");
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
    await leeren(sql)`truncate mcp_calls, mcp_tokens, journal_lines, journal_entries, document_splits, document_amounts, documents, company cascade`;
  });

  async function firma(kontenrahmen: string) {
    await sql`insert into company (id, name, versteuerung, kontenrahmen, taetigkeit, einkunftsart, journal_ab)
      values (1, 'Testfirma', 'soll', ${kontenrahmen}, 'Beratung', 'gewerbe', 2026)`;
    await mcp.setMcpEnabled(actor, true);
  }

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Buchhaltung", days: 30, scopes }, new Date(), actor);
    return async (method: string, path: string, body?: BodyInit) => {
      const headers = { Authorization: `Bearer ${token}`, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, { method, headers, body }));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Senden = Awaited<ReturnType<typeof aufrufer>>;

  async function hochgeladen(send: Senden, marker: number) {
    const form = new FormData();
    form.append("datei", new File([jpeg(marker)], "telefon.jpg"));
    const { status, json } = await send("POST", "/belege", form);
    expect(status).toBe(201);
    await apiDocuments.drainDocumentBackgroundForTests();
    return json.id as string;
  }

  async function gebucht(send: Senden, marker: number) {
    const id = await hochgeladen(send, marker);
    const { version } = (await send("GET", `/belege/${id}`)).json;
    expect(await send("POST", `/belege/${id}/buchen`, JSON.stringify({ version }))).toMatchObject({ status: 200 });
    return id;
  }

  /** Buchungen zum Beleg und je Konto, was nach Soll und Haben übrig bleibt */
  async function journal(id: string) {
    const salden = await sql<{ account: string; saldo: number }[]>`select l.account, sum(l.debit - l.credit)::int as saldo
      from journal_lines l join journal_entries e on e.id = l.entry_id where e.source_id = ${id} group by l.account order by l.account`;
    const [zahl] = await sql<{ n: number }[]>`select count(*)::int as n from journal_entries where source_id = ${id}`;
    return { buchungen: zahl!.n, salden: salden.map((s) => s.saldo), konten: salden.map((s) => s.account) };
  }

  const alleRechte = ["belege:anlegen", "belege:buchen", "belege:stornieren"] as const;
  const storno = (allocationIds: string[] = [], reason = "Doppelt erfasst") => JSON.stringify({ reason, allocationIds });

  it.each([
    { kontenrahmen: "SKR03", konten: ["1576", "1600", "4920"] },
    { kontenrahmen: "SKR04", konten: ["1406", "3300", "6805"] },
  ])("$kontenrahmen: storniert mit Gegenbuchung, eine Wiederholung ändert nichts", async ({ kontenrahmen, konten }) => {
    await firma(kontenrahmen);
    const send = await aufrufer([...alleRechte]);
    const id = await gebucht(send, 1);

    const vorschau = stornieren.documentCancellationPreviewSchema.parse((await send("GET", `/belege/${id}/stornovorschau`)).json);
    expect(vorschau).toMatchObject({ problem: null, allocations: [] });
    expect(await journal(id)).toMatchObject({ buchungen: 1, konten });

    const erster = await send("POST", `/belege/${id}/stornieren`, storno());
    expect(erster).toMatchObject({ status: 200, json: { id, cancelledNow: true } });
    expect(erster.json.cancelledOn).toBeTruthy();
    expect(await journal(id)).toEqual({ buchungen: 2, konten, salden: [0, 0, 0] });
    const zeilen = await sql`select reason, date::text as date from document_cancellations where document_id = ${id}`;
    expect(zeilen.map((z) => ({ ...z }))).toEqual([{ reason: "Doppelt erfasst", date: vorschau.date }]);

    expect(await send("POST", `/belege/${id}/stornieren`, storno())).toMatchObject({ status: 200, json: { cancelledNow: false } });
    expect((await journal(id)).buchungen).toBe(2);
    expect((await send("GET", `/belege/${id}/stornovorschau`)).json).toMatchObject({ problem: "Der Beleg ist bereits storniert.", date: null });
  });

  it("ändert ohne Grund, mit fremder Zuordnung und ohne Recht nichts", async () => {
    await firma("SKR03");
    const send = await aufrufer([...alleRechte]);
    const id = await gebucht(send, 2);
    const pfad = `/belege/${id}/stornieren`;

    expect((await send("POST", pfad, storno([], "  "))).status).toBe(400);
    expect((await send("POST", pfad, JSON.stringify({ reason: "Doppelt erfasst" }))).status).toBe(400);
    expect((await send("POST", pfad, storno([FREMD]))).status).toBe(409);
    expect((await send("POST", `/belege/${FREMD}/stornieren`, storno())).status).toBe(404);
    const nurBuchen = await aufrufer(["belege:buchen"]);
    expect((await nurBuchen("POST", pfad, storno())).status).toBe(403);
    expect((await nurBuchen("GET", `/belege/${id}/stornovorschau`)).status).toBe(403);
    expect((await journal(id)).buchungen).toBe(1);
  });

  it("lehnt einen Beleg ab, der noch nicht gebucht ist", async () => {
    await firma("SKR03");
    const send = await aufrufer([...alleRechte]);
    const id = await hochgeladen(send, 3);
    const { json } = await send("GET", `/belege/${id}/stornovorschau`);
    expect(json).toMatchObject({ date: null, allocations: [] });
    expect(json.problem).toBeTruthy();
    expect((await send("POST", `/belege/${id}/stornieren`, storno())).status).toBe(422);
  });

  it("erfasst einen stornierten Beleg genau einmal neu, mit seinen Angaben und dem Empfänger", async () => {
    await firma("SKR03");
    const send = await aufrufer([...alleRechte]);
    const id = await gebucht(send, 4);
    const pfad = `/belege/${id}/neu-erfassen`;
    expect((await send("GET", `/belege/${id}`)).json).toMatchObject({ recipientName: "Testfirma" });
    expect((await send("POST", pfad)).status).toBe(422);
    expect((await send("POST", `/belege/${FREMD}/neu-erfassen`)).status).toBe(404);
    expect((await send("POST", `/belege/${id}/stornieren`, storno())).status).toBe(200);
    const nurBuchen = await aufrufer(["belege:buchen"]);
    expect((await nurBuchen("POST", pfad)).status).toBe(403);

    const neu = await send("POST", pfad);
    expect(neu).toMatchObject({
      status: 200,
      json: { enteredNow: true, status: "neu", replacesId: id, supplierName: "Beispiel Telekom GmbH", gross: 4_760 },
    });
    // Die Auslesung der KI bleibt am stornierten Beleg, der Empfänger kommt von dort
    expect(neu.json.recipientName).toBe("Testfirma");
    expect(neu.json.id).not.toBe(id);
    expect(await send("POST", pfad)).toMatchObject({ status: 200, json: { id: neu.json.id, enteredNow: false } });
    expect((await send("GET", `/belege/${id}`)).json).toMatchObject({ replacedById: neu.json.id });
    expect((await journal(id)).buchungen).toBe(2);
  });
});
