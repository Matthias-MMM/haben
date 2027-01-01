import { eq } from "drizzle-orm";
import { formatDate } from "../../../lib/format.ts";
import { db, schema, type Tx } from "../../db/index.ts";
import { UserError } from "../../errors.ts";
import { today } from "../../today.ts";
import { datumGesperrt } from "../buchhaltung/index.ts";
import { loadCompany } from "../stammdaten/index.ts";
import { belegBuchungstagIn } from "./belegbuchung.ts";
import type { Document } from "./documents.ts";
import type { Belegposition } from "./positionen.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Rechnungen, die erst eintreffen, wenn sich an ihrem Tag nichts mehr
 * buchen lässt, weil das Jahr abgeschlossen ist oder die Bücher erst danach beginnen. Gebucht wird dann am Tag des
 * Eingangs, den ein Mensch nennt. Das Belegdatum bleibt, wie es auf der Rechnung steht.
 *
 * Die Voranmeldung zählt einen Beleg am Tag seiner Buchung (umsatzsteuer/vorsteuer-belege.ts). Die Vorsteuer steht so in
 * dem Zeitraum, in dem die Rechnung vorlag.
 */

type Firma = Awaited<ReturnType<typeof loadCompany>>;

const NICHT_GESPERRT = "An ihrem üblichen Tag lässt sich diese Rechnung noch buchen. Bitte wie jeden anderen Beleg buchen.";

/** Was dem Weg über den Eingang entgegensteht, gleich an welchem Tag; sonst null */
function hindernis(doc: Document, positionen: readonly Belegposition[]): string | null {
  // Die Zahlung stünde als eigene Buchung an ihrem Tag, und der ist ebenso gesperrt
  if (doc.payment !== "bank") return "Bar oder privat bezahlte Rechnungen lassen sich nach ihrem Zeitraum hier nicht buchen.";
  if (doc.reverseCharge) return "Rechnungen nach § 13b UStG und innergemeinschaftliche Erwerbe lassen sich nach ihrem Zeitraum hier nicht buchen.";
  if (doc.currency !== "EUR") return "Rechnungen in fremder Währung lassen sich nach ihrem Zeitraum hier nicht buchen.";
  if (doc.gross <= 0) return "Nur Rechnungen mit einem Betrag über 0 lassen sich nach ihrem Zeitraum hier buchen, Gutschriften nicht.";
  // Sonst käme die Anlage mit dem Tag des Eingangs statt dem des Kaufs ins Verzeichnis
  if (positionen.some((p) => p.category === "anlage")) return "Anlagegüter lassen sich nach ihrem Zeitraum hier nicht buchen.";
  if (positionen.some((p) => p.category === "einfuhrumsatzsteuer")) return "Einfuhrumsatzsteuer lässt sich nach ihrem Zeitraum hier nicht buchen.";
  return null;
}

/**
 * Der Buchungstag eines verspäteten Belegs: der Tag des Eingangs, wenn er erlaubt ist, sonst ein Fehler mit dem Grund.
 * Ohne Belegdatum null wie belegBuchungstagIn, das nennt dann die Prüfung vor dem Buchen.
 */
export async function pruefeEingang(tx: Tx, doc: Document, positionen: readonly Belegposition[], firma: Firma, eingang: string): Promise<string | null> {
  const ueblich = await belegBuchungstagIn(tx, doc, firma);
  if (!doc.documentDate || ueblich === null) return null;
  if ((await datumGesperrt(tx, firma, ueblich)) === null) throw new UserError(NICHT_GESPERRT);
  const grund = hindernis(doc, positionen);
  if (grund) throw new UserError(grund);
  if (eingang < doc.documentDate) throw new UserError("Der Tag des Eingangs liegt vor dem Rechnungsdatum.");
  if (eingang > today()) throw new UserError("Der Tag des Eingangs liegt in der Zukunft.");
  const gesperrt = await datumGesperrt(tx, firma, eingang);
  if (gesperrt) throw new UserError(`${gesperrt} Ging die Rechnung wirklich schon an diesem Tag ein, klären Sie sie bitte mit Ihrer Steuerberatung.`);
  return eingang;
}

/**
 * Der Beleg, wie ihn die Buchungszeilen sehen: Ob die Leistung bei der Buchung schon ausgeführt ist, richtet sich nach dem
 * Tag des Eingangs. Mit dem Belegdatum parkte die Vorsteuer einer Leistung, die dazwischen lag, und ihre Freigabe fiele
 * in den gesperrten Zeitraum.
 */
export function amTagDesEingangs<T extends { documentDate: string | null }>(doc: T, eingang: string | undefined): T {
  return eingang === undefined ? doc : { ...doc, documentDate: eingang };
}

/** Vermerk am Beleg, warum Buchungstag und Belegdatum auseinanderliegen; ohne Eingang ändert er nichts */
export function eingangsvermerk(doc: Pick<Document, "note">, eingang: string | undefined): { note?: string } {
  if (eingang === undefined) return {};
  return { note: [doc.note, `Eingegangen am ${formatDate(eingang)} und deshalb an diesem Tag gebucht.`].filter(Boolean).join("\n") };
}

/** Warum sich ein offener Beleg an seinem üblichen Tag nicht mehr buchen lässt; null, wenn es geht oder er kein Datum hat */
export async function ueblicherTagGesperrt(id: string): Promise<string | null> {
  const [doc] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  if (!doc || doc.lockedAt) return null;
  const firma = await loadCompany(db);
  const tag = await belegBuchungstagIn(db, doc, firma);
  return tag === null ? null : datumGesperrt(db, firma, tag);
}
