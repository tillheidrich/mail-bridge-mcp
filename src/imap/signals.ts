/**
 * Extra signals for read_message (pure functions): sender authentication, links and calendar invitations.
 * Ideas from mcp-email-server by Wh1isper (BSD-3-Clause), reimplemented here.
 * Links are returned as data only; the server never opens them.
 */

export interface AuthResult { spf: string | null; dkim: string | null; dmarc: string | null; by: string | null }

/**
 * Result of the sender checks from the topmost Authentication-Results header, which the receiving
 * provider adds. Lower headers can be forged by the sender and are ignored.
 */
export function authResults(headerValues: string[]): AuthResult | null {
  const top = headerValues.find((h) => h && h.trim());
  if (!top) return null;
  const text = top.replace(/\s+/g, " ");
  const pick = (k: string) => new RegExp(`\\b${k}=([a-z]+)`, "i").exec(text)?.[1]?.toLowerCase() ?? null;
  const by = /^\s*([a-z0-9.-]+\.[a-z]{2,})\s*[;(]/i.exec(text)?.[1]?.toLowerCase() ?? null;
  return { spf: pick("spf"), dkim: pick("dkim"), dmarc: pick("dmarc"), by };
}

/**
 * A short verdict for the agent. DMARC decides when it is there (a real Amazon mail can show
 * spf=permerror at the receiving provider and still pass DKIM and DMARC). Without DMARC, a hard
 * SPF or DKIM fail counts as fail. Errors in the check itself (permerror, temperror) are not a fail.
 */
export function authVerdict(a: AuthResult | null): "pass" | "fail" | "unknown" {
  if (!a) return "unknown";
  if (a.dmarc === "pass") return "pass";
  if (a.dmarc === "fail") return "fail";
  if (a.spf === "fail" || a.dkim === "fail") return "fail";
  return "unknown";
}

const MAX_LINKS = 50;

/** http(s) and mailto links from the HTML (href) and the text, without duplicates. */
export function extractLinks(html: string | null | undefined, text: string | null | undefined): string[] {
  const out: string[] = [];
  const add = (u: string) => {
    const v = u.trim().replace(/&amp;/gi, "&").replace(/[)\].,;:!?'"»>]+$/, "");
    if (v.length > 500 || !/^(https?:\/\/|mailto:)/i.test(v)) return;
    if (!out.includes(v) && out.length < MAX_LINKS) out.push(v);
  };
  if (html) {
    const re = /href\s*=\s*["']([^"'\s>]{1,600})["']/gi;
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = re.exec(html.slice(0, 2_000_000))) && n++ < 2000) add(m[1]);
  }
  if (text) {
    const re = /(?:https?:\/\/|mailto:)[^\s<>"']{1,500}/gi;
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = re.exec(text.slice(0, 2_000_000))) && n++ < 2000) add(m[0]);
  }
  return out;
}

export interface Invitation {
  method: string | null; title: string; start: string | null; end: string | null; location: string | null;
  organizer: string | null; uid: string | null; status: string | null;
}

function icsDate(v: string | undefined): string | null {
  if (!v) return null;
  if (/^\d{8}$/.test(v)) return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7]}` : v;
}

const unescapeIcs = (v: string) => v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");

/** Events from a text/calendar part (invitations). At most 10. */
export function parseInvitations(ics: string): Invitation[] {
  const lines = ics.slice(0, 500_000).replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const method = lines.find((l) => /^METHOD:/i.test(l))?.slice(7).trim().toUpperCase() || null;
  const out: Invitation[] = [];
  let cur: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = {}; continue; }
    if (line === "END:VEVENT") {
      if (cur) out.push({
        method, title: unescapeIcs(cur.SUMMARY || "(no title)").slice(0, 300),
        start: icsDate(cur.DTSTART), end: icsDate(cur.DTEND),
        location: cur.LOCATION ? unescapeIcs(cur.LOCATION).slice(0, 300) : null,
        organizer: cur.ORGANIZER ? cur.ORGANIZER.replace(/^mailto:/i, "").slice(0, 200) : null,
        uid: cur.UID?.slice(0, 200) ?? null, status: cur.STATUS ?? null,
      });
      cur = null;
      if (out.length >= 10) break;
      continue;
    }
    if (!cur) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i).split(";")[0].toUpperCase();
    if (!(key in cur)) cur[key] = line.slice(i + 1);
  }
  return out;
}
