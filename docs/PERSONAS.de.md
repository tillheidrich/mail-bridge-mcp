# Personas

[English](PERSONAS.md) · **Deutsch**

Drei erfundene Personen. Jede Entscheidung am Projekt sollte mindestens einer von ihnen helfen und keiner schaden. Namen und Firmen sind ausgedacht.

## Sandra Kühl, Tischlerei Kühl (Handwerk, 9 Leute)

- 46, Inhaberin. Ein Postfach bei IONOS (`info@`) mit drei Aliassen (`angebote@`, `rechnung@`, `jobs@`). Outlook am Büro-PC, Mail-App auf dem Handy.
- Nutzt ChatGPT Plus, seit ihr Sohn es eingerichtet hat. Kann ein Passwort ändern, kein Docker.
- **Will:** Morgens wissen, was dringend ist. Angebotsanfragen als Entwurf vorbereitet, mit ihrer Signatur und von der Adresse, an die die Anfrage ging.
- **Angst:** Die KI schreibt einem Kunden etwas Falsches und es geht raus. Datenschutz bei Kundendaten.
- **Folgt daraus:** Senden ist standardmäßig aus. Entwürfe landen im normalen Entwurfsordner, damit sie sie in Outlook prüft. Antworten gehen vom Alias, an den die Mail kam. IONOS steht als Vorlage im Formular. Eingerichtet wird das von einem IT-Dienstleister, nicht von ihr.

## Jonas Brandt, Solo-Webentwickler

- 34, selbstständig. Fünf Domains bei drei Anbietern, je ein Postfach. Kalender in iCloud.
- Betreibt einen kleinen VPS mit Docker. Nutzt Claude und manchmal ChatGPT.
- **Will:** Dass die KI Mails sortiert, Newsletter abbestellt, Termine einträgt und Routineantworten selbst schickt, auch bei der Akquise.
- **Angst:** Dass ein falsch verstandener Auftrag hundert Mails verschickt. Dass sein VPS gigabyteweise Mails speichert.
- **Folgt daraus:** Mehrere Postfächer pro Verbindung. Ein Sendelimit, das er im Dashboard ändert, ohne neu zu deployen (0 heißt unbegrenzt). Keine Mailinhalte auf dem Server. CalDAV. Ein Werkzeug zum Abbestellen, das nur die Abmeldeadresse aus dem Mailkopf nutzt. Docker Compose zum Selbsthosten.

## Dr. Meike Albers, Steuerkanzlei Albers (4 Leute)

- 53, Steuerberaterin. Postfach bei mailbox.org. Strenge Vorgaben zu Verschwiegenheit und Nachvollziehbarkeit.
- Lässt sich von einem IT-Dienstleister betreuen. Möchte die KI zum Lesen und Zusammenfassen nutzen, nicht zum Senden.
- **Will:** Jederzeit sehen, welcher Agent was getan hat. Einen Agenten sofort trennen können. Nur Lesen und Entwürfe freigeben.
- **Angst:** Daten verlassen unkontrolliert die Kanzlei. Ein Agent löscht etwas endgültig.
- **Folgt daraus:** Rechte je Verbindung wählbar (Lesen, Entwürfe, Senden getrennt). Ein Protokoll im Dashboard ohne Mailinhalte. Endgültiges Löschen gibt es nicht, nur den Papierkorb. Ein Sicherheitsmodell, das ein Dienstleister prüfen kann (SECURITY.md).

## Was alle drei brauchen

| Bedürfnis | Umsetzung |
|---|---|
| Nichts geht ungewollt raus | `send_draft` nur mit dem Recht `mail:send`, Vorschau mit Bestätigung, 10 Sekunden Rücknahmefrist, Rechte pro Postfach, feste Absender, Sendelimit, Senden serverweit nur mit `ALLOW_SEND=true` |
| Weiter normal im eigenen Mailprogramm arbeiten | Alles läuft über IMAP-Ordner. Entwürfe sind normale Entwürfe |
| Einrichtung ohne Fehlversuche | Verbindungstest vor dem Speichern, Vorlagen für deutsche Anbieter |
| Kontrolle | Eingangsbuch, Trennen per Klick, Rechte je Verbindung |
| Funktioniert mit Claude und ChatGPT | OAuth 2.1 mit Dynamic Client Registration, MCP über HTTP |
| Die eigene Sprache | Dashboard auf Deutsch und Englisch |
