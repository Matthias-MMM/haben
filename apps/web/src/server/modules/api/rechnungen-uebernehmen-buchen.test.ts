import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { pdfWithXml } from "../../test-pdf.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

const FEHLT = "00000000-0000-4000-8000-000000000000";
const PERSON = "Erika Muster (user_7)";
const KUNDE = "Muster Bau GmbH";
const BESTELLUNG = "4500012345";

const euro = (cent: number) => (cent / 100).toFixed(2);
const steuer = (net: number) => Math.round(net * 0.19);

/** E-Rechnung nach EN 16931 im Format CII, von Hand geschrieben; mit `bezug` eine Gutschrift zu dieser Rechnung (BT-25) */
function eRechnung({ number, net, bezug }: { number: string; net: number; bezug?: string }) {
  const [netto, umsatzsteuer, brutto] = [euro(net), euro(steuer(net)), euro(net + steuer(net))];
  const faellig = `<ram:SpecifiedTradePaymentTerms><ram:DueDateDateTime><udt:DateTimeString format="102">20260924</udt:DateTimeString></ram:DueDateDateTime></ram:SpecifiedTradePaymentTerms>`;
  const zu = `<ram:InvoiceReferencedDocument><ram:IssuerAssignedID>${bezug}</ram:IssuerAssignedID><ram:FormattedIssueDateTime><qdt:DateTimeString format="102">20260910</qdt:DateTimeString></ram:FormattedIssueDateTime></ram:InvoiceReferencedDocument>`;
  return pdfWithXml(`<?xml version="1.0" encoding="UTF-8"?>
<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100" xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100" xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100" xmlns:qdt="urn:un:unece:uncefact:data:standard:QualifiedDataType:100">
  <rsm:ExchangedDocumentContext><ram:GuidelineSpecifiedDocumentContextParameter><ram:ID>urn:cen.eu:en16931:2017</ram:ID></ram:GuidelineSpecifiedDocumentContextParameter></rsm:ExchangedDocumentContext>
  <rsm:ExchangedDocument><ram:ID>${number}</ram:ID><ram:TypeCode>${bezug ? 381 : 380}</ram:TypeCode><ram:IssueDateTime><udt:DateTimeString format="102">${bezug ? "20260912" : "20260910"}</udt:DateTimeString></ram:IssueDateTime></rsm:ExchangedDocument>
  <rsm:SupplyChainTradeTransaction>
    <ram:IncludedSupplyChainTradeLineItem>
      <ram:AssociatedDocumentLineDocument><ram:LineID>1</ram:LineID></ram:AssociatedDocumentLineDocument>
      <ram:SpecifiedTradeProduct><ram:Name>Beratung</ram:Name></ram:SpecifiedTradeProduct>
      <ram:SpecifiedLineTradeAgreement><ram:NetPriceProductTradePrice><ram:ChargeAmount>${netto}</ram:ChargeAmount></ram:NetPriceProductTradePrice></ram:SpecifiedLineTradeAgreement>
      <ram:SpecifiedLineTradeDelivery><ram:BilledQuantity unitCode="H87">1</ram:BilledQuantity></ram:SpecifiedLineTradeDelivery>
      <ram:SpecifiedLineTradeSettlement><ram:ApplicableTradeTax><ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>S</ram:CategoryCode><ram:RateApplicablePercent>19</ram:RateApplicablePercent></ram:ApplicableTradeTax><ram:SpecifiedTradeSettlementLineMonetarySummation><ram:LineTotalAmount>${netto}</ram:LineTotalAmount></ram:SpecifiedTradeSettlementLineMonetarySummation></ram:SpecifiedLineTradeSettlement>
    </ram:IncludedSupplyChainTradeLineItem>
    <ram:ApplicableHeaderTradeAgreement>
      <ram:SellerTradeParty><ram:Name>Testfirma</ram:Name><ram:PostalTradeAddress><ram:PostcodeCode>93047</ram:PostcodeCode><ram:LineOne>Musterstraße 1</ram:LineOne><ram:CityName>Regensburg</ram:CityName><ram:CountryID>DE</ram:CountryID></ram:PostalTradeAddress><ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">DE123456789</ram:ID></ram:SpecifiedTaxRegistration></ram:SellerTradeParty>
      <ram:BuyerTradeParty><ram:Name>${KUNDE}</ram:Name></ram:BuyerTradeParty>
      <ram:BuyerOrderReferencedDocument><ram:IssuerAssignedID>${BESTELLUNG}</ram:IssuerAssignedID></ram:BuyerOrderReferencedDocument>
    </ram:ApplicableHeaderTradeAgreement>
    <ram:ApplicableHeaderTradeDelivery></ram:ApplicableHeaderTradeDelivery>
    <ram:ApplicableHeaderTradeSettlement>
      <ram:InvoiceCurrencyCode>EUR</ram:InvoiceCurrencyCode>
      <ram:ApplicableTradeTax><ram:CalculatedAmount>${umsatzsteuer}</ram:CalculatedAmount><ram:TypeCode>VAT</ram:TypeCode><ram:BasisAmount>${netto}</ram:BasisAmount><ram:CategoryCode>S</ram:CategoryCode><ram:RateApplicablePercent>19</ram:RateApplicablePercent></ram:ApplicableTradeTax>
      ${bezug ? "" : faellig}
      <ram:SpecifiedTradeSettlementHeaderMonetarySummation><ram:LineTotalAmount>${netto}</ram:LineTotalAmount><ram:TaxBasisTotalAmount>${netto}</ram:TaxBasisTotalAmount><ram:TaxTotalAmount currencyID="EUR">${umsatzsteuer}</ram:TaxTotalAmount><ram:GrandTotalAmount>${brutto}</ram:GrandTotalAmount><ram:DuePayableAmount>${brutto}</ram:DuePayableAmount></ram:SpecifiedTradeSettlementHeaderMonetarySummation>
      ${bezug ? zu : ""}
    </ram:ApplicableHeaderTradeSettlement>
  </rsm:SupplyChainTradeTransaction>
</rsm:CrossIndustryInvoice>`);
}

