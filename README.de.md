# Mail Bridge

[English](README.md) · **Deutsch**

Mail Bridge verbindet deine E-Mail-Postfächer und deinen Kalender mit Claude, ChatGPT und anderen KI-Agenten. Du hostest sie selbst. Die Agenten lesen, sortieren, schreiben Entwürfe und dürfen auf Wunsch auch senden. Du arbeitest parallel ganz normal in deinem Mailprogramm weiter.

Technisch ist es ein Remote-[MCP](https://modelcontextprotocol.io/)-Server mit eigenem OAuth-2.1-Autorisierungsserver und einem Dashboard. Das Dashboard gibt es auf Deutsch und Englisch.

## Was sie kann

- **Mehrere Postfächer pro Verbindung.** Ein Agent sieht genau die Postfächer, die du beim Verbinden freigibst.
- **Lesen, suchen, sortieren.** Mails und Anhänge lesen (PDF als Text), verschieben, markieren, in den Papierkorb legen. Endgültig gelöscht wird nichts.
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

Werkzeuge: `list_accounts`, `mailbox_inventory`, `list_folders`, `create_folder`, `list_messages`, `read_message`, `get_thread`, `read_attachment`, `search_messages`, `triage_overview`, `move_message`, `flag_message`, `unsubscribe`, `preview_bulk_action`, `apply_bulk_action`, `preview_mark_all_read`, `preview_multi_bulk_action`, `apply_plan_group`, `list_jobs`, `get_job`, `control_job`, `undo_job`, `list_rules`, `create_rule`, `update_rule`, `preview_rule`, `set_rule_state`, `list_rule_runs`, `scan_receipts`, `list_receipts`, `get_receipt`, `set_receipt_review`, `preview_receipt_filing`, `apply_receipt_filing`, `create_draft`, `send_draft`, `cancel_send`, `list_outbox`, `get_signature`, `set_signature`, `list_calendars`, `list_events`, `create_event`.

## Anbieter

Vorlagen gibt es für IONOS, Strato, All-Inkl, Hetzner, mailbox.org, Posteo, GMX, WEB.DE, Telekom, Gmail (App-Passwort) und iCloud. Jeder andere Anbieter mit IMAP und SMTP funktioniert mit eigenen Servereinstellungen. Für den Versand ist Port 587 (STARTTLS) voreingestellt, weil viele Cloud-Hoster (auch Hetzner) ausgehend Port 465 sperren. Microsoft 365 und Outlook.com erlauben keine Anmeldung per Passwort mehr und werden derzeit nicht unterstützt.

## Sicherheit

Das Sicherheitsmodell, die Grenzen und wie du Lücken meldest, stehen in [SECURITY.md](SECURITY.md) (Englisch).

## Herkunft und Lizenz

Mail Bridge baut auf [imap-mcp-server](https://github.com/mkrasselt1/imap-mcp-server) von Michael Krasselt auf. MIT-Lizenz, siehe [LICENSE](LICENSE). Entwickelt von [Heidrich Digital](https://heidrich-digital.de).
