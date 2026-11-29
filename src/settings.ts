import { getDb } from "./db/database.js";

/** Per-user settings changed in the dashboard (no redeploy needed). */
export function getSetting(userId: string, key: string): string | null {
  const row = getDb().prepare("SELECT value FROM user_settings WHERE user_id = ? AND key = ?").get(userId, key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSetting(userId: string, key: string, value: string): void {
  getDb().prepare(`
    INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(userId, key, value);
}

export interface Signature { text: string; html: string | null }

/** Signature per mailbox, appended by create_draft. Stored as setting `signature:<accountId>`. */
export function getSignature(userId: string, accountId: string): Signature | null {
  const raw = getSetting(userId, `signature:${accountId}`);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw);
    return typeof s?.text === "string" ? { text: s.text, html: typeof s.html === "string" ? s.html : null } : null;
  } catch {
    return null;
  }
}

export function setSignature(userId: string, accountId: string, sig: Signature): void {
  setSetting(userId, `signature:${accountId}`, JSON.stringify(sig));
}

/** Alias addresses the user allows as sender for a mailbox (dashboard). Mail to aliases arrives anyway. */
export function getAliases(userId: string, accountId: string): string[] {
  const raw = getSetting(userId, `aliases:${accountId}`);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function setAliases(userId: string, accountId: string, list: string[]): void {
  setSetting(userId, `aliases:${accountId}`, JSON.stringify(list.map((s) => s.toLowerCase())));
}

/** Max. mails an agent may send per 24 h. 0 = unlimited. Dashboard value wins over SEND_DAILY_LIMIT. */
export function getSendDailyLimit(userId: string): number {
  const raw = getSetting(userId, "send_daily_limit") ?? process.env.SEND_DAILY_LIMIT ?? "100";
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 100;
}

/** Display name in the From header of drafts, per mailbox. Falls back to DRAFT_FROM_NAME. */
export function getFromName(userId: string, accountId: string): string | null {
  return getSetting(userId, `fromname:${accountId}`);
}

export function setFromName(userId: string, accountId: string, name: string): void {
  setSetting(userId, `fromname:${accountId}`, name.replace(/[\r\n<>"]/g, "").trim().slice(0, 100));
}
