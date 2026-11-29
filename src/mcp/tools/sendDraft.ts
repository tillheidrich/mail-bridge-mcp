import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser } from "mailparser";
import type { AddressObject } from "mailparser";
import { isIP } from "net";
import { getAccount, getAccountPassword } from "../../imap/accounts.js";
import { getImapClient } from "../../imap/client.js";
import { resolvePublic } from "../../imap/hostCheck.js";
import { ATTACHMENT_FETCH_BYTES } from "../../imap/parse.js";
import { checkPermission } from "../permissions.js";
import { getAliases } from "../../settings.js";
import { reserveSend, settleSend } from "../sendBudget.js";
import { findSpecialFolder } from "../folders.js";
import type { TokenContext } from "../../types.js";

/** Drafts being sent right now (account:uid). A second parallel call for the same draft is refused. */
const inFlight = new Set<string>();

function addrs(a: AddressObject | AddressObject[] | undefined): string[] {
  if (!a) return [];
  const arr = Array.isArray(a) ? a : [a];
  return arr.flatMap((o) => o.value.map((v) => v.address || "")).filter(Boolean);
}

/**
 * The only way an agent sends mail. It sends a message that already exists in the Drafts folder AND
 * carries the \Draft flag — written by the agent with create_draft or by the user in their mail app —
 * so what goes out is exactly what the user can see beforehand.
 * - Sender: only the login address or an alias listed for this mailbox in the dashboard.
 * - Bcc goes into the SMTP envelope only, never into headers or the Sent copy.
 * - Daily limit: a slot is reserved before any network call.
 * - Afterwards the draft is moved to Trash (never deleted for good).
 * Fail closed on everything unclear.
 */
