import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { simpleParser } from "mailparser";
import { ATTACHMENT_FETCH_BYTES } from "../../imap/parse.js";
import { getSignatures, pickSignature, getAliases, getFromName } from "../../settings.js";
import { escapeHtml } from "../../web/views/escapeHtml.js";
import { getAccount } from "../../imap/accounts.js";
import { getImapClient } from "../../imap/client.js";
import { findSpecialFolder } from "../folders.js";
import { inlineDataImages } from "../../imap/inlineImages.js";
import { checkPermission } from "../permissions.js";
import { hiddenFilter, assertVisible } from "../visibility.js";
import type { TokenContext } from "../../types.js";

/** Limits for attachments in drafts (A06: every service has bounds). */
const MAX_ATTACH_TOTAL = 25 * 1024 * 1024;
const MAX_BASE64_TOTAL = 10 * 1024 * 1024;
const MAX_ATTACH_COUNT = 20;

type DraftFile = { filename: string; content: Buffer; contentType?: string };

function safeName(n: string | undefined): string {
  const s = String(n || "").replace(/[\/\\\x00-\x1f\x7f]/g, "_").trim().slice(0, 200);
  return s || "attachment";
}

/**
 * Attachments come either as base64 from the agent (no URLs: the server never fetches what an agent names)
 * or are copied from a message in the same mailbox (forwarding an invoice, a contract, ...).
 */
async function collectAttachments(client: any, isHidden: (from: any[] | undefined) => boolean, args: {
  attachments?: { filename: string; contentType?: string; base64: string }[];
  attachFromMessage?: { folder?: string; uid: number; filenames?: string[] };
}): Promise<DraftFile[]> {
  const out: DraftFile[] = [];
  let total = 0;
  let fromAgent = 0;
  const add = (f: DraftFile, agent: boolean) => {
    total += f.content.length;
    if (agent) fromAgent += f.content.length;
    if (out.length >= MAX_ATTACH_COUNT) throw new Error(`At most ${MAX_ATTACH_COUNT} attachments per draft`);
    if (fromAgent > MAX_BASE64_TOTAL) throw new Error(`Uploaded attachments exceed ${MAX_BASE64_TOTAL / 1024 / 1024} MB`);
    if (total > MAX_ATTACH_TOTAL) throw new Error(`Attachments exceed ${MAX_ATTACH_TOTAL / 1024 / 1024} MB in total`);
    out.push(f);
  };

  for (const a of args.attachments || []) {
    const buf = Buffer.from(String(a.base64 || "").replace(/^data:[^,]*,/, ""), "base64");
    if (buf.length === 0) throw new Error(`Attachment '${a.filename}' is empty or not valid base64`);
    add({ filename: safeName(a.filename), content: buf, contentType: a.contentType || undefined }, true);
  }

  if (args.attachFromMessage) {
    const folder = args.attachFromMessage.folder || "INBOX";
    const uid = args.attachFromMessage.uid;
    let source: Buffer | undefined;
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const msg: any = await client.fetchOne(String(uid), { uid: true, size: true, envelope: true, source: { maxLength: ATTACHMENT_FETCH_BYTES } } as any, { uid: true });
      if (!msg) throw new Error(`Message ${uid} not found in ${folder}`);
      assertVisible(isHidden, msg.envelope?.from, uid);
      if ((msg.size ?? 0) > ATTACHMENT_FETCH_BYTES) throw new Error(`Message ${uid} is too large to copy attachments from`);
      source = msg.source;
    } finally {
      lock.release();
    }
    if (!source || source.length === 0) throw new Error(`Message ${uid} has no content`);
    const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
    const wanted = (args.attachFromMessage.filenames || []).map((s) => s.toLowerCase());
    const picked = (parsed.attachments || [])
      .filter((a) => a.filename && !(a as any).related) // inline images (logos in signatures) belong to the body, not files
      .filter((a) => wanted.length === 0 || wanted.includes(String(a.filename).toLowerCase()));
    if (picked.length === 0) throw new Error(`No matching attachments in message ${uid}`);
    for (const a of picked) add({ filename: safeName(a.filename), content: a.content, contentType: a.contentType }, false);
  }
  return out;
}
const ADDR = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/** imapflow returns the requested header lines as one Buffer → map name → values. */
function parseHeaders(buf: Buffer | undefined): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!buf) return out;
  const unfolded = buf.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    (out[k] ||= []).push(line.slice(i + 1).trim());
  }
  return out;
}

