import { checkPermission } from "../permissions.js";
import { getCalendarAccountsByUser, type CalendarAccount } from "../../cal/accounts.js";
import { listCalendars, listEvents, createEvent, type CalendarInfo } from "../../cal/caldav.js";
import type { TokenContext } from "../../types.js";

async function allCalendars(ctx: TokenContext): Promise<{ acc: CalendarAccount; cal: CalendarInfo }[]> {
  const out: { acc: CalendarAccount; cal: CalendarInfo }[] = [];
  const accounts = getCalendarAccountsByUser(ctx.userId);
  if (accounts.length === 0) throw new Error("No calendar account configured (add one in the Mail Bridge dashboard)");
  for (const acc of accounts) {
    for (const cal of await listCalendars(acc)) out.push({ acc, cal });
  }
  return out;
}

function pick(cals: { acc: CalendarAccount; cal: CalendarInfo }[], name?: string) {
  if (!name) return cals;
  const k = name.trim().toLowerCase();
  const hit = cals.filter(({ cal }) => cal.name.toLowerCase() === k || cal.href === name);
  if (hit.length === 0) throw new Error(`Unknown calendar '${name}' — use list_calendars`);
  return hit;
}

export async function listCalendarsTool(ctx: TokenContext) {
  checkPermission(ctx.scopes, "cal:read");
  return { calendars: (await allCalendars(ctx)).map(({ cal }) => ({ name: cal.name, account: cal.account, color: cal.color })) };
}

export async function listEventsTool(ctx: TokenContext, args: { from?: string; to?: string; calendar?: string; limit?: number }) {
  checkPermission(ctx.scopes, "cal:read");
  const from = args.from ? new Date(args.from) : new Date();
  const to = args.to ? new Date(args.to) : new Date(from.getTime() + 7 * 86400_000);
  if (isNaN(from.getTime()) || isNaN(to.getTime())) throw new Error("Invalid from/to (use ISO dates)");
  if (to <= from) throw new Error("'to' must be after 'from'");
  if (to.getTime() - from.getTime() > 92 * 86400_000) throw new Error("At most 92 days per query");
  const limit = Math.min(Math.max(1, Math.floor(args.limit || 200)), 500);
  const events = [];
  for (const { acc, cal } of pick(await allCalendars(ctx), args.calendar)) {
    events.push(...(await listEvents(acc, cal, from, to)));
  }
  events.sort((a, b) => a.start.localeCompare(b.start));
  return { from: from.toISOString(), to: to.toISOString(), count: events.length, events: events.slice(0, limit), truncated: events.length > limit };
}

export async function createEventTool(ctx: TokenContext, args: {
  calendar: string; title: string; start: string; end?: string; allDay?: boolean; location?: string; description?: string; timezone?: string;
}) {
  checkPermission(ctx.scopes, "cal:write");
  const [hit] = pick(await allCalendars(ctx), args.calendar);
  return createEvent(hit.acc, hit.cal, args);
}