export async function sendDraft(ctx: TokenContext, args: { uid: number }) {
  checkPermission(ctx.scopes, "mail:send");
  const account = getAccount(ctx.accountId);
  if (!account) throw new Error("Account not found");
  if (!account.smtp_host) throw new Error("SMTP not configured for this account");

  const key = `${ctx.accountId}:${args.uid}`;
  if (inFlight.has(key)) throw new Error(`Draft ${args.uid} is already being sent`);
  inFlight.add(key);
  let slot: { id: number; used: number; limit: number };
  try {
    slot = reserveSend(ctx.userId); // synchronous: parallel calls cannot overrun the limit
  } catch (e) {
    inFlight.delete(key);
    throw e;
  }
  let sent = false;
  let claimed = false;
  let claimFolder = "";
  let claimClient: any = null;
  try {
    const client = await getImapClient(ctx.accountId);
    const drafts = await findSpecialFolder(client, "drafts");
    if (!drafts) throw new Error("No Drafts folder found in this account");

    let source: Buffer | undefined;
    const lock = await client.getMailboxLock(drafts, { readOnly: true });
    try {
      const msg: any = await client.fetchOne(String(args.uid), { uid: true, size: true, flags: true, source: { maxLength: ATTACHMENT_FETCH_BYTES } } as any, { uid: true });
      if (!msg) throw new Error(`Draft ${args.uid} not found in ${drafts}`);
      if (!msg.flags?.has("\\Draft")) throw new Error(`Message ${args.uid} in ${drafts} is not marked as a draft and is not sent`);
      if ((msg.size ?? 0) > ATTACHMENT_FETCH_BYTES) throw new Error("Draft is too large to send from here");
      source = msg.source;
    } finally {
      lock.release();
    }
    if (!source || source.length === 0) throw new Error("Draft has no content");

    const p = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
    const to = addrs(p.to), cc = addrs(p.cc), bcc = addrs(p.bcc);
    const recipients = [...new Set([...to, ...cc, ...bcc])];
    if (recipients.length === 0) throw new Error("Draft has no recipient");
    if (recipients.length > 50) throw new Error("Draft has more than 50 recipients; the user has to send it from their mail app");
    if (!p.subject) throw new Error("Draft has no subject");

    // Sender must be the mailbox itself or an alias the user listed in the dashboard
    const own = account.username.toLowerCase();
    const allowed = new Set([own, ...getAliases(ctx.userId, ctx.accountId)]);
    const fromHeader = addrs(p.from);
    if (fromHeader.length > 1) throw new Error("Draft has more than one sender");
    const from = (fromHeader[0] || own).toLowerCase();
    if (!allowed.has(from)) {
      throw new Error(`Sender ${from} is neither this mailbox nor an alias listed for it in the dashboard; not sent`);
    }
    const fromName = p.from?.value?.[0]?.name || undefined;

    const mail = {
      from: fromName ? { name: fromName, address: from } : from,
      to: p.to ? (Array.isArray(p.to) ? p.to.map((t) => t.text).join(", ") : p.to.text) : undefined,
      cc: p.cc ? (Array.isArray(p.cc) ? p.cc.map((t) => t.text).join(", ") : p.cc.text) : undefined,
      subject: p.subject,
      text: p.text || undefined,
      html: typeof p.html === "string" ? p.html : undefined,
      inReplyTo: p.inReplyTo,
      references: Array.isArray(p.references) ? p.references.join(" ") : p.references,
      attachments: (p.attachments || []).map((a) => ({
        filename: a.filename, content: a.content, contentType: a.contentType, cid: a.cid, contentDisposition: a.contentDisposition as any,
      })),
      date: new Date(),
    };

    // Claim the draft: take away its \Draft flag before sending, so a retry or a second call cannot
    // send it again. If sending fails, the flag is put back (see finally).
    {
      const lc = await client.getMailboxLock(drafts);
      try { await client.messageFlagsRemove(String(args.uid), ["\\Draft"], { uid: true }); } finally { lc.release(); }
      claimed = true; claimFolder = drafts; claimClient = client;
    }

    // Connect to the checked address; the host name is used for SNI and the certificate check
    const smtpIp = await resolvePublic(account.smtp_host);
    const implicitTls = account.smtp_port === 465;
    const transport = nodemailer.createTransport({
      host: smtpIp,
      port: account.smtp_port,
      secure: implicitTls,
      requireTLS: !implicitTls, // never log in over a plain connection
      auth: { user: account.username, pass: getAccountPassword(account) },
      tls: { rejectUnauthorized: true, minVersion: "TLSv1.2", servername: isIP(account.smtp_host) ? undefined : account.smtp_host },
      connectionTimeout: 30_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });

    // Bcc only in the envelope, never in the headers that recipients see
    const info = await transport.sendMail({ ...mail, envelope: { from, to: recipients } });
    sent = true;

    let savedToSent: string | false = false;
    try {
      const raw = await new MailComposer({ ...mail, messageId: info.messageId }).compile().build();
      const sentFolder = await findSpecialFolder(client, "sent");
      if (sentFolder) {
        await client.append(sentFolder, raw, ["\\Seen"]);
        savedToSent = sentFolder;
      }
    } catch (e: any) {
      console.warn(`Could not save sent mail to IMAP: ${e?.message}`);
    }

    // Move the draft to Trash (only that one message, only with a real IMAP MOVE)
    let draftMovedTo: string | null = null;
    try {
      const trash = await findSpecialFolder(client, "trash");
      if (trash && client.capabilities.has("MOVE")) {
        const l2 = await client.getMailboxLock(drafts);
        try {
          if (await client.messageMove(String(args.uid), trash, { uid: true })) draftMovedTo = trash;
        } finally {
          l2.release();
        }
      }
    } catch (e: any) {
      console.warn(`Sent, but could not move draft ${args.uid} to Trash: ${e?.message}`);
    }

    return {
      success: true, sent: true, messageId: info.messageId, accepted: info.accepted, rejected: info.rejected,
      from, to, cc, bccCount: bcc.length, subject: p.subject, attachments: mail.attachments.length,
      savedToSent, draftMovedTo, draftLeftInDrafts: !draftMovedTo,
      sentLast24h: slot.used + 1, dailyLimit: slot.limit || "unlimited",
    };
  } finally {
    settleSend(slot.id, sent);
    if (claimed && !sent) {
      // Not sent: the message becomes a normal draft again
      try {
        const lr = await claimClient.getMailboxLock(claimFolder);
        try { await claimClient.messageFlagsAdd(String(args.uid), ["\\Draft"], { uid: true }); } finally { lr.release(); }
      } catch (e: any) {
        console.warn(`Could not restore the \\Draft flag of ${args.uid}: ${e?.message}`);
      }
    }
    inFlight.delete(key);
  }
}
