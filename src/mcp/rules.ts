import { createHash } from "crypto";
import type { ImapFlow } from "imapflow";
import { getDb } from "../db/database.js";
import { getImapClient } from "../imap/client.js";
import { getAccount } from "../imap/accounts.js";
import { getAccessLevel, getHiddenSenders } from "../settings.js";
import { isHiddenSender } from "./addressRules.js";
import type { TokenContext } from "../types.js";
import { checkPermission } from "./permissions.js";
import { assertNotDrafts } from "./folders.js";
import { resolveFolder } from "./bulk.js";
import {
  matches, protectionReason, assertSpecific, assertActions, chunk,
  type BulkMatch, type BulkActions, type Candidate,
} from "./bulkRules.js";

/**
 * Standing rules for NEW mail, run by the server every few minutes, independent of any chat.
 *
 * - Agents may create, change, simulate ("shadow"), pause and archive rules. Only the user can activate a
 *   rule, in the dashboard (logged-in session + CSRF). Activation is bound to the exact version shown there;
 *   any later change makes the rule a draft again, so a wider filter always needs a new approval.
 * - A rule only ever sees mail that arrives after it was activated or simulated (a checkpoint UID per rule).
 *   Old mail is cleaned up separately with preview_bulk_action / apply_bulk_action.
 * - Same protection as bulk actions: starred, drafts, invoice/contract words are never touched.
 *   Actions: mark as read and/or move with IMAP MOVE; Trash is allowed (undoable, never expunged), Spam and Drafts are not.
 * - Stored: the rule itself, counts and UIDs of acted mail (for later undo), never subjects or content.
 */

let clientFor: (accountId: string) => Promise<ImapFlow> = getImapClient;
export function setRuleClientProviderForTests(fn: (accountId: string) => Promise<ImapFlow>): void { clientFor = fn; }

type Row = Record<string, any>;
const nowIso = () => new Date().toISOString();
export type RuleState = "draft" | "shadow" | "active" | "paused" | "archived";
const MAX_PER_RUN = 1000;

export function ruleHash(r: Row): string {
  return createHash("sha256").update(JSON.stringify([r.account_id, r.folder, r.match_json, r.actions_json, r.dest])).digest("hex");
}

function publicRule(r: Row) {
  return {
    ruleId: r.id, name: r.name, account: getAccount(r.account_id)?.label ?? r.account_id, folder: r.folder,
    match: JSON.parse(r.match_json), actions: { ...JSON.parse(r.actions_json), moveTo: r.dest || undefined },
    version: r.version, state: r.state, activeVersion: r.approved_version ?? null,
    lastRun: r.last_run_at, lastError: r.last_error ?? undefined, createdBy: r.created_by,
  };
}

function ownRule(userId: string, ruleId: number, accountIds?: string[]): Row {
  const r = getDb().prepare("SELECT * FROM mail_rules WHERE id = ? AND user_id = ?").get(ruleId, userId) as Row | undefined;
  if (!r || (accountIds && !accountIds.includes(r.account_id))) throw new Error("Rule not found");
  return r;
}

async function validated(ctx: TokenContext, folder: string, match: BulkMatch, actions: BulkActions) {
  assertSpecific(match);
  assertActions(actions);
  const client = await clientFor(ctx.accountId);
  const folders: any[] = await client.list();
  if (!folders.some((f) => f.path === folder)) throw new Error(`Folder "${folder}" does not exist in this account`);
  const src = folders.find((f) => f.path === folder);
  if (src?.specialUse === "\\Trash" || src?.specialUse === "\\Junk" || src?.specialUse === "\\Sent" || src?.specialUse === "\\Drafts") {
    throw new Error("Rules work on the inbox and normal folders, not on Trash, Spam, Sent or Drafts");
  }
  let dest: string | null = null;
  if (actions.moveTo) {
    dest = await resolveFolder(client, actions.moveTo);
    await assertNotDrafts(client, dest);
    if (dest === folder) throw new Error("Source and destination are the same folder");
  }
  return dest;
}

