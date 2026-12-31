# Geänderte Fassung von Haben

Dies ist nicht das Original. JuristaLabs hat Haben am 30.12.2026 geändert und hält diese Fassung auf einem eigenen Branch.

- **Original:** https://github.com/Speicherstadt/haben, Release 0.20.0
- **Lizenz:** AGPL-3.0-only wie das Original, siehe `LICENSE` und `NOTICE`
- **Alle Änderungen:** `git diff v0.20.0`

## Was dazugekommen ist

- `GET /belege/{id}/stornovorschau` und `POST /belege/{id}/stornieren` mit dem neuen Recht `belege:stornieren`
- `POST /belege/{id}/neu-erfassen` mit demselben Recht, für einen stornierten Beleg
- `POST /bankumsaetze/{id}/zuordnen` und `POST /zuordnungen/{id}/aufheben` mit dem neuen Recht `bank:zuordnen`
- die Kennung jeder Zuordnung in `GET /bankumsaetze`
- der Rechnungsempfänger als `recipientName` in `GET /belege/{id}`
- im Menü der Link „Geänderte Fassung (AGPL)“ auf diesen Branch

Gebucht wird dabei mit den Funktionen und Prüfungen des Originals.

Fragen und Fehler zu diesen Zusätzen gehören zu JuristaLabs, nicht in das Projekt Haben.



## Ergänzung vom 30.12.2026 (Image 0.20.0-jurista.2)

- `POST /kontoauszuege` liest einen Kontoauszug als Datei ein, mit dem neuen Recht `bank:auszug`. Zugeordnet und gebucht wird nichts.
- `GET /kontoauszuege` nennt je Konto den ersten und letzten Tag und die Tage ohne Auszug, mit dem Recht `bank:lesen`.
- `POST /bankumsaetze/{id}/zuordnen` und `POST /zuordnungen/{id}/aufheben` verlangen `person`. Sie steht danach neben dem Token als Akteur im Audit-Log.
- Neue Dateien: `apps/web/src/server/modules/api/kontoauszuege.ts` und `kontoauszuege.test.ts`.

## Ergänzung vom 30.12.2026 (Image 0.20.0-jurista.3)

- `POST /bankumsaetze/{id}/ohne-beleg` bucht den ganzen offenen Betrag ohne Beleg, mit dem Recht `bank:zuordnen`: Bankgebühren, Umbuchung, privat, Umsatzsteuer und Sondervorauszahlung.



## Voranmeldungen (Image 0.20.0-jurista.3, 30.12.2026)

- `GET /voranmeldungen` nennt abgelaufene Zeiträume ohne Abgabe mit ihren Werten für Mein ELSTER.
- `POST /voranmeldungen/abgabe` vermerkt die Abgabe in Mein ELSTER, das Übermittlungsprotokoll ist die Datei eines Belegs. Das Transferticket muss in ihrem Text stehen. Gesendet wird nichts.
- Beide verlangen das neue Recht `umsatzsteuer:vermerken`.
- Neue Dateien: `voranmeldungen.ts`, `voranmeldungen.test.ts` und `person.ts` unter `apps/web/src/server/modules/api/`, dazu `apps/web/src/server/modules/belege/pdf-enthaelt-text.ts`.

## Fristen, Steuerzahlungen und Jahresabschluss (Image 0.20.0-jurista.4, 30.12.2026)

