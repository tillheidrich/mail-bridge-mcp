import { randomUUID } from "crypto";
import { assertPublicHost } from "../imap/hostCheck.js";
import { getCalendarPassword, type CalendarAccount } from "./accounts.js";

/**
 * Minimal CalDAV client (RFC 4791) for iCloud and similar servers, without extra dependencies.
 * A01/SSRF: the server only talks to CalDAV hosts on an allowlist (default: icloud.com), https only,
 * public addresses only, redirects followed manually with the same checks on every hop, timeouts
 * and a response size limit. The URL comes from the user's account settings, never from an agent.
 */

const MAX_RESPONSE = 8 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export function allowedCalHost(host: string): boolean {
  const list = (process.env.CALDAV_ALLOWED_HOSTS || "icloud.com").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const h = host.toLowerCase();
  return list.some((s) => h === s || h.endsWith("." + s));
}

export function checkCalUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("Invalid CalDAV URL"); }
  if (u.protocol !== "https:") throw new Error("CalDAV URL must use https");
  if (!allowedCalHost(u.hostname)) throw new Error(`CalDAV host ${u.hostname} is not allowed (CALDAV_ALLOWED_HOSTS)`);
  return u;
}

async function dav(account: CalendarAccount, url: string, method: string, body?: string, headers: Record<string, string> = {}) {
  let u = checkCalUrl(url);
  const auth = "Basic " + Buffer.from(`${account.username}:${getCalendarPassword(account)}`).toString("base64");
  for (let hop = 0; hop < 5; hop++) {
    checkCalUrl(u.toString());
    await assertPublicHost(u.hostname);
    const res = await fetch(u, {
      method,
      headers: { Authorization: auth, "User-Agent": "mail-bridge", ...(body ? { "Content-Type": headers["Content-Type"] || "application/xml; charset=utf-8" } : {}), ...headers },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("CalDAV redirect without location");
      u = new URL(loc, u);
      continue;
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_RESPONSE) throw new Error("CalDAV response too large");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_RESPONSE) throw new Error("CalDAV response too large");
    if (res.status === 401 || res.status === 403) throw new Error("Calendar login failed (check Apple ID and app-specific password)");
    if (res.status >= 400) throw new Error(`CalDAV ${method} failed with status ${res.status}`);
    return { status: res.status, text: buf.toString("utf8"), url: u };
  }
  throw new Error("Too many CalDAV redirects");
}

// --- tiny XML helpers (prefix-agnostic; CalDAV multistatus is simple and server-generated) ---
function blocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, "g");
  return [...xml.matchAll(re)].map((m) => m[1]);
}
function first(xml: string, tag: string): string | null {
  return blocks(xml, tag)[0] ?? null;
}
function unescapeXml(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#13;/g, "\r").replace(/&#10;/g, "\n").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
}
function hrefOf(xml: string | null): string | null {
  if (!xml) return null;
  const h = first(xml, "href");
  return h ? unescapeXml(h.trim()) : null;
}

const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:ic="http://apple.com/ns/ical/"';

export interface CalendarInfo { account: string; name: string; href: string; color: string | null }

const homeCache = new Map<string, { home: string; at: number }>();

async function calendarHome(account: CalendarAccount): Promise<string> {
  const cached = homeCache.get(account.id);
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.home;
  const p1 = await dav(account, account.base_url, "PROPFIND",
    `<?xml version="1.0"?><d:propfind ${NS}><d:prop><d:current-user-principal/></d:prop></d:propfind>`, { Depth: "0" });
  const principal = hrefOf(first(p1.text, "current-user-principal"));
  if (!principal) throw new Error("CalDAV: no principal found");
  const pUrl = new URL(principal, p1.url).toString();
  const p2 = await dav(account, pUrl, "PROPFIND",
    `<?xml version="1.0"?><d:propfind ${NS}><d:prop><c:calendar-home-set/></d:prop></d:propfind>`, { Depth: "0" });
  const home = hrefOf(first(p2.text, "calendar-home-set"));
  if (!home) throw new Error("CalDAV: no calendar home found");
  const homeUrl = new URL(home, p2.url).toString();
  homeCache.set(account.id, { home: homeUrl, at: Date.now() });
  return homeUrl;
}

