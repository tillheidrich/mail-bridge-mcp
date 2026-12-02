/** Lines from where on a sent mail quotes the mail it answers. */
const QUOTE_START = /^(>|-{2,}\s*(original|ursprüngliche)|am .{3,80} schrieb|on .{3,80} wrote|von:\s|from:\s)/i;

/** The own text of a sent mail: everything before the quoted original, trimmed, without empty lines at the end. */
function ownPart(text: string): string[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const cut = lines.findIndex((l) => QUOTE_START.test(l.trim()));
  const own = (cut >= 0 ? lines.slice(0, cut) : lines).map((l) => l.trimEnd());
  while (own.length && !own[own.length - 1].trim()) own.pop();
  return own;
}

/**
 * Guess the signature from the plain text of several sent mails: the longest block of last lines
 * (up to 15) that at least half of the mails share, and at least two of them. The block only grows
 * while every mail with the signature still matches. Works without AI and
 * finds only what really repeats; a greeting that changes per mail is not part of the result.
 */
export function guessSignature(texts: string[]): string | null {
  const tails = texts.map(ownPart).filter((l) => l.length > 0).map((l) => l.slice(-15));
  if (tails.length < 2) return null;
  const need = Math.max(2, Math.ceil(tails.length / 2));
  let best: string | null = null;
  let support = 0; // how many mails share the last line; a longer block must be shared by all of them
  for (let k = 1; k <= 15; k++) {
    const counts = new Map<string, number>();
    for (const t of tails) {
      if (t.length < k) continue;
      const key = t.slice(-k).join("\n");
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let found: string | null = null;
    for (const [key, n] of counts) if (n >= need && (!found || n > (counts.get(found) || 0))) found = key;
    if (!found) break;
    const n = counts.get(found)!;
    if (k === 1) support = n;
    else if (n < support) break; // e.g. a greeting that only some of the mails use
    best = found;
  }
  if (!best) return null;
  const sig = best.replace(/^\s*-- ?\n/, "").trim();
  return sig.length >= 3 ? sig : null;
}
