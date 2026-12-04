import { getImapClient } from "../../imap/client.js";
import { mapAddresses, parseMessage, PREVIEW_FETCH_BYTES } from "../../imap/parse.js";
import { threadIds, stripQuoted } from "../../imap/threadText.js";
import { hiddenFilter, assertVisible } from "../visibility.js";
import { checkPermission } from "../permissions.js";
import { findSpecialFolder } from "../folders.js";
import type { TokenContext } from "../../types.js";

const MAX_IDS = 40;
const MAX_MESSAGES = 30;

/**
 * The whole conversation a message belongs to, oldest first: matching mails from its folder, the inbox and
 * the Sent folder, found by Message-ID / References / In-Reply-To. Read-only (nothing is marked as read).
 * By default quoted earlier mails are cut from each body, so the thread is not read several times.
 */
export async function getThread(ctx: TokenContext, args: { folder?: string; uid: number; maxCharsPerMessage?: number; keepQuotes?: boolean }) {
  checkPermission(ctx.scopes, "mail:read");
  const client = await getImapClient(ctx.accountId);
  const folder = args.folder || "INBOX";
  const maxChars = Math.min(Math.max(args.maxCharsPerMessage ?? 3000, 200), 20_000);

  let start: any;
  {
    const lock = await client.getMailboxLock(folder, { readOnly: true });
    try {
      start = await client.fetchOne(String(args.uid), { uid: true, envelope: true, headers: ["references"] } as any, { uid: true });
    } finally {
      lock.release();
    }
  }
  if (!start) throw new Error(`Message ${args.uid} not found in ${folder}`);
  const isHidden = hiddenFilter(ctx.userId, ctx.accountId);
  assertVisible(isHidden, start.envelope?.from, args.uid);
  const refHeader = start.headers ? Buffer.from(start.headers).toString("utf8").replace(/\r?\n[ \t]+/g, " ").replace(/^references:\s*/i, "") : "";
  const { ids, root } = threadIds(start.envelope?.messageId, start.envelope?.inReplyTo, refHeader);
  if (!root) throw new Error("This message has no Message-ID; it cannot be matched to a thread");

  const folders = [...new Set([folder, "INBOX", await findSpecialFolder(client, "sent")].filter((f): f is string => !!f))];
  const criteria: any[] = [
    ...ids.slice(-MAX_IDS).map((id) => ({ header: { "message-id": id } })),
    { header: { references: root } },
    ...(start.envelope?.messageId ? [{ header: { "in-reply-to": start.envelope.messageId } }] : []),
  ];

  const found = new Map<string, any>();
  let more = false;
  for (const f of folders) {
    let lock;
    try {
      lock = await client.getMailboxLock(f, { readOnly: true });
    } catch {
      continue; // folder may not exist on this server
    }
    try {
      const uids = (await client.search(criteria.length > 1 ? { or: criteria } : criteria[0], { uid: true })) || [];
      const pickUids = uids.slice(-MAX_MESSAGES);
      if (uids.length > pickUids.length) more = true;
      if (pickUids.length === 0) continue;
      for await (const msg of client.fetch(pickUids.join(","), { uid: true, envelope: true, flags: true, source: { maxLength: PREVIEW_FETCH_BYTES } } as any, { uid: true })) {
        if (isHidden(msg.envelope?.from)) continue;
        const key = msg.envelope?.messageId || `${f}:${msg.uid}`;
        if (!found.has(key)) found.set(key, { folder: f, msg });
      }
    } finally {
      lock.release();
    }
  }

  const items = [...found.values()]
    .sort((a, b) => new Date(a.msg.envelope?.date || 0).getTime() - new Date(b.msg.envelope?.date || 0).getTime());
  if (items.length > MAX_MESSAGES) more = true;
  const messages = [];
  for (const { folder: f, msg } of items.slice(-MAX_MESSAGES)) {
    let body = "";
    let attachments: string[] = [];
    try {
      const parsed = await parseMessage(msg.source, 100_000);
      body = args.keepQuotes ? parsed.body : stripQuoted(parsed.body || "");
      attachments = parsed.attachments.map((a: any) => a.filename || a.contentType);
    } catch {
      body = "(could not extract body)";
    }
    messages.push({
      folder: f, uid: msg.uid,
      date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null,
      from: mapAddresses(msg.envelope?.from), to: mapAddresses(msg.envelope?.to), cc: mapAddresses(msg.envelope?.cc),
      subject: msg.envelope?.subject || "(no subject)",
      seen: (msg.flags as Set<string> | undefined)?.has("\\Seen") ?? null,
      body: body.length > maxChars ? `${body.slice(0, maxChars)}…` : body,
      ...(attachments.length ? { attachments } : {}),
      isStart: f === folder && msg.uid === args.uid,
    });
  }
  return { count: messages.length, olderMessagesOmitted: more, foldersSearched: folders, messages };
}