/** Zusatz von JuristaLabs: wartende Ausgangsrechnungen übernehmen und verwerfen. Erfundene Daten, jeder Test eigene Nummern. */
describe.skipIf(!testDatabaseUrl)("Ausgangsrechnungen über die REST-API übernehmen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let bank: typeof import("../bank/index.ts");
  let buchen: typeof import("./rechnungen-uebernehmen-buchen.ts");
  let liste: typeof import("./rechnungen-uebernehmen.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  let kunde: string;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    await sql`insert into company (id, name, strasse, plz, ort, email, ust_id, bundesland, iban, versteuerung, kontenrahmen)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', 'DE123456789', 'BY', 'DE89370400440532013000', 'soll', 'SKR03')`;
    const [kontakt] = await sql`insert into contacts (name, is_customer, strasse, plz, ort)
      values (${KUNDE}, true, 'Hafenweg 3', '20457', 'Hamburg') returning id`;
    kunde = kontakt!.id as string;
    api = await import("./index.ts");
    bank = await import("../bank/index.ts");
    buchen = await import("./rechnungen-uebernehmen-buchen.ts");
    liste = await import("./rechnungen-uebernehmen.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
    await mcp.setMcpEnabled(actor, true);
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(() => {
    mcpServer.resetRateLimitForTests();
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[] = ["rechnungen:extern", "rechnungen:uebernehmen", "rechnungen:lesen"]) {
    const { token } = await mcp.createMcpToken({ name: "Eigene Rechnungen", days: 30, scopes }, new Date(), actor);
    return async (method: "GET" | "POST", path: string, body?: unknown) => {
      const form = body instanceof FormData;
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined || form ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  /** Liefert eine Datei ein und nennt ihre Kennung; ein Text steht für eine PDF ohne E-Rechnung */
  async function liefern(rufen: Rufen, name: string, inhalt?: Uint8Array) {
    const form = new FormData();
    form.set("datei", new File([inhalt ? new Uint8Array(inhalt) : `%PDF-1.7\n% ${name}\n%%EOF\n`], `${name}.pdf`, { type: "application/pdf" }));
    const { status, json } = await rufen("POST", "/rechnungen/extern", form);
    expect(status, JSON.stringify(json)).toBe(201);
    return json.id as string;
  }

  const angaben = (number: string) => ({
    documentType: "rechnung",
    contactId: kunde,
    number,
    issueDate: "2026-09-10",
    dueDate: "2026-09-24",
    taxTreatment: "regulaer",
    taxes: [{ rate: 1900, net: 10_000, tax: 1_900 }],
    person: PERSON,
  });

  async function wartet(rufen: Rufen, id: string) {
    const { status, json } = await rufen("GET", "/rechnungen/extern");
    expect(status, JSON.stringify(json)).toBe(200);
    return liste.waitingInvoicesSchema.parse(json).data.find((one) => one.id === id);
  }

  async function uebernehmen(rufen: Rufen, id: string, body: object, weg = "uebernehmen") {
    const { status, json } = await rufen("POST", `/rechnungen/extern/${id}/${weg}`, body);
    expect(status, JSON.stringify(json)).toBe(200);
    return buchen.adoptedInvoiceSchema.parse(json);
  }

  async function rechnungen() {
    const [zahl] = await sql`select count(*)::int as n from invoices`;
    return zahl!.n as number;
  }

  it("bucht eine geprüfte PDF genau einmal und nennt die Person im Audit-Log", async () => {
    const rufen = await aufrufer();
    const id = await liefern(rufen, "A-1");
    const vorher = await rechnungen();
    const erste = await uebernehmen(rufen, id, angaben("A-1"));
    expect(erste).toMatchObject({ status: "uebernommen", adoptedNow: true, umsatzgrenze: null });
    expect((await rufen("GET", `/rechnungen/${erste.invoiceId}`)).json).toMatchObject({
      kind: "rechnung",
      number: "A-1",
      contactId: kunde,
      dueDate: "2026-09-24",
      gross: 11_900,
      open: 11_900,
    });
    expect((await rufen("GET", `/rechnungen/extern/${id}`)).json).toMatchObject({ status: "uebernommen", invoiceId: erste.invoiceId });
    expect(await wartet(rufen, id)).toBeUndefined();

    expect(await uebernehmen(rufen, id, angaben("A-1"))).toEqual({ ...erste, adoptedNow: false });
    expect(await rechnungen()).toBe(vorher + 1);
    const [eintraege] = await sql`select count(*)::int as n from audit_log
      where actor like ${`api:%, für ${PERSON}`} and new_value::text like '%A-1%'`;
    expect(eintraege!.n).toBeGreaterThan(0);
  });

  it("lässt einen Geldeingang der übernommenen Rechnung zuordnen", async () => {
    const rufen = await aufrufer(["rechnungen:extern", "rechnungen:uebernehmen", "rechnungen:lesen", "bank:zuordnen"]);
    const { invoiceId } = await uebernehmen(rufen, await liefern(rufen, "B-1"), angaben("B-1"));
    await bank.importStatement(actor, dkbCsv([["15.09.26", KUNDE, "Rechnung B-1", "119,00"]]), null);
    const [umsatz] = await sql`select id from bank_transactions`;
    const auftrag = { invoiceId, amount: 11_900, open: 11_900, person: PERSON };
    const bezahlt = await rufen("POST", `/bankumsaetze/${umsatz!.id}/zuordnen`, auftrag);
    expect(bezahlt.status, JSON.stringify(bezahlt.json)).toBe(200);
    expect(bezahlt.json).toMatchObject({ open: 0, allocations: [{ kind: "invoice", amount: 11_900 }] });
    expect((await rufen("GET", `/rechnungen/${invoiceId}`)).json).toMatchObject({ open: 0 });
  });

  it("lehnt Angaben ab, die der E-Rechnung widersprechen, und behält ihre Bestellnummer", async () => {
    const rufen = await aufrufer();
    const id = await liefern(rufen, "C-1", eRechnung({ number: "C-1", net: 10_000 }));
    expect(await wartet(rufen, id)).toMatchObject({ art: "rechnung", eInvoice: true, number: "C-1", gross: 11_900, contactId: kunde });
    const falsch = { ...angaben("C-1"), taxes: [{ rate: 1900, net: 20_000, tax: 3_800 }] };
    expect((await rufen("POST", `/rechnungen/extern/${id}/uebernehmen`, falsch)).status).toBe(422);
    expect(await wartet(rufen, id)).toBeDefined();
    const { invoiceId } = await uebernehmen(rufen, id, angaben("C-1"));
    expect((await rufen("GET", `/rechnungen/${invoiceId}`)).json).toMatchObject({ number: "C-1", buyerOrderReference: BESTELLUNG });
  });

  it.each([
    { art: "storno", net: 10_000, rechnung: "D-1", minderung: "D-1-S" },
    { art: "korrektur", net: 1_000, rechnung: "E-1", minderung: "E-1-K" },
  ])("bucht $art erst nach der Rechnung und nur zu der gezeigten", async ({ art, net, rechnung, minderung }) => {
    const rufen = await aufrufer();
    const original = await liefern(rufen, rechnung, eRechnung({ number: rechnung, net: 10_000 }));
    const id = await liefern(rufen, minderung, eRechnung({ number: minderung, net, bezug: rechnung }));
    const weg = `/rechnungen/extern/${id}/minderung-uebernehmen`;
    expect((await rufen("POST", weg, { invoiceId: FEHLT, person: PERSON })).status).toBe(422);

    const { invoiceId } = await uebernehmen(rufen, original, angaben(rechnung));
    expect(await wartet(rufen, id)).toMatchObject({ art, number: minderung, refersTo: { id: invoiceId, number: rechnung, problem: null } });
    expect((await rufen("POST", weg, { invoiceId: FEHLT, person: PERSON })).status).toBe(409);
    expect((await rufen("POST", `/rechnungen/extern/${id}/uebernehmen`, angaben(minderung))).status).toBe(409);

    const auftrag = { invoiceId, person: PERSON };
    const gebucht = await uebernehmen(rufen, id, auftrag, "minderung-uebernehmen");
    expect(gebucht).toMatchObject({ status: "uebernommen", adoptedNow: true });
    expect((await rufen("GET", `/rechnungen/${gebucht.invoiceId}`)).json).toMatchObject({
      kind: art,
      number: minderung,
      correctsId: invoiceId,
      gross: -(net + steuer(net)),
    });
    expect(await uebernehmen(rufen, id, auftrag, "minderung-uebernehmen")).toEqual({ ...gebucht, adoptedNow: false });
  });

  it.each(["email", "iban"])("nennt den Mangel und bucht nichts, solange %s der Firma fehlt", async (spalte) => {
    const rufen = await aufrufer();
    const number = `F-${spalte}`;
    const id = await liefern(rufen, number);
    const [vorher] = await sql`select ${sql(spalte)} as wert from company where id = 1`;
    await sql`update company set ${sql({ [spalte]: "" })} where id = 1`;
    try {
      const { status, json } = await rufen("POST", `/rechnungen/extern/${id}/uebernehmen`, angaben(number));
      expect(status).toBe(422);
      expect(JSON.stringify(json)).toContain(spalte === "iban" ? "IBAN fehlt" : "E-Mail-Adresse fehlt");
    } finally {
      await sql`update company set ${sql({ [spalte]: vorher!.wert as string })} where id = 1`;
    }
    expect(await uebernehmen(rufen, id, angaben(number))).toMatchObject({ adoptedNow: true });
  });

  it("verwirft eine wartende Datei einmal, eine übernommene nie", async () => {
    const rufen = await aufrufer();
    const id = await liefern(rufen, "G-1");
    const verwerfen = async (eintrag: string) => rufen("POST", `/rechnungen/extern/${eintrag}/verwerfen`, { person: PERSON });
    expect(await verwerfen(id)).toMatchObject({ status: 200, json: { status: "verworfen", discardedNow: true } });
    expect(await verwerfen(id)).toMatchObject({ status: 200, json: { discardedNow: false } });
    expect(await wartet(rufen, id)).toBeUndefined();
    expect((await rufen("POST", `/rechnungen/extern/${id}/uebernehmen`, angaben("G-1"))).status).toBe(409);

    const gebucht = await liefern(rufen, "G-2");
    await uebernehmen(rufen, gebucht, angaben("G-2"));
    expect((await verwerfen(gebucht)).status).toBe(409);
  });

  it("verlangt Recht, Person und einen vorhandenen Eintrag", async () => {
    const wege = [
      { weg: "uebernehmen", body: angaben("H-1") },
      { weg: "minderung-uebernehmen", body: { invoiceId: FEHLT, person: PERSON } },
      { weg: "verwerfen", body: { person: PERSON } },
    ];
    const rufen = await aufrufer();
    const fremd = await aufrufer(["rechnungen:extern", "rechnungen:lesen"]);
    for (const { weg, body } of wege) {
      const pfad = `/rechnungen/extern/${FEHLT}/${weg}`;
      expect((await fremd("POST", pfad, body)).status, weg).toBe(403);
      expect((await rufen("POST", pfad, { ...body, person: " " })).status, weg).toBe(400);
      expect((await rufen("POST", pfad, body)).status, weg).toBe(404);
    }
  });
});
