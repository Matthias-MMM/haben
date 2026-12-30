import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

vi.mock("../belege/extraction.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/extraction.ts")>()),
  extractionAvailable: () => false,
}));

// Nur das Lesen selbst ist ersetzt: Es gibt die Zeilen aus pdf() zurück, ohne eine davon wie bei einem Scan null
vi.mock("../belege/pdf-seitentext.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/pdf-seitentext.ts")>()),
  pdfPageTexts: (bytes: Uint8Array) => {
    const zeilen = [...new TextDecoder().decode(bytes).matchAll(/\(([^)]*)\) Tj/g)].map((treffer) => treffer[1]);
    return Promise.resolve(zeilen.length > 0 ? { pages: [zeilen.join("\n")], truncated: false } : null);
  },
}));

const FEHLT = "00000000-0000-4000-8000-000000000000";
const PERSON = "Erika Muster (user_7)";
/** Erfunden, in der Form eines echten; im Protokoll bricht es um */
const TICKET = "et9k3m2x7q4w8z1a";
const PROTOKOLL = ["Uebermittlungsprotokoll", "Transferticket: et9k3m2x7q", "4w8z1a"];
const LISTE = "/voranmeldungen";
const ABGABE = "/voranmeldungen/abgabe";

/** Eine Seite mit diesen Zeilen, als vollständige PDF */
function pdf(...zeilen: string[]) {
  const inhalt = `BT /F1 12 Tf 16 TL 50 750 Td ${zeilen.map((zeile) => `(${zeile}) Tj T*`).join(" ")} ET`;
  const objekte = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${inhalt.length} >>\nstream\n${inhalt}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let text = "%PDF-1.4\n";
  let verzeichnis = "0000000000 65535 f \n";
  for (const [i, objekt] of objekte.entries()) {
    verzeichnis += `${String(text.length).padStart(10, "0")} 00000 n \n`;
    text += `${i + 1} 0 obj\n${objekt}\nendobj\n`;
  }
  const ende = `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${text.length}\n%%EOF\n`;
  return new TextEncoder().encode(`${text}xref\n0 6\n${verzeichnis}${ende}`);
}

