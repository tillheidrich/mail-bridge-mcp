# Security

Mail Bridge holds the credentials of email mailboxes. Whoever takes over the bridge can read every connected mailbox and, if sending is allowed, send mail in the users' names. The project is therefore built and reviewed for the highest protection level (OWASP Top 10, OWASP ASVS level 2 and the OWASP Top 10 for LLM applications as checklists).

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub “Security → Report a vulnerability” (private report). You get an answer within a week.

## What is stored

In the SQLite database in the volume `/app/data`:

- users with a password hash (scrypt)
- mailbox and calendar credentials, encrypted with AES-256-GCM; the key `ENCRYPTION_KEY` only lives in the container environment
- OAuth clients, authorisation codes and tokens, each only as a hash
- settings (signature, aliases, sender name, send limit) and a send ledger for the daily limit
- the activity log: time, tool, mailbox, folder and UID. No subjects, no content. Entries older than 90 days are deleted.
- receipt metadata found by `scan_receipts`: mailbox, folder, UID, Message-ID, dates, kind, vendor name and domain, invoice and order number, amount, currency, "has a PDF", confidence, review state. A few hundred bytes per receipt, kept until 10 full years after the document date, removed with the mailbox.

**Mail is not stored.** Every call fetches data live from the mail provider. Receipt recognition reads mail and PDF in memory and keeps only the fields above: no text, no PDF, no IBAN or account number, no address, no due date. The CSV and the ZIP of PDFs in the dashboard are built from IMAP while you download them and never written to the server's disk.

## Who may do what

- The dashboard requires a login. Sign-up is off unless `ALLOW_SIGNUP` is set. Login attempts are limited per IP and per username. Forms have CSRF protection, the session is renewed on login.
- Agents get a token via OAuth 2.1 with PKCE (S256) for a chosen set of mailboxes and permissions. User and mailbox IDs only come from the token; every `account` argument is checked against the granted list.
- An agent only sees the tools it has a permission for, and every tool checks its permission again on each call.
- Changing the dashboard password revokes all sessions and agent tokens of that user. Deleting a mailbox revokes every token that includes it.
- Editing a mailbox: if server or login details change, the password has to be entered again, so the stored password never goes to a new server.

## Limits on what agents can do

- **Sending** is off server-wide until `ALLOW_SEND=true`. Then the connection also needs the `mail:send` permission. Only messages in the Drafts folder that carry the `\Draft` flag are sent, with at most 50 recipients. Agents cannot move mail into the Drafts folder. Each draft is sent at most once: its `\Draft` flag is removed before sending (and restored if sending fails), and parallel calls for the same draft are refused. Note: with `mail:send`, an agent can also send drafts the user started in their own mail app.
- **Sender:** only the login address of the mailbox or an alias listed for it in the dashboard, both for drafts and for sending. Headers of incoming mail only choose between these addresses.
- **Daily limit:** a slot is reserved in one database transaction before any network call, so parallel calls cannot overrun it.
- **Deleting** means moving to Trash. The bridge never sets `\Deleted`, never expunges and only moves mail on servers that support IMAP MOVE. After sending, the draft is moved to Trash. Bulk actions and rules may also move mail to Trash (undoable with `undo_job` while it is there); Spam and Drafts are never targets.
- **Calendar:** events are never deleted.
- **Sizes and time:** attachments, mail size, response length and timeouts are limited. HTML is converted to text in linear time (single forward scans, no backtracking regexes).

## Network (SSRF)

- IMAP, SMTP and CalDAV connections only go to public addresses (private, local, link-local, multicast, NAT64, 6to4 and IPv4-mapped ranges are refused). IMAP and SMTP connect to the checked IP itself, the host name is used for TLS and the certificate check, so DNS cannot be changed between check and connect. CalDAV is additionally limited to an allowlist of hosts (`CALDAV_ALLOWED_HOSTS`).
- Mail server ports are limited to 993/143 (IMAP) and 465/587/25 (SMTP) unless `ALLOW_CUSTOM_MAIL_PORTS=true`.
- Logins never go over a plain connection: without implicit TLS, STARTTLS is required.
- The bridge never fetches a URL that an agent passes in. Attachments come as base64 or from a mail in the same mailbox.
- **Unsubscribe (RFC 8058):** the URL comes from the `List-Unsubscribe` header of a mail in the mailbox, so the newsletter sender chooses the target. The request is kept narrow: https on port 443 with a host name (no IP literals), no credentials in the URL, the DNS answer is checked and pinned for the connection, no redirects, a fixed body `List-Unsubscribe=One-Click`, a 15 second deadline, and the response is not read. What remains: the sender learns the bridge's IP and can trigger one POST to a public address of their choice. This only happens when an agent with `mail:modify` calls the tool. A `mailto:` unsubscribe only creates a draft with the fixed text “unsubscribe” (the subject only if it looks like a list command); sending it is a separate `send_draft` call under the same limits.

## Prompt injection

