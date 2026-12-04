# Changelog

## 2.9.0 (2026-12-04)

Several items in this release are ideas from [mcp-email-server](https://github.com/Wh1isper/mcp-email-server) by Wh1isper (BSD-3-Clause), found when we compared the two projects. They are reimplemented for a remote, multi-client server; no code was copied.

- **Hidden senders** per mailbox (dashboard): mail from listed addresses, domains or patterns does not exist for agents. It is left out of lists, search, threads, the overview and the inventory, cannot be read, replied to, forwarded, moved, flagged or unsubscribed, and is skipped by bulk actions, rules and receipt scans. More than one From address with an active list counts as hidden (fail closed)
- **Allowed recipients** per mailbox (dashboard): if the list is not empty, a draft is only sent when every recipient matches; checked at preview, confirmation and delivery. Empty list = no restriction, as before
- `search_messages`: new filters `subject`, `body`, `flagged`, `answered`, `hasAttachment`
- `read_message`: `bodyOffset` and `maxBodyChars` to read long mails in chunks; `senderCheck` (SPF, DKIM, DMARC from the topmost Authentication-Results header, with a verdict), `links` (data only) and calendar `invitations`
- **Permanent deletion**, off by default, switched on per mailbox in the dashboard: `delete_messages` deletes up to 100 messages with `\Deleted` and `UID EXPUNGE` on exactly those UIDs (never a folder-wide EXPUNGE, refused without UIDPLUS), preview first, `confirm=true` after the user's OK; starred mail, drafts, invoices and hidden senders are skipped
- **Attachment download links**, off by default, per mailbox: `create_attachment_link` gives the user a link that only they can open while logged in, valid 60 minutes; the file is held in memory, never on disk
- **Raw IMAP commands**, off twice by default (`ALLOW_RAW_IMAP=true` and a per-mailbox switch): `imap_command` runs up to 20 single-line commands on its own TLS connection; the server logs in, LOGIN/AUTHENTICATE/STARTTLS and literals are refused, it stops at the first NO/BAD. These commands bypass the other protections, which the dashboard states. No raw SMTP
- The three switchable tools are only offered to connections where at least one mailbox has them on
- New dashboard page "Protection" per mailbox

## 2.8.0 (2026-12-04)

- `preview_mark_all_read`: every unread mail of a mailbox becomes read with one approval (one plan per folder, grouped). Drafts are skipped, Trash and Spam only on request, `olderThanDays` keeps recent mail unread. Mail arriving after the preview stays unread; `undo_job` restores exactly the old unread state
- Protection now separates "where mail lives" from "read status": marking as read alone also applies to invoices, contracts and starred mail (nothing moves, the star stays). Moving them stays forbidden. Standing rules keep the full protection
- `preview_multi_bulk_action`: up to 40 bulk previews for one mailbox at once; empty plans are dropped
- `apply_plan_group`: one approval starts all plans of a group; all plans are checked before any job starts
- Migration 10: `bulk_plans.group_id`

## 2.7.0 (2026-12-04)

- Receipts: `scan_receipts` finds invoices, credit notes, payment requests and order confirmations in a folder, rule-based and in memory (mail text and PDF text are read, then dropped). Total from labelled sum lines (not net, VAT, shipping or items), invoice and order number, vendor (display name on shop platforms, never a payment service such as Riverty or Klarna), date, "has a PDF", confidence and notes
- Only metadata is kept (migration 9, `receipts`); no text, PDF, IBAN, address or due date. Kept until 10 full years after the document date; removed with the mailbox
- `list_receipts` (sum per currency, order confirmations hidden once the invoice for the same order is there), `get_receipt`, `set_receipt_review` (confirm, ignore, correct fields)
- `preview_receipt_filing` and `apply_receipt_filing`: confirmed receipts go to `Belege/<year>` as an undoable bulk job; invoice words do not protect there, starred mail still does; folders are created when the job starts
- Receipt locations follow bulk moves and undo
- Dashboard card "Receipts": per year count, CSV export and a ZIP of the confirmed receipts' PDFs, both built from IMAP during the download; confirm or dismiss new receipts
- No reminders and no due-date warnings, on purpose

## 2.6.1 (2026-12-04)

- Bulk actions and rules may now move mail to Trash (`moveTo: "trash"` finds the account's Trash folder). It is still an IMAP MOVE: nothing is expunged, `undo_job` brings the mails back as long as they are in Trash. Spam and Drafts stay forbidden as targets; protection (starred, invoice and contract words) applies as before
- Mail in Trash is removed by the mail provider after its own retention time; undo only works until then

## 2.6.0 (2026-12-04)

- Standing rules for new mail, run by the server every 5 minutes (`RULE_POLL_SECONDS`), independent of any chat or of the Mac
- Agents propose (`create_rule`, `update_rule`), test (`preview_rule`: last N days, per week) and simulate (`set_rule_state` shadow) rules; they can pause and archive, but never activate
- Only the user activates a rule in the dashboard, bound to the exact version shown; any change makes it a draft again; a rule that differs from its approved version pauses itself
- A rule only acts on mail that arrives after activation (checkpoint per rule); UIDVALIDITY change restarts it without touching old UIDs; same protection as bulk actions
- `list_rules`, `list_rule_runs`; dashboard card "Rules for new mail"; kill switch `DISABLE_RULES=true`

## 2.5.0 (2026-12-04)

- Bulk actions: `preview_bulk_action` (dry run with exact count, protected mails, sample and a plan) and `apply_bulk_action` (one approval, then a background job). Actions: mark as read and/or move. Nothing is deleted; Trash, Spam and Drafts are not allowed as targets
- Protection always wins: starred mails, drafts and anything whose subject looks like an invoice, credit note or contract are never touched; a mail starred while the job runs is skipped
- Jobs work in chunks of 200, keep a checkpoint and continue after a restart; `list_jobs`, `get_job`, `control_job` (pause, resume, cancel), dashboard card with the same buttons
- `undo_job` moves the mails back and marks unread again what was unread before; mails the user moved since are left alone
- A plan is bound to folder and UIDVALIDITY and never picks up mail that arrived after the preview; every chunk re-checks connection, mailbox permission and UIDVALIDITY
- `mailbox_inventory`: folders with counts, IMAP capabilities, top senders, warning for folders inside Trash
- `create_folder`; `search_messages` pages through all hits with `cursor`
- Kill switch: `DISABLE_BULK_JOBS=true` stops all bulk jobs

## 2.4.0 (2026-12-02)

- Confirm before sending (on by default): `send_draft` first returns a preview and a one-time code bound to exactly that draft; the mail goes out only on a second call with the code after the user said yes
- Undo window (default 10 seconds): confirmed mails wait in an outbox and can be taken back with `cancel_send` or in the dashboard; `list_outbox` shows what went out. `sendAt` schedules a mail up to 30 days ahead. Only references are stored, never mail content
- Both can be changed or switched off in the dashboard under “Sending”
- Permissions per mailbox: read only, read and organise, up to drafts, or everything including sending. The stricter of mailbox and connection wins; `list_accounts` shows it
- `get_thread`: the whole conversation from the mail's folder, inbox and Sent, oldest first, quoted repeats cut
- `create_draft` forwards a mail (`forward`): “Fwd:” subject, the original below, its attachments attached
- Images embedded as data: URLs (logos in Apple Mail signatures) become inline attachments, so Gmail and Outlook show them

## 2.3.1 (2026-12-02)

- The MCP endpoint is now stateless: every request carries its own token and gets its own server instance. A restart or update of the bridge no longer ends agent connections with "session expired"; an old `Mcp-Session-Id` header is ignored
- `GET /mcp` and `DELETE /mcp` answer 405, since there are no sessions or server-sent streams any more

## 2.3.0 (2026-12-02)

- Several named signatures per mailbox (e.g. “Business” and “Private”), one of them the default
- Agents pick by name: `create_draft` takes `signature: "<name>"`, `set_signature` takes `name` and `makeDefault`, `list_accounts` lists the names
- Dashboard: all signatures of a mailbox on one page; the suggestion from Sent is added as a new signature
- An existing single signature becomes “Standard”

## 2.2.0 (2026-12-02)

- Signature per mailbox in the dashboard: view, edit (text and optional HTML) and “Suggest from Sent”, which finds the block that repeats at the end of the last 12 sent mails, without AI
- Mailboxes whose login is not an email address (e.g. All-Inkl “m0…”) need their address as alias; the form says so instead of failing later
- The SMTP encryption field is replaced by a hint: the port decides (587 = STARTTLS, 465 = SSL/TLS)
- Tool descriptions: when the user says “send it”, agents create the draft and send it right away

## 2.1.0 (2026-12-02)

- Change the mailboxes of a connection in the dashboard (“Mailboxes” next to each connected agent), without reconnecting
- New option on the consent page and in the dashboard: “All mailboxes, including future ones”. Mailboxes added later are included at once; deleting a mailbox no longer disconnects such a connection

## 2.0.2 (2026-12-02)

- SMTP presets and the form default use port 587 (STARTTLS). Many cloud hosts, Hetzner among them, block outgoing port 465, which showed as "Connection timeout".
- The connection test says so when port 465 times out.

## 2.0.1 (2026-11-29)

Fixes from a second independent code and security review.

- HTML → text is now linear in every step: two remaining regexes (tag removal, trailing spaces) took quadratic time and a hostile HTML mail or attachment could block the server
- `send_draft` sends each draft at most once: the `\Draft` flag is taken away before sending (restored on failure) and parallel calls for the same draft are refused
- `unsubscribe`: mailto text is fixed, the subject is only kept if it looks like a list command; `moveTo` only after a successful unsubscribe
- Mailboxes whose login is not an email address (e.g. All-Inkl `m0…`) use their first alias as sender
- DE/EN switch on the consent page returns to the consent page
- Tests for the Drafts lock, IMAP MOVE check, language detection and linear HTML parsing

## 2.0.0 (2026-11-29)

First public release of Mail Bridge, built on imap-mcp-server 1.3.0.

- Several mailboxes per agent connection, chosen when connecting
- New tools: `list_accounts`, `create_draft` (replies, attachments, HTML, signature, alias sender), `send_draft` with a daily limit, `triage_overview`, `get_signature`/`set_signature`, `unsubscribe` (RFC 8058 and mailto), `list_calendars`/`list_events`/`create_event` (CalDAV)
- `send_mail` removed: agents only send drafts that are in the Drafts folder and marked as drafts, from the mailbox address or a listed alias
- `flag_message` with `deleted=true` moves to Trash instead of setting `\Deleted`; no tool expunges
- New permissions `mail:draft`, `cal:read`, `cal:write`; `mail:send` only with `ALLOW_SEND=true`
- New dashboard in English and German: MCP address, connection test before saving, provider presets, edit mailbox, aliases and sender name per mailbox, send limit at runtime, activity log, connected agents with permissions
- Security: connections only to public addresses with pinned IPs, mail ports limited, STARTTLS required without implicit TLS, send limit reserved before sending, linear HTML parsing, admin password from `ADMIN_PASSWORD`, password change revokes all tokens, activity log without content, tests for access limits
