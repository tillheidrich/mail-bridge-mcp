# Mail Bridge

[English](README.md) · **Deutsch**

Mail Bridge verbindet deine E-Mail-Postfächer und deinen Kalender mit Claude, ChatGPT und anderen KI-Agenten. Du hostest sie selbst. Die Agenten lesen, sortieren, schreiben Entwürfe und dürfen auf Wunsch auch senden. Du arbeitest parallel ganz normal in deinem Mailprogramm weiter.

Technisch ist es ein Remote-[MCP](https://modelcontextprotocol.io/)-Server mit eigenem OAuth-2.1-Autorisierungsserver und einem Dashboard. Das Dashboard gibt es auf Deutsch und Englisch.

## Warum eine selbst gehostete Brücke?

Wer eine KI im Postfach arbeiten lässt, macht das meist auf eine von zwei Arten: Ein gehosteter Dienst bekommt vollen Zugriff, oder ein kleiner lokaler Mail-MCP-Server läuft mit dem Postfachpasswort in einer Konfigurationsdatei. Mail Bridge ist der Weg dazwischen, für alle, die Hilfe wollen, ohne die Schlüssel abzugeben.

```mermaid
flowchart LR
  A["Claude · ChatGPT · andere Agenten"] -- "OAuth-Token pro Agent,<br/>eigene Rechte" --> B["Mail Bridge<br/>(dein Server)"]
  B -- "IMAP / SMTP / CalDAV<br/>live, nichts gespeichert" --> C["Deine Postfächer<br/>(Strato, IONOS, iCloud, ...)"]
  D["Du, im Dashboard"] -- "freigeben, aktivieren,<br/>zurücknehmen, entziehen" --> B
```

| Frage | So löst es Mail Bridge |
|---|---|
| Wo liegt mein Postfachpasswort? | Verschlüsselt (AES-256-GCM) auf deinem eigenen Server, einmal im Dashboard eingegeben. Agenten sehen es nie. |
| Kann die KI alles lesen? | Nur die Postfächer, die du pro Verbindung auswählst, mit einer Stufe pro Postfach: lesen, sortieren, Entwürfe oder senden. |
| Was, wenn eine Mail versteckte Anweisungen enthält (Prompt Injection)? | Im Modell lässt sich das nicht ausschließen. Deshalb sind die riskanten Schritte außerhalb begrenzt: Senden braucht deine Bestätigung und lässt sich 10 Sekunden zurücknehmen, es gibt ein Tageslimit, nichts wird endgültig gelöscht, außer du schaltest das pro Postfach ein, du kannst pro Postfach Absender ausblenden und Empfänger beschränken, Massenaktionen und Regeln brauchen deine Freigabe, und der Server ruft nie Adressen auf, die ein Agent übergibt (die einzige andere Webanfrage ist eine Ein-Klick-Abmeldung an die Adresse aus dem List-Unsubscribe-Kopf der Mail). |
| Werden meine Mails irgendwo neu gespeichert? | Nein. Mails werden live abgerufen und nach der Antwort verworfen. Gespeichert werden nur kleine Metadaten (Protokoll, Eckdaten von Belegen). |
| Muss ich zu Outlook oder Gmail umziehen? | Nein. Jedes IMAP/SMTP-Postfach funktioniert; IMAP ist bei klassischen Hostern weiterhin der Standard zum Lesen. |
| Warum MCP? | Ein Server arbeitet gleichzeitig mit Claude, ChatGPT und anderen MCP-Clients, auf Desktop, im Web und am Handy, ohne Plugin pro App. |
| Geht auch der Kalender? | Ja, Termine lesen und anlegen über CalDAV (getestet mit iCloud). |
| DSGVO? | Die Brücke hält die Daten auf deinem Server, aber was ein Agent liest, verarbeitet der KI-Anbieter, den du verbindest. Für Mails mit personenbezogenen Daten anderer brauchst du einen Auftragsverarbeitungsvertrag mit diesem Anbieter (Business-Tarife), einen europäischen Anbieter oder ein lokales Modell. Die Brücke funktioniert mit allen. Details und Checkliste: [docs/PRIVACY.de.md](docs/PRIVACY.de.md). |

Wer kleiner anfangen will: Gib der Brücke nur ein zusätzliches Postfach, in das per Weiterleitung kommt, was die KI sehen soll (Rechnungen, Kontaktanfragen). Alles oben gilt trotzdem.

## Was sie kann

- **Mehrere Postfächer pro Verbindung.** Ein Agent sieht genau die Postfächer, die du beim Verbinden freigibst.
- **Lesen, suchen, sortieren.** Mails und Anhänge lesen (PDF als Text), verschieben, markieren, in den Papierkorb legen. Suche nach Text, Betreff, Inhalt, Absender, Datum, ungelesen, markiert, beantwortet oder mit Anhang; lange Mails werden abschnittsweise gelesen. Zu jeder gelesenen Mail kommen die Absenderprüfung des Anbieters (SPF, DKIM, DMARC), ihre Links und Kalendereinladungen. Endgültig gelöscht wird standardmäßig nichts.
- **Schutz pro Postfach (Dashboard).** Absender vor Agenten verbergen (Bank, Arzt: diese Mails gibt es für sie nicht) und Senden nur an eingetragene Empfänger erlauben. Standardmäßig aus und nur im Dashboard schaltbar: endgültiges Löschen (mit Vorschau und Bestätigung, markierte Mails und Rechnungen bleiben geschützt), Download-Links für Anhänge (60 Minuten im Arbeitsspeicher, nie auf der Festplatte) und rohe IMAP-Befehle für Experten (braucht zusätzlich `ALLOW_RAW_IMAP=true`).
- **Signaturen pro Postfach.** Mehrere mit Namen, etwa dienstlich und privat, eine ist Standard. Im Dashboard schreiben, aus gesendeten Mails vorschlagen lassen oder einen Agenten bitten, sie zu hinterlegen.
- **Entwürfe.** Antworten mit richtigem Betreff und Threading, Anhänge (hochgeladen oder aus einer anderen Mail), HTML-Mails und eine Signatur pro Postfach. Entwürfe sind normale Entwürfe und in jedem Mailprogramm sichtbar.
- **Alias-Adressen.** Antworten gehen von der Adresse, an die die Mail kam, wenn diese Adresse beim Postfach als Alias eingetragen ist.
- **Senden mit Grenze.** `send_draft` verschickt nur Nachrichten, die im Entwurfsordner liegen und als Entwurf markiert sind. Das Tageslimit stellst du im Dashboard ein (0 heißt unbegrenzt). Senden ist serverweit aus, bis du `ALLOW_SEND=true` setzt.
- **Bestätigen, zurücknehmen, planen.** Standardmäßig liefert `send_draft` zuerst eine Vorschau und einen Einmal-Code. Raus geht die Mail erst, wenn der Agent nach deinem Ja mit diesem Code erneut aufruft. Danach wartet sie 10 Sekunden im Postausgang und lässt sich zurücknehmen (`cancel_send` oder im Dashboard). Mit `sendAt` planst du eine Mail bis 30 Tage im Voraus. Beides lässt sich im Dashboard ändern oder abschalten.
- **Tausende Mails mit einer Freigabe aufräumen.** `preview_bulk_action` zeigt genau, welche Mails eine Regel als gelesen markieren oder verschieben würde (markierte Mails und alles, was nach Rechnung oder Vertrag aussieht, sind geschützt). Nach einem OK führt `apply_bulk_action` das als Job im Hintergrund in Paketen aus. Jobs lassen sich anhalten, abbrechen und zurücknehmen und laufen nach einem Neustart weiter. Gelöscht wird nie etwas. `preview_mark_all_read` bringt den Ungelesen-Zähler eines ganzen Postfachs mit einer Freigabe auf null (nur der Lesestatus, rücknehmbar); `preview_multi_bulk_action` bereitet viele Sortierpläne vor, die mit `apply_plan_group` gemeinsam freigegeben werden.
- **Dauerhafte Regeln, von dir freigegeben.** Agenten schlagen Regeln für neue Mails vor (z. B. „Jetpack-Statusmails: gelesen, ins Archiv“), testen sie an den letzten Wochen und lassen sie zur Probe mitlaufen. Wirksam wird eine Regel erst, wenn du die angezeigte Version im Dashboard aktivierst; jede spätere Änderung braucht eine neue Freigabe. Aktive Regeln laufen alle paar Minuten auf dem Server, auch ohne offenen Chat.
- **Belege.** `scan_receipts` findet Rechnungen, Gutschriften, Zahlungsaufforderungen und Bestellbestätigungen (regelbasiert, ohne KI-Dienst, PDF-Beträge im Arbeitsspeicher gelesen). Der Server behält nur Eckdaten zur Prüfung: Anbieter, Nummern, Betrag, Datum und wo die Mail liegt. Geprüfte Belege legt ein Job mit einer Freigabe nach `Belege/<Jahr>`; das Dashboard exportiert je Jahr eine CSV und ein ZIP der PDFs, beides beim Herunterladen aus dem Postfach gebaut. Keine Mahnungen, keine Fälligkeiten.
- **Rechte pro Postfach.** Je Postfach legst du fest, was Agenten dürfen: nur lesen, lesen und sortieren, bis Entwurf oder alles inklusive Senden. Es gilt das Strengere von Postfach und Verbindung.
- **Verläufe und Weiterleiten.** `get_thread` liest ein ganzes Gespräch aus Posteingang und Gesendet, älteste Mail zuerst, ohne die zitierten Wiederholungen. `create_draft` leitet eine Mail mit ihren Anhängen weiter. Logos, die in Signaturen eingebettet sind (so speichert Apple Mail sie), gehen als Inline-Bild raus, damit Gmail und Outlook sie zeigen.
- **Newsletter abbestellen.** Über den `List-Unsubscribe`-Kopf der Mail: Ein-Klick nach RFC 8058 oder eine Abmeldemail als Entwurf.
- **Kalender.** Termine lesen und anlegen über CalDAV (getestet mit iCloud). Löschen geht nicht.
- **Übersicht für den Morgen.** `triage_overview` zeigt ungelesene und unbeantwortete Mails über alle Postfächer.
- **Dashboard.** Postfächer mit Verbindungstest vor dem Speichern, Vorlagen für gängige Anbieter, verbundene Agenten mit ihren Rechten, Trennen per Klick, Eingangsbuch aller Aktionen (ohne Mailinhalte).

Warum es so gebaut ist, steht in [docs/PERSONAS.md](docs/PERSONAS.md).

## Was auf dem Server liegt

Die Zugangsdaten der Postfächer (AES-256-GCM verschlüsselt), OAuth-Clients, gehashte Token, Einstellungen und das Protokoll der letzten 90 Tage. **Keine Mails.** Inhalte werden bei jedem Aufruf live vom Mailanbieter geholt und nach der Antwort verworfen.

## Schnellstart mit Docker Compose

```bash
git clone https://github.com/tillheidrich/mail-bridge-mcp.git
cd mail-bridge-mcp
cp .env.example .env
# In .env eintragen: BASE_URL, ENCRYPTION_KEY, SESSION_SECRET, ADMIN_PASSWORD
openssl rand -hex 32   # einmal für ENCRYPTION_KEY, einmal für SESSION_SECRET
docker compose up -d
```

Die Brücke lauscht auf `127.0.0.1:3000`. Davor gehört ein Reverse Proxy mit HTTPS (Caddy, Traefik, nginx, Coolify). Claude und ChatGPT verbinden sich nur über HTTPS.

**Wichtig:** Bewahre `ENCRYPTION_KEY` sicher auf, zum Beispiel in einem Passwortmanager. Geht der Schlüssel verloren, musst du alle Postfach-Passwörter neu eintragen.

Danach meldest du dich unter `BASE_URL` als `admin` mit `ADMIN_PASSWORD` an, legst ein eigenes Passwort fest und entfernst `ADMIN_PASSWORD` wieder aus der `.env`. Mit `DEFAULT_LANG=de` startet das Dashboard auf Deutsch, wenn der Browser keine Sprache meldet. Oben rechts lässt sich jederzeit umschalten.

Alle Variablen stehen in der [englischen README](README.md#configuration) und in `.env.example`.

## Mit Claude und ChatGPT verbinden

Die MCP-Adresse steht oben im Dashboard: `BASE_URL/mcp`.

- **Claude:** Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen → Adresse eintragen.
- **ChatGPT:** chatgpt.com/plugins → „Create MCP App“ → Adresse eintragen. Je nach Tarif muss dafür der Entwicklermodus an sein.

Beim ersten Verbinden öffnet sich die Brücke im Browser. Dort wählst du die Postfächer und die Rechte für genau diese Verbindung:

| Recht | Erlaubt |
|---|---|
| `mail:folders` | Ordner auflisten |
| `mail:read` | Mails, Anhänge, Übersicht und Signatur lesen |
| `mail:search` | Suchen |
| `mail:modify` | Verschieben, markieren, in den Papierkorb legen, Ein-Klick-Abmeldung |
| `mail:draft` | Entwürfe anlegen, Signatur speichern |
| `mail:send` | Vorhandene Entwürfe senden (nur mit `ALLOW_SEND=true`) |
| `cal:read` | Kalender lesen |
| `cal:write` | Termine anlegen |

Ein Agent bekommt nur die Werkzeuge angezeigt, für die er ein Recht hat. Die Postfächer einer Verbindung änderst du später im Dashboard, oder du wählst „Alle Postfächer, auch künftige“. Dann musst du für neue Postfächer nicht neu verbinden. Vorschlag für Arbeitsregeln: [skills/mail-assistent.de.md](skills/mail-assistent.de.md).

Werkzeuge: `list_accounts`, `mailbox_inventory`, `list_folders`, `create_folder`, `list_messages`, `read_message`, `get_thread`, `read_attachment`, `search_messages`, `triage_overview`, `move_message`, `flag_message`, `unsubscribe`, `preview_bulk_action`, `apply_bulk_action`, `preview_mark_all_read`, `preview_multi_bulk_action`, `apply_plan_group`, `list_jobs`, `get_job`, `control_job`, `undo_job`, `list_rules`, `create_rule`, `update_rule`, `preview_rule`, `set_rule_state`, `list_rule_runs`, `scan_receipts`, `list_receipts`, `get_receipt`, `set_receipt_review`, `preview_receipt_filing`, `apply_receipt_filing`, `create_draft`, `send_draft`, `cancel_send`, `list_outbox`, `delete_messages`*, `create_attachment_link`*, `imap_command`*, `get_signature`, `set_signature`, `list_calendars`, `list_events`, `create_event`.

\* nur sichtbar, wenn für mindestens ein Postfach der Verbindung eingeschaltet.

## Anbieter

Vorlagen gibt es für IONOS, Strato, All-Inkl, Hetzner, mailbox.org, Posteo, GMX, WEB.DE, Telekom, Gmail (App-Passwort) und iCloud. Jeder andere Anbieter mit IMAP und SMTP funktioniert mit eigenen Servereinstellungen. Für den Versand ist Port 587 (STARTTLS) voreingestellt, weil viele Cloud-Hoster (auch Hetzner) ausgehend Port 465 sperren. Microsoft 365 und Outlook.com erlauben keine Anmeldung per Passwort mehr und werden derzeit nicht unterstützt.

## Datenschutz

Die Brücke hält deine Mails auf deiner Seite; den Rest entscheidet der KI-Anbieter, den du verbindest. Privat-Tarif, Business-Tarif mit Auftragsverarbeitungsvertrag, europäischer Anbieter (Mistral Le Chat) oder ein lokales Modell über Open WebUI: was das jeweils bedeutet und eine Checkliste für die geschäftliche Nutzung stehen in [docs/PRIVACY.de.md](docs/PRIVACY.de.md).

## Sicherheit

Das Sicherheitsmodell, die Grenzen und wie du Lücken meldest, stehen in [SECURITY.md](SECURITY.md) (Englisch).

## Herkunft und Lizenz

Mail Bridge baut auf [imap-mcp-server](https://github.com/mkrasselt1/imap-mcp-server) von Michael Krasselt auf. MIT-Lizenz, siehe [LICENSE](LICENSE). Entwickelt von [Heidrich Digital](https://heidrich-digital.de).

Mehrere Schutzfunktionen in 2.9.0 sind Ideen aus [mcp-email-server](https://github.com/Wh1isper/mcp-email-server) von Wh1isper (BSD-3-Clause), einem lokalen Mail-MCP-Server: die Empfänger-Freigabeliste, unsichtbare Absender, gezieltes endgültiges Löschen mit `UID EXPUNGE`, rohe Protokollbefehle hinter einem Schalter, Anhang-Downloads, abschnittsweises Lesen sowie Absenderprüfung, Links und Einladungen in `read_message`. Wir haben beide Projekte am 4. Dezember 2026 verglichen und die Ideen für einen Remote-Server mit mehreren Clients neu umgesetzt; Code wurde nicht übernommen. Danke dafür.
