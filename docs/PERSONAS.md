# Personas

**English** · [Deutsch](PERSONAS.de.md)

Three made-up people. Every decision about the project should help at least one of them and hurt none. Names and companies are invented.

## Sandra Kühl, carpentry workshop (trade business, 9 people)

- 46, owner. One mailbox at IONOS (`info@`) with three aliases (`quotes@`, `invoices@`, `jobs@`). Outlook on the office PC, mail app on the phone.
- Uses ChatGPT Plus since her son set it up. Can change a password, no Docker.
- **Wants:** to know in the morning what is urgent. Quote requests prepared as drafts, with her signature and from the address the request was sent to.
- **Fears:** the AI writes something wrong to a customer and it goes out. Data protection for customer data.
- **Therefore:** sending is off by default. Drafts land in the normal Drafts folder so she reviews them in Outlook. Replies go out from the alias the mail was sent to. IONOS is a preset in the form. An IT service provider sets it up, not she.

## Jonas Brandt, freelance web developer

- 34, self-employed. Five domains at three providers, one mailbox each. Calendar in iCloud.
- Runs a small VPS with Docker. Uses Claude and sometimes ChatGPT.
- **Wants:** the AI to sort mail, unsubscribe from newsletters, add appointments and send routine replies itself, also for sales outreach.
- **Fears:** a misunderstood task sends a hundred mails. His VPS storing gigabytes of mail.
- **Therefore:** several mailboxes per connection. A send limit he changes in the dashboard without redeploying (0 = unlimited). No mail content on the server. CalDAV. An unsubscribe tool that only uses the unsubscribe address from the mail header. Docker Compose for self-hosting.

## Dr. Meike Albers, tax advisory office (4 people)

- 53, tax advisor. Mailbox at mailbox.org. Strict rules on confidentiality and traceability.
- Supported by an IT service provider. Wants to use AI for reading and summarising, not for sending.
- **Wants:** to see at any time which agent did what. To disconnect an agent immediately. To allow only reading and drafts.
- **Fears:** data leaves the office uncontrolled. An agent deletes something for good.
- **Therefore:** permissions per connection (read, drafts and send separate). An activity log in the dashboard without mail content. No permanent deletion, only Trash. A security model an IT provider can check (SECURITY.md).

## What all three need

| Need | Implementation |
|---|---|
| Nothing goes out unintentionally | `send_draft` only with `mail:send`, preview and confirmation, 10 s undo window, permissions per mailbox, fixed senders, send limit, sending server-wide only with `ALLOW_SEND=true` |
| Keep working in their own mail app | Everything runs through IMAP folders. Drafts are normal drafts |
| Setup without trial and error | Connection test before saving, presets for common providers |
| Control | Activity log, disconnect with one click, permissions per connection |
| Works with Claude and ChatGPT | OAuth 2.1 with dynamic client registration, MCP over HTTP |
| Their own language | Dashboard in English and German |