- `GET /voranmeldungen` nennt je Zeitraum den letzten Tag als `dueDate`.
- `GET /voranmeldungen/dauerfrist` und `POST /voranmeldungen/dauerfrist` lesen und setzen die Dauerfristverlängerung eines Jahres samt Sondervorauszahlung, mit dem Recht `umsatzsteuer:vermerken`. Gesendet wird nichts.
- `POST /bankumsaetze/{id}/steuerzahlung` bucht den ganzen offenen Betrag als eine oder mehrere Steuern mit ihrem Jahr, mit dem Recht `bank:zuordnen`.
- `GET /bankumsaetze` nennt zu einer solchen Zuordnung `tax`, `taxYear` und `taxItem`.
- `GET /wirtschaftsjahre` nennt abgelaufene Jahre mit Bilanz, die nicht abgeschlossen sind, und ihren nächsten Schritt.
- `POST /wirtschaftsjahre/afa`, `/steuerangaben`, `/steuerrueckstellung`, `/steuerrueckstellung/stornieren`, `/ruecklage` und `/abschliessen` führen je einen Schritt aus.
- `POST /wirtschaftsjahre/steuerforderung` bucht zu hohe Vorauszahlungen zum Bilanzstichtag als Forderung. Das Original bucht sie nicht.
- Eine Steuererstattung für ein früheres Jahr verbraucht in GmbH und UG zuerst diese Forderung, auch im Bankabgleich der Oberfläche. Geändert sind dafür `steuerzahlung.ts` und `allocation.ts` unter `apps/web/src/server/modules/bank/`.
- Eine aufgehobene und neu zugeordnete Steuerzahlung verbraucht die Rückstellung wieder. Das Original übersieht dabei die Gegenbuchung, weil sie das heutige Datum trägt.
- Nach dem Aufheben nehmen die drei Aufrufe zum Buchen eines Umsatzes ihn auch dann wieder an, wenn mehrere Zuordnungen aufgehoben sind. Im Bankabgleich wählt ein Mensch, welche gemeint ist, die Aufrufe verteilen den Betrag selbst. Eine Buchung kann dadurch in mehreren Stücken in `allocations` stehen. Neue Datei: `apps/web/src/server/modules/bank/allocation-api.ts`.
- Ein Jahr lässt sich nicht abschließen, solange eine Zahlung oder Erstattung für seine Steuern zugeordnet ist, Rückstellung oder Forderung aber fehlen.
- Alle Aufrufe unter `/wirtschaftsjahre` verlangen das neue Recht `jahr:abschliessen`.
- Strenger als das Original: Abgeschlossen wird erst, wenn die Steuern und bei einer UG die gesetzliche Rücklage gebucht sind.
- Neue Dateien unter `apps/web/src/server/modules/api/`: `dauerfrist.ts`, `wirtschaftsjahre.ts`, ihre Tests und `bank-steuerzahlung.test.ts`.

## Eigene Rechnungen (Image 0.20.0-jurista.5, 31.12.2026)

- `GET /rechnungen/extern` nennt Ausgangsrechnungen, die auf das Übernehmen warten, mit den Werten, die das Formular vorschlägt. Die Antwort trägt die ältesten 20 und zählt alle.
- Für eine PDF ohne lesbare E-Rechnung nennt diese Liste bei einem Kleinunternehmer § 19 UStG als Steuerbehandlung.
- `POST /rechnungen/extern/{id}/uebernehmen` bucht eine davon mit den Angaben, die ein Mensch geprüft hat. Für Kleinunternehmer fragt der Aufruf wie das Formular nach, wenn die Umsatzgrenze überschritten ist.
- `POST /rechnungen/extern/{id}/minderung-uebernehmen` bucht Storno oder Korrektur zu einer übernommenen Rechnung, nur aus einer E-Rechnung.
- `POST /rechnungen/extern/{id}/verwerfen` nimmt eine Datei aus den wartenden.
- Alle vier verlangen das neue Recht `rechnungen:uebernehmen`, die drei letzten auch `person`.
- Eingeliefert wird weiter mit `POST /rechnungen/extern` des Originals.
- `GET /zuordnungen/rechnungen` nennt festgeschriebene eigene Rechnungen mit offenem Betrag, nur mit Nummer, Kunde, Tag und Betrag, höchstens 500. `GET /zuordnungen/rechnungen/{id}` nennt eine davon, auch wenn sie bezahlt ist.
- Beide verlangen das Recht `bank:zuordnen`. Es liest damit mehr als bis Image 4, eine ganze Rechnung aber weiter nicht.
- Neue Dateien unter `apps/web/src/server/modules/api/`: `rechnungen-uebernehmen.ts`, `rechnungen-uebernehmen-buchen.ts`, ihre Tests, `rechnungen-umsatzgrenze.test.ts` und `bank-rechnungen.test.ts`.

## Gekürzte Rechnungen (Image 0.20.0-jurista.6, 31.12.2026)

