import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";
import { dkbCsv } from "../bank/test-kontoauszug.ts";

const FEHLT = "00000000-0000-4000-8000-000000000000";
/** Eine erfundene Person, wie ein Programm sie nennt */
const PERSON = "Erika Muster (user_7)";
/** Das letzte volle Jahr; gezahlt wird am ersten Tag danach, der nie in der Zukunft liegt */
const JAHR = new Date().getFullYear() - 1;
const HEUTE = new Date().toISOString().slice(0, 10);
const ZAHLTAG = `01.01.${String(JAHR + 1).slice(2)}`;
const RUECKSTELLUNG = "/wirtschaftsjahre/steuerrueckstellung";
const FORDERUNG = "/wirtschaftsjahre/steuerforderung";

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
const teil = (tax: string, amount: number): Teil => ({ tax, year: JAHR, item: "steuer", amount });
const summe = (teile: Teil[]) => teile.reduce((bisher, { amount }) => bisher + amount, 0);
/** Zahlungen nach dem Jahr und das Konto, das sie verbrauchen; zwei Teile hebt haben nur zusammen auf (B7808) */
const ZAHLUNGEN = [
  { fall: "Nachzahlung", zeilen: GEWINN, path: RUECKSTELLUNG, konto: "0956", betrag: "-700,00", teile: [teil("gewst", -70_000)] },
  { fall: "Erstattung", zeilen: VERLUST, path: FORDERUNG, konto: "1540", betrag: "280,00", teile: [teil("gewst", 28_000)] },
  {
    fall: "Nachzahlung in zwei Teilen",
    zeilen: GEWINN,
    path: RUECKSTELLUNG,
    konto: "0963",
    betrag: "-791,25",
    teile: [teil("kst", -75_000), teil("soli", -4_125)],
  },
  {
    fall: "Erstattung in zwei Teilen",
    zeilen: VERLUST,
    path: FORDERUNG,
    konto: "1549",
    betrag: "316,50",
    teile: [teil("kst", 30_000), teil("soli", 1_650)],
  },
];