export async function listCalendars(account: CalendarAccount): Promise<CalendarInfo[]> {
  const home = await calendarHome(account);
  const r = await dav(account, home, "PROPFIND",
    `<?xml version="1.0"?><d:propfind ${NS}><d:prop><d:displayname/><d:resourcetype/><c:supported-calendar-component-set/><ic:calendar-color/></d:prop></d:propfind>`,
    { Depth: "1" });
  const out: CalendarInfo[] = [];
  for (const resp of blocks(r.text, "response")) {
    const rt = first(resp, "resourcetype") || "";
    if (!/<(?:[\w-]+:)?calendar\b/.test(rt)) continue;
    const comps = first(resp, "supported-calendar-component-set");
    if (comps && !/VEVENT/.test(comps)) continue; // reminders/tasks lists
    const href = hrefOf(resp);
    if (!href) continue;
    out.push({
      account: account.label,
      name: unescapeXml((first(resp, "displayname") || "").trim()) || href,
      href: new URL(href, r.url).toString(),
      color: (first(resp, "calendar-color") || "").trim() || null,
    });
  }
  return out;
}

// --- iCalendar ---
function unfold(ics: string): string[] {
  return ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}
function icsUnescape(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}
function icsEscape(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}
function icsDate(value: string, params: string): { iso: string; allDay: boolean; tz: string | null } {
  const tz = /TZID=([^;:]+)/.exec(params)?.[1] ?? null;
  if (/^\d{8}$/.test(value)) return { iso: `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`, allDay: true, tz: null };
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!m) return { iso: value, allDay: false, tz };
  const base = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
  return { iso: m[7] ? base + "Z" : base, allDay: false, tz: m[7] ? "UTC" : tz };
}

export interface EventInfo {
  calendar: string; uid: string | null; title: string; start: string; end: string | null; allDay: boolean;
  timezone: string | null; location: string | null; description: string | null; status: string | null;
}

