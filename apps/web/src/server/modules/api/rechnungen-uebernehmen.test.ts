import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

const ANGABEN = {
  number: "2026-17",
  issueDate: "2026-09-10",
  dueDate: "2026-09-24",
  taxes: [{ rate: 1900, net: 10_000, tax: 1_900 }],
  buyerContact: { name: "Muster Bau GmbH", ort: "Musterstadt" },
};

/** Zusatz von JuristaLabs: eingelieferte Ausgangsrechnungen mit dem Recht rechnungen:uebernehmen lesen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Wartende Ausgangsrechnungen über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let uebernehmen: typeof import("./rechnungen-uebernehmen.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    uebernehmen = await import("./rechnungen-uebernehmen.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, inbox_outgoing, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen) values (1, 'Testfirma', 'ist', 'SKR03')`;
    await mcp.setMcpEnabled(actor, true);
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Eigene Rechnungen", days: 30, scopes }, new Date(), actor);
    return async (method: "GET" | "POST", body?: FormData) => {
      const init = { method, headers: { Authorization: `Bearer ${token}` }, ...(body ? { body } : {}) };
      const response = await api.handleApiRequest(new Request("http://localhost:3000/api/v1/rechnungen/extern", init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Eine PDF ohne E-Rechnung; der Name steht auch im Inhalt, damit sich zwei Dateien unterscheiden */
  function formular(name: string, angaben?: object, type = "application/pdf") {
    const form = new FormData();
    form.set("datei", new File([`%PDF-1.7\n% ${name}\n%%EOF\n`], name, { type }));
    if (angaben) form.set("angaben", JSON.stringify(angaben));
    return form;
  }

  async function wartende(rufen: Rufen) {
    const { status, json } = await rufen("GET");
    expect(status, JSON.stringify(json)).toBe(200);
    return uebernehmen.waitingInvoicesSchema.parse(json);
  }

  it("nennt eine eingelieferte Rechnung mit ihren Angaben, bis sie verworfen ist", async () => {
    const rufen = await aufrufer(["rechnungen:extern", "rechnungen:uebernehmen"]);
    expect(await wartende(rufen)).toEqual({ data: [], total: 0, booksBegin: null });
    const eingeliefert = await rufen("POST", formular("Rechnung März 2026-17.pdf", ANGABEN));
    expect(eingeliefert.status, JSON.stringify(eingeliefert.json)).toBe(201);
    const id = eingeliefert.json.id as string;

    const { data, total } = await wartende(rufen);
    expect(total).toBe(1);
    expect(data).toMatchObject([
      {
        id,
        art: "unbekannt",
        herkunft: "api",
        eInvoice: false,
        documentType: "rechnung",
        number: "2026-17",
        issueDate: "2026-09-10",
        dueDate: "2026-09-24",
        taxTreatment: "regulaer",
        taxes: ANGABEN.taxes,
        gross: 11_900,
        contactId: null,
        customer: { name: "Muster Bau GmbH", ort: "Musterstadt", ustId: null },
        refersTo: null,
      },
    ]);
    expect(data[0]!.filename).toContain("2026-17");
    expect(data[0]!.hinweise).toHaveLength(1);

    await sql`update inbox_outgoing set status = 'verworfen' where id = ${id}`;
    expect(await wartende(rufen)).toEqual({ data: [], total: 0, booksBegin: null });
  });

  it.each(["application/pdf", "application/octet-stream"])("lässt ohne Angaben alles leer, was niemand weiß (%s)", async (type) => {
    const rufen = await aufrufer(["rechnungen:extern", "rechnungen:uebernehmen"]);
    expect((await rufen("POST", formular("ohne.pdf", undefined, type))).status).toBe(201);
    const { data } = await wartende(rufen);
    expect(data).toMatchObject([{ art: "unbekannt", number: null, issueDate: null, dueDate: null, taxes: [], gross: null, customer: null }]);
  });

  it("nennt dieselbe Datei nur einmal", async () => {
    const rufen = await aufrufer(["rechnungen:extern", "rechnungen:uebernehmen"]);
    expect((await rufen("POST", formular("zweimal.pdf", ANGABEN))).status).toBe(201);
    expect((await rufen("POST", formular("zweimal.pdf", ANGABEN))).status).toBe(200);
    expect((await wartende(rufen)).total).toBe(1);
  });

  it("nennt die ältesten zuerst und zählt auch die übrigen", async () => {
    const rufen = await aufrufer(["rechnungen:extern", "rechnungen:uebernehmen"]);
    const nummern = Array.from({ length: uebernehmen.WARTENDE_HOECHSTENS + 1 }, (_, n) => `N-${n}`);
    for (const number of nummern) expect((await rufen("POST", formular(`${number}.pdf`, { ...ANGABEN, number }))).status).toBe(201);
    const { data, total } = await wartende(rufen);
    expect(total).toBe(nummern.length);
    expect(data.map((one) => one.number)).toEqual(nummern.slice(0, uebernehmen.WARTENDE_HOECHSTENS));
  }, 60_000);

  it("verlangt das eigene Recht, und dieses liefert nichts ein", async () => {
    for (const scope of ["rechnungen:extern", "rechnungen:lesen", "bank:zuordnen"] as const) {
      expect((await (await aufrufer([scope]))("GET")).status, scope).toBe(403);
    }
    expect((await (await aufrufer(["rechnungen:uebernehmen"]))("POST", formular("nein.pdf"))).status).toBe(403);
  });
});
