/**
 * Server settings of common mail providers in Germany, Austria and Switzerland.
 * SMTP uses port 587 (STARTTLS): many cloud hosts, Hetzner among them, block outgoing port 465.
 * Used to pre-fill the "add mailbox" form (GET /accounts/add?preset=<id>). The connection test
 * before saving catches anything that changed at a provider since this list was written.
 */
export interface ProviderPreset {
  id: string;
  name: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /** Shown under the form: login name, app passwords, per-account host names, ... */
  hint: string;
  hintEn: string;
}

export const PROVIDERS: ProviderPreset[] = [
  { id: "ionos", name: "IONOS", imapHost: "imap.ionos.de", imapPort: 993, smtpHost: "smtp.ionos.de", smtpPort: 587,
    hint: "Benutzername ist die volle Mailadresse.", hintEn: "Username is the full email address." },
  { id: "strato", name: "Strato", imapHost: "imap.strato.de", imapPort: 993, smtpHost: "smtp.strato.de", smtpPort: 587,
    hint: "Benutzername ist die volle Mailadresse.", hintEn: "Username is the full email address." },
  { id: "all-inkl", name: "All-Inkl", imapHost: "", imapPort: 993, smtpHost: "", smtpPort: 587,
    hint: "Server ist der eigene Host aus dem KAS, z. B. w0123456.kasserver.com, für IMAP und SMTP gleich. Benutzername ist die Mailadresse oder die Postfach-Kennung (m0…).", hintEn: "Server is your own host from KAS, e.g. w0123456.kasserver.com, same for IMAP and SMTP. Username is the email address or the mailbox ID (m0…)." },
  { id: "hetzner", name: "Hetzner (konsoleH)", imapHost: "mail.your-server.de", imapPort: 993, smtpHost: "mail.your-server.de", smtpPort: 587,
    hint: "Benutzername ist die volle Mailadresse.", hintEn: "Username is the full email address." },
  { id: "mailbox-org", name: "mailbox.org", imapHost: "imap.mailbox.org", imapPort: 993, smtpHost: "smtp.mailbox.org", smtpPort: 587,
    hint: "Benutzername ist die volle Mailadresse.", hintEn: "Username is the full email address." },
  { id: "posteo", name: "Posteo", imapHost: "posteo.de", imapPort: 993, smtpHost: "posteo.de", smtpPort: 587,
    hint: "Benutzername ist die Posteo-Adresse.", hintEn: "Username is your Posteo address." },
  { id: "gmx", name: "GMX", imapHost: "imap.gmx.net", imapPort: 993, smtpHost: "mail.gmx.net", smtpPort: 587,
    hint: "IMAP/POP3 muss in den GMX-Einstellungen eingeschaltet sein.", hintEn: "IMAP/POP3 must be enabled in the GMX settings." },
  { id: "webde", name: "WEB.DE", imapHost: "imap.web.de", imapPort: 993, smtpHost: "smtp.web.de", smtpPort: 587,
    hint: "IMAP/POP3 muss in den WEB.DE-Einstellungen eingeschaltet sein.", hintEn: "IMAP/POP3 must be enabled in the WEB.DE settings." },
  { id: "t-online", name: "Telekom (t-online.de)", imapHost: "secureimap.t-online.de", imapPort: 993, smtpHost: "securesmtp.t-online.de", smtpPort: 587,
    hint: "Braucht ein eigenes E-Mail-Passwort aus dem Telekom-Kundencenter.", hintEn: "Needs a separate email password from the Telekom customer centre." },
  { id: "gmail", name: "Gmail", imapHost: "imap.gmail.com", imapPort: 993, smtpHost: "smtp.gmail.com", smtpPort: 587,
    hint: "Nur mit App-Passwort (Google-Konto mit Bestätigung in zwei Schritten).", hintEn: "App password only (Google account with 2-step verification)." },
  { id: "icloud", name: "iCloud Mail", imapHost: "imap.mail.me.com", imapPort: 993, smtpHost: "smtp.mail.me.com", smtpPort: 587,
    hint: "Nur mit app-spezifischem Passwort von account.apple.com. Benutzername ist die iCloud-Adresse.", hintEn: "App-specific password from account.apple.com only. Username is your iCloud address." },
];

export function findProvider(id: unknown): ProviderPreset | undefined {
  return typeof id === "string" ? PROVIDERS.find((p) => p.id === id) : undefined;
}
