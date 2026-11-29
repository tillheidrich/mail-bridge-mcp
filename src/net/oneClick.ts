import https from "node:https";
import { lookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { isPrivate } from "../imap/hostCheck.js";

/**
 * RFC 2369 / RFC 8058 helpers for unsubscribing from newsletters.
 *
 * A10/SSRF: the URL comes from the List-Unsubscribe header of a mail in the user's mailbox, never
 * from the agent. Even so, the sender controls it, so the request is as narrow as possible:
 * https on port 443 only, no credentials in the URL, the DNS answer is checked and pinned for the
 * connection (no rebinding to private addresses), no redirects, a fixed body, 15 s timeout, and the
 * response body is discarded unread.
 */

export interface ListUnsubscribe {
  https: string[];
  mailto: string[];
  /** List-Unsubscribe-Post: List-Unsubscribe=One-Click is present (RFC 8058). */
  oneClick: boolean;
}

export function parseListUnsubscribe(header: string | undefined, postHeader: string | undefined): ListUnsubscribe {
  const out: ListUnsubscribe = { https: [], mailto: [], oneClick: false };
  if (!header) return out;
  for (const m of header.matchAll(/<([^>]{1,2000})>/g)) {
    const v = m[1].trim();
    if (/^https:\/\//i.test(v)) out.https.push(v);
    else if (/^mailto:/i.test(v)) out.mailto.push(v);
  }
  out.oneClick = /list-unsubscribe\s*=\s*one-click/i.test(postHeader || "");
  return out;
}

export interface MailtoTarget { to: string; subject: string; body: string }

const ADDR = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

export function parseMailto(raw: string): MailtoTarget | null {
  const m = /^mailto:([^?]*)(?:\?(.*))?$/i.exec(raw.trim());
  if (!m) return null;
  let to: string;
  try { to = decodeURIComponent(m[1]).trim(); } catch { return null; }
  // Exactly one recipient: an unsubscribe mail never goes to a list of addresses
  if (!ADDR.test(to)) return null;
  const q = new URLSearchParams(m[2] || "");
  // The newsletter sender chooses recipient and text, so neither may carry free text in the user's name:
  // the subject only if it looks like an unsubscribe command or list token, the body is always fixed.
  const wanted = (q.get("subject") || "").replace(/[\r\n]+/g, " ").trim();
  const subject = /^[\w\s.:#=+@-]{1,100}$/.test(wanted) ? wanted : "unsubscribe";
  const body = "unsubscribe";
  return { to, subject, body };
}

export function checkOneClickUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("Invalid unsubscribe URL"); }
  if (u.protocol !== "https:") throw new Error("Unsubscribe URL must use https");
  if (u.port && u.port !== "443") throw new Error("Unsubscribe URL must use the default https port");
  if (u.username || u.password) throw new Error("Unsubscribe URL must not contain credentials");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) throw new Error("Unsubscribe URL must use a host name, not an IP address");
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(host)) throw new Error("Unsubscribe URL points to a local host");
  return u;
}

/** Resolve, refuse private addresses, and hand exactly the checked addresses to the socket. */
function pinnedLookup(hostname: string, options: any, callback: any) {
  lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((a) => isPrivate(a.address))) {
      return callback(new Error(`${hostname} resolves to a private or local address`));
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export async function postOneClick(raw: string, timeoutMs = 15_000): Promise<{ status: number }> {
  const u = checkOneClickUrl(raw);
  const body = "List-Unsubscribe=One-Click";
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: "https:",
      hostname: u.hostname.replace(/^\[|\]$/g, ""),
      port: 443,
      path: u.pathname + u.search,
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
        "User-Agent": "mail-bridge (RFC 8058 one-click unsubscribe)",
      },
      lookup: pinnedLookup as any,
      timeout: timeoutMs,
      minVersion: "TLSv1.2",
    }, (res) => {
      clearTimeout(overall);
      resolve({ status: res.statusCode || 0 });
      res.destroy(); // the body is never read
    });
    // Overall deadline (the socket timeout alone only catches idle connections)
    const overall = setTimeout(() => req.destroy(new Error("Unsubscribe request timed out")), timeoutMs);
    req.on("timeout", () => req.destroy(new Error("Unsubscribe request timed out")));
    req.on("error", (e) => { clearTimeout(overall); reject(e); });
    req.end(body);
  });
}
