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

/**
 * Send safety (dashboard, per user). Both on by default.
 * - confirm: send_draft first returns a preview and a one-time code; the mail only goes out when the agent
 *   calls again with that code after the user said yes. This is a speed bump for the agent, not proof that a
 *   human confirmed: the server cannot see the chat.
 * - delay: seconds a confirmed mail waits in the outbox before it goes out; it can be taken back meanwhile
 *   (cancel_send or the dashboard). 0 = send at once.
 */
export const SEND_DELAY_DEFAULT = 10;
export const SEND_DELAY_MAX = 600;

export function getSendConfirm(userId: string): boolean {
  return getSetting(userId, "send_confirm") !== "0";
}

export function getSendDelay(userId: string): number {
  const raw = getSetting(userId, "send_delay_seconds");
  const n = raw === null ? SEND_DELAY_DEFAULT : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= SEND_DELAY_MAX ? n : SEND_DELAY_DEFAULT;
}

export { ACCESS_LEVELS, limitScopes, type AccessLevel } from "./mcp/sendRules.js";
import { ACCESS_LEVELS, type AccessLevel } from "./mcp/sendRules.js";

export function getAccessLevel(userId: string, accountId: string): AccessLevel {
  const v = getSetting(userId, `access:${accountId}`);
  return (ACCESS_LEVELS as string[]).includes(v || "") ? (v as AccessLevel) : "send";
}

export function setAccessLevel(userId: string, accountId: string, level: AccessLevel): void {
  if (!ACCESS_LEVELS.includes(level)) throw new Error("Unknown access level");
  setSetting(userId, `access:${accountId}`, level);
}

// ---------------------------------------------------------------- address lists (dashboard only, never via MCP)

import { parsePatterns } from "./mcp/addressRules.js";

function readList(userId: string, key: string): string[] {
  const raw = getSetting(userId, key);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Mail from these senders is invisible to agents in this mailbox. */
export function getHiddenSenders(userId: string, accountId: string): string[] {
  return readList(userId, `hidden_senders:${accountId}`);
}
export function setHiddenSenders(userId: string, accountId: string, text: string): string[] {
  const list = parsePatterns(text);
  setSetting(userId, `hidden_senders:${accountId}`, JSON.stringify(list));
  return list;
}

/** If not empty: drafts of this mailbox are only sent when every recipient matches. */
export function getAllowedRecipients(userId: string, accountId: string): string[] {
  return readList(userId, `allowed_recipients:${accountId}`);
}
export function setAllowedRecipients(userId: string, accountId: string, text: string): string[] {
  const list = parsePatterns(text);
  setSetting(userId, `allowed_recipients:${accountId}`, JSON.stringify(list));
  return list;
}

/** Per-mailbox admin switches (dashboard only). All off by default. */
export interface MailboxOptions { allowDelete: boolean; allowRawImap: boolean; allowAttachmentLinks: boolean }

export function getMailboxOptions(userId: string, accountId: string): MailboxOptions {
  const raw = getSetting(userId, `options:${accountId}`);
  let o: any = {};
  try { o = raw ? JSON.parse(raw) : {}; } catch { o = {}; }
  return { allowDelete: o.allowDelete === true, allowRawImap: o.allowRawImap === true, allowAttachmentLinks: o.allowAttachmentLinks === true };
}

export function setMailboxOptions(userId: string, accountId: string, o: MailboxOptions): void {
  setSetting(userId, `options:${accountId}`, JSON.stringify({ allowDelete: !!o.allowDelete, allowRawImap: !!o.allowRawImap, allowAttachmentLinks: !!o.allowAttachmentLinks }));
}
