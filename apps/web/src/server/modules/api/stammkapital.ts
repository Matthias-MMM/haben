import { ACCOUNTS, formatEuro, inCents, type Kontenrahmen } from "@haben/core";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { allocateForApi, umsatzMitStand } from "../bank/index.ts";
import { createManualEntry, reverseManualEntry } from "../buchhaltung/index.ts";
import { loadCompany } from "../stammdaten/index.ts";
import { transactionOut } from "./bankumsaetze.ts";
import { fail, notFound, ok, validate, type ApiRequest, type ApiResult } from "./http.ts";
import { akteur, person } from "./person.ts";
import type { ApiRoute } from "./routes.ts";
import { CENTS, isoDate, requestSchemas } from "./schemas.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: die Einzahlung auf das Stammkapital einer GmbH oder UG buchen, mit dem
 * Recht bank:zuordnen.
 *
 * Gebucht wird wie nach der Einrichtung in Haben in zwei Schritten: das Stammkapital laut Satzung als Forderung an die
 * Gesellschafter (Verrechnungskonto an gezeichnetes Kapital), danach die Zahlung gegen dieses Konto. Bei einer Teileinzahlung
 * steht so der volle Betrag im Eigenkapital und der Rest als Forderung in der Bilanz. Eine eigene Art der Zuordnung gibt es
 * dafür nicht, sie bräuchte eine Änderung an der Datenbank.
 *
 * Das Stammkapital steht am Tag der Gründung in den Büchern, wenn der Aufrufer ihn nennt, sonst am Tag der Zahlung. Liegt ein
 * Jahreswechsel dazwischen, fehlte es sonst in der ersten Bilanz, und wirtschaftsjahre.ts schließt das Jahr dann nicht ab.
 *
 * Beide Schritte sind eigene Transaktionen. Bricht es dazwischen ab, ist das Stammkapital gebucht und die Einzahlung offen;
 * derselbe Aufruf setzt dort fort, ohne es noch einmal zu buchen.
 */

const cents = inCents(z.number().int());
const GEAENDERT = "Der offene Betrag des Umsatzes oder das Stammkapital hat sich geändert. Lies den Umsatz neu; gebucht wurde nichts.";

export const KAPITAL: Record<Kontenrahmen, string> = { SKR03: "0800", SKR04: "2900" };
const GESELLSCHAFTER: Record<Kontenrahmen, string> = {
  SKR03: ACCOUNTS.SKR03.gesellschafter,
  SKR04: ACCOUNTS.SKR04.gesellschafter,
};
/** Mindestbetrag einer GmbH (§ 5 Abs. 1 GmbHG); eine UG bleibt darunter (§ 5a Abs. 1 GmbHG) */
const GMBH_MINDESTENS = 2_500_000;
/** Text der Buchung, an dem eigeneBuchung sie wiederfindet */
const TEXT = "Stammkapital laut Satzung";

export const bankShareCapitalSchema = z
  .object({
    capital: cents.optional().describe(`Stammkapital laut Satzung. Nötig, wenn es höher ist als diese Zahlung und noch nicht in den Büchern steht. ${CENTS}`),
    foundedOn: isoDate.optional().describe("Tag der Gründung laut Satzung, höchstens im Kalenderjahr vor der Zahlung. Ohne Angabe zählt der Tag der Zahlung"),
    open: cents.describe("open des Umsatzes, wie er dem Menschen gezeigt wurde. Weicht er vom heutigen ab, kommt 409 und nichts wird gebucht"),
    person,
  })
  .strict()
  .register(requestSchemas, { id: "BankShareCapital" });

/** Bedingung für die Zeilen eines Kontos, das je Kontenrahmen eine andere Nummer hat */
function aufKonto(konten: Record<Kontenrahmen, string>) {
  const e = schema.journalEntries;
  const l = schema.journalLines;
  return or(and(eq(e.kontenrahmen, "SKR03"), eq(l.account, konten.SKR03)), and(eq(e.kontenrahmen, "SKR04"), eq(l.account, konten.SKR04)));
}

/** Saldo über alle Jahre oder bis zu einem Tag, im Haben positiv */
async function saldo(konten: Record<Kontenrahmen, string>, bis?: string, q: Db | Tx = db): Promise<number> {
  const e = schema.journalEntries;
  const l = schema.journalLines;
  const betrag = sql<number>`coalesce(sum(${l.credit} - ${l.debit}), 0)`.mapWith(Number);
  const [zeile] = await q
    .select({ betrag })
    .from(l)
    .innerJoin(e, eq(e.id, l.entryId))
    .where(and(aufKonto(konten), bis === undefined ? undefined : lte(e.date, bis)));
  return zeile?.betrag ?? 0;
}

