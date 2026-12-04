import { randomBytes } from "crypto";
import type { ImapFlow } from "imapflow";
import { getDb } from "../db/database.js";
import { getImapClient } from "../imap/client.js";
import { getAccount } from "../imap/accounts.js";
import { getAccessLevel, getHiddenSenders } from "../settings.js";
import { isHiddenSender } from "./addressRules.js";
import { parseAccountIds, type TokenContext } from "../types.js";
import { checkPermission } from "./permissions.js";
import { assertNotDrafts } from "./folders.js";
import { audit } from "./audit.js";
import {
  matches, protectionReason, assertSpecific, assertActions, chunk, isReadOnlyChange,
  type BulkMatch, type BulkActions, type Candidate,
} from "./bulkRules.js";

/**
 * Bulk actions: preview (read-only) → plan with the exact UIDs → one approval → job in the background.
 *
 * - A plan is bound to account, folder and UIDVALIDITY. New mail that arrives after the preview is never
 *   added. The plan expires after 60 minutes and can be used once.
 * - The job works in chunks of CHUNK messages, records every message (old/new UID, was it read before)
 *   and can be paused, resumed, cancelled and undone. Nothing is deleted; only "read" and "move" exist.
 * - Before every chunk the job checks again: connection not revoked, may organise this mailbox, folder
 *   unchanged (UIDVALIDITY), message still there and still not protected (e.g. starred in the meantime).
 * - Only metadata is stored (UIDs, folders, counts), never subjects or content.
 */

/** IMAP connection source; tests replace it with an in-memory server. */
let clientFor: (accountId: string) => Promise<ImapFlow> = getImapClient;
export function setBulkClientProviderForTests(fn: (accountId: string) => Promise<ImapFlow>): void { clientFor = fn; }

const PLAN_TTL_MS = 60 * 60 * 1000;
const CHUNK = 200;
export const PLAN_MAX = 20_000;
const SAMPLE = 10;

type Row = Record<string, any>;

function nowIso() { return new Date().toISOString(); }

/** Archive folder of the account: special-use \Archive first, then usual names. */
export async function resolveFolder(client: ImapFlow, wanted: string): Promise<string> {
  const folders: any[] = await client.list();
  if (wanted.toLowerCase() === "archive") {
    const hit = folders.find((f) => f.specialUse === "\\Archive") ?? folders.find((f) => /^(archive|archiv)$/i.test(f.path));
    if (!hit) throw new Error("This account has no Archive folder; create one with create_folder or name a folder");
    return hit.path;
  }
  if (wanted.toLowerCase() === "trash") {
    const hit = folders.find((f) => f.specialUse === "\\Trash")
      ?? folders.find((f) => /^(trash|papierkorb|gel(ö|oe)schte (objekte|elemente)|deleted (items|messages))$/i.test(f.path));
    if (!hit) throw new Error("This account has no Trash folder");
    return hit.path;
  }
  const hit = folders.find((f) => f.path === wanted);
  if (!hit) throw new Error(`Folder "${wanted}" does not exist in this account`);
  // Trash is allowed (IMAP MOVE, undo moves the mail back; nothing is expunged).
  // Spam and Drafts stay forbidden.
  if (hit.specialUse === "\\Junk" || hit.specialUse === "\\Drafts") {
    throw new Error("Bulk actions do not move mail into Spam or Drafts");
  }
  return hit.path;
}

function addressList(list: any[] | undefined): { addresses: string[]; names: string[] } {
  const items = Array.isArray(list) ? list : [];
  return { addresses: items.map((a) => String(a.address || "")).filter(Boolean), names: items.map((a) => String(a.name || "")).filter(Boolean) };
}

/** Coarse IMAP pre-filter from the exact criteria; the exact check follows on the envelopes. */
function imapCriteria(m: BulkMatch): Record<string, unknown> {
  const c: Record<string, unknown> = {};
  if (m.fromExact) c.from = m.fromExact;
  else if (m.fromContains) c.from = m.fromContains;
  if (m.toContains) c.to = m.toContains;
  if (m.subjectAll && m.subjectAll.length) c.subject = m.subjectAll[0];
  else if (m.subjectAny && m.subjectAny.length === 1) c.subject = m.subjectAny[0];
  if (m.since) c.since = new Date(`${m.since}T00:00:00Z`);
  if (m.before) c.before = new Date(`${m.before}T00:00:00Z`);
  if (m.seen === true) c.seen = true;
  if (m.seen === false) c.seen = false;
  return Object.keys(c).length ? c : { all: true };
}

