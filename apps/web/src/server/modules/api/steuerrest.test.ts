import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

/** Eine erfundene Person, wie ein Programm sie nennt */
const PERSON = "Erika Muster (user_7)";
/** Das letzte volle Jahr; Bescheid und Zahlung kommen am ersten Tag danach, der nie in der Zukunft liegt */
const JAHR = new Date().getFullYear() - 1;
const HEUTE = new Date().toISOString().slice(0, 10);
const kurz = (jahr: number) => String(jahr).slice(2);
const JAHRE = "/wirtschaftsjahre";
const STEUERREST = "/wirtschaftsjahre/steuerrest";
/** Nächster Schritt laut Haben und sein Aufruf */
const WEGE: Record<string, string> = {
  taxFacts: "steuerangaben",
  provision: "steuerrueckstellung",
  taxClaim: "steuerforderung",
  close: "abschliessen",
};

type Zeile = [konto: string, soll: number, haben: number];
/** 5.000 € Gewinn: 791,25 € Körperschaftsteuer mit Soli, 700 € Gewerbesteuer */
const GEWINN: Zeile[] = [
  ["4900", 0, 500_000],
  ["0730", 500_000, 0],
];
/** 1.000 € Verlust, trotzdem vorausgezahlt: 316,50 € Körperschaftsteuer mit Soli, 280 € Gewerbesteuer */
const VERLUST: Zeile[] = [
  ["4900", 100_000, 0],
  ["2200", 30_000, 0],
  ["2208", 1_650, 0],
  ["4320", 28_000, 0],
  ["0730", 0, 159_650],
];
type Teil = { tax: string; year: number; item: string; amount: number };
const teil = (tax: string, amount: number, year = JAHR): Teil => ({ tax, year, item: "steuer", amount });
const summe = (teile: Teil[]) => teile.reduce((bisher, { amount }) => bisher + amount, 0);

/** Was der Bescheid anders festsetzt, als Haben gerechnet hat; rest ist positiv bei einer Rückstellung */
const FAELLE = [
  {
    fall: "weniger Gewerbesteuer als zurückgestellt",
    zeilen: GEWINN,
    betrag: "-600,00",
    teile: [teil("gewst", -60_000)],
    tax: "trade",
    rest: 10_000,
    festgesetzt: 60_000,
    konto: "0956",
    ergebnis: "2281",
  },
  {
    fall: "weniger Körperschaftsteuer als zurückgestellt",
    zeilen: GEWINN,
    betrag: "-738,50",
    teile: [teil("kst", -70_000), teil("soli", -3_850)],
    tax: "corporate",
    rest: 5_275,
    festgesetzt: 73_850,
    konto: "0963",
    ergebnis: "2204",
  },
  {
    fall: "weniger Gewerbesteuer erstattet als gefordert",
    zeilen: VERLUST,
    betrag: "200,00",
    teile: [teil("gewst", 20_000)],
    tax: "trade",
    rest: -8_000,
    festgesetzt: 8_000,
    konto: "1540",
    ergebnis: "2281",
  },
  {
    fall: "weniger Körperschaftsteuer erstattet als gefordert",
    zeilen: VERLUST,
    betrag: "300,00",
    teile: [teil("kst", 28_500), teil("soli", 1_500)],
    tax: "corporate",
    rest: -1_650,
    festgesetzt: 1_650,
    konto: "1549",
    ergebnis: "2203",
  },
];

/** Aus der früheren Buchhaltung übernommen, positiv eine Rückstellung, negativ eine Forderung (B7846) */
const UEBERNOMMEN = [
  {
    fall: "Rückstellung für Gewerbesteuer",
    konto: "0956",
    bestand: 70_000,
    betrag: "-600,00",
    teile: [teil("gewst", -60_000, JAHR - 1)],
    tax: "trade",
    rest: 10_000,
    ergebnis: "2281",
  },
  {
    fall: "Rückstellung für Körperschaftsteuer aus zwei Jahren",
    konto: "0963",
    bestand: 79_125,
    betrag: "-738,50",
    teile: [teil("kst", -70_000, JAHR - 1), teil("soli", -3_850, JAHR - 2)],
    tax: "corporate",
    rest: 5_275,
    ergebnis: "2204",
  },
  {
    fall: "Forderung auf Gewerbesteuer",
    konto: "1540",
    bestand: -28_000,
    betrag: "200,00",
    teile: [teil("gewst", 20_000, JAHR - 1)],
    tax: "trade",
    rest: -8_000,
    ergebnis: "2281",
  },
  {
    fall: "Forderung auf Körperschaftsteuer",
    konto: "1549",
    bestand: -31_650,
    betrag: "300,00",
    teile: [teil("kst", 28_500, JAHR - 1), teil("soli", 1_500, JAHR - 1)],
    tax: "corporate",
    rest: -1_650,
    ergebnis: "2203",
  },
];
/** Aufwand und Ertrag aus Steuern früherer Jahre */
const VORJAHRE = ["2203", "2204", "2209", "2210", "2281"];

