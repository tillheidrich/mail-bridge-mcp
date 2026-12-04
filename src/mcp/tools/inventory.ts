import { getImapClient } from "../../imap/client.js";
import { hiddenFilter } from "../visibility.js";
import { checkPermission } from "../permissions.js";
import type { TokenContext } from "../../types.js";

/**
 * Read-only overview of one mailbox: every folder with message and unread counts, the server's IMAP
 * capabilities, and optionally the most frequent senders among the newest messages of one folder.
 * Nothing is marked as read; nothing is stored.
 */
export async function mailboxInventory(ctx: TokenContext, args: { topSendersFolder?: string; sampleSize?: number }) {
  checkPermission(ctx.scopes, "mail:folders");
  const client = await getImapClient(ctx.accountId);
  const list: any[] = await client.list();
  const folders = [];
  for (const f of list) {
    if (f.flags?.has?.("\\Noselect")) continue;
    try {
      const st: any = await client.status(f.path, { messages: true, unseen: true });
      folders.push({ path: f.path, specialUse: f.specialUse || null, messages: st.messages ?? null, unread: st.unseen ?? null });
    } catch {
      folders.push({ path: f.path, specialUse: f.specialUse || null, messages: null, unread: null, error: "status not available" });
    }
  }
  const caps = [...client.capabilities.keys()].filter((c) => /^(MOVE|UIDPLUS|SPECIAL-USE|CONDSTORE|QRESYNC|IDLE|ESEARCH|SORT|THREAD.*|LIST-STATUS|QUOTA)$/i.test(c));
  const out: any = {
    folders,
    totals: { messages: folders.reduce((a, f) => a + (f.messages || 0), 0), unread: folders.reduce((a, f) => a + (f.unread || 0), 0) },
    capabilities: caps,
    canBulkMove: client.capabilities.has("MOVE"),
  };
  // Trash on many hosts is emptied automatically after some days: point out folders that live under it
  const trash = list.find((f) => f.specialUse === "\\Trash");
  if (trash) {
    const sep = trash.delimiter || ".";
    const under = folders.filter((f) => f.path.startsWith(trash.path + sep));
    if (under.length) out.warning = `Folders inside Trash (${under.map((f) => f.path).join(", ")}): if the provider empties Trash automatically, these could be lost. Ask the user whether to move them out.`;
  }

  if (args.topSendersFolder) {
    checkPermission(ctx.scopes, "mail:read");
    const size = Math.min(Math.max(50, args.sampleSize ?? 1000), 5000);
    const lock = await client.getMailboxLock(args.topSendersFolder, { readOnly: true });
    try {
      const exists: number = (client.mailbox as any)?.exists ?? 0;
      const counts = new Map<string, { count: number; unread: number; name: string }>();
      if (exists > 0) {
        const range = `${Math.max(1, exists - size + 1)}:*`;
        const isHidden = hiddenFilter(ctx.userId, ctx.accountId);
        for await (const msg of client.fetch(range, { uid: true, envelope: true, flags: true } as any)) {
          if (isHidden(msg.envelope?.from)) continue;
          const a = msg.envelope?.from?.[0];
          const key = String(a?.address || "(unknown)").toLowerCase();
          const c = counts.get(key) || { count: 0, unread: 0, name: a?.name || "" };
          c.count++;
          if (!(msg.flags as Set<string>)?.has("\\Seen")) c.unread++;
          counts.set(key, c);
        }
      }
      out.topSenders = {
        folder: args.topSendersFolder, sampled: Math.min(size, exists),
        senders: [...counts.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 40)
          .map(([address, c]) => ({ address, name: c.name, count: c.count, unread: c.unread })),
      };
    } finally {
      lock.release();
    }
  }
  return out;
}

const BAD_SEGMENT = /^(\.|\.\.)$|[\x00-\x1f*%]/;

/** Create a folder (and subscribe it, so Apple Mail shows it). Idempotent. Not inside Trash or Spam. */
export async function createFolder(ctx: TokenContext, args: { path: string }) {
  checkPermission(ctx.scopes, "mail:modify");
  const client = await getImapClient(ctx.accountId);
  const list: any[] = await client.list();
  const sep = list.find((f) => f.delimiter)?.delimiter || "/";
  const path = args.path.trim();
  if (!path || path.length > 200) throw new Error("Folder name missing or too long");
  if (path.split(sep).some((seg) => !seg.trim() || BAD_SEGMENT.test(seg))) throw new Error(`Invalid folder name (use "${sep}" between levels)`);
  for (const f of list) {
    if ((f.specialUse === "\\Trash" || f.specialUse === "\\Junk") && (path === f.path || path.startsWith(f.path + sep))) {
      throw new Error("No new folders inside Trash or Spam");
    }
  }
  const existing = list.find((f) => f.path.toLowerCase() === path.toLowerCase());
  if (existing) return { path: existing.path, created: false, note: "Folder already exists" };
  const res: any = await client.mailboxCreate(path);
  try { await client.mailboxSubscribe(res?.path || path); } catch { /* not every server needs it */ }
  return { path: res?.path || path, created: true, separator: sep };
}
