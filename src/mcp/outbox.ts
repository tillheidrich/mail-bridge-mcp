import { getDb } from "../db/database.js";
import { config } from "../config.js";
import { getAccount } from "../imap/accounts.js";
import { getAccessLevel } from "../settings.js";
import { parseAccountIds, type TokenContext } from "../types.js";
import { deliverDraft } from "./tools/sendDraft.js";
import { audit } from "./audit.js";

/**
 * Outbox: confirmed mails wait here for the undo window (or until their sendAt) and can be taken back.
 * Only references are stored (mailbox, draft UID, time). Right before sending, the worker checks again
 * that the connection still exists, may still send and may still use this mailbox; otherwise nothing goes out.
 * A row that was being sent when the process stopped is never retried automatically (it may have gone out).
 */
export interface OutboxRow {
  id: number; user_id: string; account_id: string; token_id: string; client_id: string; uid: number;
  send_at: string; state: string; created_at: string; finished_at: string | null; info: string | null;
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

function finish(id: number, state: "sent" | "failed" | "cancelled", info: string): void {
  getDb().prepare("UPDATE send_queue SET state = ?, info = ?, finished_at = ? WHERE id = ?")
    .run(state, info.slice(0, 500), new Date().toISOString(), id);
}

/** Why a queued mail may not go out any more, or null if it may. Fail closed. */
export function outboxBlocker(row: OutboxRow): string | null {
  if (!config.allowSend) return "sending is switched off on the server";
  const tok = getDb().prepare("SELECT * FROM oauth_tokens WHERE id = ?").get(row.token_id) as any;
  if (!tok || tok.revoked || tok.user_id !== row.user_id) return "the agent connection was removed";
  if (!String(tok.scopes).split(" ").includes("mail:send")) return "the connection may not send";
  const account = getAccount(row.account_id);
  if (!account || account.user_id !== row.user_id) return "the mailbox was removed";
  if (!tok.all_accounts && !parseAccountIds(tok).includes(row.account_id)) return "the connection may no longer use this mailbox";
  if (getAccessLevel(row.user_id, row.account_id) !== "send") return "sending is switched off for this mailbox";
  return null;
}

/** Claim one due row (pending → sending). Returns false if someone else got it first or it was cancelled. */
export function claimRow(id: number): boolean {
  return getDb().prepare("UPDATE send_queue SET state = 'sending' WHERE id = ? AND state = 'pending'").run(id).changes === 1;
}

async function processRow(row: OutboxRow): Promise<void> {
  if (!claimRow(row.id)) return;
  const ctx: TokenContext = { userId: row.user_id, accountId: row.account_id, accountIds: [row.account_id], scopes: [], clientId: row.client_id };
  const target = `uid=${row.uid} outbox=${row.id}`;
  const blocked = outboxBlocker(row);
  if (blocked) {
    finish(row.id, "failed", blocked);
    audit(ctx, "outbox_send", row.account_id, target, false);
    return;
  }
  try {
    const r: any = await deliverDraft(row.user_id, row.account_id, row.uid);
    finish(row.id, "sent", `messageId ${r.messageId || "?"}`);
    audit(ctx, "outbox_send", row.account_id, target, true);
  } catch (e: any) {
    finish(row.id, "failed", e?.message || String(e));
    audit(ctx, "outbox_send", row.account_id, target, false);
  }
}

export async function tickOutbox(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const due = getDb().prepare("SELECT * FROM send_queue WHERE state = 'pending' AND send_at <= ? ORDER BY send_at LIMIT 10")
      .all(new Date().toISOString()) as OutboxRow[];
    for (const row of due) await processRow(row);
  } catch (e: any) {
    console.error("Outbox:", e?.message);
  } finally {
    busy = false;
  }
}

export function startOutbox(): void {
  getDb().prepare("UPDATE send_queue SET state = 'failed', finished_at = ?, info = ? WHERE state = 'sending'")
    .run(new Date().toISOString(), "interrupted by a restart; check the Sent folder before sending again");
  timer = setInterval(() => void tickOutbox(), 2000);
  timer.unref();
}

export function stopOutbox(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Take a queued mail back. Only the owner, only while it is still waiting. */
export function cancelQueued(userId: string, id: number, accountIds?: string[]): { cancelled: boolean; state: string | null } {
  const db = getDb();
  const row = db.prepare("SELECT * FROM send_queue WHERE id = ? AND user_id = ?").get(id, userId) as OutboxRow | undefined;
  if (!row || (accountIds && !accountIds.includes(row.account_id))) return { cancelled: false, state: null };
  const ok = db.prepare("UPDATE send_queue SET state = 'cancelled', finished_at = ?, info = 'taken back' WHERE id = ? AND state = 'pending'")
    .run(new Date().toISOString(), id).changes === 1;
  return { cancelled: ok, state: ok ? "cancelled" : row.state };
}

export function listOutbox(userId: string, accountIds?: string[], limit = 30): OutboxRow[] {
  const rows = getDb().prepare("SELECT * FROM send_queue WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(userId, limit) as OutboxRow[];
  return accountIds ? rows.filter((r) => accountIds.includes(r.account_id)) : rows;
}