export async function createRule(ctx: TokenContext, args: { name: string; folder?: string; match: BulkMatch; actions: BulkActions }) {
  checkPermission(ctx.scopes, "mail:modify");
  const folder = args.folder || "INBOX";
  const dest = await validated(ctx, folder, args.match, args.actions);
  const count = (getDb().prepare("SELECT COUNT(*) AS n FROM mail_rules WHERE user_id = ? AND state != 'archived'").get(ctx.userId) as Row).n;
  if (count >= 100) throw new Error("At most 100 rules; archive unused ones first");
  const id = Number(getDb().prepare(`INSERT INTO mail_rules (user_id, account_id, name, folder, match_json, actions_json, dest, version, state, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'draft', ?, ?, ?)`).run(
    ctx.userId, ctx.accountId, args.name.slice(0, 80), folder, JSON.stringify(args.match), JSON.stringify({ markRead: !!args.actions.markRead }), dest,
    `agent:${ctx.clientId}`, nowIso(), nowIso(),
  ).lastInsertRowid);
  return {
    ...publicRule(ownRule(ctx.userId, id)),
    next: "Draft only, it changes nothing. preview_rule shows what it would have caught; set_rule_state 'shadow' lets it watch new mail without acting. The user activates it in the dashboard (Rules).",
  };
}

export async function updateRule(ctx: TokenContext, args: { ruleId: number; name?: string; match?: BulkMatch; actions?: BulkActions }) {
  checkPermission(ctx.scopes, "mail:modify");
  const r = ownRule(ctx.userId, args.ruleId, ctx.accountIds);
  if (r.state === "archived") throw new Error("Archived rules cannot be changed; create a new one");
  const match = args.match ?? JSON.parse(r.match_json);
  const actions: BulkActions = args.actions ?? { ...JSON.parse(r.actions_json), moveTo: r.dest || undefined };
  const dest = await validated({ ...ctx, accountId: r.account_id }, r.folder, match, actions);
  // Every change is a new version and needs a new approval
  getDb().prepare(`UPDATE mail_rules SET name = ?, match_json = ?, actions_json = ?, dest = ?, version = version + 1, state = 'draft',
    approved_version = NULL, approved_hash = NULL, updated_at = ? WHERE id = ?`).run(
    (args.name ?? r.name).slice(0, 80), JSON.stringify(match), JSON.stringify({ markRead: !!actions.markRead }), dest, nowIso(), r.id,
  );
  return { ...publicRule(ownRule(ctx.userId, r.id)), note: r.state === "active" ? "The rule was active; it is now a draft again and does nothing until the user approves the new version." : undefined };
}

/** Agents may only make a rule weaker: simulate, pause, archive. Activation is the user's, in the dashboard. */
export async function setRuleStateByAgent(ctx: TokenContext, args: { ruleId: number; state: "shadow" | "paused" | "archived" }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!["shadow", "paused", "archived"].includes(args.state)) throw new Error("Agents can only simulate, pause or archive a rule; the user activates it in the dashboard");
  const r = ownRule(ctx.userId, args.ruleId, ctx.accountIds);
  if (r.state === "archived") throw new Error("Rule is archived");
  if (args.state === "shadow") {
    if (r.state === "active") throw new Error("An active rule is not put back to simulation by an agent; pause it instead");
    await startCheckpoint(r);
  }
  getDb().prepare("UPDATE mail_rules SET state = ?, updated_at = ? WHERE id = ?").run(args.state, nowIso(), r.id);
  return publicRule(ownRule(ctx.userId, r.id));
}

