import { getImapClient } from "../../imap/client.js";
import { mapAddresses } from "../../imap/parse.js";
import { checkPermission } from "../permissions.js";
import { hiddenFilter } from "../visibility.js";
import { allowedAccounts, resolveAccount } from "../accountResolve.js";
import type { TokenContext } from "../../types.js";

/** "Was steht an?" — unread mail per account, newest first. One failing account does not break the rest. */
export async function triageOverview(ctx: TokenContext, args: { account?: string; perAccount?: number; days?: number }) {
  checkPermission(ctx.scopes, "mail:read");
  const accounts = args.account ? [resolveAccount(ctx, args.account)] : allowedAccounts(ctx);
  const perAccount = Math.min(Math.max(1, Math.floor(args.perAccount || 15)), 50);
  const since = new Date(Date.now() - Math.min(Math.max(1, Math.floor(args.days || 30)), 365) * 86400_000);

  const result = [];
  for (const a of accounts) {
    try {
      const client = await getImapClient(a.id);
      const lock = await client.getMailboxLock("INBOX", { readOnly: true });
      try {
        const unseen = ((await client.search({ seen: false }, { uid: true })) || []) as number[];
        const unanswered = ((await client.search({ answered: false, since }, { uid: true })) || []) as number[];
        const pick = unseen.slice(-perAccount);
        const messages: any[] = [];
        if (pick.length) {
          const isHidden = hiddenFilter(ctx.userId, a.id);
          for await (const m of client.fetch(pick.join(","), { envelope: true, flags: true, uid: true }, { uid: true })) {
            if (isHidden(m.envelope?.from)) continue;
            messages.push({
              uid: m.uid,
              from: mapAddresses(m.envelope?.from),
              to: mapAddresses(m.envelope?.to),
              subject: m.envelope?.subject || "(no subject)",
              date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
              flagged: m.flags?.has("\\Flagged") || false,
            });
          }
        }
        messages.sort((x, y) => String(y.date).localeCompare(String(x.date)));
        result.push({ account: a.username, label: a.label, unread: unseen.length, notAnsweredSince: { since: since.toISOString().slice(0, 10), count: unanswered.length }, newestUnread: messages });
      } finally {
        lock.release();
      }
    } catch (e: any) {
      result.push({ account: a.username, label: a.label, error: e?.message || String(e) });
    }
  }
  return { accounts: result };
}
