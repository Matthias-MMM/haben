import {
  STEUER_POSTEN_KEYS,
  STEUERART_KEYS,
  steuerKontierung,
  steuerzahlungPosting,
  steuerzahlungText,
  wirtschaftsjahrZu,
  type Cents,
  type Kontenrahmen,
  type PostingLine,
  type Rechtsform,
  type Steuerangabe,
} from "@haben/core";
import { and, asc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { UserError } from "../../errors.ts";
import { schema, type Tx } from "../../db/index.ts";
import { loadCompany, wirtschaftsjahrDerFirma, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";

/*
 * Steuerzahlung als Zuordnung eines Bankumsatzes (Roadmap Platz 13): Kontierung und Buchung aus packages/core/src/
 * steuerzahlung.ts, hier dazu der Verbrauch der Steuerrückstellung einer GmbH oder UG.
 */

export class SteuerzahlungError extends UserError {}

export const steuerangabeSchema = z.object({
  art: z.enum(STEUERART_KEYS),
  jahr: z.number().int(),
  posten: z.enum(STEUER_POSTEN_KEYS),
});

export async function sperreSteuerrueckstellung(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('haben.steuerrueckstellung'))`);
}

type Firma = { kontenrahmen: Kontenrahmen; rechtsform: Rechtsform; wirtschaftsjahrBeginn: number };
type Umsatz = { bookingDate: string; counterpartyName: string; purpose: string | null };

export function kontierungSteuerzahlung(company: Firma, bank: Umsatz, angabe: Steuerangabe, amount: Cents) {
  const privatesKonto = bank.purpose === "privat";
  return steuerKontierung(angabe, amount, bank.bookingDate, company.kontenrahmen, company.rechtsform, privatesKonto, wirtschaftsjahrEinstellung(company));
}

/**
 * Zusatz von JuristaLabs: Forderungen aus zu hohen Vorauszahlungen, Körperschaftsteuer samt Solidaritätszuschlag an das
 * Finanzamt, Gewerbesteuer an die Gemeinde. Haben bucht sie nicht selbst, das tut POST /wirtschaftsjahre/steuerforderung.
 */
export const STEUERFORDERUNG: Record<Kontenrahmen, { kst: string; gewst: string }> = {
  SKR03: { kst: "1549", gewst: "1540" },
  SKR04: { kst: "1450", gewst: "1435" },
};

/**
 * Zusatz von JuristaLabs: Konto der Forderung, die eine Erstattung zuerst verbraucht, sonst null. Das gilt genau dort, wo
 * eine Nachzahlung die Rückstellung verbrauchte: Ertragsteuern und Gewerbesteuer früherer Jahre in GmbH und UG.
 */
export function forderungskonto(company: Firma, bank: Umsatz, angabe: Steuerangabe, amount: Cents): string | null {
  if (amount <= 0) return null;
  const nachzahlung = kontierungSteuerzahlung(company, bank, angabe, -amount);
  if (!nachzahlung.ok || nachzahlung.rueckstellung === null) return null;
  const konten = STEUERFORDERUNG[company.kontenrahmen];
  return angabe.art === "gewst" ? konten.gewst : konten.kst;
}

/** Zusatz von JuristaLabs: bucht den Teil einer Erstattung, der die Forderung tilgt, nicht als Ertrag, sondern gegen sie */
function tilgeForderung(lines: PostingLine[], konto: string, forderung: string, betrag: Cents): PostingLine[] {
  return lines
    .flatMap((line) =>
      line.account === konto
        ? [
            { ...line, account: forderung, credit: betrag },
            { ...line, credit: line.credit - betrag },
          ]
        : [line],
    )
    .filter((line) => line.debit !== 0 || line.credit !== 0);
}

/** Zusatz von JuristaLabs: Beginn des Textes, an dem eine Auflösung nach dem Steuerbescheid zu erkennen ist (api/steuerrest.ts) */
const STEUERREST = "Steuerrest ";
export const steuerrestText = (jahr: number): string => `${STEUERREST}${jahr}:`;

/**
 * Zusatz von JuristaLabs: letztes Jahr vor dem Beginn der Bücher, wenn sie mit einer Eröffnung beginnen, sonst null.
 * Rückstellung und Forderung aus der früheren Buchhaltung stehen in der Eröffnung und gelten für alle Steuerjahre bis dahin.
 */
export async function uebernommenBis(tx: Tx): Promise<number | null> {
  const e = schema.journalEntries;
  const storno = alias(e, "storno");
  const [eroeffnung] = await tx
    .select({ date: e.date })
    .from(e)
    .leftJoin(storno, eq(storno.reversesId, e.id))
    .where(and(eq(e.sourceType, "eroeffnung"), isNull(e.reversesId), isNull(storno.id)))
    .orderBy(asc(e.date))
    .limit(1);
  if (!eroeffnung) return null;
  return wirtschaftsjahrZu(eroeffnung.date, wirtschaftsjahrEinstellung(await loadCompany(tx))).jahr - 1;
}

/**
 * Was von der Rückstellung für das Bezugsjahr noch offen ist: zum Schluss seines Wirtschaftsjahres gebildet (#2880) (Haben − Soll auf dem
 * Rückstellungskonto in Buchungen dieses Tages außer Zahlungen, so bucht der Jahresabschluss die Rückstellung) abzüglich
 * dessen, was Steuerzahlungen für dasselbe Jahr schon verbraucht haben, höchstens der Saldo des Kontos am Tag der Zahlung
 * (etwa nach einer Auflösung von Hand).
 * Zusatz von JuristaLabs: Mit `forderung` gilt dasselbe für eine Forderung, die im Soll steht. In den Saldo zählen
 * alle Zuordnungen für dieses Jahr, auch die Gegenbuchung einer aufgehobenen, die ein späteres Datum trägt.
 * Für ein Jahr vor dem Beginn der Bücher ist es der Bestand aus der Eröffnung, gemeinsam für alle diese Jahre.
 */
export async function offeneRueckstellung(tx: Tx, konto: string, jahr: number, datum: string, kontenrahmen: Kontenrahmen, forderung = false): Promise<Cents> {
  await sperreSteuerrueckstellung(tx);
  const stichtag = wirtschaftsjahrDerFirma(await loadCompany(tx), jahr).bis;
  const l = schema.journalLines;
  const e = schema.journalEntries;
  const richtung = forderung ? sql`${l.debit} - ${l.credit}` : sql`${l.credit} - ${l.debit}`;
  const haben = sql<number>`coalesce(sum(${richtung}), 0)`.mapWith(Number);
  const konten = and(eq(l.account, konto), eq(e.kontenrahmen, kontenrahmen));
  // Zusatz von JuristaLabs: Eine Eröffnung nennt kein Steuerjahr, ihr Bestand gilt für alle Jahre davor zusammen
  const uebernommen = await uebernommenBis(tx);
  const vorBeginn = uebernommen !== null && jahr <= uebernommen;
  const bildung = vorBeginn
    ? eq(e.sourceType, "eroeffnung")
    : and(eq(e.date, stichtag), ne(e.sourceType, "allocation"), sql`not starts_with(${e.description}, ${STEUERREST})`);
  const fuerJahr = vorBeginn ? lte(schema.allocations.taxYear, uebernommen) : eq(schema.allocations.taxYear, jahr);
  const [gebildet] = await tx.select({ betrag: haben }).from(l).innerJoin(e, eq(e.id, l.entryId)).where(and(konten, bildung));
  // Verbraucht: Zahlungen für das Jahr samt Gegenbuchungen aufgehobener Zuordnungen (die Gegenzeile trägt dasselbe Jahr)
  const [verbraucht] = await tx
    .select({ betrag: haben })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .innerJoin(schema.allocations, and(eq(e.sourceType, "allocation"), eq(e.sourceId, schema.allocations.id)))
    .where(and(konten, fuerJahr, sql`${e.date} > ${stichtag}`));
  const [saldo] = await tx
    .select({ betrag: haben })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .leftJoin(schema.allocations, and(eq(e.sourceType, "allocation"), eq(e.sourceId, schema.allocations.id)))
    .where(and(konten, or(lte(e.date, datum), fuerJahr)));
  // Zusatz von JuristaLabs: was nach dem Bescheid aufgelöst ist, für die Zeit vor den Büchern unter ihrem letzten Jahr
  const textanfang = steuerrestText(vorBeginn ? uebernommen : jahr);
  const [aufgeloest] = await tx
    .select({ betrag: haben })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .where(and(konten, eq(e.sourceType, "manuell"), sql`starts_with(${e.description}, ${textanfang})`));
  const uebrig = (gebildet?.betrag ?? 0) + (verbraucht?.betrag ?? 0) + (aufgeloest?.betrag ?? 0);
  return Math.max(0, Math.min(uebrig, saldo?.betrag ?? 0));
}

export interface Steuerbuchung {
  lines: PostingLine[];
  description: string;
  target: { taxType: Steuerangabe["art"]; taxYear: number; taxItem: Steuerangabe["posten"] };
}

/** Buchung eines Teils eines Umsatzes als Steuerzahlung; lehnt ab, was Haben nicht sicher richtig buchen kann */
export async function steuerbuchung(tx: Tx, company: Firma, bank: Umsatz, angabe: Steuerangabe, amount: Cents): Promise<Steuerbuchung> {
  const kontierung = kontierungSteuerzahlung(company, bank, angabe, amount);
  if (!kontierung.ok) throw new SteuerzahlungError(kontierung.fehler);
  const ausRueckstellung = kontierung.rueckstellung
    ? Math.min(-amount, await offeneRueckstellung(tx, kontierung.rueckstellung, angabe.jahr, bank.bookingDate, company.kontenrahmen))
    : 0;
  // Zusatz von JuristaLabs: Eine Erstattung verbraucht zuerst die Forderung aus dem Jahresabschluss, sonst zählte sie doppelt
  const forderung = forderungskonto(company, bank, angabe, amount);
  const ausForderung = forderung ? Math.min(amount, await offeneRueckstellung(tx, forderung, angabe.jahr, bank.bookingDate, company.kontenrahmen, true)) : 0;
  const lines = steuerzahlungPosting(kontierung, amount, ausRueckstellung, company.kontenrahmen);
  // Privates Konto (#866, #873): Die Steuern des Inhabers und die einbehaltene Kapitalertragsteuer lehnt schon die
  // Kontierung ab, weil sie dort kein Geschäftsvorfall sind. Alles andere bucht gegen die Bank und wird in bookPart
  // einmal für jede Buchungsart auf Entnahme bzw. Einlage umgestellt (privatKontoPosting).
  return {
    lines: forderung ? tilgeForderung(lines, kontierung.konto, forderung, ausForderung) : lines,
    description: `${steuerzahlungText(angabe, amount)} · ${bank.counterpartyName || "Finanzamt"}`,
    target: { taxType: angabe.art, taxYear: angabe.jahr, taxItem: angabe.posten },
  };
}
