import { getImapClient } from "../../imap/client.js";
import { checkPermission } from "../permissions.js";
import { hiddenFilter, assertVisible } from "../visibility.js";
import { fetchQuery, summarize } from "./listMessages.js";
import type { TokenContext } from "../../types.js";

export async function searchMessages(ctx: TokenContext, args: {
  folder?: string; query?: string; from?: string; to?: string;
  since?: string; before?: string; unseen?: boolean; limit?: number; includeBody?: boolean; cursor?: number;
  subject?: string; body?: string; flagged?: boolean; answered?: boolean; hasAttachment?: boolean;
}) {
  checkPermission(ctx.scopes, "mail:search");
  const client = await getImapClient(ctx.accountId);
  const folder = args.folder || "INBOX";
  const includeBody = args.includeBody || false;
  const limit = Math.min(Math.max(1, Math.floor(args.limit || 20)), 50);

  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const criteria: Record<string, unknown> = {};
    if (args.query) criteria.or = [{ subject: args.query }, { body: args.query }];
    if (args.from) criteria.from = args.from;
    if (args.to) criteria.to = args.to;
    if (args.since) criteria.since = new Date(`${args.since}T00:00:00Z`);
    if (args.before) criteria.before = new Date(`${args.before}T00:00:00Z`);
    if (args.unseen) criteria.seen = false;
    if (args.subject) criteria.subject = args.subject;
    if (args.body) criteria.body = args.body;
    if (args.flagged !== undefined) criteria.flagged = args.flagged;
    if (args.answered !== undefined) criteria.answered = args.answered;
    // Heuristic like most mail apps: mails with attachments are multipart/mixed
    if (args.hasAttachment) criteria.header = { "content-type": "multipart/mixed" };

    const result = await client.search(Object.keys(criteria).length > 0 ? criteria : { all: true }, { uid: true });
    const all = (Array.isArray(result) ? result : []).sort((a, b) => a - b);
    // Cursor: continue below the smallest UID of the previous page (stable while mail is moved away)
    const uids = args.cursor ? all.filter((u) => u < args.cursor!) : all;
    const selected = uids.slice(-limit);
    if (selected.length === 0) {
      return { messages: [], total: all.length, remaining: 0 };
    }

    const raw: any[] = [];
    for await (const msg of client.fetch(selected.join(","), fetchQuery(includeBody) as any, { uid: true })) {
      raw.push(msg);
    }
    raw.sort((a, b) => b.uid - a.uid);
    const hidden = hiddenFilter(ctx.userId, ctx.accountId);
    const messages = [];
    for (const msg of raw) if (!hidden(msg.envelope?.from)) messages.push(await summarize(msg, includeBody));
    const remaining = uids.length - selected.length;
    return { messages, total: all.length, returned: messages.length, remaining, nextCursor: remaining > 0 ? selected[0] : null };
  } finally {
    lock.release();
  }
}
