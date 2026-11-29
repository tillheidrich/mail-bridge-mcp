import { getDb } from "../db/database.js";
import type { TokenContext } from "../types.js";

/** Record which agent did what — metadata only, never message contents (A09). */
export function audit(ctx: TokenContext, tool: string, accountId: string | null, target: string | null, ok: boolean): void {
  try {
    getDb().prepare("INSERT INTO audit_log (user_id, client_id, account_id, tool, target, ok) VALUES (?, ?, ?, ?, ?, ?)")
      .run(ctx.userId, ctx.clientId, accountId, tool, target ? target.slice(0, 300) : null, ok ? 1 : 0);
  } catch (e: any) {
    console.error("Audit log write failed:", e?.message);
  }
}

/** Short, content-free description of a call's target (folder, UIDs, destination). */
export function describeTarget(args: any): string | null {
  if (!args || typeof args !== "object") return null;
  const parts: string[] = [];
  if (typeof args.folder === "string") parts.push(`folder=${args.folder}`);
  if (typeof args.uid === "number") parts.push(`uid=${args.uid}`);
  if (Array.isArray(args.uids)) parts.push(`uids=${args.uids.slice(0, 10).join(",")}`);
  if (typeof args.destination === "string") parts.push(`to-folder=${args.destination}`);
  if (args.replyTo && typeof args.replyTo === "object") parts.push(`reply-to-uid=${args.replyTo.uid}`);
  if (typeof args.calendar === "string") parts.push(`calendar=${args.calendar}`);
  return parts.length ? parts.join(" ") : null;
}
