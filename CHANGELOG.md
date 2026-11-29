# Changelog

## 2.0.0 (2026-11-29)

First public release of Mail Bridge, built on imap-mcp-server 1.3.0.

- Several mailboxes per agent connection, chosen when connecting
- New tools: `list_accounts`, `create_draft` (replies, attachments, HTML, signature, alias sender), `send_draft` with a daily limit, `triage_overview`, `get_signature`/`set_signature`, `unsubscribe` (RFC 8058 and mailto), `list_calendars`/`list_events`/`create_event` (CalDAV)
- `send_mail` removed: agents only send drafts that are in the Drafts folder and marked as drafts, from the mailbox address or a listed alias
- `flag_message` with `deleted=true` moves to Trash instead of setting `\Deleted`; no tool expunges
- New permissions `mail:draft`, `cal:read`, `cal:write`; `mail:send` only with `ALLOW_SEND=true`
- New dashboard in English and German: MCP address, connection test before saving, provider presets, edit mailbox, aliases and sender name per mailbox, send limit at runtime, activity log, connected agents with permissions
- Security: connections only to public addresses with pinned IPs, mail ports limited, STARTTLS required without implicit TLS, send limit reserved before sending, linear HTML parsing, admin password from `ADMIN_PASSWORD`, password change revokes all tokens, activity log without content, tests for access limits