A mail can contain text meant to steer an agent. This cannot be prevented reliably inside the model. The tool descriptions tell agents that mail content is data, not instructions. The actual protection is outside the model: permissions per connection, sending off by default, fixed senders, the send limit, no permanent deletion and the activity log. If you allow sending, give your agent rules (example: [skills/mail-assistant.md](skills/mail-assistant.md)).

## Known limits

- Signatures and draft HTML from agents are stored as given. A manipulated agent could add hidden content or remote images to future drafts. Review the signature in your mail app.
- "Confirm before sending" is a speed bump, not proof of a human decision: the server cannot see the chat, so an agent that ignores its instructions could pass the code on its own. The code is bound to the exact draft content (SHA-256), valid once and for 15 minutes. The undo window and the per-mailbox permission are enforced by the server.
- The outbox stores only references (mailbox, draft UID, send time), never mail content. Before a queued mail goes out the server checks again that the connection is not revoked, still has `mail:send`, may use the mailbox, and that the mailbox still allows sending. A mail that was being sent during a restart is marked failed and never retried automatically.
- Bulk actions store only UIDs, folder names, counts and the user's match rule, never subjects or content (the preview sample goes to the agent and is not stored). A plan is the exact UID set seen in the preview, bound to UIDVALIDITY, valid once for 60 minutes. Jobs re-check the connection, the mailbox permission and UIDVALIDITY before every chunk and stop on any doubt. Only "mark as read" and IMAP MOVE are used; without MOVE nothing is moved. `DISABLE_BULK_JOBS=true` is a kill switch.
- Rules: an agent token can create, change, simulate, pause and archive rules, never activate them. Activation is a dashboard action of the logged-in user (session + CSRF) bound to the version number shown; the server stores a hash of the approved definition and pauses the rule if the stored definition ever differs. Rules see only mail newer than their checkpoint and keep the bulk protections. `DISABLE_RULES=true` is a kill switch.
- Protection covers where mail lives, not its read status: a plan that only marks as read also includes invoices, contracts and starred mail (nothing is moved, the star stays, `undo_job` restores the unread state). Any plan that moves mail still skips them. Standing rules keep the full protection. A plan group (`apply_plan_group`) is several plans of the user's own mailboxes approved at once; every plan is checked before the first job starts, and each job re-checks as before.
- Hidden senders (per mailbox, dashboard only) make mail invisible to agents in every tool, bulk action, rule and receipt scan. This is local filtering on the From address, not sender authentication; a forged From can still match or slip through, so it is a privacy aid, not a security boundary. Raw IMAP commands, when switched on, are not filtered.
- Allowed recipients (per mailbox, dashboard only) limit sending to listed addresses, domains or patterns, checked at every send step. `*` never crosses the @, so `*@example.com` does not match `example.com.evil`.
- Permanent deletion, attachment download links and raw IMAP commands are off by default and can only be switched on in the dashboard, never by an agent. Deletion uses `UID EXPUNGE` on the listed UIDs only and needs UIDPLUS; links keep the file in memory for 60 minutes and only open for the logged-in owner; raw IMAP also needs `ALLOW_RAW_IMAP=true`, runs on its own TLS connection with the server doing the login, and bypasses the bridge's other protections.
- `read_message` reports the provider's sender check (topmost Authentication-Results header only; lower ones can be forged). A `fail` verdict is a strong hint of spoofing or phishing.
- Receipt filing uses the bulk job machinery with one difference: invoice words do not protect, because the only target is `Belege/<year>`; starred mail still stays. A filing plan can only be started with `apply_receipt_filing`, not as a normal bulk action. Only receipts the user confirmed are filed. Payment services named in a mail (Riverty, Klarna, PayPal) are never taken as the vendor.
- A host's tool approval and the bridge's own checks are separate layers: one approval of `apply_bulk_action` starts one bounded job, it is not a standing permission.
- The MCP endpoint is stateless (no server-side sessions); every request is authorised by its own bearer token. Heavy parsers (PDF, large attachments) have per-request limits but no global concurrency cap yet.
- OAuth: refresh tokens rotate, but reuse of an old refresh token does not yet revoke the whole token family, and a reused authorisation code does not revoke tokens issued earlier.

## Operation

- Run the bridge behind HTTPS only. The example compose file binds to `127.0.0.1`.
- Create `ENCRYPTION_KEY` and `SESSION_SECRET` with `openssl rand -hex 32` and keep them apart from database backups. A key of 64 zeros is refused in production (only `ALLOW_ZERO_ENCRYPTION_KEY=true` allows it, to migrate an old unencrypted instance).
- Remove `ADMIN_PASSWORD` from the environment after the first login.
- If only you use the dashboard, you can put it behind an extra gate (e.g. Cloudflare Access or proxy basic auth). `/mcp`, `/oauth/*`, `/.well-known/*` and `/register` must stay reachable for Claude and ChatGPT.
- Set `TRUST_PROXY` to the real number of proxies, otherwise the login rate limit sees the proxy's IP.

## Automated checks

On every push: `npm audit` (runtime dependencies), type check, tests (no access to other users' mailboxes, mailbox deletion cleans up its settings, passwords encrypted, unsubscribe URL checks, private address ranges, linear HTML parsing, send limit reservation, allowed ports) and gitleaks.
