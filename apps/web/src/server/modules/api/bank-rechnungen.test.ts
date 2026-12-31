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
  let verrechnen: typeof import("./rechnungen-verrechnen.ts");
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
    verrechnen = await import("./rechnungen-verrechnen.ts");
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

  async function kunde(name: string) {
    const { id } = await stammdaten.createContact(actor, {
      kundennummer: "",
      name,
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
    return id;
  }

  /** Ordnet einen ganzen Umsatz einer Rechnung zu und gibt ihn danach zurück */
  async function zahlen(t: string, umsatz: string, invoiceId: string, betrag: number) {
    const order = { invoiceId, amount: betrag, open: betrag, person: PERSON };
    const { status, json } = await call(t, "POST", `/bankumsaetze/${umsatz}/zuordnen`, order);
    expect(status, JSON.stringify(json)).toBe(200);
    return umsaetze.bankTransactionSchema.parse(json);
  }

  /** Entwurf über 1.190,00 € brutto, dazu je weiterem Nettobetrag eine Position */
  async function entwurf(contactId: string, weitere: number[] = []) {
    const { id } = await rechnungen.createDraft(actor, {
      contactId,
      issueDate: "2026-09-01",
      serviceFrom: null,
      serviceTo: null,
      paymentTermDays: 14,
      format: "zugferd",
      note: "",
      lines: [
        { description: "Leistungen August", quantity: 1000, unit: "Psch.", unitPrice: 100_000, taxRate: 1900 },
        ...weitere.map((unitPrice) => ({ description: "Fahrt", quantity: 1000, unit: "Psch.", unitPrice, taxRate: 1900 as const })),
      ],
    });
    return id as string;
  }

  async function rechnungAn(name: string, weitere: number[] = []) {
    const id = await entwurf(await kunde(name), weitere);
    return (await rechnungen.finalizeInvoice(actor, id, kleinunternehmerStand)).id as string;
  }

  /** Festgeschriebene Korrektur über eine ganze Position der Rechnung, gezählt ab 0 */
  async function korrigiere(invoiceId: string, position: number) {
    const zeilen = await sql`select id from invoice_lines where invoice_id = ${invoiceId} order by position`;
    const auswahl = { lineIds: [zeilen[position]!.id as string] } as unknown as import("../rechnungen/index.ts").CorrectionSelection;
    const korrektur = await rechnungen.createCorrection(actor, invoiceId, "2026-09-05", auswahl);
    return (await rechnungen.finalizeInvoice(actor, korrektur.id as string, kleinunternehmerStand)).id as string;
  }

  it("verlangt bank:zuordnen, und dieses Recht öffnet keine ganze Rechnung", async () => {
    const eine = `/zuordnungen/rechnungen/${randomUUID()}`;
    const andere = await token(mcp.TOKEN_SCOPES.filter((scope) => scope !== "bank:zuordnen" && !(mcp.QUELLEN_RECHTE as readonly string[]).includes(scope)));
    for (const path of ["/zuordnungen/rechnungen", eine, "/zuordnungen/verrechnungen"]) {
      expect((await call(andere, "GET", path)).status, path).toBe(403);
    }
    const verrechnung = { reducedBy: 100, person: PERSON };
    expect((await call(andere, "POST", `${eine}/verrechnen`, verrechnung)).status).toBe(403);
    const t = await token();
    expect((await call(t, "GET", "/rechnungen")).status).toBe(403);
    expect((await call(t, "GET", eine)).status).toBe(404);
    expect((await call(t, "POST", `${eine}/verrechnen`, verrechnung)).status).toBe(404);
    expect((await call(t, "POST", `/zuordnungen/verrechnungen/${randomUUID()}/aufheben`, { person: PERSON })).status).toBe(404);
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
    const kundeId = await kunde("Beispiel Kunde GmbH");
    const nurEntwurf = await entwurf(kundeId);
    const invoiceId = (await rechnungen.finalizeInvoice(actor, await entwurf(kundeId), kleinunternehmerStand)).id as string;
    const [zeile] = await sql`select number from invoices where id = ${invoiceId}`;
    const t = await token();
    const liste = async () => (await call(t, "GET", "/zuordnungen/rechnungen")).json;
    const einzeln = async (id: string) => call(t, "GET", `/zuordnungen/rechnungen/${id}`);
    const erwartet = (open: number) => ({
      id: invoiceId,
      number: zeile!.number as string,
      customer: "Beispiel Kunde GmbH",
      issueDate: "2026-09-01",
      correction: false,
      open,
      reducedBy: 0,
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

    await zahlen(t, erster!, invoiceId, 59_000);
    expect(await liste()).toEqual({ data: [erwartet(60_000)], total: 1 });
    const bezahlt = await zahlen(t, zweiter!, invoiceId, 60_000);
    expect(bezahlt).toMatchObject({ open: 0, allocations: [{ invoiceId, amount: 60_000 }] });
    expect(await liste()).toEqual({ data: [], total: 0 });
    expect(await einzeln(invoiceId)).toEqual({ status: 200, json: erwartet(0) });

    const zurueck = await call(t, "POST", `/zuordnungen/${bezahlt.allocations[0]!.id}/aufheben`, { person: PERSON });
    expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
    expect(await liste()).toEqual({ data: [erwartet(60_000)], total: 1 });
  });

  it("zieht eine offene Korrektur ab und verrechnet sie mit der Zahlung über den Rest, auch nach dem Aufheben", async () => {
    const festschreiben = async (id: string) => (await rechnungen.finalizeInvoice(actor, id, kleinunternehmerStand)).id as string;
    const invoiceId = await festschreiben(await entwurf(await kunde("Zweiter Kunde GmbH"), [20_000]));
    const [fahrt] = await sql`select id from invoice_lines where invoice_id = ${invoiceId} order by position desc limit 1`;
    // createCorrection liest von einer Auswahl nach Positionen nur die Kennungen
    const auswahl = { lineIds: [fahrt!.id as string] } as unknown as import("../rechnungen/index.ts").CorrectionSelection;
    const korrektur = await rechnungen.createCorrection(actor, invoiceId, "2026-09-05", auswahl);
    const korrekturId = await festschreiben(korrektur.id as string);

    const t = await token();
    const einzeln = async (id: string) => (await call(t, "GET", `/zuordnungen/rechnungen/${id}`)).json;
    const zeile = async () => {
      const { json } = await call(t, "GET", "/zuordnungen/rechnungen");
      const { data } = zuordnen.payableInvoiceListSchema.parse(json);
      expect(data.map(({ id }) => id)).not.toContain(korrekturId);
      return data.find(({ id }) => id === invoiceId);
    };
    expect(await zeile()).toMatchObject({ correction: false, open: 119_000, reducedBy: 23_800 });
    expect(await einzeln(invoiceId)).toMatchObject({ correction: false, open: 119_000, reducedBy: 23_800 });
    expect(await einzeln(korrekturId)).toMatchObject({ correction: true, open: -23_800, reducedBy: 0 });

    await bank.importStatement(
      actor,
      dkbCsv([
        ["25.09.26", "Zweiter Kunde GmbH", "Teil 3", "400,00"],
        ["28.09.26", "Zweiter Kunde GmbH", "Teil 4", "790,00"],
        ["29.09.26", "Zweiter Kunde GmbH", "Teil 5", "800,00"],
      ]),
      null,
    );
    const umsatz = async (zweck: string) => (await sql`select id from bank_transactions where purpose = ${zweck}`)[0]!.id as string;

    // Ein Teil geht allein auf die Rechnung
    const teil = await zahlen(t, await umsatz("Teil 3"), invoiceId, 40_000);
    expect(teil.allocations.map((a) => [a.invoiceId, a.amount])).toEqual([[invoiceId, 40_000]]);
    expect(await zeile()).toMatchObject({ open: 79_000, reducedBy: 23_800 });

    // Vom größeren Umsatz bliebe ein Teil offen, eine Aufteilung muss ihn aber ganz verbrauchen
    const zuGross = { invoiceId, amount: 79_000, open: 80_000, person: PERSON };
    expect((await call(t, "POST", `/bankumsaetze/${await umsatz("Teil 5")}/zuordnen`, zuGross)).status).toBe(422);
    expect(await zeile()).toMatchObject({ open: 79_000, reducedBy: 23_800 });

    for (const _ of ["zuerst", "nach dem Aufheben"]) {
      const rest = await zahlen(t, await umsatz("Teil 4"), invoiceId, 79_000);
      expect(rest.open).toBe(0);
      expect(Object.fromEntries(rest.allocations.map((a) => [a.invoiceId, a.amount]))).toEqual({ [invoiceId]: 102_800, [korrekturId]: -23_800 });
      expect(await zeile()).toBeUndefined();
      expect(await einzeln(invoiceId)).toMatchObject({ open: 0, reducedBy: 0 });
      expect(await einzeln(korrekturId)).toMatchObject({ correction: true, open: 0 });
      const zurueck = await call(t, "POST", `/zuordnungen/${rest.allocations[0]!.id}/aufheben`, { person: PERSON });
      expect(zurueck.json, JSON.stringify(zurueck.json)).toMatchObject({ open: 79_000, allocations: [] });
      expect(await zeile()).toMatchObject({ open: 79_000, reducedBy: 23_800 });
    }
  });

  it("verrechnet eine ganz gekürzte Rechnung ohne Zahlung mit allen Korrekturen, einmal und wieder aufhebbar", async () => {
    const t = await token();
    const invoiceId = await rechnungAn("Dritter Kunde GmbH", [20_000, 10_000]);
    const verrechne = (reducedBy: number, wer: string | undefined = PERSON) =>
      call(t, "POST", `/zuordnungen/rechnungen/${invoiceId}/verrechnen`, { reducedBy, person: wer });
    const einzeln = async (id: string) => (await call(t, "GET", `/zuordnungen/rechnungen/${id}`)).json;
    const gebucht = async () => {
      const [zeile] = await sql`select count(*)::int as n from invoice_settlements where invoice_id = ${invoiceId}`;
      return zeile!.n as number;
    };

    await bank.importStatement(actor, dkbCsv([["30.09.26", "Dritter Kunde GmbH", "Teil 6", "1.190,00"]]), null);
    const [umsatz] = await sql`select id from bank_transactions where purpose = 'Teil 6'`;
    await zahlen(t, umsatz!.id as string, invoiceId, 119_000);
    const erste = await korrigiere(invoiceId, 1);
    expect((await verrechne(23_800)).status, "es bliebe ein Rest").toBe(422);
    const zweite = await korrigiere(invoiceId, 2);
    expect(await einzeln(invoiceId)).toMatchObject({ open: 0, reducedBy: 35_700 });
    for (const falsch of [23_800, 35_701]) expect((await verrechne(falsch)).status, String(falsch)).toBe(409);
    expect((await verrechne(35_700, "")).status, "ohne Person").toBe(400);
    expect(await gebucht()).toBe(0);

    const antworten = await Promise.all([verrechne(35_700), verrechne(35_700)]);
    expect(antworten.filter(({ status }) => status === 200).length, JSON.stringify(antworten)).toBe(1);
    expect(await gebucht()).toBe(2);
    for (const id of [invoiceId, erste, zweite]) expect(await einzeln(id), id).toMatchObject({ open: 0, reducedBy: 0 });
    const offene = zuordnen.payableInvoiceListSchema.parse((await call(t, "GET", "/zuordnungen/rechnungen")).json);
    expect(offene.data.map(({ id }) => id)).not.toContain(invoiceId);
    // Das Verrechnungskonto steht nach jedem Paar auf null
    const [konto] = await sql`select coalesce(sum(debit - credit), 0)::int as saldo, count(*)::int as n from journal_lines where account = '1590'`;
    expect(konto).toMatchObject({ saldo: 0, n: 4 });

    const liste = async () => {
      const { status, json } = await call(t, "GET", "/zuordnungen/verrechnungen");
      expect(status, JSON.stringify(json)).toBe(200);
      return verrechnen.invoiceOffsetListSchema.parse(json);
    };
    const { data, total } = await liste();
    expect(total).toBe(2);
    expect(data.map(({ amount }) => amount).sort((a, b) => a - b)).toEqual([11_900, 23_800]);
    for (const eine of data) {
      expect(eine.customer).toBe("Dritter Kunde GmbH");
      expect(eine.number).toBeTruthy();
      expect(eine.correctionNumber).toBeTruthy();
      expect(eine.correctionNumber).not.toBe(eine.number);
    }

    const kleine = data.find(({ amount }) => amount === 11_900)!;
    const aufheben = () => call(t, "POST", `/zuordnungen/verrechnungen/${kleine.id}/aufheben`, { person: PERSON });
    const zurueck = await aufheben();
    expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
    expect(zurueck.json).toMatchObject({ id: invoiceId, open: 0, reducedBy: 11_900 });
    expect((await aufheben()).status).toBe(422);
    expect((await liste()).total).toBe(1);
    expect(await einzeln(zweite)).toMatchObject({ correction: true, open: -11_900 });
    const wieder = await verrechne(11_900);
    expect(wieder.status, JSON.stringify(wieder.json)).toBe(200);
    expect(wieder.json).toMatchObject({ open: 0, reducedBy: 0 });
    expect((await liste()).total).toBe(2);
  });

  it("braucht keinen Weg für eine einzige Korrektur über die ganze unbezahlte Rechnung: Haben verlangt ein Storno", async () => {
    const invoiceId = await rechnungAn("Vierter Kunde GmbH");
    // Schreibt ein neues Release sie fest, bliebe sie offen: settleInvoices lehnt sie ab, und unser Aufruf mit ihm
    await expect(korrigiere(invoiceId, 0)).rejects.toThrow("Storno");
  });
});