/** Zusatz von JuristaLabs: Reste von Steuerrückstellung und Steuerforderung nach dem Bescheid auflösen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Reste nach dem Steuerbescheid über die REST-API auflösen (Postgres)", () => {
  let api: typeof import("./index.ts");
  let jahre: typeof import("./wirtschaftsjahre.ts");
  let steuerrest: typeof import("./steuerrest.ts");
  let bank: typeof import("../bank/index.ts");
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
    steuerrest = await import("./steuerrest.ts");
    bank = await import("../bank/index.ts");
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
      asset_depreciations, assets, allocations, bank_transactions, bank_imports, bank_accounts, journal_lines, journal_entries,
      document_splits, document_amounts, documents, company cascade`;
    await sql`insert into company (id, name, bundesland, rechtsform, kontenrahmen, versteuerung)
      values (1, 'Nordlicht Test', 'BY', 'gmbh', 'SKR03', 'ist')`;
    await mcp.setMcpEnabled(actor, true);
  });

  async function aufrufer(scopes: import("../mcp/index.ts").TokenScope[]) {
    const { token } = await mcp.createMcpToken({ name: "Steuerrest", days: 30, scopes }, new Date(), actor);
    return async (method: string, path: string, body?: unknown) => {
      const headers = { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
      const init = { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
      const response = await api.handleApiRequest(new Request(`http://localhost:3000/api/v1${path}`, init));
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
  }
  type Rufen = Awaited<ReturnType<typeof aufrufer>>;

  function buche(kind: "eroeffnung" | "umbuchung", date: string, zeilen: Zeile[]) {
    const lines = zeilen.map(([account, debit, credit]) => ({ account, debit, credit }));
    return manual.createManualEntry(actor, { kind, date, description: "Test", lines }, HEUTE);
  }

  function eroeffne(jahr: number, uebernommen: Zeile[] = []) {
    // Die Bank gleicht aus, was aus der früheren Buchhaltung dazukommt
    const mehr = uebernommen.reduce((bisher, [, soll, haben]) => bisher + haben - soll, 0);
    return buche("eroeffnung", `${jahr}-01-01`, [["1200", 3_500_000 + mehr, 0], ["0730", 0, 1_000_000], ["0800", 0, 2_500_000], ...uebernommen]);
  }

  async function lies(rufen: Rufen) {
    const { status, json } = await rufen("GET", JAHRE);
    expect(status, JSON.stringify(json)).toBe(200);
    return jahre.fiscalYearsSchema.parse(json);
  }

  /** Führt das älteste offene Jahr durch die Schritte, die Haben nennt, und schließt es ab */
  async function abschliessen(rufen: Rufen) {
    for (let nummer = 0; nummer < 6; nummer += 1) {
      const [jahr] = (await lies(rufen)).data;
      const weg = WEGE[jahr?.next ?? ""];
      expect(weg, JSON.stringify(jahr)).toBeDefined();
      const auftrag = { year: jahr!.year, mark: jahr!.mark, person: PERSON };
      const angaben = weg === WEGE.taxFacts ? { multiplier: 400, corporateLoss: 0, tradeLoss: 0 } : {};
      const antwort = await rufen("POST", `${JAHRE}/${weg}`, { ...auftrag, ...angaben });
      expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
      if (weg === WEGE.close) return;
    }
    throw new Error("Das Jahr ließ sich nicht abschließen");
  }

  /** Ein Umsatz mit dem Finanzamt, Tag wie „01.01.27“ und Betrag wie „-600,00“; sein Pfad */
  async function umsatz(rufen: Rufen, tag: string, betrag: string, cent: number) {
    await bank.importStatement(actor, dkbCsv([[tag, "Finanzamt Musterstadt", "Steuer", betrag]]), null);
    const { json } = await rufen("GET", "/bankumsaetze");
    const gefunden = (json.data as { id: string; amount: number }[]).find((einer) => einer.amount === cent);
    expect(gefunden, JSON.stringify(json)).toBeDefined();
    return `/bankumsaetze/${gefunden!.id}/steuerzahlung`;
  }

  /** Bucht einen Umsatz als diese Steuern; die Kennung einer seiner Zuordnungen */
  async function steuerzahlung(rufen: Rufen, pfad: string, teile: Teil[]) {
    const antwort = await rufen("POST", pfad, { parts: teile, open: summe(teile), person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    const [zuordnung] = antwort.json.allocations as { id: string }[];
    return zuordnung!.id;
  }

  /** Haben minus Soll eines Kontos über alle Buchungen */
  async function saldo(konto: string) {
    const [zeile] = await sql`select coalesce(sum(credit - debit), 0)::int as saldo from journal_lines where account = ${konto}`;
    return zeile!.saldo as number;
  }

  it.each(FAELLE)(
    "$fall: löst den Rest genau einmal auf, erst wenn die festgesetzte Steuer gezahlt ist",
    async ({ zeilen, betrag, teile, tax, rest, festgesetzt, konto, ergebnis }) => {
      const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
      await eroeffne(JAHR);
      await buche("umbuchung", `${JAHR}-12-15`, zeilen);
      expect((await lies(rufen)).taxRests, "vor dem Abschluss").toEqual([]);
      const auftrag = { year: JAHR, tax, rest, assessed: festgesetzt, assessedOn: `${JAHR + 1}-01-01`, person: PERSON };
      expect((await rufen("POST", STEUERREST, auftrag)).status, "vor dem Abschluss").toBe(422);
      await abschliessen(rufen);

      const pfad = await umsatz(rufen, `01.01.${kurz(JAHR + 1)}`, betrag, summe(teile));
      const id = await steuerzahlung(rufen, pfad, teile);
      expect((await lies(rufen)).taxRests).toContainEqual({ year: JAHR, tax, rest, takenOver: false });
      const falsch: [Record<string, unknown>, number][] = [
        [{ rest: rest + 1 }, 409],
        [{ rest: 0 }, 409],
        [{ assessed: festgesetzt + 1 }, 422],
        [{ paidBefore: 0 }, 422],
        [{ assessedOn: `${JAHR}-12-31` }, 422],
        [{ assessedOn: `${JAHR + 3}-01-01` }, 422],
      ];
      for (const [aendern, status] of falsch) {
        expect((await rufen("POST", STEUERREST, { ...auftrag, ...aendern })).status, JSON.stringify(aendern)).toBe(status);
      }
      expect(await saldo(konto)).toBe(rest);

      const antworten = await Promise.all([rufen("POST", STEUERREST, auftrag), rufen("POST", STEUERREST, auftrag)]);
      expect(
        antworten.map(({ status }) => status).sort((a, b) => a - b),
        JSON.stringify(antworten),
      ).toEqual([200, 409]);
      expect(await saldo(konto)).toBe(0);
      expect(await saldo(ergebnis)).toBe(rest);
      expect((await lies(rufen)).taxRests.filter((einer) => einer.tax === tax)).toEqual([]);
      const [protokoll] = await sql`select count(*)::int as n from journal_entries where description like ${`Steuerrest ${JAHR}: %01.01.${JAHR + 1}`}`;
      expect(protokoll!.n).toBe(1);

      // Aufgehoben ist nur die Zahlung wieder offen, nicht auch der aufgelöste Rest
      expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: PERSON })).status).toBe(200);
      expect((await lies(rufen)).taxRests).toContainEqual({ year: JAHR, tax, rest: -summe(teile), takenOver: false });
      await steuerzahlung(rufen, pfad, teile);
      expect(await saldo(konto)).toBe(0);
      expect(await saldo(ergebnis)).toBe(rest);
    },
    60_000,
  );

  it("bucht in das offene Jahr, in dem der Bescheid kam, und lässt dessen eigene Rückstellung unberührt", async () => {
    const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
    await eroeffne(JAHR - 1);
    await buche("umbuchung", `${JAHR - 1}-12-15`, GEWINN);
    await buche("umbuchung", `${JAHR}-12-15`, GEWINN);
    await abschliessen(rufen);
    const pfad = await umsatz(rufen, `10.05.${kurz(JAHR)}`, "-600,00", -60_000);
    await steuerzahlung(rufen, pfad, [teil("gewst", -60_000, JAHR - 1)]);

    const auftrag = { year: JAHR - 1, tax: "trade", rest: 10_000, assessed: 60_000, assessedOn: `${JAHR}-05-12`, person: PERSON };
    const antwort = await rufen("POST", STEUERREST, auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(steuerrest.taxRestSettledSchema.parse(antwort.json)).toEqual({ settled: 10_000, date: `${JAHR}-12-31` });
    expect(await saldo("0956")).toBe(0);

    await abschliessen(rufen);
    const neu = await saldo("0956");
    expect(neu).toBeGreaterThan(0);
    const reste = (await lies(rufen)).taxRests.filter((einer) => einer.tax === "trade");
    expect(reste).toEqual([{ year: JAHR, tax: "trade", rest: neu, takenOver: false }]);
  }, 60_000);

  it.each(UEBERNOMMEN)(
    "$fall aus der Eröffnung: Zahlungen verbrauchen sie, und der Rest löst sich genau einmal auf",
    async ({ konto, bestand, betrag, teile, tax, rest, ergebnis }) => {
      const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
      await eroeffne(JAHR, bestand > 0 ? [[konto, 0, bestand]] : [[konto, -bestand, 0]]);
      const offen = async () => (await lies(rufen)).taxRests;
      const erwartet = (betragOffen: number) => [{ year: JAHR - 1, tax, rest: betragOffen, takenOver: true }];
      expect(await offen()).toEqual(erwartet(bestand));

      const pfad = await umsatz(rufen, `01.01.${kurz(JAHR + 1)}`, betrag, summe(teile));
      const id = await steuerzahlung(rufen, pfad, teile);
      expect(await offen()).toEqual(erwartet(rest));
      expect(await saldo(konto)).toBe(rest);
      // Die Steuer war schon in der früheren Buchhaltung Aufwand
      for (const eines of VORJAHRE) expect(await saldo(eines), eines).toBe(0);

      const vorher = 50_000;
      const auftrag = {
        year: JAHR - 1,
        tax,
        rest,
        assessed: vorher - summe(teile),
        paidBefore: vorher,
        assessedOn: `${JAHR + 1}-01-01`,
        person: PERSON,
      };
      const falsch: [Record<string, unknown>, number][] = [
        [{ paidBefore: undefined }, 422],
        [{ paidBefore: vorher + 1 }, 422],
        [{ year: JAHR - 2 }, 422],
        [{ rest: rest + 1 }, 409],
        [{ assessedOn: `${JAHR - 1}-12-31` }, 422],
      ];
      for (const [aendern, status] of falsch) {
        expect((await rufen("POST", STEUERREST, { ...auftrag, ...aendern })).status, JSON.stringify(aendern)).toBe(status);
      }
      expect(await saldo(konto)).toBe(rest);

      const antworten = await Promise.all([rufen("POST", STEUERREST, auftrag), rufen("POST", STEUERREST, auftrag)]);
      expect(
        antworten.map(({ status }) => status).sort((a, b) => a - b),
        JSON.stringify(antworten),
      ).toEqual([200, 409]);
      expect(await saldo(konto)).toBe(0);
      expect(await saldo(ergebnis)).toBe(rest);
      expect(await offen()).toEqual([]);

      expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: PERSON })).status).toBe(200);
      expect(await offen()).toEqual(erwartet(-summe(teile)));
      await steuerzahlung(rufen, pfad, teile);
      expect(await saldo(konto)).toBe(0);
      expect(await saldo(ergebnis)).toBe(rest);
    },
    60_000,
  );

  it("trennt die übernommene Rückstellung von der des ersten eigenen Jahres", async () => {
    const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
    await eroeffne(JAHR, [["0956", 0, 30_000]]);
    await buche("umbuchung", `${JAHR}-12-15`, GEWINN);
    await abschliessen(rufen);
    const gewerbesteuer = async () => (await lies(rufen)).taxRests.filter((einer) => einer.tax === "trade");
    const uebernommen = { year: JAHR - 1, tax: "trade", rest: 30_000, takenOver: true };
    expect(await gewerbesteuer()).toEqual([uebernommen, { year: JAHR, tax: "trade", rest: 70_000, takenOver: false }]);

    // Mehr als für das eigene Jahr zurückgestellt ist: Der Bestand der früheren Jahre bleibt trotzdem unberührt
    const pfad = await umsatz(rufen, `01.01.${kurz(JAHR + 1)}`, "-800,00", -80_000);
    await steuerzahlung(rufen, pfad, [teil("gewst", -80_000)]);
    expect(await gewerbesteuer()).toEqual([uebernommen]);
    expect(await saldo("2281")).toBe(-10_000);
  }, 60_000);

  const gueltig = { year: JAHR, tax: "trade", rest: 100, assessed: 100, assessedOn: `${JAHR + 1}-01-01`, person: PERSON };

  it("verlangt das Recht jahr:abschliessen", async () => {
    for (const scope of ["bank:zuordnen", "uebersicht:lesen"] as const) {
      expect((await (await aufrufer([scope]))("POST", STEUERREST, gueltig)).status, scope).toBe(403);
    }
  });

  it.each([
    { fall: "ohne Person", aendern: { person: undefined } },
    { fall: "ohne festgesetzte Steuer", aendern: { assessed: undefined } },
    { fall: "mit negativer Steuer", aendern: { assessed: -1 } },
    { fall: "mit negativen früheren Zahlungen", aendern: { paidBefore: -1 } },
    { fall: "ohne Tag des Bescheids", aendern: { assessedOn: undefined } },
    { fall: "mit einer anderen Steuer", aendern: { tax: "vat" } },
  ])("400 $fall", async ({ aendern }) => {
    const rufen = await aufrufer(["jahr:abschliessen"]);
    expect((await rufen("POST", STEUERREST, { ...gueltig, ...aendern })).status).toBe(400);
  });
});
