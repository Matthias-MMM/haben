import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { kleinunternehmerStand } from "../auswertungen/test-umsatz-stand.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

/** Zusatz von JuristaLabs: Offene eigene Rechnungen für Geldeingänge, mit echter Rechnung und Zahlung. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Offene Rechnungen für Geldeingänge über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let zuordnen: typeof import("./bank-zuordnen.ts");
  let umsaetze: typeof import("./bankumsaetze.ts");
  let mcp: typeof import("../mcp/index.ts");
  let bank: typeof import("../bank/index.ts");
  let rechnungen: typeof import("../rechnungen/index.ts");
  let stammdaten: typeof import("../stammdaten/index.ts");
  let sql: postgres.Sql;
  const actor = "test-user";
  const PERSON = "Erika Muster (user_7)";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id, name, email, role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    await sql`insert into company (id, name, strasse, plz, ort, email, telefon, steuernummer, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '+49 941 1', '181/815/08155',
              'DE123456789', 'BY', 'DE89370400440532013000', 'ist', 'SKR03')`;
    api = await import("./index.ts");
    zuordnen = await import("./bank-zuordnen.ts");
    umsaetze = await import("./bankumsaetze.ts");
    mcp = await import("../mcp/index.ts");
    bank = await import("../bank/index.ts");
    rechnungen = await import("../rechnungen/index.ts");
    stammdaten = await import("../stammdaten/index.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  async function token(scopes: import("../mcp/index.ts").TokenScope[] = ["bank:zuordnen"]) {
    await mcp.setMcpEnabled(actor, true);
    return (await mcp.createMcpToken({ name: "Geldeingänge", days: 30, scopes }, new Date(), actor)).token;
  }

  async function call(t: string, method: string, path: string, body?: unknown) {
    const response = await api.handleApiRequest(
      new Request(`http://localhost:3000/api/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${t}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  }

  /** Entwurf über 1.190,00 € brutto */
  async function entwurf(contactId: string) {
    const { id } = await rechnungen.createDraft(actor, {
      contactId,
      issueDate: "2026-09-01",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [{ description: "Leistungen August", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 }],
    });
    return id as string;
  }

  it("verlangt bank:zuordnen, und dieses Recht öffnet keine ganze Rechnung", async () => {
    const eine = `/zuordnungen/rechnungen/${randomUUID()}`;
    const andere = await token(mcp.TOKEN_SCOPES.filter((scope) => scope !== "bank:zuordnen" && !(mcp.QUELLEN_RECHTE as readonly string[]).includes(scope)));
    for (const path of ["/zuordnungen/rechnungen", eine]) {
      expect((await call(andere, "GET", path)).status, path).toBe(403);
    }
    const t = await token();
    expect((await call(t, "GET", "/rechnungen")).status).toBe(403);
    expect((await call(t, "GET", eine)).status).toBe(404);
  });

  it("nennt nur, worauf noch Geld eingehen kann", () => {
    type Zeile = Parameters<typeof import("./bank-zuordnen.ts").wartetAufGeld>[0];
    const offen: Zeile = { status: "final", kind: "rechnung", abgetreten: false, cancelledBy: null, open: 100 };
    expect(zuordnen.wartetAufGeld(offen)).toBe(true);
    const gruende: Partial<Zeile>[] = [
      { status: "draft" },
      { kind: "storno" },
      { kind: "korrektur" },
      { abgetreten: true },
      { cancelledBy: "S-1" },
      { open: 0 },
      { open: -100 },
    ];
    for (const grund of gruende) {
      expect(zuordnen.wartetAufGeld({ ...offen, ...grund }), JSON.stringify(grund)).toBe(false);
    }
  });

  it("nennt nach jeder Zahlung den Rest, eine bezahlte nur noch einzeln und nach dem Aufheben wieder", async () => {
    const kunde = await stammdaten.createContact(actor, {
      kundennummer: "",
      name: "Beispiel Kunde GmbH",
      strasse: "Hafenstraße 5",
      plz: "20457",
      ort: "Hamburg",
      land: "DE",
      email: "buchhaltung@kunde.example",
      ustId: "",
      iban: "",
      leitwegId: "",
      defaultFormat: null,
    });
    const nurEntwurf = await entwurf(kunde.id);
    const invoiceId = (await rechnungen.finalizeInvoice(actor, await entwurf(kunde.id), kleinunternehmerStand)).id as string;
    const [zeile] = await sql`select number from invoices where id = ${invoiceId}`;
    const t = await token();
    const liste = async () => (await call(t, "GET", "/zuordnungen/rechnungen")).json;
    const einzeln = async (id: string) => call(t, "GET", `/zuordnungen/rechnungen/${id}`);
    const erwartet = (open: number) => ({
      id: invoiceId,
      number: zeile!.number as string,
      customer: "Beispiel Kunde GmbH",
      issueDate: "2026-09-01",
      open,
    });

    // toEqual auf der rohen Antwort: kein weiteres Feld, etwa Anschrift oder Positionen, und kein Entwurf
    expect(await liste()).toEqual({ data: [erwartet(119_000)], total: 1 });
    expect(zuordnen.payableInvoiceListSchema.parse(await liste()).total).toBe(1);
    expect((await einzeln(nurEntwurf)).status).toBe(404);

    await bank.importStatement(
      actor,
      dkbCsv([
        ["10.09.26", "Beispiel Kunde GmbH", "Teil 1", "590,00"],
        ["20.09.26", "Beispiel Kunde GmbH", "Teil 2", "600,00"],
      ]),
      null,
    );
    const [erster, zweiter] = (await sql`select id from bank_transactions order by booking_date`).map((r) => r.id as string);
    const zahlen = async (umsatz: string, betrag: number) => {
      const order = { invoiceId, amount: betrag, open: betrag, person: PERSON };
      const { status, json } = await call(t, "POST", `/bankumsaetze/${umsatz}/zuordnen`, order);
      expect(status, JSON.stringify(json)).toBe(200);
      return umsaetze.bankTransactionSchema.parse(json);
    };

    await zahlen(erster!, 59_000);
    expect(await liste()).toEqual({ data: [erwartet(60_000)], total: 1 });
    const bezahlt = await zahlen(zweiter!, 60_000);
    expect(bezahlt).toMatchObject({ open: 0, allocations: [{ invoiceId, amount: 60_000 }] });
    expect(await liste()).toEqual({ data: [], total: 0 });
    expect(await einzeln(invoiceId)).toEqual({ status: 200, json: erwartet(0) });

    const zurueck = await call(t, "POST", `/zuordnungen/${bezahlt.allocations[0]!.id}/aufheben`, { person: PERSON });
    expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
    expect(await liste()).toEqual({ data: [erwartet(60_000)], total: 1 });
  });
});
