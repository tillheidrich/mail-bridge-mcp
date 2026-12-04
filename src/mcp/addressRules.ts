/**
 * Address lists set by the user in the dashboard (pure functions, no config, no database).
 *
 * - Allowed recipients: if the list is not empty, a draft is only sent when every recipient matches.
 * - Hidden senders: mail from matching senders is invisible to agents (not listed, not read, not changed).
 *
 * Patterns: an exact address (anna@example.org), a domain (example.org = *@example.org) or a glob with
 * * and ? (*@*.example.org). Case-insensitive, matched against the address only, never the display name.
 * Idea and semantics follow mcp-email-server by Wh1isper (BSD-3-Clause), reimplemented here.
 */

export const MAX_PATTERNS = 200;

/** Parse dashboard text (one entry per line, or separated by commas/spaces). Throws on invalid entries. */
export function parsePatterns(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const p = raw.trim().toLowerCase();
    if (!p) continue;
    if (p.length > 254) throw new Error(`Entry too long: ${p.slice(0, 40)}…`);
    let pattern = p;
    if (!p.includes("@")) {
      if (!/^[a-z0-9*?.-]+\.[a-z0-9*?-]+$/.test(p)) throw new Error(`Not an address or domain: ${p}`);
      pattern = `*@${p}`;
    }
    if (!/^[^\s@]+@[^\s@]+$/.test(pattern)) throw new Error(`Not an address or domain: ${p}`);
    if (pattern === "*@*" || pattern === "*@*.*") throw new Error("A pattern for every address is not allowed here; leave the list empty instead");
    if (!out.includes(pattern)) out.push(pattern);
  }
  if (out.length > MAX_PATTERNS) throw new Error(`At most ${MAX_PATTERNS} entries`);
  return out;
}

function globToRegex(pattern: string): RegExp {
  let re = "^";
  for (const ch of pattern) {
    if (ch === "*") re += "[^\\s@]*";
    else if (ch === "?") re += "[^\\s@]";
    else re += ch.replace(/[.+^${}()|[\]\\/-]/g, "\\$&");
  }
  return new RegExp(`${re}$`, "i");
}

/** Does the address match the pattern? "*" never crosses the @, so *@example.com does not match a@example.com.evil. */
export function matchesPattern(pattern: string, address: string): boolean {
  const a = (address || "").trim().toLowerCase();
  if (!a.includes("@")) return false;
  const [pl, pd] = splitAt(pattern.toLowerCase());
  const [al, ad] = splitAt(a);
  return globToRegex(pl).test(al) && globToRegex(pd).test(ad);
}

function splitAt(s: string): [string, string] {
  const i = s.lastIndexOf("@");
  return [s.slice(0, i), s.slice(i + 1)];
}

export function matchesAny(patterns: string[], address: string): boolean {
  return patterns.some((p) => matchesPattern(p, address));
}

/** Hidden if any sender address matches. More than one From address with an active list: hidden (fail closed). */
export function isHiddenSender(patterns: string[], fromAddresses: (string | undefined | null)[]): boolean {
  if (!patterns.length) return false;
  const list = fromAddresses.map((a) => (a || "").toLowerCase()).filter(Boolean);
  if (list.length > 1) return true;
  return list.some((a) => matchesAny(patterns, a));
}

/** Recipients that the allowlist does not cover (empty list = no restriction). */
export function disallowedRecipients(patterns: string[], recipients: string[]): string[] {
  if (!patterns.length) return [];
  return recipients.filter((r) => !matchesAny(patterns, r));
}