/** Zusatz von JuristaLabs: offene Voranmeldungen nennen und ihre Abgabe vermerken. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Voranmeldungen über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let voranmeldungen: typeof import("./voranmeldungen.ts");
  let belege: typeof import("../belege/index.ts");
  let vat: typeof import("../umsatzsteuer/index.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  let rechnungId: string;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    voranmeldungen = await import("./voranmeldungen.ts");
    belege = await import("../belege/index.ts");
    vat = await import("../umsatzsteuer/index.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, vat_return_filings, vat_frequencies, vat_return_submissions, vat_returns,
      audit_log, journal_lines, journal_entries, document_splits, document_amounts, documents, company cascade`;
    await sql`insert into company (id, name, versteuerung, kontenrahmen) values (1, 'Testfirma', 'ist', 'SKR03')`;
    await mcp.setMcpEnabled(actor, true);
    rechnungId = await gebuchteRechnung();
  });

  /** Erste Buchung im September 2026 mit 19,00 € Vorsteuer: Damit beginnen die Voranmeldungen, je Monat eine */
  async function gebuchteRechnung() {
    const { id } = await belege.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 7, 3]),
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

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Voranmeldung", days: 30, scopes }, new Date(), actor);
    return async (method: string, path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }

  async function hochgeladen(...zeilen: string[]) {
    const { id } = await belege.uploadDocument(actor, { bytes: pdf(...zeilen), filename: "Protokoll.pdf" });
    return id;
  }

  const angaben = (documentId: string) => ({
    year: 2026,
    month: 9,
    filedOn: "2026-10-08",
    transferTicket: TICKET,
    payable: -1_900,
    documentId,
    person: PERSON,
  });

  async function vermerke() {
    const [zeile] = await sql`select count(*)::int as n from vat_return_filings`;
    return zeile!.n as number;
  }

  it("nennt die Werte, vermerkt eine Abgabe genau einmal und nimmt sie aus der Liste", async () => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    const vorher = await rufen("GET", LISTE);
    expect(vorher.status, JSON.stringify(vorher.json)).toBe(200);
    const { data } = voranmeldungen.vatReturnsDueSchema.parse(vorher.json);
    // Der 10.10.2026 ist ein Samstag
    expect(data[0]).toEqual({
      year: 2026,
      month: 9,
      label: "September 2026",
      dueDate: "2026-10-12",
      payable: -1_900,
      fields: [{ number: "66", amount: 1_900 }],
    });
    expect(data[1]).toMatchObject({ year: 2026, month: 10, payable: 0, fields: [] });

    const auftrag = angaben(await hochgeladen(...PROTOKOLL));
    const erste = await rufen("POST", ABGABE, auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(voranmeldungen.vatReturnNotedSchema.parse(erste.json)).toEqual({ notedNow: true });
    expect((await rufen("POST", ABGABE, auftrag)).json).toEqual({ notedNow: false });
    expect((await rufen("POST", ABGABE, { ...auftrag, transferTicket: "et0000000000000b" })).status).toBe(409);
    expect(await vermerke()).toBe(1);

    const [vermerk] = await sql`select filed_on::text as tag, transfer_ticket as ticket, kz83::int as betrag from vat_return_filings`;
    expect(vermerk).toMatchObject({ tag: "2026-10-08", ticket: TICKET, betrag: -1_900 });
    const [protokoll] = await sql`select count(*)::int as n from audit_log where actor like ${`api:%, für ${PERSON}`}`;
    expect(protokoll!.n).toBeGreaterThan(0);
    const nachher = voranmeldungen.vatReturnsDueSchema.parse((await rufen("GET", LISTE)).json).data;
    expect(nachher.map((eine) => eine.month)).not.toContain(9);
    expect(nachher).toHaveLength(data.length - 1);
  }, 30_000);

  it("nennt mit Dauerfristverlängerung einen Tag im Monat danach", async () => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    await vat.saveDauerfrist(actor, { year: 2026, active: true, sondervorauszahlung: null });
    try {
      const { data } = voranmeldungen.vatReturnsDueSchema.parse((await rufen("GET", LISTE)).json);
      expect(data[0]).toMatchObject({ month: 9, dueDate: "2026-11-10" });
    } finally {
      // Die übrigen Tests rechnen ohne Verlängerung
      await vat.saveDauerfrist(actor, { year: 2026, active: false, sondervorauszahlung: null });
    }
  });

  it("lässt einen Entwurf mit Werten von Hand, wie er ist", async () => {
    await vat.saveDraft(actor, { year: 2026, month: 9 }, { mode: "manuell", kz81: 0, kz86: 0, kz66: 1_000, reason: "Werte laut Steuerbüro" });
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    const { data } = voranmeldungen.vatReturnsDueSchema.parse((await rufen("GET", LISTE)).json);
    expect(data[0]).toMatchObject({ month: 9, payable: -1_000, fields: [{ number: "66", amount: 1_000 }] });

    const documentId = await hochgeladen(...PROTOKOLL);
    const antwort = await rufen("POST", ABGABE, { ...angaben(documentId), payable: -1_000 });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    const [anmeldung] = await sql`select source, kz66::int as kz66 from vat_returns where status = 'sent'`;
    expect(anmeldung).toMatchObject({ source: "manuell", kz66: 1_000 });
  }, 30_000);

  it.each([
    { fall: "bei einem anderen Betrag", aendern: { payable: -1_800 } },
    { fall: "bei einem Tag vor dem Zeitraum", aendern: { filedOn: "2026-08-31" } },
    { fall: "bei einem Tag in der Zukunft", aendern: { filedOn: "2099-01-01" } },
    { fall: "bei einem Ticket, das nicht in der Datei steht", aendern: { transferTicket: "et9k3m2x7q4w8z1b" } },
    { fall: "bei einem abgeschnittenen Ticket", aendern: { transferTicket: TICKET.slice(0, 8) } },
    { fall: "vor der ersten Voranmeldung", aendern: { month: 8 } },
  ])("422 $fall, nichts vermerkt", async ({ aendern }) => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    const antwort = await rufen("POST", ABGABE, { ...angaben(await hochgeladen(...PROTOKOLL)), ...aendern });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(await vermerke()).toBe(0);
  });

  it("422 bei einem Bild und bei einer PDF ohne lesbaren Text, nichts vermerkt", async () => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    expect((await rufen("POST", ABGABE, angaben(rechnungId))).status).toBe(422);
    expect((await rufen("POST", ABGABE, angaben(await hochgeladen()))).status).toBe(422);
    expect(await vermerke()).toBe(0);
  });

  it("409, wenn es den Beleg nicht gibt", async () => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    expect((await rufen("POST", ABGABE, angaben(FEHLT))).status).toBe(409);
    expect(await vermerke()).toBe(0);
  });

  it.each([
    { fall: "mit einem Monat, den es nicht gibt", aendern: { month: 13 } },
    { fall: "ohne Person", aendern: { person: undefined } },
    { fall: "mit einem Betrag in Euro statt Cent", aendern: { payable: -19.5 } },
  ])("400 $fall", async ({ aendern }) => {
    const rufen = await aufrufer(["umsatzsteuer:vermerken"]);
    expect((await rufen("POST", ABGABE, { ...angaben(FEHLT), ...aendern })).status).toBe(400);
  });

  it("verlangt das eigene Recht", async () => {
    for (const scope of ["uebersicht:lesen", "belege:buchen", "bank:zuordnen"] as const) {
      const rufen = await aufrufer([scope]);
      expect((await rufen("GET", LISTE)).status, scope).toBe(403);
      expect((await rufen("POST", ABGABE, angaben(FEHLT))).status, scope).toBe(403);
    }
  });
});
