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
  if (args.forward && typeof args.forward === "object") parts.push(`forward-uid=${args.forward.uid}`);
  if (typeof args.queueId === "number") parts.push(`outbox=${args.queueId}`);
  if (typeof args.planId === "string") parts.push(`plan=${args.planId.slice(0, 8)}`);
  if (typeof args.jobId === "number") parts.push(`job=${args.jobId}`);
  if (typeof args.ruleId === "number") parts.push(`rule=${args.ruleId}`);
  if (typeof args.state === "string") parts.push(`state=${args.state}`);
  if (typeof args.action === "string") parts.push(`action=${args.action}`);
  if (typeof args.path === "string") parts.push(`path=${args.path.slice(0, 80)}`);
  if (typeof args.confirmToken === "string") parts.push("confirmed");
  if (typeof args.sendAt === "string") parts.push(`at=${args.sendAt.slice(0, 25)}`);
  return parts.length ? parts.join(" ") : null;
}
