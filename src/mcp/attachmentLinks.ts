import { randomBytes } from "crypto";
import { simpleParser } from "mailparser";
import { getImapClient } from "../imap/client.js";
import { ATTACHMENT_FETCH_BYTES } from "../imap/parse.js";
import { config } from "../config.js";
import { checkPermission } from "./permissions.js";
import { getMailboxOptions } from "../settings.js";
import { hiddenFilter, assertVisible } from "./visibility.js";
import { pickAttachment, type ReadAttachmentArgs } from "./tools/readAttachment.js";
import type { TokenContext } from "../types.js";

/**
 * Download links for attachments, for the user (e.g. "send me the PDF" on the phone). Off by default,
 * switched on per mailbox in the dashboard. The file is kept in the server's MEMORY only, never on disk,
 * for at most LINK_TTL minutes, and only the logged-in owner can open the link. A restart drops all links.
 * Idea from download_attachment in mcp-email-server by Wh1isper (BSD-3-Clause); there the file goes to
 * the local disk, which suits a desktop server but not a remote one.
 */

const LINK_TTL_MS = 60 * 60_000;
const MAX_FILE = 25 * 1024 * 1024;
const MAX_TOTAL = 150 * 1024 * 1024;

interface Entry { userId: string; filename: string; contentType: string; data: Buffer; expires: number }
const links = new Map<string, Entry>();

function sweep(now = Date.now()) {
  for (const [k, v] of links) if (v.expires <= now) links.delete(k);
}
function totalBytes() {
  let n = 0;
  for (const v of links.values()) n += v.data.length;
  return n;
}

export async function createAttachmentLink(ctx: TokenContext, args: ReadAttachmentArgs) {
  checkPermission(ctx.scopes, "mail:read");
  if (!getMailboxOptions(ctx.userId, ctx.accountId).allowAttachmentLinks) {
    throw new Error("Download links are switched off for this mailbox. Use read_attachment, or the user switches links on in the dashboard.");
  }
  const client = await getImapClient(ctx.accountId);
  const folder = args.folder || "INBOX";
  let source: Buffer | undefined;
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const msg: any = await client.fetchOne(String(args.uid), { uid: true, size: true, envelope: true, source: { maxLength: ATTACHMENT_FETCH_BYTES } } as any, { uid: true });
    if (!msg) throw new Error(`Message UID ${args.uid} not found`);
    assertVisible(hiddenFilter(ctx.userId, ctx.accountId), msg.envelope?.from, args.uid);
    if ((msg.size ?? 0) > ATTACHMENT_FETCH_BYTES) throw new Error("Message is too large");
    source = msg.source;
  } finally {
    lock.release();
  }
  if (!source) throw new Error(`Message UID ${args.uid} has no content`);
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
  const { att } = pickAttachment(parsed.attachments || [], args);
  if (att.content.length > MAX_FILE) throw new Error("Attachment too large for a link (max 25 MB)");
  sweep();
  if (totalBytes() + att.content.length > MAX_TOTAL) throw new Error("Too many open download links right now; try again later");
  const token = randomBytes(24).toString("base64url");
  const expires = Date.now() + LINK_TTL_MS;
  links.set(token, {
    userId: ctx.userId, filename: (att.filename || "attachment").replace(/[\r\n"\\/]/g, "_").slice(0, 150),
    contentType: att.contentType || "application/octet-stream", data: att.content, expires,
  });
  return {
    url: `${config.baseUrl}/download/${token}`, filename: att.filename || null, size: att.content.length,
    expiresAt: new Date(expires).toISOString(),
    note: "Give this link to the user. It opens only for them when logged in to the dashboard, works for 60 minutes and is kept in memory, not on disk.",
  };
}

/** For the dashboard route: the file if the link exists, is still valid and belongs to this user. */
export function takeAttachmentLink(token: string, userId: string): Entry | null {
  sweep();
  const e = links.get(token);
  if (!e || e.userId !== userId) return null;
  return e;
}

export function clearAttachmentLinksForTests(): void { links.clear(); }
