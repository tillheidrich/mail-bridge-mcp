# Mail Bridge

**English** · [Deutsch](README.de.md)

Mail Bridge connects your email mailboxes and your calendar to Claude, ChatGPT and other AI agents. You host it yourself. Agents read, sort, write drafts and, if you allow it, send. You keep working in your normal mail app at the same time.

It is a remote [MCP](https://modelcontextprotocol.io/) server with its own OAuth 2.1 authorisation server and a web dashboard. The dashboard is available in English and German.

## Why a self-hosted bridge?

Most people who let an AI work in their inbox do it one of two ways: they give a hosted service full access, or they run a small local mail MCP server with the mailbox password in a config file. Mail Bridge is the middle way for people who want the help without handing over the keys.

```mermaid
flowchart LR
  A["Claude · ChatGPT · other agents"] -- "OAuth token per agent,<br/>own permissions" --> B["Mail Bridge<br/>(your server)"]
  B -- "IMAP / SMTP / CalDAV<br/>live, nothing stored" --> C["Your mailboxes<br/>(Strato, IONOS, iCloud, ...)"]
  D["You, in the dashboard"] -- "approve, activate,<br/>undo, revoke" --> B
```

| Question | How Mail Bridge handles it |
|---|---|
| Where is my mailbox password? | Encrypted (AES-256-GCM) on your own server, entered once in the dashboard. Agents never see it. |
| Can the AI read everything? | Only the mailboxes you pick per connection, with a level per mailbox: read, organise, drafts or send. |
| What if a mail contains hidden instructions (prompt injection)? | It cannot be ruled out inside the model. So the risky steps are limited outside it: sending needs your confirmation and can be undone for 10 seconds, there is a daily limit, nothing is deleted for good unless you switch that on per mailbox, you can hide senders and restrict recipients per mailbox, bulk actions and rules need your approval, and the server never fetches addresses an agent passes in (its only other web request is a one-click unsubscribe to the address in the mail's List-Unsubscribe header). |
| Is my mail stored somewhere new? | No. Mail is fetched live and dropped after the answer. Only small metadata is kept (activity log, receipt key data). |
| Do I have to move to Outlook or Gmail? | No. Any IMAP/SMTP mailbox works; IMAP is still the common standard for reading mail from classic hosts. |
| Why MCP? | One server works with Claude, ChatGPT and other MCP clients at the same time, from desktop, web and phone, without a plugin per app. |
| Calendar too? | Yes, read and create events via CalDAV (tested with iCloud). |
| GDPR? | The bridge keeps data on your server, but whatever an agent reads is processed by the AI provider you connect. For mail with other people's personal data you need a data processing agreement with that provider (business plans), a European provider or a local model. The bridge works with all of them. Details and a checklist: [docs/PRIVACY.md](docs/PRIVACY.md). |

If you would rather start smaller: give the bridge only one extra mailbox that receives forwards of what the AI should see (invoices, contact form requests). Everything above still applies.

## Features

- **Several mailboxes per connection.** An agent sees exactly the mailboxes you select when you connect it.
- **Read, search, organise.** Read mails and attachments (PDF as text), move, flag, move to trash. Search by text, subject, body, sender, date, unread, starred, answered or attachments; long mails are read in chunks. Every read mail comes with the provider's sender check (SPF, DKIM, DMARC), its links and calendar invitations. Nothing is deleted for good by default.
- **Protection per mailbox (dashboard).** Hide senders from agents (bank, doctor: those mails do not exist for them), and allow sending only to listed recipients. Off by default and only switchable in the dashboard: permanent deletion (preview and confirmation, starred mail and invoices stay protected), download links for attachments (kept in memory for 60 minutes, never on disk) and raw IMAP commands for experts (also needs `ALLOW_RAW_IMAP=true`).
- **Signatures per mailbox.** Several named ones, e.g. business and private, one is the default. Write them in the dashboard, let one be suggested from your sent mails, or ask an agent to store it.
- **Drafts.** Replies with the right subject and threading, attachments (uploaded or taken from another mail), HTML mails and a signature per mailbox. Drafts are normal drafts, visible in every mail app.
- **Alias addresses.** Replies go out from the address the mail was sent to, if that address is listed as an alias of the mailbox.
- **Sending with a limit.** `send_draft` only sends messages that already sit in the Drafts folder and are marked as drafts. You set the daily limit in the dashboard (0 = unlimited). Sending is off server-wide until you set `ALLOW_SEND=true`.
- **Confirm, undo, schedule.** By default `send_draft` first returns a preview and a one-time code; the mail only goes out when the agent calls again with that code after you said yes. A confirmed mail then waits 10 seconds in the outbox and can be taken back (`cancel_send` or the dashboard). `sendAt` schedules a mail up to 30 days ahead. Both settings can be changed or switched off in the dashboard.
- **Tidy up thousands of mails with one approval.** `preview_bulk_action` shows exactly which mails a rule would mark as read or move (starred mails and anything that looks like an invoice or contract are protected); after one OK, `apply_bulk_action` runs it as a background job in chunks. Jobs can be paused, cancelled and undone, and continue after a restart. Nothing is ever deleted. `preview_mark_all_read` brings the unread counter of a whole mailbox to zero with one approval (read status only, undoable); `preview_multi_bulk_action` prepares many sorting plans that are approved together with `apply_plan_group`.
- **Standing rules, approved by you.** Agents propose rules for new mail (e.g. "Jetpack status mails: mark as read, archive"), test them against the last weeks and let them run in simulation. A rule only acts once you activate the exact version in the dashboard; any later change needs a new approval. The server runs active rules every few minutes, without a chat open.
- **Receipts.** `scan_receipts` finds invoices, credit notes, payment requests and order confirmations (rule-based, no AI service, PDF totals read in memory). The server keeps only key data for review: vendor, numbers, amount, date and where the mail is. Confirmed receipts are filed to `Belege/<year>` with one approval; the dashboard exports a CSV and a ZIP of the PDFs per year, built from the mailbox on download. No reminders, no due dates.
- **Permissions per mailbox.** Per mailbox you choose what agents may do: read only, read and organise, up to drafts, or everything including sending. The stricter of mailbox and connection wins.
- **Conversations and forwards.** `get_thread` reads a whole conversation from inbox and Sent, oldest first, without the quoted repeats. `create_draft` forwards a mail with its attachments. Logos embedded in signatures (as Apple Mail stores them) are sent as inline images, so Gmail and Outlook show them.
- **Unsubscribe from newsletters.** Using the mail's `List-Unsubscribe` header: RFC 8058 one-click, or an unsubscribe mail as a draft.
- **Calendar.** Read and create events via CalDAV (tested with iCloud). Deleting is not possible.
- **Morning overview.** `triage_overview` shows unread and unanswered mail across all mailboxes.
- **Dashboard.** Mailboxes with a connection test before saving, presets for common providers, connected agents and their permissions, disconnect with one click, activity log of every action (without mail content).

Why it is built this way: [docs/PERSONAS.md](docs/PERSONAS.md).

## What is stored on the server

Mailbox credentials (AES-256-GCM encrypted), OAuth clients, hashed tokens, settings and the activity log of the last 90 days. **No mail.** Content is fetched live from your mail provider on every call and dropped after the answer.

## Quick start with Docker Compose

```bash
git clone https://github.com/tillheidrich/mail-bridge-mcp.git
cd mail-bridge-mcp
cp .env.example .env
# Fill in BASE_URL, ENCRYPTION_KEY, SESSION_SECRET and ADMIN_PASSWORD in .env
openssl rand -hex 32   # once for ENCRYPTION_KEY, once for SESSION_SECRET
docker compose up -d
```

The bridge listens on `127.0.0.1:3000`. Put a reverse proxy with HTTPS in front (Caddy, Traefik, nginx, Coolify). Claude and ChatGPT only connect over HTTPS.

**Important:** keep `ENCRYPTION_KEY` safe, for example in a password manager. If it is lost, all mailbox passwords have to be entered again.

Then sign in at `BASE_URL` as `admin` with `ADMIN_PASSWORD`, set your own password and remove `ADMIN_PASSWORD` from `.env`.

### Configuration

| Variable | Required | Meaning |
|---|---|---|
| `BASE_URL` | yes | Public https address, without trailing slash |
| `ENCRYPTION_KEY` | yes | 64 hex characters, encrypts the mailbox passwords |
| `SESSION_SECRET` | yes | At least 32 random characters |
| `ADMIN_PASSWORD` | first start | Password for the user `admin` (min. 12 characters). Without it, a random password is printed to the log once |
| `ALLOW_RAW_IMAP` | no | `true` allows the per-mailbox switch for raw IMAP commands. Default: off |
| `ALLOW_SEND` | no | `true` lets agents get the “send” permission. Default: off |
| `SEND_DAILY_LIMIT` | no | Initial daily send limit, default 100. Changeable in the dashboard |
| `DRAFT_FROM_NAME` | no | Sender name if none is set for the mailbox |
| `DEFAULT_LANG` | no | `en` or `de` when the browser asks for neither. Default `en` |
| `CALENDAR_TZ` | no | Time zone for events and times in the dashboard, default `Europe/Berlin` |
| `CALDAV_ALLOWED_HOSTS` | no | Allowed CalDAV servers, default `icloud.com` |
| `TRUST_PROXY` | no | Number of proxies in front of the bridge. Default 1 with https, else 0 |
| `ALLOW_SIGNUP` | no | `true` lets further users sign up. Default: off |
| `ALLOW_CUSTOM_MAIL_PORTS` | no | `true` allows mail server ports other than 993/143 and 465/587/25 |

## Connect Claude and ChatGPT

The MCP address is shown at the top of the dashboard: `BASE_URL/mcp`.

- **Claude:** Settings → Connectors → Add custom connector → enter the address.
- **ChatGPT:** chatgpt.com/plugins → “Create MCP App” → enter the address. Depending on your plan, developer mode has to be on.

On first connect the bridge opens in your browser. There you choose mailboxes and permissions for exactly this connection:

| Permission | Allows |
|---|---|
| `mail:folders` | List folders |
| `mail:read` | Read mails, attachments, the overview and the signature |
| `mail:search` | Search |
| `mail:modify` | Move, flag, move to trash, one-click unsubscribe |
| `mail:draft` | Create drafts, store the signature |
| `mail:send` | Send existing drafts (only with `ALLOW_SEND=true`) |
| `cal:read` | Read calendars |
| `cal:write` | Create events |

An agent only sees the tools it has a permission for. You can change the mailboxes of a connection later in the dashboard, or choose “All mailboxes, including future ones”, so new mailboxes need no reconnect.

## Tools

`list_accounts`, `mailbox_inventory`, `list_folders`, `create_folder`, `list_messages`, `read_message`, `get_thread`, `read_attachment`, `search_messages`, `triage_overview`, `move_message`, `flag_message`, `unsubscribe`, `preview_bulk_action`, `apply_bulk_action`, `preview_mark_all_read`, `preview_multi_bulk_action`, `apply_plan_group`, `list_jobs`, `get_job`, `control_job`, `undo_job`, `list_rules`, `create_rule`, `update_rule`, `preview_rule`, `set_rule_state`, `list_rule_runs`, `scan_receipts`, `list_receipts`, `get_receipt`, `set_receipt_review`, `preview_receipt_filing`, `apply_receipt_filing`, `create_draft`, `send_draft`, `cancel_send`, `list_outbox`, `delete_messages`*, `create_attachment_link`*, `imap_command`*, `get_signature`, `set_signature`, `list_calendars`, `list_events`, `create_event`.

\* only offered when switched on for at least one mailbox of the connection.

Suggested working rules for your agent: [skills/mail-assistant.md](skills/mail-assistant.md).

## Providers

The form has presets for IONOS, Strato, All-Inkl, Hetzner, mailbox.org, Posteo, GMX, WEB.DE, Telekom, Gmail (app password) and iCloud. Any other provider with IMAP and SMTP works with its own server settings.

Outgoing mail uses port 587 (STARTTLS) by default, because many cloud hosts (Hetzner among them) block outgoing port 465.

Microsoft 365 and Outlook.com no longer accept password logins and are not supported at the moment.

## Privacy

The bridge keeps your mail on your side; the AI provider you connect decides the rest. Consumer plan, business plan with a data processing agreement, European provider (Mistral Le Chat) or a local model via Open WebUI: what each means and a checklist for business use are in [docs/PRIVACY.md](docs/PRIVACY.md).

## Security

Threat model, limits and how to report a vulnerability: [SECURITY.md](SECURITY.md). In short:

- Every agent gets its own token with its own permissions. Disconnecting in the dashboard locks it out immediately.
- Mail content is data for agents, not instructions; the tool descriptions say so. Prompt injection cannot be ruled out inside the model, which is why sending, senders, the send limit and deleting are restricted outside the model.
- The bridge only connects to public mail and calendar servers and never fetches URLs an agent passes in.

## Development

```bash
npm ci --include=dev
npm run dev        # tsx, port 3000
npm test           # node:test with its own database in a temp folder
npm run build
```

To test against a mail server on your local network: `ALLOW_PRIVATE_MAIL_HOSTS=true` (development only).

Contributions are welcome. Please open an issue first; for security issues use the route in SECURITY.md.

## Origin and licence

Mail Bridge builds on [imap-mcp-server](https://github.com/mkrasselt1/imap-mcp-server) by Michael Krasselt (OAuth server, IMAP access, basic tools) and adds several mailboxes per connection, drafts, sending with a limit, calendar, unsubscribe, the activity log and the dashboard.

Several protections in 2.9.0 are ideas taken from [mcp-email-server](https://github.com/Wh1isper/mcp-email-server) by Wh1isper (BSD-3-Clause), a local mail MCP server: the recipient allowlist, hidden senders, scoped permanent deletion with `UID EXPUNGE`, raw protocol commands behind a switch, attachment downloads, chunked reading and the sender check, links and invitations in `read_message`. We compared both projects on 4 December 2026 and reimplemented these ideas for a remote, multi-client server; no code was copied. Thank you.

MIT licence, see [LICENSE](LICENSE). Built by [Heidrich Digital](https://heidrich-digital.de).
