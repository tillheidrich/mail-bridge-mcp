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

/**
 * Several named signatures per mailbox (e.g. "Privat" and "Dienstlich"), exactly one of them the default.
 * Stored as setting `signatures:<accountId>`. A mailbox that only has the old single signature
 * (`signature:<accountId>`) shows it as "Standard".
 */
export interface NamedSignature { name: string; text: string; html: string | null; isDefault: boolean }

export const MAX_SIGNATURES = 10;

export function getSignatures(userId: string, accountId: string): NamedSignature[] {
  const raw = getSetting(userId, `signatures:${accountId}`);
  let list: NamedSignature[] = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed
          .filter((s) => s && typeof s.name === "string" && typeof s.text === "string")
          .map((s) => ({ name: s.name, text: s.text, html: typeof s.html === "string" && s.html ? s.html : null, isDefault: s.isDefault === true }));
      }
    } catch { /* fall through to the old single signature */ }
  }
  if (list.length === 0) {
    const legacy = getSignature(userId, accountId);
    if (legacy?.text) list = [{ name: "Standard", text: legacy.text, html: legacy.html, isDefault: true }];
  }
  if (list.length && !list.some((s) => s.isDefault)) list[0].isDefault = true;
  let seen = false;
  for (const s of list) { if (s.isDefault && seen) s.isDefault = false; if (s.isDefault) seen = true; }
  return list;
}

/** Validate and store the full list. Throws with a readable message on invalid input. */
export function setSignatures(userId: string, accountId: string, list: NamedSignature[]): void {
  const clean = list.map((s) => ({
    name: s.name.replace(/[\r\n]/g, " ").trim().slice(0, 60),
    text: s.text.replace(/^\s*--\s*\n/, "").trim().slice(0, 5000),
    html: s.html?.trim() ? s.html.trim().slice(0, 100_000) : null,
    isDefault: s.isDefault,
  })).filter((s) => s.text);
  if (clean.length > MAX_SIGNATURES) throw new Error(`At most ${MAX_SIGNATURES} signatures per mailbox`);
  const names = new Set<string>();
  for (const s of clean) {
    if (!s.name) throw new Error("Every signature needs a name");
    const key = s.name.toLowerCase();
    if (names.has(key)) throw new Error(`Signature name used twice: ${s.name}`);
    names.add(key);
  }
  if (clean.length && !clean.some((s) => s.isDefault)) clean[0].isDefault = true;
  let seen = false;
  for (const s of clean) { if (s.isDefault && seen) s.isDefault = false; if (s.isDefault) seen = true; }
  setSetting(userId, `signatures:${accountId}`, JSON.stringify(clean));
  setSetting(userId, `signature:${accountId}`, ""); // the old single signature is now part of the list
}

/** The signature to use: by name (case-insensitive) or the default. Unknown name → error listing the names. */
export function pickSignature(list: NamedSignature[], name?: string): NamedSignature | null {
  if (list.length === 0) return null;
  if (!name) return list.find((s) => s.isDefault) ?? list[0];
  const hit = list.find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
  if (!hit) throw new Error(`No signature named "${name}". Available: ${list.map((s) => s.name).join(", ")}`);
  return hit;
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