function parseEvents(ics: string, calendar: string): EventInfo[] {
  const out: EventInfo[] = [];
  let cur: Record<string, { v: string; p: string }> | null = null;
  for (const line of unfold(ics)) {
    if (line === "BEGIN:VEVENT") { cur = {}; continue; }
    if (line === "END:VEVENT") {
      if (cur && cur.DTSTART) {
        const s = icsDate(cur.DTSTART.v, cur.DTSTART.p);
        const e = cur.DTEND ? icsDate(cur.DTEND.v, cur.DTEND.p) : null;
        out.push({
          calendar,
          uid: cur.UID?.v ?? null,
          title: icsUnescape(cur.SUMMARY?.v ?? "(ohne Titel)"),
          start: s.iso, end: e?.iso ?? null, allDay: s.allDay, timezone: s.tz,
          location: cur.LOCATION ? icsUnescape(cur.LOCATION.v) : null,
          description: cur.DESCRIPTION ? icsUnescape(cur.DESCRIPTION.v).slice(0, 500) : null,
          status: cur.STATUS?.v ?? null,
        });
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const i = line.indexOf(":");
    if (i < 0) continue;
    const left = line.slice(0, i);
    const [name, ...params] = left.split(";");
    const key = name.toUpperCase();
    if (!(key in cur)) cur[key] = { v: line.slice(i + 1), p: params.join(";") };
  }
  return out;
}

function utcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export async function listEvents(account: CalendarAccount, cal: CalendarInfo, from: Date, to: Date): Promise<EventInfo[]> {
  const range = `start="${utcStamp(from)}" end="${utcStamp(to)}"`;
  const body = `<?xml version="1.0"?>
<c:calendar-query ${NS}>
  <d:prop><c:calendar-data><c:expand ${range}/></c:calendar-data></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;
  const r = await dav(account, cal.href, "REPORT", body, { Depth: "1" });
  const events: EventInfo[] = [];
  for (const data of blocks(r.text, "calendar-data")) events.push(...parseEvents(unescapeXml(data), cal.name));
  return events;
}

/** Offset of a time zone at a given instant, in ms (uses the runtime's ICU data). */
function tzOffsetMs(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - date.getTime();
}

/** "2026-12-01T10:00" (local in tz) or an ISO string with Z/offset → Date. */
export function parseWhen(value: string, tz: string): Date {
  const v = value.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(v)) {
    const d = new Date(v);
    if (isNaN(d.getTime())) throw new Error(`Invalid date/time '${value}'`);
    return d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  if (!m) throw new Error(`Invalid date/time '${value}' (use YYYY-MM-DD or YYYY-MM-DDTHH:MM)`);
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  let utc = guess - tzOffsetMs(new Date(guess), tz);
  const off2 = tzOffsetMs(new Date(utc), tz);
  utc = guess - off2;
  return new Date(utc);
}

export async function createEvent(account: CalendarAccount, cal: CalendarInfo, ev: {
  title: string; start: string; end?: string; allDay?: boolean; location?: string; description?: string; timezone?: string;
}) {
  const tz = ev.timezone || process.env.CALENDAR_TZ || "Europe/Berlin";
  const uid = `${randomUUID()}@mail-bridge`;
  let dtStart: string, dtEnd: string;
  if (ev.allDay) {
    const s = /^(\d{4})-(\d{2})-(\d{2})/.exec(ev.start);
    if (!s) throw new Error("All-day events need start as YYYY-MM-DD");
    const startDate = new Date(Date.UTC(+s[1], +s[2] - 1, +s[3]));
    const e = ev.end ? /^(\d{4})-(\d{2})-(\d{2})/.exec(ev.end) : null;
    // DTEND of an all-day event is exclusive: the day after the last day
    const endDate = e ? new Date(Date.UTC(+e[1], +e[2] - 1, +e[3]) + 86400_000) : new Date(startDate.getTime() + 86400_000);
    if (endDate <= startDate) throw new Error("End must not be before start");
    const d = (x: Date) => x.toISOString().slice(0, 10).replace(/-/g, "");
    dtStart = `DTSTART;VALUE=DATE:${d(startDate)}`;
    dtEnd = `DTEND;VALUE=DATE:${d(endDate)}`;
  } else {
    const start = parseWhen(ev.start, tz);
    const end = ev.end ? parseWhen(ev.end, tz) : new Date(start.getTime() + 60 * 60_000);
    if (end <= start) throw new Error("End must be after start");
    if (end.getTime() - start.getTime() > 14 * 86400_000) throw new Error("Events longer than 14 days are not created automatically");
    dtStart = `DTSTART:${utcStamp(start)}`;
    dtEnd = `DTEND:${utcStamp(end)}`;
  }
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mail-Bruecke//DE", "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${utcStamp(new Date())}`, dtStart, dtEnd,
    `SUMMARY:${icsEscape(ev.title.slice(0, 500))}`,
    ...(ev.location ? [`LOCATION:${icsEscape(ev.location.slice(0, 500))}`] : []),
    ...(ev.description ? [`DESCRIPTION:${icsEscape(ev.description.slice(0, 5000))}`] : []),
    "END:VEVENT", "END:VCALENDAR", "",
  ];
  const target = new URL(encodeURIComponent(uid.replace(/@/g, "-")) + ".ics", cal.href.endsWith("/") ? cal.href : cal.href + "/").toString();
  await dav(account, target, "PUT", lines.join("\r\n"), { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" });
  return { created: true, uid, calendar: cal.name, start: dtStart.split(":").pop(), end: dtEnd.split(":").pop(), timezone: ev.allDay ? null : tz };
}