/** Rule only sees mail that arrives from now on. */
async function startCheckpoint(r: Row): Promise<void> {
  const client = await clientFor(r.account_id);
  const st: any = await client.status(r.folder, { uidNext: true, uidValidity: true });
  getDb().prepare("UPDATE mail_rules SET checkpoint_uid = ?, uidvalidity = ?, last_error = NULL WHERE id = ?")
    .run(Math.max(0, Number(st.uidNext ?? 1) - 1), String(st.uidValidity ?? ""), r.id);
}

/** Dashboard only (logged-in user, CSRF checked by the route). Bound to the version the user saw. */
export async function activateRule(userId: string, ruleId: number, shownVersion: number): Promise<Row> {
  const r = ownRule(userId, ruleId);
  if (r.state === "archived") throw new Error("Rule is archived");
  if (r.version !== shownVersion) throw new Error("The rule was changed in the meantime; reload and check the new version");
  if (getAccessLevel(userId, r.account_id) === "read") throw new Error("This mailbox is set to read only");
  await startCheckpoint(r);
  getDb().prepare("UPDATE mail_rules SET state = 'active', approved_version = version, approved_hash = ?, approved_at = ?, updated_at = ? WHERE id = ? AND version = ?")
    .run(ruleHash(r), nowIso(), nowIso(), r.id, shownVersion);
  return ownRule(userId, ruleId);
}

export function setRuleStateByUser(userId: string, ruleId: number, state: "paused" | "archived"): Row {
  const r = ownRule(userId, ruleId);
  getDb().prepare("UPDATE mail_rules SET state = ?, updated_at = ? WHERE id = ?").run(state, nowIso(), r.id);
  return ownRule(userId, ruleId);
}

export function listRules(ctx: TokenContext) {
  const rows = getDb().prepare("SELECT * FROM mail_rules WHERE user_id = ? AND state != 'archived' ORDER BY id").all(ctx.userId) as Row[];
  return { rules: rows.filter((r) => ctx.accountIds.includes(r.account_id)).map(publicRule) };
}

export function listRulesForUser(userId: string): Row[] {
  return getDb().prepare("SELECT * FROM mail_rules WHERE user_id = ? AND state != 'archived' ORDER BY id").all(userId) as Row[];
}

export function listRuleRuns(ctx: TokenContext, args: { ruleId: number }) {
  const r = ownRule(ctx.userId, args.ruleId, ctx.accountIds);
  const runs = getDb().prepare("SELECT * FROM mail_rule_runs WHERE rule_id = ? ORDER BY id DESC LIMIT 30").all(r.id) as Row[];
  return {
    rule: publicRule(r),
    runs: runs.map((x) => ({ runId: x.id, version: x.version, mode: x.mode, at: x.finished_at || x.started_at, matched: x.matched, acted: x.acted, protected: x.protected, error: x.error ?? undefined })),
    totals: getDb().prepare("SELECT COALESCE(SUM(matched),0) AS matched, COALESCE(SUM(acted),0) AS acted FROM mail_rule_runs WHERE rule_id = ?").get(r.id),
  };
}