- `GET /zuordnungen/rechnungen` zieht offene Korrekturen vom offenen Betrag ab und nennt sie als `reducedBy`. Bis Image 5 stand dort der volle Betrag.
- `GET /zuordnungen/rechnungen/{id}` nennt auch eine Korrektur, zu erkennen an `correction`.
- `POST /bankumsaetze/{id}/zuordnen` verrechnet offene Korrekturen mit, wenn der Betrag genau dem gekürzten entspricht. Rechnung und Korrekturen stehen dann als mehrere Einträge in `allocations` und lassen sich nur zusammen aufheben.
- Die Rechnungsliste und der Bankabgleich der Oberfläche bleiben wie im Original.

## Rest nach dem Steuerbescheid (Image 0.20.0-jurista.6, 31.12.2026)

- `GET /wirtschaftsjahre` nennt unter `taxRests`, was von Steuerrückstellung oder Steuerforderung abgeschlossener Jahre noch offen ist.
- `POST /wirtschaftsjahre/steuerrest` löst einen solchen Rest auf, mit dem Recht `jahr:abschliessen`. Der Aufruf bucht erst, wenn genau die festgesetzte Steuer gezahlt ist.
- Gebucht wird auf die Konten, die das Original für Nachzahlungen und Erstattungen früherer Jahre nutzt.
- Was aufgelöst ist, zählt in `steuerzahlung.ts` nicht mehr als offen, auch im Bankabgleich der Oberfläche.
- Neue Dateien unter `apps/web/src/server/modules/api/`: `steuerrest.ts` und `steuerrest.test.ts`.

## Voranmeldung und Säumniszuschlag in einer Zahlung (Image 0.20.0-jurista.7, 31.12.2026)

- `POST /bankumsaetze/{id}/steuerzahlung` nimmt unter `advance` den Teil einer Zahlung, der eine Voranmeldung oder eine Sondervorauszahlung begleicht. Ihr Säumniszuschlag steht daneben in `parts`.
- Beide Teile stehen einzeln in `allocations` und lassen sich nur zusammen aufheben.
- Ohne `advance` arbeitet der Aufruf wie bis Image 6.

## Steuern aus einer Eröffnung (Image 0.20.0-jurista.7, 31.12.2026)

- Eine Zahlung oder Erstattung für ein Steuerjahr vor dem Beginn der Bücher verbraucht in GmbH und UG zuerst die Rückstellung oder Forderung aus der Eröffnungsbuchung, auch im Bankabgleich der Oberfläche. Das Original bucht sie als Aufwand oder Ertrag.
- Eine Eröffnung nennt kein Steuerjahr. Ihr Bestand gilt deshalb für alle früheren Jahre zusammen.
- `GET /wirtschaftsjahre` nennt diesen Bestand in `taxRests` unter dem letzten Jahr vor den Büchern, zu erkennen an `takenOver`.
- `POST /wirtschaftsjahre/steuerrest` löst seinen Rest auf. `paidBefore` nennt, was vor Beginn der Bücher schon gezahlt war, bei anderen Jahren lehnt der Aufruf diese Angabe ab.
- Geändert ist dafür `apps/web/src/server/modules/bank/steuerzahlung.ts`.

## Ganz gekürzte Rechnungen (Image 0.20.0-jurista.7, 31.12.2026)

- `POST /zuordnungen/rechnungen/{id}/verrechnen` gleicht eine Rechnung ohne Zahlung mit ihren Korrekturen aus, wenn sie den ganzen offenen Betrag decken.
- `GET /zuordnungen/verrechnungen` nennt alle Verrechnungen, die gelten. `POST /zuordnungen/verrechnungen/{id}/aufheben` hebt eine auf.
- Alle drei verlangen das Recht `bank:zuordnen`. Gebucht wird mit den Funktionen des Originals.
- Für eine einzige Korrektur über die ganze unbezahlte Rechnung verlangt das Original ein Storno. Das gilt auch hier.
- Bei mehreren Korrekturen bucht der Aufruf jede für sich.
- Neue Datei: `apps/web/src/server/modules/api/rechnungen-verrechnen.ts`.
