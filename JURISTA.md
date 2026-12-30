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
