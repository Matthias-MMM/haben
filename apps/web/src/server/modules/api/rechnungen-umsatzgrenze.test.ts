import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/**
 * Zusatz von JuristaLabs: Übernimmt ein Kleinunternehmer eine Rechnung über seiner Umsatzgrenze, fragt der Aufruf zuerst.
 * Eigene Datei, weil eine Firma nach der ersten Buchung nicht mehr Kleinunternehmer werden kann. Erfundene Daten.
 */
describe.skipIf(!testDatabaseUrl)("Umsatzgrenze beim Übernehmen über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let buchen: typeof import("./rechnungen-uebernehmen-buchen.ts");
  let sql: postgres.Sql;
  let token: string;
  let kunde: string;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    await sql`insert into company (id, name, strasse, plz, ort, email, ust_id, bundesland, iban, versteuerung, kontenrahmen, kleinunternehmer)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', 'DE123456789', 'BY', 'DE89370400440532013000', 'ist', 'SKR03', true)`;
    const [kontakt] = await sql`insert into contacts (name, is_customer) values ('Muster Bau GmbH', true) returning id`;
    kunde = kontakt!.id as string;
    api = await import("./index.ts");
    buchen = await import("./rechnungen-uebernehmen-buchen.ts");
    const mcp = await import("../mcp/index.ts");
    await mcp.setMcpEnabled(actor, true);
    ({ token } = await mcp.createMcpToken({ name: "Eigene Rechnungen", days: 30, scopes: ["rechnungen:extern", "rechnungen:uebernehmen"] }, new Date(), actor));
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function senden(path: string, body: FormData | string) {
    const headers = { Authorization: `Bearer ${token}`, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) };
    const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1/rechnungen/extern${path}`, { method: "POST", headers, body }));
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  }

  it("nennt die Beträge, bucht nichts und übernimmt erst nach der Bestätigung", async () => {
    const form = new FormData();
    form.set("datei", new File(["%PDF-1.7\n% U-1\n%%EOF\n"], "U-1.pdf", { type: "application/pdf" }));
    const id = (await senden("", form)).json.id as string;
    // Wie die Lane von JuristaLabs: mit der Steuerbehandlung, die Haben für diese Firma vorschlägt
    const wartende = await api.handleApiRequest(
      new Request("http://localhost:3000/api/v1/rechnungen/extern", { headers: { Authorization: `Bearer ${token}` } }),
    );
    const [wartend] = ((await wartende.json()) as { data: { taxTreatment: string }[] }).data;
    const taxTreatment = wartend!.taxTreatment;
    expect(taxTreatment).toBe("kleinunternehmer");
    const angaben = {
      documentType: "rechnung",
      contactId: kunde,
      number: "U-1",
      issueDate: "2026-09-10",
      dueDate: "2026-09-24",
      taxTreatment,
      taxes: [{ rate: 0, net: 12_000_000, tax: 0 }],
      person: "Erika Muster (user_7)",
    };
    const rufen = async (body: object) => {
      const { status, json } = await senden(`/${id}/uebernehmen`, JSON.stringify(body));
      expect(status, `Vorschlag ${taxTreatment}: ${JSON.stringify(json)}`).toBe(200);
      return buchen.adoptedInvoiceSchema.parse(json);
    };

    const frage = await rufen(angaben);
    expect(frage).toMatchObject({ status: "umsatzgrenze", adoptedNow: false, invoiceId: null, umsatzgrenze: { rechnung: 12_000_000 } });
    expect(await sql`select id from invoices`).toHaveLength(0);

    const { vorjahresumsatz, ...betraege } = frage.umsatzgrenze!;
    const umsatzgrenze = { ...betraege, ...(vorjahresumsatz === null ? {} : { vorjahresumsatz }) };
    expect(await rufen({ ...angaben, umsatzgrenze })).toMatchObject({ status: "uebernommen", adoptedNow: true, umsatzgrenze: null });
    expect(await sql`select id from invoices`).toHaveLength(1);
  });
});