/** Read-only: what the rule would have caught in the last N days (and roughly per week). */
export async function previewRule(ctx: TokenContext, args: { ruleId: number; days?: number }) {
  checkPermission(ctx.scopes, "mail:read");
  const r = ownRule(ctx.userId, args.ruleId, ctx.accountIds);
  const days = Math.min(Math.max(1, args.days ?? 30), 365);
  const match = JSON.parse(r.match_json) as BulkMatch;
  const client = await clientFor(r.account_id);
  const since = new Date(Date.now() - days * 86400_000);
  const lock = await client.getMailboxLock(r.folder, { readOnly: true });
  try {
    const crit: Record<string, unknown> = { since };
    if (match.fromExact || match.fromContains) crit.from = match.fromExact || match.fromContains;
    const found = ((await client.search(crit, { uid: true })) || []) as number[];
    let matched = 0;
    const protectedCounts: Record<string, number> = {};
    const sample: any[] = [];
    for (const part of chunk(found, 500)) {
      for await (const msg of client.fetch(part.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
        const cand = toCandidate(msg);
        if (isHiddenSender(getHiddenSenders(ctx.userId, r.account_id), cand.fromAddresses)) continue;
        if (!matches(cand, match)) continue;
        matched++;
        const why = protectionReason(cand);
        if (why) { protectedCounts[why] = (protectedCounts[why] || 0) + 1; continue; }
        if (sample.length < 8) sample.push({ uid: cand.uid, date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null, from: cand.fromAddresses[0] || null, subject: cand.subject.slice(0, 140) });
      }
    }
    const prot = Object.values(protectedCounts).reduce((a, b) => a + b, 0);
    return {
      rule: publicRule(r), days, matched, wouldAct: matched - prot, protected: protectedCounts,
      perWeek: Math.round(((matched - prot) / days) * 7 * 10) / 10, sample,
      note: "A rule only acts on mail that arrives after activation. To clean up these existing mails, use preview_bulk_action with the same match.",
    };
  } finally {
    lock.release();
  }
}

function toCandidate(msg: any): Candidate {
  const from = Array.isArray(msg.envelope?.from) ? msg.envelope.from : [];
  return {
    uid: msg.uid, fromAddresses: from.map((a: any) => String(a.address || "")).filter(Boolean),
    fromNames: from.map((a: any) => String(a.name || "")).filter(Boolean),
    to: (Array.isArray(msg.envelope?.to) ? msg.envelope.to : []).map((a: any) => String(a.address || "")).filter(Boolean),
    subject: msg.envelope?.subject || "", flags: [...((msg.flags as Set<string>) || [])],
  };
}

/** Why a rule may not act now, or null. */
export function ruleBlocker(r: Row): string | null {
  if (/^(1|true|yes)$/i.test(process.env.DISABLE_RULES || "")) return "rules are switched off on the server (DISABLE_RULES)";
  const account = getAccount(r.account_id);
  if (!account || account.user_id !== r.user_id) return "the mailbox was removed";
  if (getAccessLevel(r.user_id, r.account_id) === "read") return "this mailbox is set to read only";
  if (r.state === "active" && (r.approved_version !== r.version || r.approved_hash !== ruleHash(r))) return "the rule differs from the approved version";
  return null;
}

/** One pass of one rule over the mail that arrived since its checkpoint. */
export async function runRule(r: Row): Promise<Row> {
  const db = getDb();
  const mode = r.state === "active" ? "active" : "shadow";
  const runId = Number(db.prepare("INSERT INTO mail_rule_runs (rule_id, version, mode, started_at, matched, acted, protected) VALUES (?, ?, ?, ?, 0, 0, 0)")
    .run(r.id, r.version, mode, nowIso()).lastInsertRowid);
  const finish = (fields: Row) => {
    db.prepare("UPDATE mail_rule_runs SET matched = ?, acted = ?, protected = ?, error = ?, from_uid = ?, to_uid = ?, finished_at = ? WHERE id = ?")
      .run(fields.matched ?? 0, fields.acted ?? 0, fields.protected ?? 0, fields.error ?? null, fields.from ?? null, fields.to ?? null, nowIso(), runId);
    db.prepare("UPDATE mail_rules SET last_run_at = ?, last_error = ? WHERE id = ?").run(nowIso(), fields.error ?? null, r.id);
    return fields;
  };
  const blocked = ruleBlocker(r);
  if (blocked) {
    if (r.state === "active") db.prepare("UPDATE mail_rules SET state = 'paused' WHERE id = ?").run(r.id);
    return finish({ error: `paused: ${blocked}` });
  }
  const client = await clientFor(r.account_id);
  if (mode === "active" && r.dest && !client.capabilities.has("MOVE")) return finish({ error: "server has no IMAP MOVE" });
  const lock = await client.getMailboxLock(r.folder, mode === "shadow" ? { readOnly: true } : undefined);
  try {
    const mb: any = client.mailbox;
    const uv = String(mb?.uidValidity ?? "");
    const top = Math.max(0, Number(mb?.uidNext ?? 1) - 1);
    if (uv !== r.uidvalidity) {
      // The folder was rebuilt: UIDs mean something else now. Start over from "now", act on nothing.
      db.prepare("UPDATE mail_rules SET checkpoint_uid = ?, uidvalidity = ? WHERE id = ?").run(top, uv, r.id);
      return finish({ error: "UIDVALIDITY changed; the rule starts again with mail arriving from now on" });
    }
    const from = Number(r.checkpoint_uid) + 1;
    if (top < from) return finish({ from, to: top });
    const to = Math.min(top, from + MAX_PER_RUN * 5);
    const uids = (((await client.search({ uid: `${from}:${to}` }, { uid: true })) || []) as number[]).filter((u) => u >= from && u <= to).sort((a, b) => a - b);
    let matched = 0, prot = 0;
    const work: Candidate[] = [];
    for (const part of chunk(uids, 500)) {
      for await (const msg of client.fetch(part.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
        const cand = toCandidate(msg);
        if (isHiddenSender(getHiddenSenders(r.user_id, r.account_id), cand.fromAddresses)) continue;
        if (!matches(cand, JSON.parse(r.match_json))) continue;
        matched++;
        if (protectionReason(cand)) { prot++; continue; }
        work.push(cand);
      }
    }
    const todo = work.slice(0, MAX_PER_RUN);
    let acted = 0;
    if (mode === "active" && todo.length) {
      const actions = JSON.parse(r.actions_json) as BulkActions;
      const item = db.prepare("INSERT OR REPLACE INTO mail_rule_items (run_id, uid, new_uid, was_seen) VALUES (?, ?, ?, ?)");
      for (const c of todo) item.run(runId, c.uid, null, c.flags.includes("\\Seen") ? 1 : 0);
      if (actions.markRead) {
        const unread = todo.filter((c) => !c.flags.includes("\\Seen")).map((c) => c.uid);
        if (unread.length) await client.messageFlagsAdd(unread.join(","), ["\\Seen"], { uid: true });
      }
      if (r.dest) {
        const res: any = await client.messageMove(todo.map((c) => c.uid).join(","), r.dest, { uid: true });
        if (!res) throw new Error("MOVE was refused by the server");
        for (const c of todo) item.run(runId, c.uid, res.uidMap?.get(c.uid) ?? null, c.flags.includes("\\Seen") ? 1 : 0);
      }
      acted = todo.length;
    } else if (mode === "shadow") {
      acted = 0;
    }
    // Checkpoint: if we had to stop early (more than MAX_PER_RUN), continue after the last handled mail
    const newCheckpoint = work.length > todo.length ? todo[todo.length - 1].uid : to;
    db.prepare("UPDATE mail_rules SET checkpoint_uid = ? WHERE id = ?").run(newCheckpoint, r.id);
    return finish({ matched, acted: mode === "active" ? acted : 0, protected: prot, from, to: newCheckpoint, wouldAct: work.length });
  } catch (e: any) {
    return finish({ error: (e?.message || String(e)).slice(0, 300) });
  } finally {
    lock.release();
  }
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

export async function tickRules(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const rules = getDb().prepare("SELECT * FROM mail_rules WHERE state IN ('active', 'shadow') ORDER BY id").all() as Row[];
    for (const r of rules) await runRule(r);
  } catch (e: any) {
    console.error("Rules:", e?.message);
  } finally {
    busy = false;
  }
}

export function startRules(): void {
  const sec = Math.min(Math.max(Number(process.env.RULE_POLL_SECONDS) || 300, 60), 3600);
  timer = setInterval(() => void tickRules(), sec * 1000);
  timer.unref();
}

export function stopRules(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
