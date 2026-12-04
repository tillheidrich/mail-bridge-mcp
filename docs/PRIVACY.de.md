# Datenschutz und DSGVO

[English](PRIVACY.md) · **Deutsch**

Diese Seite erklärt, wohin deine Mails gehen, wenn ein KI-Agent über Mail Bridge mit ihnen arbeitet, und was du wählen kannst. Sie ist keine Rechtsberatung. Wenn du für ein Unternehmen personenbezogene Daten anderer verarbeitest, prüfe den Aufbau mit deiner Datenschutzbeauftragten oder einem Anwalt.

## Zwei getrennte Fragen

1. **Was macht die Brücke mit deinen Mails?** Das liegt bei dir als Betreiber, und die Brücke ist darauf gebaut, das klein zu halten.
2. **Was macht der KI-Anbieter mit dem, was der Agent liest?** Das hängt vom Anbieter und Tarif ab, den du verbindest. Daran kann die Brücke nichts ändern.

Die meisten Diskussionen werfen beides zusammen. Wer es trennt, entscheidet deutlich leichter.

## 1. Was die Brücke tut

- **Läuft auf deinem eigenen Server.** Wähle einen Anbieter und eine Region, der du vertraust, zum Beispiel einen Server in Deutschland.
- **Speichert keine Mails.** Mails werden für jede Anfrage live bei deinem Anbieter abgerufen und nach der Antwort verworfen. Kein Mailtext, keine Anhänge, keine Sicherungen auf der Brücke.
- **Speichert auch sonst wenig.** Postfachpasswörter (AES-256-GCM verschlüsselt), OAuth-Clients, gehashte Tokens, Einstellungen, ein Protokoll ohne Inhalte (90 Tage) und bei Belegen nur Eckdaten: Anbieter, Nummer, Betrag, Datum und wo die Mail liegt. Keine IBAN, keine Adresse, keine Fälligkeit.
- **Begrenzt, was Agenten sehen.** Pro Verbindung wählst du die Postfächer, pro Postfach die Stufe: lesen, sortieren, Entwürfe oder senden. Du kannst mit einem eigenen Postfach anfangen, in das nur weitergeleitet wird, was die KI sehen soll.
- **Ruft nie Links auf, die ein Agent übergibt,** und spricht nur mit deinen Mail- und Kalenderservern (dazu eine Ein-Klick-Abmeldung an die Adresse, die ein Newsletter selbst nennt).

## 2. Was der KI-Anbieter tut

Was ein Agent liest (Betreff, Text, Inhalt von Anhängen), geht an das Modell des Clients, den du nutzt. Dort verlassen personenbezogene Daten anderer deinen Server. Du hast vier Stufen zur Wahl:

| Stufe | Beispiel | Wofür es passt |
|---|---|---|
| Privat-Tarif ohne Auftragsverarbeitungsvertrag | Claude Free oder Pro, ChatGPT Free oder Plus | Deine eigenen privaten Mails. Nicht für geschäftliche Mails mit Daten anderer, weil es keinen Auftragsverarbeitungsvertrag (Art. 28 DSGVO) gibt. |
| Business-Tarif eines US-Anbieters mit Auftragsverarbeitungsvertrag | Claude Team oder Enterprise, Claude API; ChatGPT Business oder Enterprise, OpenAI API | Geschäftliche Nutzung ist mit AVV möglich. Übermittlungen in die USA stützen sich auf das EU-US Data Privacy Framework und Standardvertragsklauseln; eine rechtliche Restunsicherheit bleibt. OpenAI bietet Speicherung und, für berechtigte Enterprise- und API-Kunden, Verarbeitung in Europa. Bei Claude läuft eine garantierte Verarbeitung in der EU derzeit über Cloud-Partner (AWS Bedrock, Google Cloud) in EU-Regionen. |
| Europäischer Anbieter | Mistral Le Chat (eigene MCP-Connectoren) | Keine Übermittlung an ein US-Unternehmen. Für geschäftliche Nutzung Tarif und AVV von Mistral prüfen. |
| Lokales Modell | Open WebUI mit lokalem Modell (z. B. über Ollama), mit der Brücke verbunden über Streamable HTTP und OAuth 2.1 | Nichts verlässt deine eigene Infrastruktur. Kleinere Modelle sind langsamer und machen mehr Fehler; Prompt Injection bleibt ein Risiko. |

Mail Bridge funktioniert auf jeder Stufe gleich: Sie ist ein normaler Remote-MCP-Server mit OAuth 2.1 und dynamischer Client-Registrierung. Getestet sind Claude und ChatGPT. Mistral Le Chat und Open WebUI unterstützen solche Server, wurden mit Mail Bridge aber noch nicht getestet. Erfahrungsberichte sind willkommen.

Du kannst die Stufen auch mischen: ein lokales oder europäisches Modell für das Geschäftspostfach, einen US-Assistenten für das private. Die Rechte gelten pro Verbindung, also sieht jeder Agent nur, was du ihm gibst.

## Checkliste für die geschäftliche Nutzung

- Ein Auftragsverarbeitungsvertrag mit dem KI-Anbieter oder ein lokales Modell.
- Ein Eintrag im Verzeichnis von Verarbeitungstätigkeiten (Art. 30 DSGVO) und ein Satz in der Datenschutzerklärung, dass eingehende Mails KI-gestützt bearbeitet werden können.
- Ausschließen, was nicht hineingehört: Gesundheitsdaten, Bewerbungen, Personalthemen, Bank- und Kontomails. Im Dashboard unter „Schutz“ lassen sich solche Absender pro Postfach vor Agenten verbergen; noch einfacher ist ein eigenes Postfach, das nur ausgewählte Weiterleitungen bekommt.
- Senden auf bekannte Empfänger beschränken („Erlaubte Empfänger“ pro Postfach), damit eine präparierte Mail einen Agenten nicht dazu bringt, Daten an Fremde zu schicken.
- Berufsgeheimnisträger (Anwälte, Steuerberater, Ärzte; § 203 StGB) brauchen besondere Sorgfalt; für Mandanten- und Patientenmails scheiden Cloud-Modelle meist aus.
- Senden hinter der Bestätigung und dem Tageslimit lassen (Standard).
- Postfächer beim Mailanbieter oder auf eigenem Speicher sichern, nicht auf dem Server der Brücke.