/** Stammkapital, das an diesem Tag in den Büchern steht; danach fragen Jahresabschluss und Eröffnung */
export async function stammkapitalBis(tag: string, q: Db | Tx = db): Promise<number> {
  return saldo(KAPITAL, tag, q);
}

/** Die Buchung dieses Aufrufs, wenn sie allein das ganze Stammkapital ausmacht; jede andere lässt er stehen */
async function eigeneBuchung(betrag: number): Promise<{ id: string; date: string } | null> {
  const e = schema.journalEntries;
  const l = schema.journalLines;
  const storno = alias(schema.journalEntries, "storno");
  const zeilen = await db
    .select({ id: e.id, date: e.date, betrag: l.credit })
    .from(e)
    .innerJoin(l, eq(l.entryId, e.id))
    .leftJoin(storno, eq(storno.reversesId, e.id))
    .where(and(eq(e.sourceType, "manuell"), eq(e.description, TEXT), isNull(e.reversesId), isNull(storno.id), aufKonto(KAPITAL)));
  const [erste] = zeilen;
  return erste && zeilen.length === 1 && erste.betrag === betrag ? { id: erste.id, date: erste.date } : null;
}

/** Woran Betrag oder Rechtsform scheitern, sonst null */
function hindernis(nominal: number, open: number, rechtsform: string): string | null {
  if (rechtsform !== "gmbh" && rechtsform !== "ug") return "Ein Stammkapital hat nur eine GmbH oder UG.";
  if (open <= 0) return "Eine Einzahlung auf das Stammkapital kommt auf dem Konto an, diese Zahlung ging hinaus.";
  if (nominal < open) {
    return `Das Stammkapital über ${formatEuro(nominal)} ist kleiner als diese Einzahlung. Bitte geben Sie das Stammkapital laut Satzung an.`;
  }
  if (nominal % 100 !== 0) return "Das Stammkapital lautet auf volle Euro. Bitte geben Sie den Betrag laut Satzung an.";
  if (rechtsform === "gmbh" && nominal < GMBH_MINDESTENS) {
    return "Eine GmbH hat mindestens 25.000 € Stammkapital. Ist noch nicht alles eingezahlt, geben Sie bitte zusätzlich das Stammkapital laut Satzung an.";
  }
  if (rechtsform === "ug" && nominal >= GMBH_MINDESTENS) return "Eine UG hat weniger als 25.000 € Stammkapital. Bitte prüfen Sie den Betrag.";
  return null;
}

/**
 * Warum der Tag der Gründung nicht stimmen kann, sonst null. Die Grenze nach hinten fängt Tippfehler ab: Mit dieser Buchung
 * begännen die Bücher, und jedes Jahr seitdem wäre abzuschließen.
 */
function tagHindernis(foundedOn: string | undefined, paidOn: string): string | null {
  if (foundedOn === undefined) return null;
  if (foundedOn > paidOn) return "Der Tag der Gründung liegt nach dieser Einzahlung. Bitte prüfen Sie ihn.";
  if (Number(paidOn.slice(0, 4)) - Number(foundedOn.slice(0, 4)) > 1) {
    return "Der Tag der Gründung liegt mehr als ein Jahr vor dem Jahr dieser Einzahlung. Bitte prüfen Sie ihn; ist er richtig, gehört das Stammkapital in die Eröffnungsbilanz.";
  }
  return null;
}

type Auftrag = { actor: string; nominal: number; gebucht: number; paidOn: string; foundedOn: string | undefined; today: string };

/** Bringt das Stammkapital auf Betrag und Tag laut Satzung; `neu` ist die Buchung, die dafür entstand */
async function setzeStammkapital({ actor, nominal, gebucht, paidOn, foundedOn, today }: Auftrag): Promise<{ failure: ApiResult } | { neu: string | null }> {
  if (nominal === gebucht && foundedOn === undefined) return { neu: null };
  const bisher = gebucht === 0 ? null : await eigeneBuchung(gebucht);
  if (nominal === gebucht && bisher?.date === foundedOn) return { neu: null };
  if (gebucht !== 0 && !bisher) {
    return {
      failure: fail(
        "unprocessable",
        `Das Stammkapital steht schon mit ${formatEuro(gebucht)} in den Büchern. Lassen Sie die Felder für Betrag und Tag der Gründung leer.`,
      ),
    };
  }
  const { kontenrahmen } = await loadCompany();
  const neu = await createManualEntry(
    actor,
    {
      kind: "umbuchung",
      date: foundedOn ?? bisher?.date ?? paidOn,
      description: TEXT,
      lines: [
        { account: GESELLSCHAFTER[kontenrahmen], debit: nominal, credit: 0 },
        { account: KAPITAL[kontenrahmen], debit: 0, credit: nominal },
      ],
    },
    today,
  );
  if (bisher) {
    // Erst danach: Nimmt Haben die neue Buchung nicht an, etwa in einem abgeschlossenen Jahr, bleibt die alte stehen
    try {
      await reverseManualEntry(actor, bisher.id, undefined, today);
    } catch (error) {
      await reverseManualEntry(actor, neu, undefined, today);
      throw error;
    }
  }
  if ((await saldo(KAPITAL)) === nominal) return { neu };
  // Zwei Einzahlungen im selben Moment: Jede nähme an, das Stammkapital fehle noch
  await reverseManualEntry(actor, neu, undefined, today);
  return { failure: fail("conflict", GEAENDERT) };
}