function addresses(list: any[] | undefined): string[] {
  return (list || []).map((a: any) => String(a?.address || "").toLowerCase()).filter((a) => ADDR.test(a));
}

/**
 * Store a draft in the account's Drafts folder (IMAP APPEND with \Draft). Nothing is sent:
 * The user reviews the draft in their own mail app and sends it (or allows send_draft).
 * When replying (replyTo), recipient, subject, threading headers and the sender alias are taken
 * from the original message, so the answer goes out from the address the mail was sent to.
 */
export async function createDraft(ctx: TokenContext, args: {
  to?: string; cc?: string; subject?: string; body: string; html?: string; from?: string; signature?: boolean | string;
  replyTo?: { folder?: string; uid: number }; replyAll?: boolean;
  forward?: { folder?: string; uid: number; includeAttachments?: boolean };
  attachments?: { filename: string; contentType?: string; base64: string }[];
  attachFromMessage?: { folder?: string; uid: number; filenames?: string[] };
}) {
  checkPermission(ctx.scopes, "mail:draft");
  const account = getAccount(ctx.accountId);
  if (!account) throw new Error("Account not found");
  const client = await getImapClient(ctx.accountId);
  const own = account.username.toLowerCase();

  let to = args.to?.trim() || "";
  let cc = args.cc?.trim() || "";
  let subject = args.subject?.trim() || "";
  let inReplyTo: string | undefined;
  let references: string | undefined;
  let originalRecipients: string[] = [];
  let deliveredTo: string[] = [];

  if (args.replyTo) {
    const folder = args.replyTo.folder || "INBOX";
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const msg: any = await client.fetchOne(String(args.replyTo.uid), { envelope: true, headers: ["references", "delivered-to", "x-original-to", "envelope-to"] }, { uid: true });
      if (!msg) throw new Error(`Message ${args.replyTo.uid} not found in ${folder}`);
      assertVisible(hiddenFilter(ctx.userId, ctx.accountId), msg.envelope?.from, args.replyTo.uid);
      const env = msg.envelope || {};
      originalRecipients = [...addresses(env.to), ...addresses(env.cc)];
      const replyTarget = addresses(env.replyTo).length ? addresses(env.replyTo) : addresses(env.from);
      if (!to) to = replyTarget.join(", ");
      if (!cc && args.replyAll) {
        cc = originalRecipients.filter((a) => a !== own && !replyTarget.includes(a)).join(", ");
      }
      if (!subject) {
        const s = String(env.subject || "");
        subject = /^(re|aw|antw)\s*:/i.test(s) ? s : `Re: ${s}`;
      }
      inReplyTo = env.messageId || undefined;
      const hdr = parseHeaders(msg.headers);
      deliveredTo = [...(hdr["delivered-to"] || []), ...(hdr["x-original-to"] || []), ...(hdr["envelope-to"] || [])]
        .flatMap((v) => v.split(","))
        .map((v) => v.replace(/[<>]/g, "").trim().toLowerCase())
        .filter((v) => ADDR.test(v));
      const refHeader = (hdr["references"] || []).join(" ");
      references = [refHeader, inReplyTo].filter(Boolean).join(" ").trim() || undefined;
    } finally {
      lock.release();
    }
  }

  // Forward: "Fwd:" subject, the original below the new text, its attachments attached (unless switched off)
  let forwardedText = "";
  if (args.forward) {
    if (args.replyTo) throw new Error("Use either replyTo or forward, not both");
    const folder = args.forward.folder || "INBOX";
    let source: Buffer | undefined;
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      const msg: any = await client.fetchOne(String(args.forward.uid), { uid: true, size: true, envelope: true, source: { maxLength: ATTACHMENT_FETCH_BYTES } } as any, { uid: true });
      if (!msg) throw new Error(`Message ${args.forward.uid} not found in ${folder}`);
      assertVisible(hiddenFilter(ctx.userId, ctx.accountId), msg.envelope?.from, args.forward.uid);
      if ((msg.size ?? 0) > ATTACHMENT_FETCH_BYTES) throw new Error(`Message ${args.forward.uid} is too large to forward from here`);
      source = msg.source;
    } finally {
      lock.release();
    }
    const o = await simpleParser(source || Buffer.alloc(0), { skipImageLinks: true, skipTextToHtml: true });
    const fmt = (v: any) => (v ? (Array.isArray(v) ? v.map((x: any) => x.text).join(", ") : v.text) : "");
    if (!subject) {
      const s0 = String(o.subject || "");
      subject = /^(fwd?|wg)\s*:/i.test(s0) ? s0 : `Fwd: ${s0}`;
    }
    forwardedText = [
      "---------- Forwarded message ----------",
      `From: ${fmt(o.from)}`,
      o.date ? `Date: ${o.date.toUTCString()}` : "",
      `Subject: ${o.subject || ""}`,
      `To: ${fmt(o.to)}`,
      fmt(o.cc) ? `Cc: ${fmt(o.cc)}` : "",
      "",
      (o.text || "").trim(),
    ].filter((l, i) => l !== "" || i === 6).join("\n");
    if (args.forward.includeAttachments !== false && !args.attachFromMessage) {
      const hasFiles = (o.attachments || []).some((a) => a.filename && !(a as any).related);
      if (hasFiles) args = { ...args, attachFromMessage: { folder, uid: args.forward.uid } };
    }
  }

  if (!to) throw new Error("Recipient missing: pass 'to' or 'replyTo'");
  if (!subject) throw new Error("Subject missing");

  // Sender: the login address or an alias the user listed for this mailbox in the dashboard. Headers of
  // the incoming mail (Delivered-To, To, Cc) only pick WHICH of these allowed addresses is used, so a
  // crafted mail cannot make a draft go out from a foreign address.
  const configured = getAliases(ctx.userId, ctx.accountId);
  // Some providers use a login name that is not an address (All-Inkl "m0…"): then the first alias is the address
  const ownAddress = ADDR.test(own) ? own : configured[0];
  if (!ownAddress) throw new Error("The login of this mailbox is not an email address. Add the mailbox's address as alias in the dashboard.");
  const allowed = new Set([ownAddress, ...configured]);
  let from = ownAddress;
  if (args.from) {
    const wanted = args.from.trim().toLowerCase();
    if (!allowed.has(wanted)) {
      throw new Error(`'from' must be ${ownAddress} or an alias listed for this mailbox in the dashboard (see list_accounts)`);
    }
    from = wanted;
  } else if (args.replyTo) {
    from = [...deliveredTo, ...originalRecipients].find((a) => allowed.has(a)) ?? ownAddress;
  }

  const files = await collectAttachments(client, hiddenFilter(ctx.userId, ctx.accountId), args);

  // Uniform signature of this mailbox (set with set_signature); plain text gets the usual "-- " separator
  let text = forwardedText ? `${args.body}\n\n${forwardedText}` : args.body;
  let html = args.html || undefined;
  if (args.signature !== false) {
    // true/undefined = the default signature of this mailbox, a string = the signature with that name
    const sig = pickSignature(getSignatures(ctx.userId, ctx.accountId), typeof args.signature === "string" ? args.signature : undefined);
    if (sig?.text) text = `${text}\n\n-- \n${sig.text}`;
    if (sig?.html) {
      html = html
        ? `${html}<br>${sig.html}`
        : `<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(args.body).replace(/\n/g, "<br>")}</div><br>${sig.html}`;
    }
  }
  if (html && forwardedText && !args.html) {
    html += `<br><div style="font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#444">${escapeHtml(forwardedText).replace(/\n/g, "<br>")}</div>`;
  }
  // Images embedded as data: URLs (logo in an Apple Mail signature) become inline attachments, as Apple Mail does
  const inline = html ? inlineDataImages(html) : { html, images: [] };
  html = inline.html;
  const fromName = (getFromName(ctx.userId, ctx.accountId) ?? process.env.DRAFT_FROM_NAME ?? "").trim();
  const raw = await new MailComposer({
    from: fromName ? { name: fromName, address: from } : from,
    to, cc: cc || undefined, subject, text, html,
    inReplyTo, references, date: new Date(),
    attachments: files.length || inline.images.length ? [...inline.images, ...files] : undefined,
  }).compile().build();

  const drafts = await findSpecialFolder(client, "drafts");
  if (!drafts) throw new Error("No Drafts folder found in this account");
  const res: any = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);

  return {
    success: true, savedTo: drafts, uid: res?.uid ?? null, from, to, cc: cc || null, subject, threaded: !!inReplyTo, forwarded: !!args.forward,
    attachments: files.map((f) => ({ filename: f.filename, bytes: f.content.length })), sent: false,
  };
}