export async function previewBulkAction(ctx: TokenContext, args: {
  folder?: string; match: BulkMatch; actions: BulkActions; limit?: number; order?: "oldest" | "newest";
}, groupId: string | null = null) {
  checkPermission(ctx.scopes, "mail:modify");
  assertSpecific(args.match);
  assertActions(args.actions);
  const source = args.folder || "INBOX";
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 5000)), PLAN_MAX);
  const client = await clientFor(ctx.accountId);

  let dest: string | null = null;
  if (args.actions.moveTo) {
    dest = await resolveFolder(client, args.actions.moveTo);
    await assertNotDrafts(client, dest);
    if (dest === source) throw new Error("Source and destination are the same folder");
    if (!client.capabilities.has("MOVE")) throw new Error("This server has no IMAP MOVE; bulk moves are not done there (nothing may be deleted)");
  }

  const lock = await client.getMailboxLock(source, { readOnly: true });
  try {
    const mailbox: any = client.mailbox;
    const uidvalidity = String(mailbox?.uidValidity ?? "");
    const found = ((await client.search(imapCriteria(args.match), { uid: true })) || []) as number[];
    const snapshotMax = found.length ? Math.max(...found) : 0;

    const eligible: number[] = [];
    const protectedCounts: Record<string, number> = {};
    const sample: any[] = [];
    let matched = 0;
    const hiddenPatterns = getHiddenSenders(ctx.userId, ctx.accountId);
    for (const part of chunk(found, 500)) {
      for await (const msg of client.fetch(part.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
        const from = addressList(msg.envelope?.from);
        const cand: Candidate = {
          uid: msg.uid, fromAddresses: from.addresses, fromNames: from.names,
          to: addressList(msg.envelope?.to).addresses, subject: msg.envelope?.subject || "",
          flags: [...((msg.flags as Set<string>) || [])],
        };
        if (hiddenPatterns.length && isHiddenSender(hiddenPatterns, cand.fromAddresses)) continue;
        if (!matches(cand, args.match)) continue;
        matched++;
        const why = protectionReason(cand, { readOnlyChange: isReadOnlyChange(args.actions) });
        if (why) { protectedCounts[why] = (protectedCounts[why] || 0) + 1; continue; }
        eligible.push(cand.uid);
        if (sample.length < SAMPLE) {
          sample.push({ uid: cand.uid, date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : null, from: from.addresses[0] || null, subject: cand.subject.slice(0, 140), read: cand.flags.includes("\\Seen") });
        }
      }
    }
    eligible.sort((a, b) => a - b);
    const chosen = args.order === "newest" ? eligible.slice(-limit) : eligible.slice(0, limit);
    const planId = randomBytes(12).toString("base64url");
    getDb().prepare(`INSERT INTO bulk_plans (id, user_id, account_id, source, uidvalidity, snapshot_max_uid, match_json, actions_json, dest, uids_json, matched, eligible, protected, expires_at, created_at, group_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      planId, ctx.userId, ctx.accountId, source, uidvalidity, snapshotMax, JSON.stringify(args.match), JSON.stringify(args.actions), dest,
      JSON.stringify(chosen), matched, chosen.length, Object.values(protectedCounts).reduce((a, b) => a + b, 0),
      new Date(Date.now() + PLAN_TTL_MS).toISOString(), nowIso(), groupId,
    );
    return {
      planId, account: getAccount(ctx.accountId)?.label, source, destination: dest,
      matched, eligible: eligible.length, inPlan: chosen.length, notInPlanBecauseOfLimit: eligible.length - chosen.length,
      protected: protectedCounts, sample,
      actions: { markRead: !!args.actions.markRead, moveTo: dest },
      expiresInMinutes: PLAN_TTL_MS / 60000,
      next: "Show this to the user. Only after the user agreed, call apply_bulk_action with the planId. Nothing was changed yet; the preview did not mark anything as read.",
    };
  } finally {
    lock.release();
  }
}

/**
 * Receipt metadata follows its mail when a job moves it (receipts only store where the mail is).
 * Without a new UID from the server the location is unknown until the next scan finds it by Message-ID.
 */
function followReceipt(accountId: string, from: string, uid: number, to: string, newUid: number | null, what: "filed" | "moved" | "unfiled") {
  const filed = what === "filed" ? nowIso() : what === "unfiled" ? null : undefined;
  const sql = filed === undefined
    ? "UPDATE receipts SET folder = ?, uid = ?, updated_at = ? WHERE account_id = ? AND folder = ? AND uid = ?"
    : "UPDATE receipts SET folder = ?, uid = ?, updated_at = ?, filed_at = ? WHERE account_id = ? AND folder = ? AND uid = ?";
  const params = filed === undefined
    ? [to, newUid ?? -1, nowIso(), accountId, from, uid]
    : [to, newUid ?? -1, nowIso(), filed, accountId, from, uid];
  getDb().prepare(sql).run(...params);
}

/**
 * A plan for exactly these UIDs (used by receipt filing). Same rules as a preview: bound to UIDVALIDITY,
 * flagged mail and drafts stay where they are, expires after 60 minutes, single use.
 */
export async function createUidPlan(ctx: TokenContext, args: { source: string; uids: number[]; dest: string; actions: BulkActions; label: Record<string, unknown> }) {
  checkPermission(ctx.scopes, "mail:modify");
  const client = await clientFor(ctx.accountId);
  if (!client.capabilities.has("MOVE")) throw new Error("This server has no IMAP MOVE; nothing is moved there");
  const lock = await client.getMailboxLock(args.source, { readOnly: true });
  try {
    const mailbox: any = client.mailbox;
    const uidvalidity = String(mailbox?.uidValidity ?? "");
    const eligible: number[] = [];
    const protectedCounts: Record<string, number> = {};
    for (const part of chunk(args.uids, 500)) {
      for await (const msg of client.fetch(part.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
        const from = addressList(msg.envelope?.from);
        const cand: Candidate = { uid: msg.uid, fromAddresses: from.addresses, fromNames: from.names, to: [], subject: msg.envelope?.subject || "", flags: [...((msg.flags as Set<string>) || [])] };
        if (isHiddenSender(getHiddenSenders(ctx.userId, ctx.accountId), cand.fromAddresses)) continue;
        const why = protectionReason(cand, { receiptFiling: !!args.actions.fileReceipts });
        if (why) { protectedCounts[why] = (protectedCounts[why] || 0) + 1; continue; }
        eligible.push(msg.uid);
      }
    }
    eligible.sort((a, b) => a - b);
    const planId = randomBytes(12).toString("base64url");
    getDb().prepare(`INSERT INTO bulk_plans (id, user_id, account_id, source, uidvalidity, snapshot_max_uid, match_json, actions_json, dest, uids_json, matched, eligible, protected, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      planId, ctx.userId, ctx.accountId, args.source, uidvalidity, eligible.length ? eligible[eligible.length - 1] : 0, JSON.stringify(args.label),
      JSON.stringify(args.actions), args.dest, JSON.stringify(eligible), args.uids.length, eligible.length,
      Object.values(protectedCounts).reduce((a, b) => a + b, 0), new Date(Date.now() + PLAN_TTL_MS).toISOString(), nowIso(),
    );
    return { planId, source: args.source, destination: args.dest, requested: args.uids.length, inPlan: eligible.length, notFound: args.uids.length - eligible.length - Object.values(protectedCounts).reduce((a, b) => a + b, 0), protected: protectedCounts };
  } finally {
    lock.release();
  }
}

// ---------------------------------------------------------------- plan groups (one approval, several plans)

const GROUP_MAX_PLANS = 40;

function newGroupId(): string { return `g_${randomBytes(12).toString("base64url")}`; }

/**
 * Mark every unread mail of a mailbox as read: one plan per folder (split at PLAN_MAX), grouped for one approval.
 * Changes nothing yet. Read status only: nothing is moved, protection does not apply, undo_job restores "unread".
 * Drafts are skipped; Trash and Spam only when asked for.
 */
export async function previewMarkAllRead(ctx: TokenContext, args: { folders?: string[]; includeTrashAndSpam?: boolean; olderThanDays?: number }) {
  checkPermission(ctx.scopes, "mail:modify");
  const client = await clientFor(ctx.accountId);
  const all: any[] = await client.list();
  let folders = all.filter((f) => f.specialUse !== "\\Drafts" && !(f.flags instanceof Set && f.flags.has("\\Noselect")));
  if (!args.includeTrashAndSpam) folders = folders.filter((f) => f.specialUse !== "\\Trash" && f.specialUse !== "\\Junk");
  if (args.folders?.length) {
    const wanted = new Set(args.folders);
    const unknown = args.folders.filter((w) => !all.some((f) => f.path === w));
    if (unknown.length) throw new Error(`Unknown folder(s): ${unknown.join(", ")}`);
    folders = folders.filter((f) => wanted.has(f.path));
  }
  const before = args.olderThanDays ? new Date(Date.now() - args.olderThanDays * 86400_000) : null;
  const groupId = newGroupId();
  const plans: { planId: string; folder: string; unread: number }[] = [];
  let total = 0;
  const db = getDb();
  for (const f of folders) {
    const lock = await client.getMailboxLock(f.path, { readOnly: true });
    try {
      const uidvalidity = String((client.mailbox as any)?.uidValidity ?? "");
      const crit: Record<string, unknown> = { seen: false };
      if (before) crit.before = before;
      const uids = (((await client.search(crit, { uid: true })) || []) as number[]).sort((a, b) => a - b);
      if (!uids.length) continue;
      for (const part of chunk(uids, PLAN_MAX)) {
        if (plans.length >= GROUP_MAX_PLANS) throw new Error(`More than ${GROUP_MAX_PLANS} plans; name fewer folders`);
        const planId = randomBytes(12).toString("base64url");
        db.prepare(`INSERT INTO bulk_plans (id, user_id, account_id, source, uidvalidity, snapshot_max_uid, match_json, actions_json, dest, uids_json, matched, eligible, protected, expires_at, created_at, group_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, ?, ?, ?)`).run(
          planId, ctx.userId, ctx.accountId, f.path, uidvalidity, part[part.length - 1], JSON.stringify({ unread: true, before: before?.toISOString().slice(0, 10) }),
          JSON.stringify({ markRead: true }), JSON.stringify(part), part.length, part.length, new Date(Date.now() + PLAN_TTL_MS).toISOString(), nowIso(), groupId,
        );
        plans.push({ planId, folder: f.path, unread: part.length });
        total += part.length;
      }
    } finally {
      lock.release();
    }
  }
  return {
    groupId: plans.length ? groupId : null, account: getAccount(ctx.accountId)?.label, totalUnread: total, plans,
    note: "Only the read status changes; nothing is moved or deleted. Invoices and starred mail are marked as read too (they stay where they are and keep their star). " +
      "Mail that arrives after this preview stays unread. undo_job on each job restores exactly what was unread.",
    next: plans.length ? "Show this to the user. Only after their OK call apply_plan_group with the groupId." : "Nothing unread.",
    expiresInMinutes: PLAN_TTL_MS / 60000,
  };
}

/** Several bulk previews in one go (e.g. a sorting plan for many senders), approved together with apply_plan_group. */
export async function previewMultiBulkAction(ctx: TokenContext, args: { items: { folder?: string; match: BulkMatch; actions: BulkActions; limit?: number; order?: "oldest" | "newest"; label?: string }[] }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!args.items.length || args.items.length > GROUP_MAX_PLANS) throw new Error(`1 to ${GROUP_MAX_PLANS} items`);
  const groupId = newGroupId();
  const results: any[] = [];
  for (const [i, item] of args.items.entries()) {
    try {
      const p = await previewBulkAction(ctx, item, groupId);
      results.push({ item: i, label: item.label, planId: p.planId, source: p.source, destination: p.destination, matched: p.matched, inPlan: p.inPlan, protected: p.protected, sample: p.sample.slice(0, 3) });
    } catch (e: any) {
      results.push({ item: i, label: item.label, error: e?.message || String(e) });
    }
  }
  const ok = results.filter((r) => r.planId && r.inPlan > 0);
  // Plans without mail are dropped from the group, so the approval covers only real changes
  for (const r of results) if (r.planId && r.inPlan === 0) getDb().prepare("DELETE FROM bulk_plans WHERE id = ?").run(r.planId);
  return {
    groupId: ok.length ? groupId : null, account: getAccount(ctx.accountId)?.label,
    totalInPlans: ok.reduce((a, r) => a + r.inPlan, 0), items: results,
    next: ok.length ? "Show this to the user. After their OK call apply_plan_group with the groupId (or apply_bulk_action for single plans)." : "Nothing to do.",
  };
}

