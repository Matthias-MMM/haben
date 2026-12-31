import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { mitKontierung } from "../belege/test-kontierung.ts";

vi.mock("../belege/extraction.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../belege/extraction.ts")>()),
  extractionAvailable: () => false,
}));

const PERSON = "Erika Muster (user_7)";
/** Das letzte volle Jahr: Die Schnittstelle nimmt das Datum von heute */
const JAHR = new Date().getFullYear() - 1;
const HEUTE = new Date().toISOString().slice(0, 10);
const LISTE = "/wirtschaftsjahre";
const AFA = "/wirtschaftsjahre/afa";
const ANGABEN = "/wirtschaftsjahre/steuerangaben";
const RUECKSTELLUNG = "/wirtschaftsjahre/steuerrueckstellung";
const FORDERUNG = "/wirtschaftsjahre/steuerforderung";
const STORNO = "/wirtschaftsjahre/steuerrueckstellung/stornieren";
const RUECKLAGE = "/wirtschaftsjahre/ruecklage";
const ABSCHLIESSEN = "/wirtschaftsjahre/abschliessen";

/** Konten der erfundenen Firma je Kontenrahmen */
const KONTEN = {
  SKR03: {
    bank: "1200",
    darlehen: "0730",
    kapital: "0800",
    kosten: "4900",
    ruecklage: "0846",
    kst: "2200",
    soli: "2208",
    gewst: "4320",
    forderungKst: "1549",
    forderungGewst: "1540",
  },
  SKR04: {
    bank: "1800",
    darlehen: "3510",
    kapital: "2900",
    kosten: "6300",
    ruecklage: "2930",
    kst: "7600",
    soli: "7608",
    gewst: "7610",
    forderungKst: "1450",
    forderungGewst: "1435",
  },
};

