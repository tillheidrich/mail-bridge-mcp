/**
 * Pure rules for sending and per-mailbox permissions (no database, no config), so they are easy to test.
 */

/**
 * What agents may do per mailbox, on top of the permissions of their connection. The stricter one wins.
 * read: read and search · organize: + move and flag · draft: + drafts and signatures · send: + send.
 */
export type AccessLevel = "read" | "organize" | "draft" | "send";
export const ACCESS_LEVELS: AccessLevel[] = ["read", "organize", "draft", "send"];

const LEVEL_SCOPES: Record<AccessLevel, string[]> = {
  read: ["mail:folders", "mail:read", "mail:search"],
  organize: ["mail:folders", "mail:read", "mail:search", "mail:modify"],
  draft: ["mail:folders", "mail:read", "mail:search", "mail:modify", "mail:draft"],
  send: ["mail:folders", "mail:read", "mail:search", "mail:modify", "mail:draft", "mail:send"],
};

/** Token scopes narrowed to what the mailbox allows. Calendar scopes are not tied to a mailbox and stay. */
export function limitScopes(scopes: string[], level: AccessLevel): string[] {
  const allowed = new Set(LEVEL_SCOPES[level]);
  return scopes.filter((s) => !s.startsWith("mail:") || allowed.has(s));
}

const MAX_SCHEDULE_MS = 30 * 24 * 3600 * 1000;

/** Parse an optional send time. Past or too far ahead is an error, not silently "now". */
export function parseSendAt(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error("sendAt is not a valid date/time (ISO 8601, e.g. 2026-12-03T08:00:00+01:00)");
  if (ms < now - 60_000) throw new Error("sendAt lies in the past");
  if (ms > now + MAX_SCHEDULE_MS) throw new Error("sendAt may be at most 30 days ahead");
  return ms;
}