/** Start every plan of a group: one approval, one job per plan. All plans are checked before any job starts. */
export function applyPlanGroup(ctx: TokenContext, args: { groupId: string }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!ctx.tokenId) throw new Error("This connection cannot start jobs");
  const db = getDb();
  const plans = db.prepare("SELECT * FROM bulk_plans WHERE group_id = ? AND user_id = ? ORDER BY created_at, rowid").all(args.groupId, ctx.userId) as Row[];
  if (!plans.length || plans.some((p) => !ctx.accountIds.includes(p.account_id))) throw new Error("Plan group not found");
  if (plans.some((p) => p.used)) throw new Error("This group was already started");
  if (plans.some((p) => p.expires_at < nowIso())) throw new Error("This group has expired; make a new preview");
  if (plans.some((p) => JSON.parse(p.actions_json).fileReceipts)) throw new Error("Receipt filing plans are started with apply_receipt_filing");
  const jobs = db.transaction(() => plans.map((p) => ({ folder: p.source, ...applyBulkAction({ ...ctx, accountId: p.account_id }, { planId: p.id }) })))();
  return { groupId: args.groupId, jobs, total: jobs.reduce((a, j) => a + j.total, 0), note: "Jobs run one after another in the background. list_jobs shows progress; undo_job takes each back." };
}

