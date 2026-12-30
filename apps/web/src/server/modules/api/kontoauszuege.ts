import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { echterImport } from "../../db/bank-open.ts";
import { db, schema } from "../../db/index.ts";
import { importStatement } from "../bank/index.ts";
import { MAX_DOCUMENT_MB, ok, UPLOAD_LIMIT, validate, type ApiRequest, type ApiResult } from "./http.ts";
import type { ApiRoute } from "./routes.ts";
import { isoDate, requestSchemas, responseSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Kontoauszüge als Datei über die REST-API einlesen und Lücken zwischen
 * ihnen nennen. Eingelesen wird mit importStatement wie unter Bank: Bekannte Umsätze werden übersprungen, ein unbekanntes
 * Konto legt Haben als Konto der Firma an. Zugeordnet wird dabei nichts, solange die Automatik am Konto aus ist, und das
 * ist sie bei jedem neuen Konto.
 */

const AUSGELASSEN = "Ein Teil der Umsätze dieser Datei ist nicht übernommen, weil das Konto abgerufen, von Hand geführt oder stillgelegt ist.";

const uploadSchema = z
  .object({
    datei: z
      .file({ error: "Die Datei fehlt: bitte im Feld datei mitschicken." })
      .min(1, "Die Datei ist leer.")
      .describe(`Der Kontoauszug als CAMT.053 (XML), höchstens ${MAX_DOCUMENT_MB} MB. Er muss die IBAN seines Kontos nennen`),
    dateiname: z.string().trim().max(200).optional().describe("Anzeigename des Auszugs, wenn die Datei unter einem festen Namen kommt"),
  })
  .strict()
  .register(requestSchemas, { id: "BankStatementUpload" });

export const bankStatementImportSchema = z
  .object({
    added: z.number().int().describe("Neu übernommene Umsätze"),
    known: z.number().int().describe("Umsätze der Datei, die Haben schon hatte"),
    periodFrom: isoDate.nullable().describe("Erster Tag des Auszugs"),
    periodTo: isoDate.nullable().describe("Letzter Tag des Auszugs"),
    remarks: z.array(z.string()).describe("Hinweise für Menschen, etwa eine Lücke zum vorigen Auszug"),
  })
  .register(responseSchemas, { id: "BankStatementImport" });

const gapSchema = z.object({
  from: isoDate.describe("Erster Tag ohne Kontoauszug"),
  to: isoDate.describe("Letzter Tag ohne Kontoauszug"),
});

export const bankStatementCoverageSchema = z
  .object({
    data: z
      .array(
        z.object({
          accountId: z.uuid(),
          accountName: z.string().describe("Name des Kontos in Haben"),
          iban: z.string().nullable(),
          periodFrom: isoDate.nullable().describe("Erster Tag aller Auszüge; null, wenn keiner einen Zeitraum nennt"),
          periodTo: isoDate.nullable().describe("Letzter Tag aller Auszüge"),
          gaps: z.array(gapSchema).describe("Tage zwischen zwei Auszügen, für die keiner vorliegt; ohne Lücke, wenn die Salden genau anschließen"),
        }),
      )
      .describe("Je Konto mit mindestens einem Auszug ein Eintrag; ausgeschlossene Konten fehlen"),
  })
  .register(responseSchemas, { id: "BankStatementCoverage" });

interface Auszug {
  von: string | null;
  bis: string | null;
  /** Anfangs- und Endsaldo in Cent, null ohne Angabe der Bank */
  anfang: number | null;
  ende: number | null;
}

function tagVersetzt(tag: string, um: number): string {
  const datum = new Date(`${tag}T00:00:00Z`);
  datum.setUTCDate(datum.getUTCDate() + um);
  return datum.toISOString().slice(0, 10);
}

/** Auszüge mit bekanntem Zeitraum, der früheste zuerst; nennt die Bank nur einen Tag, ist er Anfang und Ende */
function mitZeitraum(auszuege: readonly Auszug[]) {
  return auszuege
    .flatMap(({ von, bis, anfang, ende }) => {
      const beginn = von ?? bis;
      const schluss = bis ?? von;
      return beginn && schluss ? [{ beginn, schluss, anfang, ende }] : [];
    })
    .toSorted((a, b) => a.beginn.localeCompare(b.beginn) || a.schluss.localeCompare(b.schluss));
}

/**
 * Tage zwischen zwei Auszügen, für die keiner vorliegt. Manche Banken nennen keinen Zeitraum, dann gilt der erste und
 * letzte Umsatz, und zwischen zwei vollständigen Auszügen fehlen scheinbar Tage. Schließt der Anfangssaldo genau an den
 * letzten Endsaldo an, ist das deshalb keine Lücke.
 */
export function luecken(auszuege: readonly Auszug[]): { from: string; to: string }[] {
  const gefunden: { from: string; to: string }[] = [];
  let letzter: { schluss: string; ende: number | null } | null = null;
  for (const { beginn, schluss, anfang, ende } of mitZeitraum(auszuege)) {
    if (letzter) {
      const erwartet = tagVersetzt(letzter.schluss, 1);
      const schliesstAn = anfang !== null && anfang === letzter.ende;
      if (beginn > erwartet && !schliesstAn) gefunden.push({ from: erwartet, to: tagVersetzt(beginn, -1) });
    }
    if (!letzter || schluss >= letzter.schluss) letzter = { schluss, ende };
  }
  return gefunden;
}

async function importHandler(request: ApiRequest): Promise<ApiResult> {
  const input = validate(uploadSchema, request.body);
  if ("failure" in input) return input.failure;
  const { datei, dateiname } = input.data;
  const file = { bytes: new Uint8Array(await datei.arrayBuffer()), filename: dateiname || datei.name || "Kontoauszug.xml" };
  const ergebnis = await importStatement(request.actor, file, null);
  const ausgelassen = ergebnis.abrufAusgelassen ?? ergebnis.vonHandAusgelassen ?? ergebnis.stilllegungAusgelassen;
  const hinweise = [...ergebnis.warnings, ergebnis.gap, ergebnis.quelle, ausgelassen ? AUSGELASSEN : null];
  return ok({
    added: ergebnis.added,
    known: ergebnis.skipped,
    periodFrom: ergebnis.periodFrom,
    periodTo: ergebnis.periodTo,
    remarks: hinweise.filter((satz): satz is string => Boolean(satz)),
  } satisfies z.output<typeof bankStatementImportSchema>);
}

async function coverageHandler(): Promise<ApiResult> {
  const konto = schema.bankAccounts;
  const auszug = schema.bankImports;
  const rows = await db
    .select({
      accountId: konto.id,
      accountName: konto.name,
      iban: konto.iban,
      von: auszug.periodFrom,
      bis: auszug.periodTo,
      anfang: auszug.openingBalance,
      ende: auszug.closingBalance,
    })
    .from(auszug)
    .innerJoin(konto, eq(konto.id, auszug.bankAccountId))
    .where(and(isNull(konto.excludedAt), echterImport))
    .orderBy(asc(konto.name), asc(auszug.createdAt));
  const jeKonto = new Map<string, typeof rows>();
  for (const row of rows) jeKonto.set(row.accountId, [...(jeKonto.get(row.accountId) ?? []), row]);
  const data = [...jeKonto.values()].map((auszuege) => {
    const { accountId, accountName, iban } = auszuege[0]!;
    const bekannt = mitZeitraum(auszuege);
    const letzterTag = bekannt.reduce<string | null>((bisher, { schluss }) => (bisher && bisher > schluss ? bisher : schluss), null);
    return { accountId, accountName, iban, periodFrom: bekannt[0]?.beginn ?? null, periodTo: letzterTag, gaps: luecken(auszuege) };
  });
  return ok({ data } satisfies z.output<typeof bankStatementCoverageSchema>);
}

export const BANK_STATEMENT_ROUTES: ApiRoute[] = [
  {
    method: "GET",
    path: "/kontoauszuege",
    scope: "bank:lesen",
    tag: "Bank",
    summary: "Lücken zwischen Kontoauszügen",
    description: "Je Konto der erste und der letzte Tag, für den Auszüge vorliegen, und die Tage dazwischen ohne Auszug.",
    responses: { 200: { schema: "BankStatementCoverage", description: "Alle Konten mit mindestens einem Auszug" } },
    handler: coverageHandler,
  },
  {
    method: "POST",
    path: "/kontoauszuege",
    scope: "bank:auszug",
    tag: "Bank",
    summary: "Kontoauszug einlesen",
    description:
      "Liest einen Kontoauszug ein wie der Import unter Bank. Bekannte Umsätze werden übersprungen, eine Wiederholung ändert also nichts an den Umsätzen. " +
      "Ein unbekanntes Konto legt Haben als Konto der Firma an; wer die Datei schickt, muss das vorher geprüft haben. Zugeordnet und gebucht wird nichts.",
    requestBody: "BankStatementUpload",
    multipart: { limit: UPLOAD_LIMIT, fields: ["datei"], mediaTypes: ["application/xml", "text/xml"], formats: "CAMT.053 (XML)" },
    responses: { 200: { schema: "BankStatementImport", description: "Eingelesen, auch wenn alle Umsätze schon bekannt waren" } },
    errors: { 422: "Haben kann die Datei nicht lesen, oder sie gehört zu mehreren Konten; nichts übernommen" },
    handler: importHandler,
  },
];