/** Zusatz von JuristaLabs: Bankumsätze als Steuerzahlung buchen. Erfundene Daten. */
describe.skipIf(!testDatabaseUrl)("Steuerzahlungen über die REST-API buchen (Postgres)", () => {
  let api: typeof import("./index.ts");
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
    const { token } = await mcp.createMcpToken({ name: "Steuern", days: 30, scopes }, new Date(), actor);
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

  async function offenesJahr(rufen: Rufen) {
    const { json } = await rufen("GET", "/wirtschaftsjahre");
    const [jahr] = json.data as { mark: string; next: string | null; issues: { text: string }[] }[];
    return jahr!;
  }

  /** Das letzte volle Jahr mit diesen Buchungen: Seine Steuern sind berechnet, aber noch nicht gebucht */
  async function steuerjahr(rufen: Rufen, zeilen: Zeile[]) {
    await buche("eroeffnung", `${JAHR}-01-01`, [
      ["1200", 3_500_000, 0],
      ["0730", 0, 1_000_000],
      ["0800", 0, 2_500_000],
    ]);
    await buche("umbuchung", `${JAHR}-12-15`, zeilen);
    const { mark } = await offenesJahr(rufen);
    const angaben = { year: JAHR, mark, person: PERSON, multiplier: 400, corporateLoss: 0, tradeLoss: 0 };
    const berechnet = await rufen("POST", "/wirtschaftsjahre/steuerangaben", angaben);
    expect(berechnet.status, JSON.stringify(berechnet.json)).toBe(200);
  }

  /** Bucht Rückstellung oder Forderung des Jahres; der Status der Antwort */
  async function steuernBuchen(rufen: Rufen, path: string) {
    const { mark } = await offenesJahr(rufen);
    return (await rufen("POST", path, { year: JAHR, mark, person: PERSON })).status;
  }

  async function rueckstellungen(rufen: Rufen) {
    await steuerjahr(rufen, GEWINN);
    expect(await steuernBuchen(rufen, RUECKSTELLUNG)).toBe(200);
  }

  /** Bucht einen Umsatz als diese Steuern; die Kennung einer seiner Zuordnungen */
  async function steuerzahlung(rufen: Rufen, pfad: string, teile: Teil[]) {
    const antwort = await rufen("POST", pfad, { parts: teile, open: summe(teile), person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    const [zuordnung] = antwort.json.allocations as { id: string }[];
    return zuordnung!.id;
  }

  /** Ein Umsatz mit dem Finanzamt, Betrag wie „-791,25“; sein Pfad */
  async function umsatz(rufen: Rufen, betrag: string, cent: number) {
    await bank.importStatement(actor, dkbCsv([[ZAHLTAG, "Finanzamt Musterstadt", "Steuer", betrag]]), null);
    const { json } = await rufen("GET", "/bankumsaetze");
    const gefunden = (json.data as { id: string; amount: number }[]).find((einer) => einer.amount === cent);
    expect(gefunden, JSON.stringify(json)).toBeDefined();
    return `/bankumsaetze/${gefunden!.id}/steuerzahlung`;
  }

  /** Haben minus Soll eines Kontos über alle Buchungen */
  async function saldo(konto: string) {
    const [zeile] = await sql`select coalesce(sum(credit - debit), 0)::int as saldo from journal_lines where account = ${konto}`;
    return zeile!.saldo as number;
  }

  async function zuordnungen() {
    const [zeile] = await sql`select count(*)::int as n from allocations`;
    return zeile!.n as number;
  }

  it("verbraucht mit Körperschaftsteuer und Soli in einer Zahlung die Rückstellung, genau einmal", async () => {
    const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
    await rueckstellungen(rufen);
    expect(await saldo("0963")).toBe(79_125);
    const pfad = await umsatz(rufen, "-791,25", -79_125);
    const parts = [
      { tax: "kst", year: JAHR, item: "steuer", amount: -75_000 },
      { tax: "soli", year: JAHR, item: "steuer", amount: -4_125 },
    ];
    const auftrag = { parts, open: -79_125, person: PERSON };

    const erste = await rufen("POST", pfad, auftrag);
    expect(erste.status, JSON.stringify(erste.json)).toBe(200);
    expect(erste.json).toMatchObject({ open: 0 });
    const gebucht = erste.json.allocations as { id: string }[];
    expect(gebucht).toHaveLength(2);
    expect(gebucht).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "steuer", tax: "kst", taxYear: JAHR, taxItem: "steuer", amount: -75_000 }),
        expect.objectContaining({ kind: "steuer", tax: "soli", taxYear: JAHR, taxItem: "steuer", amount: -4_125 }),
      ]),
    );
    expect(await saldo("0963")).toBe(0);
    expect((await rufen("POST", pfad, auftrag)).status, "Wiederholung").toBe(409);
    expect(await zuordnungen()).toBe(2);
    const [protokoll] = await sql`select count(*)::int as n from audit_log where actor like ${`api:%, für ${PERSON}`}`;
    expect(protokoll!.n).toBeGreaterThan(0);

    // Eine Aufteilung geht nur als Ganzes zurück
    const zurueck = await rufen("POST", `/zuordnungen/${gebucht[0]!.id}/aufheben`, { person: PERSON });
    expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
    expect(zurueck.json).toMatchObject({ open: -79_125, allocations: [] });
    expect(await saldo("0963")).toBe(79_125);
  }, 60_000);

  it("bucht, was über die Rückstellung hinausgeht, als Gewerbesteuer für Vorjahre", async () => {
    const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
    await rueckstellungen(rufen);
    const pfad = await umsatz(rufen, "-800,00", -80_000);
    const parts = [{ tax: "gewst", year: JAHR, item: "steuer", amount: -80_000 }];
    const antwort = await rufen("POST", pfad, { parts, open: -80_000, person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(await saldo("0956")).toBe(0);
    expect(await saldo("2281")).toBe(-10_000);
  }, 60_000);

  it.each([
    { betrag: "300,00", cent: 30_000, rest: 0, ertrag: 2_000 },
    { betrag: "100,00", cent: 10_000, rest: -18_000, ertrag: 0 },
  ])(
    "verbraucht mit $betrag € Erstattung zuerst die Forderung, nur der Rest ist Ertrag",
    async ({ betrag, cent, rest, ertrag }) => {
      const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
      await steuerjahr(rufen, VERLUST);
      expect(await steuernBuchen(rufen, FORDERUNG)).toBe(200);
      expect(await saldo("1540")).toBe(-28_000);
      const pfad = await umsatz(rufen, betrag, cent);
      const parts = [{ tax: "gewst", year: JAHR, item: "steuer", amount: cent }];
      const antwort = await rufen("POST", pfad, { parts, open: cent, person: PERSON });
      expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
      expect(await saldo("1540")).toBe(rest);
      expect(await saldo("2281")).toBe(ertrag);
    },
    60_000,
  );

  it.each(ZAHLUNGEN)(
    "$fall: verbraucht $konto auch, wenn sie aufgehoben und neu zugeordnet wird",
    async ({ zeilen, path, konto, betrag, teile }) => {
      const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
      await steuerjahr(rufen, zeilen);
      expect(await steuernBuchen(rufen, path)).toBe(200);
      expect(await saldo(konto)).toBe(-summe(teile));
      const pfad = await umsatz(rufen, betrag, summe(teile));

      const id = await steuerzahlung(rufen, pfad, teile);
      expect(await saldo(konto)).toBe(0);
      expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: PERSON })).status).toBe(200);
      expect(await saldo(konto)).toBe(-summe(teile));
      await steuerzahlung(rufen, pfad, teile);
      expect(await saldo(konto)).toBe(0);
      // Weder Aufwand noch Ertrag im Folgejahr
      for (const ergebnis of ["2203", "2204", "2209", "2210", "2281"]) expect(await saldo(ergebnis), ergebnis).toBe(0);
    },
    60_000,
  );

  it.each(ZAHLUNGEN)(
    "$fall vor den Steuern des Jahres: hält den Abschluss an, bis sie aufgehoben ist",
    async (eine) => {
      const { zeilen, path, konto, betrag, teile } = eine;
      const rufen = await aufrufer(["bank:zuordnen", "jahr:abschliessen"]);
      await steuerjahr(rufen, zeilen);
      const vorher = await offenesJahr(rufen);
      const pfad = await umsatz(rufen, betrag, summe(teile));
      const id = await steuerzahlung(rufen, pfad, teile);

      const gesperrt = await offenesJahr(rufen);
      expect(gesperrt.next).toBeNull();
      expect(JSON.stringify(gesperrt.issues)).toContain("doppelt");
      expect(await steuernBuchen(rufen, path)).toBe(422);
      expect(await saldo(konto)).toBe(0);

      expect((await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: PERSON })).status).toBe(200);
      expect((await offenesJahr(rufen)).next).toBe(vorher.next);
      expect(await steuernBuchen(rufen, path)).toBe(200);
      await steuerzahlung(rufen, pfad, teile);
      expect(await saldo(konto)).toBe(0);
      for (const ergebnis of ["2203", "2204", "2209", "2210", "2281"]) expect(await saldo(ergebnis), ergebnis).toBe(0);
    },
    60_000,
  );

  it("bucht eine aufgehobene Zahlung auch anders neu: andere Steuer, andere Beträge, ohne Beleg", async () => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = await umsatz(rufen, "-316,50", -31_650);
    const laufend = (tax: string, amount: number): Teil => ({ ...teil(tax, amount), year: JAHR + 1 });
    const versuche = [[laufend("kst", -30_000), laufend("soli", -1_650)], [laufend("gewst", -31_650)], [laufend("kst", -31_000), laufend("soli", -650)]];
    for (const teile of versuche) {
      const id = await steuerzahlung(rufen, pfad, teile);
      const zurueck = await rufen("POST", `/zuordnungen/${id}/aufheben`, { person: PERSON });
      expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
      // Auch in Stücken gebucht geht alles zusammen zurück
      expect(zurueck.json).toMatchObject({ open: -31_650, allocations: [] });
    }

    const auftrag = { kind: "ustVorauszahlung", open: -31_650, person: PERSON };
    const antwort = await rufen("POST", pfad.replace("/steuerzahlung", "/ohne-beleg"), auftrag);
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toMatchObject({ open: 0 });
    // Von den früheren Versuchen bleibt nichts stehen
    for (const konto of ["2200", "2208", "4320"]) expect(await saldo(konto), konto).toBe(0);
    expect(await saldo("1780")).toBe(-31_650);
  }, 60_000);

  it.each(["ustVorauszahlung", "sondervorauszahlung"])(
    "bucht %s und ihren Säumniszuschlag aus einer Abbuchung getrennt, auch nach dem Aufheben",
    async (kind) => {
      const rufen = await aufrufer(["bank:zuordnen"]);
      const pfad = await umsatz(rufen, "-298,00", -29_800);
      const parts = [{ tax: "ust", year: JAHR + 1, item: "saeumnis", amount: -1_300 }];
      const auftrag = { parts, advance: { kind, amount: -28_500 }, open: -29_800, person: PERSON };

      for (const versuch of ["zuerst", "nach dem Aufheben"]) {
        const antwort = await rufen("POST", pfad, auftrag);
        expect(antwort.status, `${versuch}: ${JSON.stringify(antwort.json)}`).toBe(200);
        expect(antwort.json).toMatchObject({ open: 0 });
        const gebucht = antwort.json.allocations as { id: string }[];
        expect(gebucht).toHaveLength(2);
        expect(gebucht).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ kind, tax: null, amount: -28_500 }),
            expect.objectContaining({ kind: "steuer", tax: "ust", taxYear: JAHR + 1, taxItem: "saeumnis", amount: -1_300 }),
          ]),
        );
        // Der Zuschlag ist eine Betriebsausgabe und keine gezahlte Umsatzsteuer
        expect(await saldo("2103"), versuch).toBe(-1_300);
        if (kind === "ustVorauszahlung") expect(await saldo("1780"), versuch).toBe(-28_500);
        expect((await rufen("POST", pfad, auftrag)).status, "Wiederholung").toBe(409);

        const zurueck = await rufen("POST", `/zuordnungen/${gebucht[0]!.id}/aufheben`, { person: PERSON });
        expect(zurueck.status, JSON.stringify(zurueck.json)).toBe(200);
        expect(zurueck.json).toMatchObject({ open: -29_800, allocations: [] });
        expect(await saldo("2103"), versuch).toBe(0);
        expect(await saldo("1780"), versuch).toBe(0);
      }
    },
    60_000,
  );

  it.each([
    { tax: "kst", year: JAHR + 1, item: "steuer", betrag: "-300,00", cent: -30_000, konto: "2200" },
    { tax: "soli", year: JAHR + 1, item: "steuer", betrag: "-16,50", cent: -1_650, konto: "2208" },
    { tax: "gewst", year: JAHR + 1, item: "steuer", betrag: "-300,00", cent: -30_000, konto: "4320" },
    { tax: "kst", year: JAHR, item: "steuer", betrag: "50,00", cent: 5_000, konto: "2204" },
    { tax: "ust", year: JAHR, item: "steuer", betrag: "-120,00", cent: -12_000, konto: "1790" },
    { tax: "kst", year: JAHR, item: "saeumnis", betrag: "-10,00", cent: -1_000, konto: "2104" },
  ])("bucht $tax $year ($item) über $betrag auf Konto $konto", async ({ tax, year, item, betrag, cent, konto }) => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = await umsatz(rufen, betrag, cent);
    const antwort = await rufen("POST", pfad, { parts: [{ tax, year, item, amount: cent }], open: cent, person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(200);
    expect(antwort.json).toMatchObject({ open: 0, allocations: [{ kind: "steuer", tax, taxYear: year, taxItem: item, amount: cent }] });
    expect(await saldo(konto)).toBe(cent);
  });

  it.each([
    { fall: "Einkommensteuer in einer GmbH", tax: "est", year: JAHR },
    { fall: "ein Jahr nach der Zahlung", tax: "kst", year: JAHR + 2 },
    { fall: "Umsatzsteuer des laufenden Jahres", tax: "ust", year: JAHR + 1 },
  ])("422 und keine Buchung: $fall", async ({ tax, year }) => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    const pfad = await umsatz(rufen, "-50,00", -5_000);
    const parts = [{ tax, year, item: "steuer", amount: -5_000 }];
    const antwort = await rufen("POST", pfad, { parts, open: -5_000, person: PERSON });
    expect(antwort.status, JSON.stringify(antwort.json)).toBe(422);
    expect(await zuordnungen()).toBe(0);
  });

  const steuer = { tax: "kst", year: JAHR, item: "steuer", amount: -5_000 };
  const voranmeldung = { kind: "ustVorauszahlung", amount: -5_000 };

  it.each([
    { fall: "ohne Teile", body: { parts: [], open: -5_000, person: PERSON } },
    { fall: "nur mit einer Voranmeldung", body: { parts: [], advance: voranmeldung, open: -5_000, person: PERSON } },
    { fall: "mit einer Voranmeldung über den offenen Betrag hinaus", body: { parts: [steuer], advance: voranmeldung, open: -5_000, person: PERSON } },
    {
      fall: "mit einer anderen Art neben den Steuern",
      body: { parts: [steuer], advance: { ...voranmeldung, kind: "privat" }, open: -10_000, person: PERSON },
    },
    { fall: "mit Teilen, die den offenen Betrag nicht ergeben", body: { parts: [steuer], open: -6_000, person: PERSON } },
    { fall: "mit einbehaltener Kapitalertragsteuer", body: { parts: [{ ...steuer, tax: "kapest" }], open: -5_000, person: PERSON } },
    { fall: "ohne Jahr", body: { parts: [{ ...steuer, year: undefined }], open: -5_000, person: PERSON } },
    { fall: "ohne Person", body: { parts: [steuer], open: -5_000 } },
  ])("400 $fall", async ({ body }) => {
    const rufen = await aufrufer(["bank:zuordnen"]);
    expect((await rufen("POST", `/bankumsaetze/${FEHLT}/steuerzahlung`, body)).status).toBe(400);
  });

  it("404 bei einem unbekannten Umsatz, 403 ohne das eigene Recht", async () => {
    const body = { parts: [steuer], open: -5_000, person: PERSON };
    const pfad = `/bankumsaetze/${FEHLT}/steuerzahlung`;
    expect((await (await aufrufer(["bank:zuordnen"]))("POST", pfad, body)).status).toBe(404);
    for (const scope of ["bank:lesen", "bank:importieren", "jahr:abschliessen"] as const) {
      expect((await (await aufrufer([scope]))("POST", pfad, body)).status, scope).toBe(403);
    }
  });
});