/** Reasons a job may not (or no longer) change this mailbox, or null. Fail closed. */
export function jobBlocker(job: Row): string | null {
  if (/^(1|true|yes)$/i.test(process.env.DISABLE_BULK_JOBS || "")) return "bulk jobs are switched off on the server (DISABLE_BULK_JOBS)";
  const tok = getDb().prepare("SELECT * FROM oauth_tokens WHERE id = ?").get(job.token_id) as any;
  if (!tok || tok.revoked || tok.user_id !== job.user_id) return "the agent connection was removed";
  if (!String(tok.scopes).split(" ").includes("mail:modify")) return "the connection may not organise mail";
  const account = getAccount(job.account_id);
  if (!account || account.user_id !== job.user_id) return "the mailbox was removed";
  if (!tok.all_accounts && !parseAccountIds(tok).includes(job.account_id)) return "the connection may no longer use this mailbox";
  if (getAccessLevel(job.user_id, job.account_id) === "read") return "this mailbox is set to read only";
  return null;
}

export function applyBulkAction(ctx: TokenContext, args: { planId: string }, internal: { receiptFiling?: boolean } = {}) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!ctx.tokenId) throw new Error("This connection cannot start jobs");
  const db = getDb();
  return db.transaction(() => {
    const plan = db.prepare("SELECT * FROM bulk_plans WHERE id = ? AND user_id = ?").get(args.planId, ctx.userId) as Row | undefined;
    if (!plan || !ctx.accountIds.includes(plan.account_id)) throw new Error("Plan not found");
    if (plan.used) throw new Error("This plan was already started");
    if (plan.expires_at < nowIso()) throw new Error("This plan has expired; make a new preview");
    if (getAccessLevel(ctx.userId, plan.account_id) === "read") throw new Error("This mailbox is set to read only");
    const planActions = JSON.parse(plan.actions_json) as BulkActions;
    if (!!planActions.fileReceipts !== !!internal.receiptFiling) throw new Error(planActions.fileReceipts ? "This is a receipt filing plan; start it with apply_receipt_filing" : "Plan not found");
    const uids = JSON.parse(plan.uids_json) as number[];
    if (uids.length === 0) throw new Error("The plan contains no messages");
    db.prepare("UPDATE bulk_plans SET used = 1 WHERE id = ?").run(plan.id);
    const jobId = Number(db.prepare(`INSERT INTO bulk_jobs (user_id, account_id, token_id, client_id, kind, plan_id, source, dest, uidvalidity, actions_json, uids_json, total, state, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'apply', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
      ctx.userId, plan.account_id, ctx.tokenId, ctx.clientId, plan.id, plan.source, plan.dest, plan.uidvalidity, plan.actions_json,
      plan.uids_json, uids.length, nowIso(), nowIso(),
    ).lastInsertRowid);
    return { jobId, total: uids.length, state: "pending", note: "Runs in the background in chunks. get_job shows progress; control_job pauses or cancels; undo_job takes it back." };
  }).immediate();
}

function publicJob(j: Row) {
  return {
    jobId: j.id, kind: j.kind, undoOf: j.undo_of ?? undefined, account: getAccount(j.account_id)?.label ?? j.account_id,
    source: j.source, destination: j.dest, actions: JSON.parse(j.actions_json), state: j.state,
    total: j.total, processed: j.position, ok: j.ok, skipped: j.skipped, failed: j.failed, error: j.error ?? undefined,
    createdAt: j.created_at, updatedAt: j.updated_at,
  };
}

function ownJob(ctx: TokenContext, jobId: number): Row {
  const j = getDb().prepare("SELECT * FROM bulk_jobs WHERE id = ? AND user_id = ?").get(jobId, ctx.userId) as Row | undefined;
  if (!j || !ctx.accountIds.includes(j.account_id)) throw new Error("Job not found");
  return j;
}

export function getJob(ctx: TokenContext, args: { jobId: number; problems?: boolean }) {
  const j = ownJob(ctx, args.jobId);
  const out: any = publicJob(j);
  if (args.problems) {
    out.problems = getDb().prepare("SELECT uid, status, info FROM bulk_job_items WHERE job_id = ? AND status != 'ok' ORDER BY uid LIMIT 100").all(j.id);
  }
  return out;
}

export function listJobs(ctx: TokenContext) {
  const rows = getDb().prepare("SELECT * FROM bulk_jobs WHERE user_id = ? ORDER BY id DESC LIMIT 30").all(ctx.userId) as Row[];
  return { jobs: rows.filter((r) => ctx.accountIds.includes(r.account_id)).map(publicJob) };
}

export function controlJobById(userId: string, jobId: number, action: "pause" | "resume" | "cancel", accountIds?: string[]) {
  const db = getDb();
  const j = db.prepare("SELECT * FROM bulk_jobs WHERE id = ? AND user_id = ?").get(jobId, userId) as Row | undefined;
  if (!j || (accountIds && !accountIds.includes(j.account_id))) throw new Error("Job not found");
  const from = action === "pause" ? ["pending", "running"] : action === "resume" ? ["paused", "failed"] : ["pending", "running", "paused"];
  const to = action === "pause" ? "paused" : action === "resume" ? "pending" : "cancelled";
  const changed = db.prepare(`UPDATE bulk_jobs SET state = ?, updated_at = ? WHERE id = ? AND state IN (${from.map(() => "?").join(",")})`)
    .run(to, nowIso(), jobId, ...from).changes === 1;
  const now = db.prepare("SELECT * FROM bulk_jobs WHERE id = ?").get(jobId) as Row;
  return { changed, ...publicJob(now), note: action === "cancel" ? "Cancel stops the job; what was already done stays done (undo_job takes it back)." : undefined };
}

export function controlJob(ctx: TokenContext, args: { jobId: number; action: "pause" | "resume" | "cancel" }) {
  checkPermission(ctx.scopes, "mail:modify");
  return controlJobById(ctx.userId, args.jobId, args.action, ctx.accountIds);
}

/**
 * Undo a finished, cancelled or failed job: moves the messages it moved back (only those that are still
 * where the job put them) and marks unread again what was unread before. Conflicts are skipped, not forced.
 */
export function undoJob(ctx: TokenContext, args: { jobId: number; dryRun?: boolean }) {
  checkPermission(ctx.scopes, "mail:modify");
  if (!ctx.tokenId) throw new Error("This connection cannot start jobs");
  const db = getDb();
  const j = ownJob(ctx, args.jobId);
  if (j.kind !== "apply") throw new Error("Only bulk jobs can be undone, not undo jobs");
  if (!["done", "cancelled", "failed", "paused"].includes(j.state)) throw new Error(`Job is ${j.state}; pause or wait for it first`);
  if (db.prepare("SELECT id FROM bulk_jobs WHERE undo_of = ? AND state NOT IN ('failed', 'cancelled')").get(j.id)) throw new Error("This job was already undone");
  const items = db.prepare("SELECT uid, new_uid, was_seen FROM bulk_job_items WHERE job_id = ? AND status = 'ok'").all(j.id) as Row[];
  const actions = JSON.parse(j.actions_json) as BulkActions;
  const moved = items.filter((i) => i.new_uid != null).length;
  const toUnread = actions.markRead ? items.filter((i) => i.was_seen === 0).length : 0;
  if (args.dryRun) {
    return { jobId: j.id, wouldMoveBack: j.dest ? moved : 0, wouldMarkUnreadAgain: toUnread, from: j.dest, to: j.source, note: "Messages that were moved or changed since are skipped." };
  }
  if (j.state === "paused") db.prepare("UPDATE bulk_jobs SET state = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), j.id);
  // The undo job works on the destination folder: its UIDs are the new UIDs
  const undoItems = j.dest
    ? items.filter((i) => i.new_uid != null).map((i) => ({ uid: i.new_uid, back: i.uid, unread: actions.markRead && i.was_seen === 0 }))
    : items.map((i) => ({ uid: i.uid, back: i.uid, unread: actions.markRead && i.was_seen === 0 }));
  if (undoItems.length === 0) throw new Error("Nothing to undo");
  const jobId = Number(db.prepare(`INSERT INTO bulk_jobs (user_id, account_id, token_id, client_id, kind, undo_of, source, dest, uidvalidity, actions_json, uids_json, total, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'undo', ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(
    ctx.userId, j.account_id, ctx.tokenId, ctx.clientId, j.id, j.dest || j.source, j.dest ? j.source : null,
    j.dest ? (j.dest_uidvalidity || "") : j.uidvalidity, JSON.stringify({ undo: true }), JSON.stringify(undoItems), undoItems.length, nowIso(), nowIso(),
  ).lastInsertRowid);
  return { jobId, undoOf: j.id, total: undoItems.length, state: "pending" };
}

// ---------------------------------------------------------------- worker

let timer: NodeJS.Timeout | null = null;
let busy = false;

function touch(id: number, fields: Record<string, unknown>) {
  const keys = Object.keys(fields);
  getDb().prepare(`UPDATE bulk_jobs SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), nowIso(), id);
}

function stateOf(id: number): string {
  return (getDb().prepare("SELECT state FROM bulk_jobs WHERE id = ?").get(id) as Row | undefined)?.state ?? "cancelled";
}

async function runApplyChunk(client: ImapFlow, job: Row, uids: number[]) {
  const db = getDb();
  const actions = JSON.parse(job.actions_json) as BulkActions;
  const record = db.prepare("INSERT OR REPLACE INTO bulk_job_items (job_id, uid, new_uid, status, was_seen, info) VALUES (?, ?, ?, ?, ?, ?)");
  // A skip never overwrites an earlier result (after a restart a chunk may run again; moved mail is then "gone")
  const skip = db.prepare("INSERT OR IGNORE INTO bulk_job_items (job_id, uid, new_uid, status, was_seen, info) VALUES (?, ?, NULL, 'skipped', NULL, ?)");
  let ok = 0, skipped = 0, failed = 0;

  const lock = await client.getMailboxLock(job.source);
  try {
    const mailbox: any = client.mailbox;
    if (String(mailbox?.uidValidity ?? "") !== job.uidvalidity) throw new Error("UIDVALIDITY of the source folder changed; job stopped, nothing more is changed");
    // Current state of exactly these messages
    const current = new Map<number, Candidate>();
    for await (const msg of client.fetch(uids.join(","), { uid: true, envelope: true, flags: true } as any, { uid: true })) {
      const from = addressList(msg.envelope?.from);
      current.set(msg.uid, { uid: msg.uid, fromAddresses: from.addresses, fromNames: from.names, to: [], subject: msg.envelope?.subject || "", flags: [...((msg.flags as Set<string>) || [])] });
    }
    const work: number[] = [];
    const wasSeen = new Map<number, boolean>();
    // The state before the change is written down first: if the chunk breaks off half way and runs again,
    // the original "read/unread" is still known (undo must not mark wrongly as read)
    const hiddenPatterns = getHiddenSenders(job.user_id, job.account_id);
    const before = db.prepare("SELECT was_seen FROM bulk_job_items WHERE job_id = ? AND uid = ?");
    const pending = db.prepare("INSERT OR IGNORE INTO bulk_job_items (job_id, uid, new_uid, status, was_seen, info) VALUES (?, ?, NULL, 'pending', ?, NULL)");
    for (const uid of uids) {
      const c = current.get(uid);
      if (!c) { if (skip.run(job.id, uid, "no longer in the folder").changes) skipped++; continue; }
      if (hiddenPatterns.length && isHiddenSender(hiddenPatterns, c.fromAddresses)) { if (skip.run(job.id, uid, "hidden sender").changes) skipped++; continue; }
      const why = protectionReason(c, { receiptFiling: !!actions.fileReceipts, readOnlyChange: isReadOnlyChange(actions) });
      if (why) { if (skip.run(job.id, uid, `protected: ${why}`).changes) skipped++; continue; }
      pending.run(job.id, uid, c.flags.includes("\\Seen") ? 1 : 0);
      wasSeen.set(uid, (before.get(job.id, uid) as Row).was_seen === 1);
      work.push(uid);
    }
    if (work.length === 0) return { ok, skipped, failed };

    if (actions.markRead) {
      const unread = work.filter((u) => !current.get(u)!.flags.includes("\\Seen"));
      if (unread.length) await client.messageFlagsAdd(unread.join(","), ["\\Seen"], { uid: true });
    }
    if (job.dest) {
      const res: any = await client.messageMove(work.join(","), job.dest, { uid: true });
      if (!res) throw new Error("MOVE was refused by the server");
      if (res.uidValidity != null && !job.dest_uidvalidity) touch(job.id, { dest_uidvalidity: String(res.uidValidity) });
      const map: Map<number, number> | undefined = res.uidMap;
      for (const uid of work) {
        record.run(job.id, uid, map?.get(uid) ?? null, "ok", wasSeen.get(uid) ? 1 : 0, map?.get(uid) ? null : "moved; server gave no new UID (undo cannot move this one back)");
        followReceipt(job.account_id, job.source, uid, job.dest, map?.get(uid) ?? null, actions.fileReceipts ? "filed" : "moved");
        ok++;
      }
    } else {
      for (const uid of work) { record.run(job.id, uid, null, "ok", wasSeen.get(uid) ? 1 : 0, null); ok++; }
    }
  } finally {
    lock.release();
  }
  return { ok, skipped, failed };
}

async function runUndoChunk(client: ImapFlow, job: Row, items: { uid: number; back: number; unread: boolean }[]) {
  const db = getDb();
  const record = db.prepare("INSERT OR REPLACE INTO bulk_job_items (job_id, uid, new_uid, status, was_seen, info) VALUES (?, ?, ?, ?, ?, ?)");
  const skip = db.prepare("INSERT OR IGNORE INTO bulk_job_items (job_id, uid, new_uid, status, was_seen, info) VALUES (?, ?, NULL, 'skipped', NULL, ?)");
  let ok = 0, skipped = 0;
  const lock = await client.getMailboxLock(job.source);
  try {
    const mailbox: any = client.mailbox;
    if (job.uidvalidity && String(mailbox?.uidValidity ?? "") !== job.uidvalidity) throw new Error("UIDVALIDITY of the folder changed; undo stopped");
    const present = new Set<number>();
    for await (const msg of client.fetch(items.map((i) => i.uid).join(","), { uid: true } as any, { uid: true })) present.add(msg.uid);
    const work = items.filter((i) => {
      if (present.has(i.uid)) return true;
      if (skip.run(job.id, i.uid, "moved or removed since; left alone").changes) skipped++;
      return false;
    });
    if (work.length === 0) return { ok, skipped, failed: 0 };
    const unread = work.filter((i) => i.unread).map((i) => i.uid);
    if (unread.length) await client.messageFlagsRemove(unread.join(","), ["\\Seen"], { uid: true });
    if (job.dest) {
      const res: any = await client.messageMove(work.map((i) => i.uid).join(","), job.dest, { uid: true });
      if (!res) throw new Error("MOVE was refused by the server");
      for (const i of work) {
        record.run(job.id, i.uid, res.uidMap?.get(i.uid) ?? null, "ok", null, null);
        followReceipt(job.account_id, job.source, i.uid, job.dest, res.uidMap?.get(i.uid) ?? null, "unfiled");
        ok++;
      }
    } else {
      for (const i of work) { record.run(job.id, i.uid, null, "ok", null, null); ok++; }
    }
  } finally {
    lock.release();
  }
  return { ok, skipped, failed: 0 };
}

async function runJob(job: Row): Promise<void> {
  const blocked = jobBlocker(job);
  if (blocked) { touch(job.id, { state: "failed", error: `stopped: ${blocked}` }); return; }
  touch(job.id, { state: "running" });
  const list = JSON.parse(job.uids_json) as any[];
  let position = job.position as number;
  const client = await clientFor(job.account_id);
  if (job.dest && !client.capabilities.has("MOVE")) { touch(job.id, { state: "failed", error: "server has no IMAP MOVE" }); return; }
  try {
    while (position < list.length) {
      if (stateOf(job.id) !== "running") return; // paused or cancelled from outside
      const again = jobBlocker(job);
      if (again) { touch(job.id, { state: "failed", error: `stopped: ${again}` }); return; }
      const part = list.slice(position, position + CHUNK);
      const r = job.kind === "undo" ? await runUndoChunk(client, job, part) : await runApplyChunk(client, job, part);
      position += part.length;
      const cur = getDb().prepare("SELECT ok, skipped, failed FROM bulk_jobs WHERE id = ?").get(job.id) as Row;
      touch(job.id, { position, ok: cur.ok + r.ok, skipped: cur.skipped + r.skipped, failed: cur.failed + r.failed });
      job.dest_uidvalidity = (getDb().prepare("SELECT dest_uidvalidity FROM bulk_jobs WHERE id = ?").get(job.id) as Row).dest_uidvalidity;
    }
    if (stateOf(job.id) === "running") touch(job.id, { state: "done" });
  } catch (e: any) {
    touch(job.id, { state: "failed", error: (e?.message || String(e)).slice(0, 300) });
  }
}

export async function tickJobs(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const job = getDb().prepare("SELECT * FROM bulk_jobs WHERE state = 'pending' ORDER BY id LIMIT 1").get() as Row | undefined;
    if (!job) return;
    await runJob(job);
    const done = getDb().prepare("SELECT * FROM bulk_jobs WHERE id = ?").get(job.id) as Row;
    audit({ userId: done.user_id, accountId: done.account_id, accountIds: [done.account_id], scopes: [], clientId: done.client_id },
      done.kind === "undo" ? "bulk_undo_run" : "bulk_job_run", done.account_id, `job=${done.id} ok=${done.ok} skipped=${done.skipped} state=${done.state}`, done.state === "done");
  } catch (e: any) {
    console.error("Bulk jobs:", e?.message);
  } finally {
    busy = false;
  }
}

export function startJobs(): void {
  // A job that was running when the process stopped continues where its checkpoint is
  getDb().prepare("UPDATE bulk_jobs SET state = 'pending', updated_at = ? WHERE state = 'running'").run(nowIso());
  timer = setInterval(() => void tickJobs(), 3000);
  timer.unref();
}

export function stopJobs(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

export function listJobsForUser(userId: string, limit = 10): Row[] {
  return getDb().prepare("SELECT * FROM bulk_jobs WHERE user_id = ? ORDER BY id DESC LIMIT ?").all(userId, limit) as Row[];
}
