import type { ImapFlow } from "imapflow";
import { getImapClient } from "../../imap/client.js";
import { checkPermission } from "../permissions.js";
import { getMailboxOptions, getAccessLevel, getHiddenSenders } from "../../settings.js";
import { isHiddenSender } from "../addressRules.js";
import { protectionReason, type Candidate } from "../bulkRules.js";
import type { TokenContext } from "../../types.js";

let clientFor: (accountId: string) => Promise<ImapFlow> = getImapClient;
export function setDeleteClientProviderForTests(fn: (accountId: string) => Promise<ImapFlow>): void { clientFor = fn; }

/**
 * Permanent deletion, only if the user switched it on for this mailbox in the dashboard (off by default).
 * \Deleted + UID EXPUNGE on exactly these UIDs, never a folder-wide EXPUNGE (that would also remove other
 * apps' pending deletions). Without UIDPLUS nothing is deleted. Starred mail, drafts, anything that looks
 * like an invoice or contract and hidden senders are skipped. Without confirm=true only a preview is returned.
 * Idea and scoping follow mcp-email-server by Wh1isper (BSD-3-Clause).
 */
export async function deleteMessages(ctx: TokenContext, args: { folder?: string; uids: number[]; confirm?: boolean }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!getMailboxOptions(ctx.userId, ctx.accountId).allowDelete) {
    throw new Error("Permanent deletion is switched off for this mailbox. Use flag_message deleted=true (moves to Trash), or the user switches it on in the dashboard.");
  }
  if (getAccessLevel(ctx.userId, ctx.accountId) === "read") throw new Error("This mailbox is set to read only");
  const uids = [...new Set(args.uids)].filter((u) => Number.isInteger(u) && u > 0);
  if (!uids.length || uids.length > 100) throw new Error("1 to 100 UIDs per call");
  const folder = args.folder || "INBOX";
  const client = await clientFor(ctx.accountId);
  if (!client.capabilities.has("UIDPLUS")) throw new Error("This server has no UIDPLUS; deleting single messages safely is not possible there");
  const hidden = getHiddenSenders(ctx.userId, ctx.accountId);
  const lock = await client.getMailboxLock(folder);
  try {
    const eligible: number[] = [];
    const skipped: { uid: number; reason: string }[] = [];
    const seen = new Set<number>();
    for await (const msg of client.fetch(uids.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
      seen.add(msg.uid);
      const from = (msg.envelope?.from || []).map((a: any) => String(a.address || "")).filter(Boolean);
      if (isHiddenSender(hidden, from)) { skipped.push({ uid: msg.uid, reason: "not found" }); continue; }
      const cand: Candidate = { uid: msg.uid, fromAddresses: from, fromNames: [], to: [], subject: msg.envelope?.subject || "", flags: [...((msg.flags as Set<string>) || [])] };
      const why = protectionReason(cand);
      if (why) { skipped.push({ uid: msg.uid, reason: `protected: ${why}` }); continue; }
      eligible.push(msg.uid);
    }
    for (const u of uids) if (!seen.has(u)) skipped.push({ uid: u, reason: "not found" });
    if (!args.confirm) {
      return { folder, wouldDelete: eligible, skipped, confirmed: false,
        note: "Nothing deleted yet. Deleting is permanent and cannot be undone. Show this to the user; only after their OK call again with confirm=true." };
    }
    if (eligible.length) await client.messageDelete(eligible.join(","), { uid: true });
    return { folder, deleted: eligible, skipped, confirmed: true, note: "Deleted for good (UID EXPUNGE on these messages only)." };
  } finally {
    lock.release();
  }
}
