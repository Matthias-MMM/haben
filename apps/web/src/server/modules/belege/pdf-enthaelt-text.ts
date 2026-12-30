import { pdfPageTexts } from "./pdf-seitentext.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Steht eine Angabe im Text einer PDF? Der Aufruf, der die Abgabe einer
 * Voranmeldung vermerkt, erkennt daran das Übermittlungsprotokoll.
 */

const dicht = (text: string) => text.replace(/\s+/g, "").toLowerCase();

/** Ob der Text der PDF diese Zeichen enthält, gleich wo er umbricht; false auch, wenn sie keinen lesbaren hat */
export async function pdfEnthaeltText(pdf: Uint8Array, gesucht: string): Promise<boolean> {
  const gelesen = await pdfPageTexts(pdf);
  return gelesen !== null && dicht(gelesen.pages.join("")).includes(dicht(gesucht));
}
