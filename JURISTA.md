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