async function shareCapitalHandler(request: ApiRequest): Promise<ApiResult> {
  const parsed = validate(bankShareCapitalSchema, request.body);
  if ("failure" in parsed) return parsed.failure;
  const { capital, foundedOn, open } = parsed.data;
  const transactionId = request.params.id!;
  const t = schema.bankTransactions;
  const [umsatz, [bank], { rechtsform }] = await Promise.all([
    umsatzMitStand(transactionId),
    db.select({ date: t.bookingDate }).from(t).where(eq(t.id, transactionId)),
    loadCompany(),
  ]);
  if (!umsatz || !bank) return notFound("Bankumsatz nicht gefunden.");
  if (umsatz.open !== open) return fail("conflict", GEAENDERT);

  const gebucht = await saldo(KAPITAL);
  const nominal = capital ?? (gebucht > 0 ? gebucht : open);
  const grund = hindernis(nominal, open, rechtsform) ?? tagHindernis(foundedOn, bank.date);
  if (grund) return fail("unprocessable", grund);
  // Ohne Angabe zählt nur, was laut Büchern noch aussteht; sonst würde aus einem Darlehen still eine Einlage
  if (capital === undefined && gebucht > 0 && -(await saldo(GESELLSCHAFTER)) < open) {
    return fail(
      "unprocessable",
      `Vom gebuchten Stammkapital über ${formatEuro(gebucht)} steht weniger aus als diese Einzahlung. ` +
        "Zahlen mehrere Gesellschafter ein, geben Sie bitte das ganze Stammkapital laut Satzung an.",
    );
  }

  const actor = akteur(request, parsed.data.person);
  const gesetzt = await setzeStammkapital({ actor, nominal, gebucht, paidOn: bank.date, foundedOn, today: request.today });
  if ("failure" in gesetzt) return gesetzt.failure;
  try {
    // Vergleicht offen unter der Sperre noch einmal
    await allocateForApi(actor, { transactionId, offen: open, parts: [{ kind: "privat", amount: open }] });
  } catch (error) {
    // Ein berichtigter Betrag bleibt stehen, ein eben erst gebuchtes Stammkapital nicht: Sonst stünde nach einem Fehler etwas da
    if (gesetzt.neu && gebucht === 0) await reverseManualEntry(actor, gesetzt.neu, undefined, request.today);
    throw error;
  }
  const nachher = await umsatzMitStand(transactionId);
  return nachher ? ok(transactionOut(nachher)) : notFound("Bankumsatz nicht gefunden.");
}

export const SHARE_CAPITAL_ROUTES: ApiRoute[] = [
  {
    method: "POST",
    path: "/bankumsaetze/{id}/stammkapital",
    scope: "bank:zuordnen",
    tag: "Bank",
    summary: "Einzahlung auf das Stammkapital buchen",
    description:
      "Nur für GmbH und UG: bucht das Stammkapital laut Satzung, wenn es noch nicht in den Büchern steht, und den ganzen offenen Betrag des Umsatzes als Einzahlung darauf. " +
      "Der Umsatz trägt danach eine Zuordnung der Art privat, das ist bei GmbH und UG das Verrechnungskonto der Gesellschafter. " +
      "Aufheben nimmt nur die Einzahlung zurück, das Stammkapital steht dann als ausstehend da. Ein anderer Betrag in capital oder ein anderer Tag in foundedOn berichtigt es. " +
      "Kam das Geld erst im Jahr nach der Gründung, gehört ihr Tag in foundedOn, sonst fehlt das Stammkapital in der ersten Bilanz.",
    requestBody: "BankShareCapital",
    responses: { 200: { schema: "BankTransaction", description: "Der Umsatz nach der Buchung" } },
    errors: {
      409: "Der offene Betrag oder das Stammkapital hat sich geändert; nichts gebucht",
      422: "Keine GmbH oder UG, Betrag oder Tag der Gründung passen nicht oder das Jahr ist abgeschlossen; nichts gebucht",
    },
    handler: shareCapitalHandler,
  },
];
