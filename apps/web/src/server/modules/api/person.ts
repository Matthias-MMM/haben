import { z } from "zod";
import type { ApiRequest } from "./http.ts";

/*
 * Zusatz von JuristaLabs, nicht Teil des Originals: Haben kennt nur das Token. Aufrufe, hinter denen die Entscheidung eines
 * Menschen steht, verlangen ihn deshalb und schreiben ihn neben das Token als Akteur ins Audit-Log.
 */

export const person = z
  .string({ error: "Die Person fehlt." })
  .trim()
  .min(1, "Die Person fehlt.")
  .max(200)
  .regex(/^\P{Cc}+$/u, "Die Person enthält Steuerzeichen.")
  .describe("Wer im aufrufenden Programm entschieden hat, z. B. „Erika Muster (user_7)“; steht danach mit dem Token im Audit-Log");

/** Akteur im Audit-Log: das Token wie bei jedem Aufruf, dahinter die Person */
export const akteur = (request: ApiRequest, wer: string) => `${request.actor}, für ${wer}`;
