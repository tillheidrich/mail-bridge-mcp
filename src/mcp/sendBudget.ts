import { getDb } from "../db/database.js";
import { getSendDailyLimit } from "../settings.js";

/**
 * Daily send limit per user. reserveSend() runs synchronously in one transaction (no await in between),
 * so parallel calls cannot all pass the check. A slot stays "pending" until settleSend(); a crash in
 * between keeps it counted (fail closed) until it ages out after 24 h.
 */
export function sentLast24h(userId: string): number {
  return (getDb().prepare(
    "SELECT COUNT(*) AS c FROM send_ledger WHERE user_id = ? AND ts > datetime('now', '-1 day')",
  ).get(userId) as { c: number }).c;
}

export function reserveSend(userId: string): { id: number; used: number; limit: number } {
  const db = getDb();
  return db.transaction(() => {
    const limit = getSendDailyLimit(userId);
    const used = sentLast24h(userId);
    if (limit > 0 && used >= limit) {
      throw new Error(`Daily send limit reached (${limit} in 24 h). Ask the user to raise it in the Mail Bridge dashboard — it takes effect immediately.`);
    }
    const id = Number(db.prepare("INSERT INTO send_ledger (user_id, state) VALUES (?, 'pending')").run(userId).lastInsertRowid);
    return { id, used, limit };
  }).immediate();
}

export function settleSend(id: number, sent: boolean): void {
  const db = getDb();
  if (sent) db.prepare("UPDATE send_ledger SET state = 'sent' WHERE id = ?").run(id);
  else db.prepare("DELETE FROM send_ledger WHERE id = ?").run(id);
}
