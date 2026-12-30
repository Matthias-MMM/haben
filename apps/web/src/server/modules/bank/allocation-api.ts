// Zusatz von JuristaLabs, nicht Teil des Originals: Zuordnungen über die REST-API, auch nach dem Aufheben
import { withActor } from "../../db/actor.ts";
import { reassignmentSources } from "./allocation-reassignment.ts";
import { allocateIn, allocateSplitIn, type SplitInput } from "./allocation.ts";

type Teil = SplitInput["parts"][number];

/**
 * Verteilt die Teile auf die aufgehobenen Zuordnungen des Umsatzes. Haben bucht eine Wiederzuordnung am Tag ihrer
 * Aufhebung und will bei mehreren wissen, welche gemeint ist. Im Bankabgleich wählt das ein Mensch, ein Programm sieht
 * nur den Umsatz.
 *
 * Ein gleich großer Betrag nimmt genau seine alte Zuordnung. Sonst geht es der Reihe nach, die zuerst aufgehobene zuerst,
 * und ein Teil kann in mehrere Stücke zerfallen. Was nie zugeordnet war, bleibt ohne Bezug (reassignsId null).
 */
function aufAufgehobene(teile: readonly Teil[], aufgehoben: readonly { id: string; remaining: number }[]): Teil[] {
  const quellen = aufgehoben.map(({ id, remaining }) => ({ id, remaining }));
  const stuecke: Teil[] = [];
  for (const teil of teile) {
    let offen = teil.amount;
    const passend = quellen.filter(({ remaining }) => Math.sign(remaining) === Math.sign(offen));
    const genau = passend.find(({ remaining }) => remaining === offen);
    for (const quelle of genau ? [genau] : passend) {
      if (offen === 0) break;
      const amount = Math.abs(quelle.remaining) < Math.abs(offen) ? quelle.remaining : offen;
      stuecke.push({ ...teil, amount, reassignsId: quelle.id });
      quelle.remaining -= amount;
      offen -= amount;
    }
    // Ein Teil ohne Betrag bleibt stehen, damit Haben ihn ablehnt
    if (offen !== 0 || teil.amount === 0) stuecke.push({ ...teil, amount: offen, reassignsId: null });
  }
  return stuecke;
}

/**
 * Bucht einen Umsatz oder einen Teil davon, wie allocate und allocateSplit. Mehrere Stücke werden eine Aufteilung: Sie
 * müssen zusammen den offenen Betrag ergeben und lassen sich nur zusammen aufheben.
 *
 * Gelesen wird hier ohne Sperre. allocateIn und allocateSplitIn prüfen offenen Betrag und Rest jeder aufgehobenen
 * Zuordnung unter ihrer Sperre noch einmal und buchen sonst nichts.
 */
export async function allocateForApi(actor: string, auftrag: { transactionId: string; offen: number; parts: Teil[] }): Promise<void> {
  const { transactionId, offen, parts } = auftrag;
  await withActor(actor, async (tx) => {
    const stuecke = aufAufgehobene(parts, await reassignmentSources(tx, transactionId));
    const [erstes, ...weitere] = stuecke;
    if (erstes && weitere.length === 0) await allocateIn(tx, { ...erstes, transactionId, offen });
    else await allocateSplitIn(tx, { transactionId, parts: stuecke });
  });
}
