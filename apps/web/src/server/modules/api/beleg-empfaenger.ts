import { ohneSteuerzeichen } from "@haben/core";
import { sql } from "drizzle-orm";
import { db } from "../../db/index.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: an wen eine Eingangsrechnung gerichtet ist. Haben liest den Namen
 * aus der E-Rechnung (`buyer.name`) oder mit der KI (`empfaenger`) und behält ihn in `documents.extraction`.
 */

/**
 * Name des Rechnungsempfängers, null, wenn keiner gelesen ist. Eine Neuerfassung hat dieselbe Datei, aber ohne die
 * Auslesung der KI; dann gilt die des stornierten Belegs, auch über mehrere Schritte. Der Name kommt aus der Datei eines
 * Dritten: Es zählen die ersten 200 Zeichen, ohne Steuerzeichen. `union` beendet die Suche auch, falls sich Belege im
 * Kreis ersetzen.
 */
export async function empfaengerName(id: string): Promise<string | null> {
  const [zeile] = await db.execute<{ name: string | null }>(sql`with recursive kette(vorgaenger, auslesung) as (
    select replaces_document_id, extraction from documents where id = ${id}
    union select d.replaces_document_id, d.extraction
      from kette join documents d on d.id = kette.vorgaenger where kette.auslesung is null
  ) select left(coalesce(auslesung ->> 'empfaenger', auslesung -> 'buyer' ->> 'name'), 200) as name
    from kette where auslesung is not null`);
  return ohneSteuerzeichen(zeile?.name ?? "").trim() || null;
}
