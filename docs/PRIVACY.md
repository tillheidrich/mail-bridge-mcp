# Privacy and GDPR

**English** · [Deutsch](PRIVACY.de.md)

This page explains where your mail goes when an AI agent works with it through Mail Bridge, and what you can choose. It is not legal advice. If you process other people's personal data for a business, check your setup with your data protection officer or a lawyer.

## Two separate questions

1. **What does the bridge do with your mail?** That part is in your hands as the operator, and the bridge is built to keep it small.
2. **What does the AI provider do with what the agent reads?** That part depends on the provider and the plan you connect. The bridge cannot change it.

Most discussions mix the two. Keep them apart and the decision gets much easier.

## 1. What the bridge does

- **Runs on your own server.** Pick a host and region you trust, for example a server in Germany.
- **Stores no mail.** Mail is fetched live from your provider for each request and dropped after the answer. No mail text, no attachments, no backups on the bridge.
- **Stores little else.** Mailbox passwords (AES-256-GCM encrypted), OAuth clients, hashed tokens, settings, an activity log without content (90 days), and for receipts only key data: vendor, number, amount, date and where the mail is. No IBAN, no address, no due date.
- **Limits what agents see.** Per connection you pick the mailboxes; per mailbox you pick read, organise, drafts or send. You can start with one separate mailbox that only gets forwards of what the AI should see.
- **Never opens links an agent passes in,** and only talks to your mail and calendar servers (plus a one-click unsubscribe to the address a newsletter itself names).

## 2. What the AI provider does

Whatever an agent reads (subject, text, attachment content) is sent to the model of the client you use. That is where personal data of other people leaves your server. You have four levels to choose from:

| Level | Example | Fit |
|---|---|---|
| Consumer plan without a data processing agreement | Claude Free or Pro, ChatGPT Free or Plus | Your own private mail. Not for business mail with other people's personal data, because there is no data processing agreement (Art. 28 GDPR). |
| Business plan of a US provider, with a data processing agreement | Claude Team or Enterprise, Claude API; ChatGPT Business or Enterprise, OpenAI API | Business use is possible with a DPA. Transfers to the US rely on the EU-US Data Privacy Framework and standard contractual clauses; some legal uncertainty remains. OpenAI offers storage and, for eligible Enterprise and API customers, processing in Europe. For Claude, processing guaranteed in the EU currently goes through cloud partners (AWS Bedrock, Google Cloud) in EU regions. |
| European provider | Mistral Le Chat (custom MCP connectors) | No transfer to a US company. Check the plan and Mistral's DPA for business use. |
| Local model | Open WebUI with a local model (e.g. via Ollama), connected to the bridge over Streamable HTTP with OAuth 2.1 | Nothing leaves your own infrastructure. Smaller models are slower and make more mistakes; prompt injection remains a risk. |

Mail Bridge works the same way at every level: it is a standard remote MCP server with OAuth 2.1 and dynamic client registration. Claude and ChatGPT are tested; Mistral Le Chat and Open WebUI support this kind of server, but have not been tested with Mail Bridge yet. Reports are welcome.

You can also mix levels: a local or European model for the business mailbox, a US assistant for your private one. Permissions are set per connection, so each agent only sees what you give it.

## Checklist for business use

- A data processing agreement with the AI provider, or a local model.
- An entry in your record of processing activities (Art. 30 GDPR) and a line in your privacy notice that incoming mail may be processed with AI support.
- Exclude what does not belong there: health data, applications, HR matters, bank and account mail. In the dashboard under "Protection" you can hide such senders from agents per mailbox; even simpler is a separate mailbox that only receives selected forwards.
- Restrict sending to known recipients ("Allowed recipients" per mailbox), so a crafted mail cannot make an agent send data to a stranger.
- Professional secrecy (lawyers, tax advisers, doctors; in Germany § 203 StGB) needs extra care and usually rules out cloud models for client mail.
- Keep sending behind the confirmation step and the daily limit (defaults).
- Back up your mailboxes at your mail provider or on your own storage, not on the bridge server.