/** Zusatz von JuristaLabs: ein Wirtschaftsjahr in Schritten abschließen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Wirtschaftsjahr abschließen über die REST-API (Postgres)", () => {
  let api: typeof import("./index.ts");
  let jahre: typeof import("./wirtschaftsjahre.ts");
  let belege: typeof import("../belege/index.ts");
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let manual: typeof import("../buchhaltung/manual.ts");
  let mcp: typeof import("../mcp/index.ts");
  let mcpServer: typeof import("../mcp/server.ts");
  let sql: postgres.Sql;
  const actor = "test-user";

  beforeAll(async () => {
    sql = await setupTestDb();
    await sql`insert into "user"(id,name,email,role) values (${actor}, 'Testinhaber', 'inhaber@example.de', 'inhaber') on conflict do nothing`;
    api = await import("./index.ts");
    jahre = await import("./wirtschaftsjahre.ts");
    belege = await import("../belege/index.ts");
    buchhaltung = await import("../buchhaltung/index.ts");
    manual = await import("../buchhaltung/manual.ts");
    mcp = await import("../mcp/index.ts");
    mcpServer = await import("../mcp/server.ts");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
  });

  beforeEach(async () => {
    mcpServer.resetRateLimitForTests();
    await leeren(sql)`truncate mcp_calls, mcp_tokens, seals, audit_log, audit_chain, corporate_tax_inputs, year_closings,
      asset_depreciations, assets, journal_lines, journal_entries, document_splits, document_amounts, documents, company cascade`;
  });

  type Zeile = [konto: string, soll: number, haben: number];

  function buche(kind: "eroeffnung" | "umbuchung", date: string, zeilen: Zeile[]) {
    const lines = zeilen.map(([account, debit, credit]) => ({ account, debit, credit }));
    return manual.createManualEntry(actor, { kind, date, description: "Test", lines }, HEUTE);
  }

  /** Eine Gesellschaft mit einer Eröffnung im Jahr `ab` und einem Ergebnis im letzten vollen Jahr */
  async function firma(rechtsform: "gmbh" | "ug", ergebnis: number, ab = JAHR, kontenrahmen: keyof typeof KONTEN = "SKR03") {
    const k = KONTEN[kontenrahmen];
    await sql`insert into company (id, name, bundesland, rechtsform, kontenrahmen, versteuerung)
      values (1, 'Nordlicht Test', 'BY', ${rechtsform}, ${kontenrahmen}, 'ist')`;
    await mcp.setMcpEnabled(actor, true);
    await buche("eroeffnung", `${ab}-01-01`, [
      [k.bank, 3_500_000, 0],
      [k.darlehen, 0, 1_000_000],
      [k.kapital, 0, 2_500_000],
    ]);
    const betrag = Math.abs(ergebnis);
    const kosten: Zeile = ergebnis > 0 ? [k.kosten, 0, betrag] : [k.kosten, betrag, 0];
    const darlehen: Zeile = ergebnis > 0 ? [k.darlehen, betrag, 0] : [k.darlehen, 0, betrag];
    await buche("umbuchung", `${JAHR}-12-15`, [kosten, darlehen]);
  }

  /** Vorauszahlungen des Jahres; das Darlehen steht für die Bank, damit kein Bankumsatz nötig ist */
  function vorauszahlen(kontenrahmen: keyof typeof KONTEN, kst: number, soli: number, gewst: number) {
    const k = KONTEN[kontenrahmen];
    return buche("umbuchung", `${JAHR}-06-10`, [
      [k.kst, kst, 0],
      [k.soli, soli, 0],
      [k.gewst, gewst, 0],
      [k.darlehen, 0, kst + soli + gewst],
    ]);
  }

  /** Soll minus Haben eines Kontos über alle Buchungen */
  async function forderung(konto: string) {
    const [zeile] = await sql`select coalesce(sum(debit - credit), 0)::int as saldo from journal_lines where account = ${konto}`;
    return zeile!.saldo as number;
  }

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Abschluss", days: 30, scopes }, new Date(), actor);
    return async (method: string, path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }

  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  async function offene(rufen: Rufen) {
    const antwort = await rufen("GET", LISTE);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    return jahre.fiscalYearsSchema.parse(antwort.json).data;
  }

  /** Ein Schritt, der gelingen muss; das Jahr danach */
  async function schritt(rufen: Rufen, path: string, body: Record<string, unknown>) {
    const antwort = await rufen("POST", path, body);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    return jahre.fiscalYearSchema.parse(antwort.json);
  }

  const wozu = (jahr: { issues: { blocking: boolean; about: string }[] }) => jahr.issues.filter((punkt) => punkt.blocking).map((punkt) => punkt.about);
  const auftrag = (jahr: { year: number; mark: string }) => ({ year: jahr.year, mark: jahr.mark, person: PERSON });
  const angaben = (jahr: { year: number; mark: string }) => ({ ...auftrag(jahr), multiplier: 400, corporateLoss: 0, tradeLoss: 0 });

  async function anzahl(tabelle: "year_closings" | "rueckstellungen") {
    const [zeile] =
      tabelle === "year_closings"
        ? await sql`select count(*)::int as n from year_closings`
        : await sql`select count(*)::int as n from journal_entries where description like 'Steuerrückstellungen%'`;
    return zeile!.n as number;
  }

  it("führt eine GmbH mit Gewinn durch alle Schritte und schließt genau einmal ab", async () => {
    await firma("gmbh", 1_000_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    expect(anfang).toMatchObject({ year: JAHR, from: `${JAHR}-01-01`, to: `${JAHR}-12-31`, result: 1_000_000, depreciation: null });
    expect(anfang!.taxes).toMatchObject({ saved: false, multiplier: null, corporateTax: null });
    expect(wozu(anfang!)).toEqual(["taxes"]);
    expect((await rufen("POST", ABSCHLIESSEN, auftrag(anfang!))).status).toBe(422);
    expect((await rufen("POST", RUECKSTELLUNG, auftrag(anfang!))).status).toBe(422);
    expect((await rufen("POST", ANGABEN, { ...angaben(anfang!), multiplier: 100 })).status).toBe(422);

    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    // 10.000 €: 15 % Körperschaftsteuer, darauf 5,5 % Soli, 3,5 % mal 400 % Gewerbesteuer
    expect(berechnet.taxes).toMatchObject({
      saved: true,
      multiplier: 400,
      corporateTax: 150_000,
      solidarity: 8_250,
      tradeTax: 140_000,
      corporateProvision: 158_250,
      tradeProvision: 140_000,
    });
    expect(wozu(berechnet)).toEqual(["taxes"]);
    expect((await rufen("POST", ABSCHLIESSEN, auftrag(berechnet))).status).toBe(422);
    expect((await rufen("POST", RUECKSTELLUNG, auftrag(anfang!))).status, "alte Marke").toBe(409);
    expect(await anzahl("rueckstellungen")).toBe(0);

    const gebucht = await schritt(rufen, RUECKSTELLUNG, auftrag(berechnet));
    expect(gebucht.taxes).toMatchObject({ corporateProvision: 0, tradeProvision: 0 });
    expect(gebucht.result).toBe(701_750);
    expect(wozu(gebucht)).toEqual([]);
    expect((await rufen("POST", RUECKSTELLUNG, auftrag(berechnet))).status, "Wiederholung").toBe(409);
    expect(await anzahl("rueckstellungen")).toBe(1);

    expect((await rufen("POST", ABSCHLIESSEN, auftrag(berechnet))).status, "alte Marke").toBe(409);
    expect(await anzahl("year_closings")).toBe(0);
    const erste = await rufen("POST", ABSCHLIESSEN, auftrag(gebucht));
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(jahre.fiscalYearClosedSchema.parse(erste.json)).toEqual({ closedNow: true });
    expect((await rufen("POST", ABSCHLIESSEN, auftrag(gebucht))).json).toEqual({ closedNow: false });
    expect(await anzahl("year_closings")).toBe(1);
    expect(await offene(rufen)).toEqual([]);

    const [protokoll] = await sql`select count(*)::int as n from audit_log where actor like ${`api:%, für ${PERSON}`}`;
    expect(protokoll!.n).toBeGreaterThan(0);
    const nachbuchung = buche("umbuchung", `${JAHR}-12-20`, [
      ["4900", 100, 0],
      ["0730", 0, 100],
    ]);
    await expect(nachbuchung).rejects.toThrow();
  }, 60_000);

  it("schließt eine UG mit Verlust ohne Rückstellung ab", async () => {
    await firma("ug", -100_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    expect(berechnet.taxes).toMatchObject({ corporateTax: 0, tradeTax: 0, corporateProvision: 0, tradeProvision: 0 });
    expect(wozu(berechnet)).toEqual([]);
    expect((await rufen("POST", ABSCHLIESSEN, auftrag(berechnet))).json).toEqual({ closedNow: true });
  }, 30_000);

  it.each(["gmbh", "ug"] as const)(
    "%s: wartet mit dem Abschluss, bis das Stammkapital in diesem Jahr steht",
    async (rechtsform) => {
      await firma(rechtsform, 1_000_000);
      // Die Eröffnung der erfundenen Firma bringt es mit, diese Umbuchung nimmt es wieder heraus
      await buche("umbuchung", `${JAHR}-01-02`, [
        ["0800", 2_500_000, 0],
        ["0730", 0, 2_500_000],
      ]);
      const einlage = (tag: string) =>
        buche("umbuchung", tag, [
          ["0730", 2_500_000, 0],
          ["0800", 0, 2_500_000],
        ]);
      const fehlt = (jahr: { issues: { blocking: boolean; text: string }[] }) =>
        jahr.issues.some((punkt) => punkt.blocking && punkt.text.includes("kein Stammkapital"));
      const rufen = await aufrufer(["jahr:abschliessen"]);

      const [ohne] = await offene(rufen);
      expect([fehlt(ohne!), ohne!.next]).toEqual([true, null]);
      for (const path of [RUECKSTELLUNG, ABSCHLIESSEN]) {
        const antwort = await rufen("POST", path, auftrag(ohne!));
        expect(antwort.status, path).toBe(422);
        expect(JSON.stringify(antwort.json), path).toContain("kein Stammkapital");
      }

      // Nach dem Stichtag gebucht, fehlt es in der Bilanz dieses Jahres weiter
      await einlage(`${JAHR + 1}-01-01`);
      const [spaeter] = await offene(rufen);
      expect([fehlt(spaeter!), spaeter!.next]).toEqual([true, null]);

      await einlage(`${JAHR}-01-03`);
      const [danach] = await offene(rufen);
      expect([fehlt(danach!), danach!.next]).toEqual([false, "taxFacts"]);
      expect(await anzahl("year_closings")).toBe(0);
    },
    30_000,
  );

  it.each(["SKR03", "SKR04"] as const)(
    "%s: schließt eine UG mit Gewinn erst mit der gesetzlichen Rücklage ab",
    async (kontenrahmen) => {
      await firma("ug", 1_000_000, JAHR, kontenrahmen);
      const rufen = await aufrufer(["jahr:abschliessen"]);
      const [anfang] = await offene(rufen);
      expect(anfang!.next).toBe("taxFacts");
      expect((await rufen("POST", RUECKLAGE, auftrag(anfang!))).status, "vor den Steuern").toBe(422);
      const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
      expect(berechnet.next).toBe("provision");
      const gebucht = await schritt(rufen, RUECKSTELLUNG, auftrag(berechnet));
      expect(wozu(gebucht)).toEqual(["reserve"]);
      expect(gebucht.next).toBe("reserve");
      // Ein Viertel von 7.017,50 € sind 1.754,375 €
      expect(gebucht.reserve).toEqual({ lossCarried: 0, required: 175_438, booked: 0, missing: 175_438 });
      const antwort = await rufen("POST", ABSCHLIESSEN, auftrag(gebucht));
      expect(antwort.status).toBe(422);
      expect(JSON.stringify(antwort.json)).toContain("Rücklage");
      expect(await anzahl("year_closings")).toBe(0);

      const fertig = await schritt(rufen, RUECKLAGE, auftrag(gebucht));
      expect(fertig.reserve).toMatchObject({ booked: 175_438, missing: 0 });
      expect(fertig, "Rücklage und Gewinnvortrag stehen beide im Eigenkapital").toMatchObject({
        result: gebucht.result,
        balanceTotal: gebucht.balanceTotal,
        next: "close",
      });
      const [konto] = await sql`select sum(credit - debit)::int as saldo from journal_lines where account = ${KONTEN[kontenrahmen].ruecklage}`;
      expect(konto!.saldo).toBe(175_438);
      expect((await rufen("POST", RUECKLAGE, auftrag(gebucht))).status, "Wiederholung").toBe(409);
      expect((await rufen("POST", RUECKLAGE, auftrag(fertig))).status, "stimmt schon").toBe(422);
      expect((await rufen("POST", ABSCHLIESSEN, auftrag(fertig))).json).toEqual({ closedNow: true });
    },
    60_000,
  );

  it("zieht einen Verlust des Vorjahres ab, bevor es die Rücklage rechnet", async () => {
    await firma("ug", 1_000_000, JAHR - 1);
    await buche("umbuchung", `${JAHR - 1}-12-15`, [
      ["4900", 200_000, 0],
      ["0730", 0, 200_000],
    ]);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [vorjahr] = await offene(rufen);
    expect(vorjahr).toMatchObject({ year: JAHR - 1, result: -200_000 });
    const bereit = await schritt(rufen, ANGABEN, angaben(vorjahr!));
    expect(bereit).toMatchObject({ next: "close", reserve: { required: 0, missing: 0 } });
    expect((await rufen("POST", ABSCHLIESSEN, auftrag(bereit))).json).toEqual({ closedNow: true });

    const [anfang] = await offene(rufen);
    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    const gebucht = await schritt(rufen, RUECKSTELLUNG, auftrag(berechnet));
    // 7.017,50 € abzüglich 2.000 €, davon ein Viertel
    expect(gebucht.reserve).toMatchObject({ lossCarried: 200_000, required: 125_438 });
  }, 60_000);

  it("storniert eine zu hohe Rückstellung, passt die Rücklage an und lässt neu buchen", async () => {
    await firma("ug", 1_000_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    const gebucht = await schritt(rufen, RUECKSTELLUNG, auftrag(berechnet));
    expect((await rufen("POST", STORNO, auftrag(gebucht))).status, "sie stimmt").toBe(422);
    await schritt(rufen, RUECKLAGE, auftrag(gebucht));
    await buche("umbuchung", `${JAHR}-12-20`, [
      ["4900", 500_000, 0],
      ["0730", 0, 500_000],
    ]);
    const [spaeter] = await offene(rufen);
    expect(spaeter!.next).toBe("cancelProvision");
    for (const path of [RUECKSTELLUNG, RUECKLAGE, ABSCHLIESSEN]) expect((await rufen("POST", path, auftrag(spaeter!))).status, path).toBe(422);

    const storniert = await schritt(rufen, STORNO, auftrag(spaeter!));
    // Halb so viel Gewinn, halb so viel Steuer
    expect(storniert).toMatchObject({ result: 500_000, next: "provision", taxes: { corporateProvision: 79_125, tradeProvision: 70_000 } });
    expect((await rufen("POST", STORNO, auftrag(spaeter!))).status, "Wiederholung").toBe(409);
    const neu = await schritt(rufen, RUECKSTELLUNG, auftrag(storniert));
    expect(neu).toMatchObject({ result: 350_875, next: "reserve", reserve: { required: 87_719, booked: 175_438, missing: -87_719 } });
    const fertig = await schritt(rufen, RUECKLAGE, auftrag(neu));
    expect(fertig).toMatchObject({ next: "close", reserve: { booked: 87_719, missing: 0 } });
  }, 60_000);

  it.each(["SKR03", "SKR04"] as const)(
    "%s: bucht Vorauszahlungen eines Verlustjahres als Forderung in die Bilanz und schließt ab",
    async (kontenrahmen) => {
      const k = KONTEN[kontenrahmen];
      await firma("ug", -100_000, JAHR, kontenrahmen);
      await vorauszahlen(kontenrahmen, 30_000, 1_650, 28_000);
      const rufen = await aufrufer(["jahr:abschliessen"]);
      const [anfang] = await offene(rufen);
      expect((await rufen("POST", FORDERUNG, auftrag(anfang!))).status, "vor den Angaben").toBe(422);
      const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
      expect(berechnet).toMatchObject({
        result: -159_650,
        next: "taxClaim",
        taxes: { corporateTax: 0, tradeTax: 0, corporateProvision: -31_650, tradeProvision: -28_000 },
      });
      expect(wozu(berechnet)).toEqual(["taxes"]);
      for (const path of [RUECKSTELLUNG, STORNO, ABSCHLIESSEN]) {
        expect((await rufen("POST", path, auftrag(berechnet))).status, path).toBe(422);
      }

      const gebucht = await schritt(rufen, FORDERUNG, auftrag(berechnet));
      expect(gebucht).toMatchObject({ result: -100_000, next: "close", taxes: { corporateProvision: 0, tradeProvision: 0 } });
      expect(gebucht.balanceTotal, "beide Forderungen stehen auf der Aktivseite").toBe(berechnet.balanceTotal + 59_650);
      expect(await forderung(k.forderungKst)).toBe(31_650);
      expect(await forderung(k.forderungGewst)).toBe(28_000);
      expect((await rufen("POST", FORDERUNG, auftrag(berechnet))).status, "Wiederholung").toBe(409);
      expect((await rufen("POST", FORDERUNG, auftrag(gebucht))).status, "nichts mehr offen").toBe(422);
      expect(await forderung(k.forderungKst)).toBe(31_650);
      expect((await rufen("POST", ABSCHLIESSEN, auftrag(gebucht))).json).toEqual({ closedNow: true });
    },
    60_000,
  );

  it("bucht Rückstellung und Forderung nebeneinander und storniert beide, wenn das Ergebnis steigt", async () => {
    await firma("gmbh", 1_000_000);
    // Fällig sind 1.582,50 € Körperschaftsteuer mit Soli und 1.400 € Gewerbesteuer
    await vorauszahlen("SKR03", 160_000, 8_800, 100_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    expect(berechnet).toMatchObject({ next: "provision", taxes: { corporateProvision: -10_550, tradeProvision: 40_000 } });
    expect((await rufen("POST", FORDERUNG, auftrag(berechnet))).status, "zuerst die Rückstellung").toBe(422);
    const zurueckgestellt = await schritt(rufen, RUECKSTELLUNG, auftrag(berechnet));
    expect(zurueckgestellt).toMatchObject({ next: "taxClaim", taxes: { corporateProvision: -10_550, tradeProvision: 0 } });
    const gebucht = await schritt(rufen, FORDERUNG, auftrag(zurueckgestellt));
    expect(gebucht).toMatchObject({ result: 701_750, next: "close" });
    expect(await forderung("1549")).toBe(10_550);
    expect(await forderung("1540")).toBe(0);

    await buche("umbuchung", `${JAHR}-12-20`, [
      ["4900", 0, 200_000],
      ["0730", 200_000, 0],
    ]);
    const [spaeter] = await offene(rufen);
    expect(spaeter!.next).toBe("cancelProvision");
    for (const path of [RUECKSTELLUNG, FORDERUNG, ABSCHLIESSEN]) {
      expect((await rufen("POST", path, auftrag(spaeter!))).status, path).toBe(422);
    }
    const storniert = await schritt(rufen, STORNO, auftrag(spaeter!));
    // 12.000 € Gewinn: 1.899 € Körperschaftsteuer mit Soli und 1.680 € Gewerbesteuer
    expect(storniert).toMatchObject({
      result: 931_200,
      next: "provision",
      taxes: { corporateProvision: 21_100, tradeProvision: 68_000 },
    });
    expect(await forderung("1549")).toBe(0);
    expect((await schritt(rufen, RUECKSTELLUNG, auftrag(storniert))).next).toBe("close");
  }, 60_000);

  it("nimmt das älteste offene Jahr zuerst", async () => {
    await firma("gmbh", -100_000, JAHR - 1);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const gefunden = await offene(rufen);
    expect(gefunden.map((jahr) => jahr.year)).toEqual([JAHR - 1, JAHR]);
    const antwort = await rufen("POST", ANGABEN, angaben(gefunden[1]!));
    expect(antwort.status).toBe(422);
    expect(JSON.stringify(antwort.json)).toContain(String(JAHR - 1));
  }, 30_000);

  it("bucht keine Rückstellung und schließt nicht ab, solange ein Beleg des Jahres offen ist", async () => {
    await firma("gmbh", 1_000_000);
    const { id } = await belege.uploadDocument(actor, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 7, 5]),
      filename: "beleg.jpg",
    });
    await belege.updateDocument(
      actor,
      id,
      mitKontierung({
        supplierName: "Beispiel Hosting GmbH",
        supplierUstId: "",
        invoiceNumber: "R-1",
        documentDate: `${JAHR}-09-10`,
        dueDate: null,
        category: "software",
        payment: "bank",
        note: "",
        amounts: [{ taxRate: 1900, net: 10_000, tax: 1_900 }],
      }),
    );
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    const berechnet = await schritt(rufen, ANGABEN, angaben(anfang!));
    expect(wozu(berechnet)).toEqual(["books", "taxes"]);
    for (const path of [RUECKSTELLUNG, ABSCHLIESSEN]) {
      const antwort = await rufen("POST", path, auftrag(berechnet));
      expect(antwort.status, path).toBe(422);
      expect(JSON.stringify(antwort.json), path).toContain("noch nicht gebucht");
    }
    expect(await anzahl("rueckstellungen")).toBe(0);
    expect(await anzahl("year_closings")).toBe(0);
  }, 30_000);

  it("bucht eine echte AfA, aber nur in der gelesenen Höhe", async () => {
    await firma("gmbh", -100_000);
    const anlage = {
      name: "Notebook",
      kind: "edv",
      method: "linear",
      acquisitionDate: `${JAHR}-07-01`,
      cost: 360_000,
      usefulLifeMonths: 36,
      openingDate: null,
      openingBookValue: null,
      disposalDate: null,
      note: "",
      privateUse: null,
    };
    await buchhaltung.createAsset(actor, anlage as unknown as Parameters<typeof buchhaltung.createAsset>[1]);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    expect(anfang).toMatchObject({ next: "depreciation", depreciation: { assets: 1, vehicles: 0, problem: null } });
    const { amount, disposals } = anfang!.depreciation!;
    expect(amount).toBeGreaterThan(0);
    const gelesen = { ...auftrag(anfang!), assets: 1, vehicles: 0, amount, disposals };
    expect((await rufen("POST", AFA, { ...gelesen, amount: amount + 100 })).status, "andere Höhe").toBe(409);
    expect((await offene(rufen))[0]!.mark, "nichts gebucht").toBe(anfang!.mark);

    const danach = await schritt(rufen, AFA, gelesen);
    expect(danach.depreciation).toBeNull();
    expect(danach.result).toBe(anfang!.result - amount);
    expect(danach.next).toBe("taxFacts");
  }, 30_000);

  it("422 bei AfA, wenn keine fehlt", async () => {
    await firma("gmbh", 1_000_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    const antwort = await rufen("POST", AFA, { ...auftrag(anfang!), assets: 1, vehicles: 0, amount: 1_000, disposals: 0 });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
  });

  it.each([
    { fall: "ohne Person", aendern: { person: undefined } },
    { fall: "ohne Marke", aendern: { mark: undefined } },
    { fall: "mit einer Marke in anderer Form", aendern: { mark: "alt" } },
  ])("400 $fall", async ({ aendern }) => {
    await firma("gmbh", 1_000_000);
    const rufen = await aufrufer(["jahr:abschliessen"]);
    const [anfang] = await offene(rufen);
    expect((await rufen("POST", ABSCHLIESSEN, { ...auftrag(anfang!), ...aendern })).status).toBe(400);
  });

  it("verlangt das eigene Recht", async () => {
    await firma("gmbh", 1_000_000);
    const eintrag = { year: JAHR, mark: "0".repeat(64), person: PERSON };
    for (const scope of ["uebersicht:lesen", "belege:buchen", "umsatzsteuer:vermerken"] as const) {
      const rufen = await aufrufer([scope]);
      expect((await rufen("GET", LISTE)).status, scope).toBe(403);
      for (const path of [RUECKSTELLUNG, FORDERUNG, STORNO, RUECKLAGE, ABSCHLIESSEN]) {
        expect((await rufen("POST", path, eintrag)).status, `${scope} ${path}`).toBe(403);
      }
    }
  });
});
