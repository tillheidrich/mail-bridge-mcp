/**
 * Helpers for get_thread (pure functions, tested without a mail server).
 */

/** Message-IDs that make up a thread, from References, In-Reply-To and the message's own id. */
export function threadIds(messageId: string | null | undefined, inReplyTo: string | null | undefined, references: string | string[] | null | undefined): { ids: string[]; root: string | null } {
  const refList = (Array.isArray(references) ? references.join(" ") : references || "").match(/<[^<>\s]+>/g) || [];
  const all = [...refList, ...((inReplyTo || "").match(/<[^<>\s]+>/g) || []), ...((messageId || "").match(/<[^<>\s]+>/g) || [])];
  const ids = [...new Set(all)];
  return { ids, root: ids[0] ?? null };
}

const QUOTE_HEADER = [
  /^(am|on)\s.{3,200}\s(schrieb|wrote)\b.{0,200}:\s*$/i,
  /^-{2,}\s*(ursprüngliche nachricht|original message|weitergeleitete nachricht|forwarded message)\s*-{0,}\s*$/i,
];

/**
 * Remove what earlier mails of the thread already contain: lines starting with ">" and everything after a
 * typical quote header ("Am … schrieb …:", "On … wrote:", "-----Original Message-----", Outlook "Von:/Gesendet:").
 * Keeps the text if that would leave nothing.
 */
export function stripQuoted(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const tl = l.trim();
    if (QUOTE_HEADER.some((re) => re.test(tl))) break;
    // Outlook: "Von: …" followed by "Gesendet:"/"Sent:"/"Datum:" within the next lines
    if (/^(von|from):\s+\S/i.test(tl) && lines.slice(i + 1, i + 4).some((n) => /^(gesendet|sent|datum|date):\s/i.test(n.trim()))) break;
    if (tl.startsWith(">")) continue;
    out.push(l);
  }
  const result = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return result || text.trim();
}
