import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { resolvePublic } from "./hostCheck.js";
import { isIP } from "net";
import { tr, type Lang } from "../web/i18n.js";

export interface ConnSettings {
  imapHost: string; imapPort: number; imapTls: boolean;
  smtpHost?: string | null; smtpPort?: number | null; smtpTls?: boolean;
  username: string; password: string;
}

/** Short, credential-free error text for the dashboard. */
function short(e: any): string {
  const t = String(e?.responseText || e?.response || e?.message || "unknown error").replace(/\s+/g, " ").trim();
  return t.length > 160 ? t.slice(0, 160) + "…" : t;
}

/**
 * Log in once with the given settings without saving anything: IMAP login + folder list, SMTP login (no mail sent).
 * Returns a list of human-readable results; ok=false on the first hard failure of each part.
 */
export async function testConnection(s: ConnSettings, lang: Lang = "de"): Promise<{ ok: boolean; imap: string; smtp: string }> {
  const t = tr(lang);
  let imapOk = false, imap = "", smtp = t("nicht eingerichtet", "not set up");
  try {
    const ip = await resolvePublic(s.imapHost);
    const client = new ImapFlow({
      host: ip, servername: isIP(s.imapHost) ? undefined : s.imapHost, port: s.imapPort, secure: s.imapTls,
      doSTARTTLS: s.imapTls ? undefined : true,
      auth: { user: s.username, pass: s.password },
      logger: false, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    });
    client.on("error", () => {});
    await client.connect();
    try {
      const folders = await client.list();
      const inbox = await client.status("INBOX", { messages: true, unseen: true });
      imap = t(`ok, ${folders.length} Ordner, ${inbox.messages ?? "?"} Mails im Posteingang, ${inbox.unseen ?? "?"} ungelesen`,
        `ok, ${folders.length} folders, ${inbox.messages ?? "?"} mails in the inbox, ${inbox.unseen ?? "?"} unread`);
      imapOk = true;
    } finally {
      await client.logout().catch(() => {});
    }
  } catch (e) {
    imap = `${t("fehlgeschlagen", "failed")}. ${short(e)}`;
  }

  let smtpOk = true;
  if (s.smtpHost) {
    const port = s.smtpPort || 587;
    try {
      const smtpIp = await resolvePublic(s.smtpHost);
      const implicitTls = port === 465;
      const tt = nodemailer.createTransport({
        host: smtpIp, port,
        secure: implicitTls,
        requireTLS: !implicitTls, // never log in over a plain connection
        auth: { user: s.username, pass: s.password },
        tls: { rejectUnauthorized: true, minVersion: "TLSv1.2", servername: isIP(s.smtpHost) ? undefined : s.smtpHost },
        connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 20_000,
      });
      await tt.verify(); // login only, nothing is sent
      tt.close();
      smtp = t("ok, Anmeldung erfolgreich", "ok, login successful");
    } catch (e) {
      smtpOk = false;
      const timedOut = /timeout|ETIMEDOUT|ECONNREFUSED/i.test(String((e as any)?.message || (e as any)?.code || ""));
      smtp = `${t("fehlgeschlagen", "failed")}. ${short(e)}` + (timedOut && port === 465
        ? t(" Port 465 ist bei vielen Server-Hostern gesperrt (z. B. Hetzner). Bitte Port 587 eintragen.", " Port 465 is blocked by many server hosts (e.g. Hetzner). Please use port 587.")
        : "");
    }
  }
  return { ok: imapOk && smtpOk, imap, smtp };
}
