import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { getDb } from "../db/database.js";
import { getImapClient } from "../imap/client.js";
import { getAccount } from "../imap/accounts.js";
import { htmlToText } from "../imap/parse.js";
import type { TokenContext } from "../types.js";
import { checkPermission } from "../mcp/permissions.js";
import { applyBulkAction, createUidPlan } from "../mcp/bulk.js";
import { hiddenFilter } from "../mcp/visibility.js";
import { extractReceipt, isDocumentPdf, worthReading, type Receipt } from "./extract.js";

/**
 * Receipts: find invoices in a mailbox, keep a few metadata fields for review, file them to Belege/<year>.
 *
 * What the server keeps per receipt: mailbox, folder, UID, Message-ID, dates, kind, vendor, invoice and order
 * number, amount, currency, "has a PDF", review state. Never the mail text, the PDF, an IBAN, an address or a
 * due date. The PDF is read in memory to find the total and dropped right after. Originals stay in IMAP.
 */

let clientFor: (accountId: string) => Promise<ImapFlow> = getImapClient;
export function setReceiptClientProviderForTests(fn: (accountId: string) => Promise<ImapFlow>): void { clientFor = fn; }

type Row = Record<string, any>;
const nowIso = () => new Date().toISOString();

/** Envelopes looked at per call */
const SCAN_MAX = 1000;
/** Mails downloaded and parsed per call (the rest comes with the cursor) */
const READ_MAX = 60;
/** Larger mails are not downloaded */
const MAIL_MAX_BYTES = 15 * 1024 * 1024;
const PDF_MAX_BYTES = 8 * 1024 * 1024;
const PDF_MAX_PAGES = 4;
const PDF_MAX_CHARS = 40_000;

export const RECEIPTS_ROOT = "Belege";

function hasPdfPart(node: any): boolean {
  if (!node) return false;
  const type = String(node.type || "").toLowerCase();
  const name = String(node.dispositionParameters?.filename || node.parameters?.name || "");
  if (type === "application/pdf" || /\.pdf$/i.test(name)) return true;
  return Array.isArray(node.childNodes) && node.childNodes.some(hasPdfPart);
}

async function pdfText(content: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(content));
  const { text } = await extractText(pdf, { mergePages: false });
  return text.slice(0, PDF_MAX_PAGES).join("\n").slice(0, PDF_MAX_CHARS);
}

/** Read one mail in memory and recognise it. Nothing is written to disk. */
export async function recogniseSource(source: Buffer, fallbackDate: Date): Promise<Receipt> {
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
  let text = (parsed.text || "").trim();
  if (!text && typeof parsed.html === "string") text = htmlToText(parsed.html);
  const attachments = (parsed.attachments || []).map((a) => ({ filename: a.filename || null, contentType: (a.contentType || "").toLowerCase(), size: a.size }));
  let pdf = "";
  for (const a of parsed.attachments || []) {
    const meta = { filename: a.filename || null, contentType: (a.contentType || "").toLowerCase() };
    if (!isDocumentPdf(meta) || a.size > PDF_MAX_BYTES) continue;
    try { pdf += `${await pdfText(a.content)}\n`; } catch { /* unreadable PDF: the mail text still counts */ }
    if (pdf.length > PDF_MAX_CHARS) break;
  }
  const from = parsed.from?.value?.[0];
  const replyTo = (parsed.replyTo?.value || []).map((v) => v.address || "").filter(Boolean);
  return extractReceipt({
    subject: parsed.subject || "", fromAddress: from?.address || "", fromName: from?.name || "", replyTo,
    date: parsed.date || fallbackDate, text: text.slice(0, 200_000), attachments, pdfText: pdf || undefined,
  });
}

function money(cents: number | null, currency: string | null): string | null {
  if (cents == null) return null;
  return `${(cents / 100).toFixed(2).replace(".", ",")} ${currency || ""}`.trim();
}

function publicReceipt(r: Row, superseded?: number | null) {
  return {
    receiptId: r.id, account: getAccount(r.account_id)?.label ?? r.account_id, folder: r.folder, uid: r.uid >= 0 ? r.uid : null,
    date: r.doc_date, kind: r.kind, vendor: r.vendor, invoiceNo: r.invoice_no, orderNo: r.order_no,
    amount: money(r.amount_cents, r.currency), amountCents: r.amount_cents, currency: r.currency, hasPdf: !!r.has_pdf,
    confidence: r.confidence, review: r.review, corrected: !!r.corrected, filed: !!r.filed_at,
    notes: r.notes ? JSON.parse(r.notes) : [], supersededBy: superseded ?? undefined,
  };
}

function upsert(ctx: TokenContext, folder: string, uid: number, uidvalidity: string, messageId: string, mailDate: Date, x: Receipt): number {
  const db = getDb();
  const existing = db.prepare("SELECT id, corrected FROM receipts WHERE account_id = ? AND message_id = ?").get(ctx.accountId, messageId) as Row | undefined;
  if (existing) {
    // A known receipt keeps the user's corrections and review; only the location is refreshed
    db.prepare("UPDATE receipts SET folder = ?, uid = ?, uidvalidity = ?, updated_at = ? WHERE id = ?").run(folder, uid, uidvalidity, nowIso(), existing.id);
    return existing.id;
  }
  return Number(db.prepare(`INSERT INTO receipts (user_id, account_id, folder, uid, uidvalidity, message_id, mail_date, kind, vendor, vendor_domain, invoice_no, order_no,
      doc_date, amount_cents, currency, has_pdf, confidence, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    ctx.userId, ctx.accountId, folder, uid, uidvalidity, messageId, mailDate.toISOString(), x.kind, x.vendor, x.vendorDomain, x.invoiceNo, x.orderNo,
    x.docDate, x.amountCents, x.currency, x.hasPdf ? 1 : 0, x.confidence, JSON.stringify(x.notes), nowIso(), nowIso(),
  ).lastInsertRowid);
}

/**
 * Look through a folder (newest first) and record what looks like a receipt. Read-only towards IMAP:
 * nothing is marked as read or moved. Pages with `cursor` (a UID; continue below it).
 */
export async function scanReceipts(ctx: TokenContext, args: { folder?: string; since?: string; before?: string; limit?: number; cursor?: number }) {
  checkPermission(ctx.scopes, "mail:read");
  const folder = args.folder || "INBOX";
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 300)), SCAN_MAX);
  const client = await clientFor(ctx.accountId);
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  const found: ReturnType<typeof publicReceipt>[] = [];
  let examined = 0, candidates = 0, read = 0, known = 0, tooLarge = 0, nextCursor: number | null = null;
  try {
    const uidvalidity = String((client.mailbox as any)?.uidValidity ?? "");
    const criteria: Record<string, unknown> = {};
    if (args.since) criteria.since = new Date(`${args.since}T00:00:00Z`);
    if (args.before) criteria.before = new Date(`${args.before}T00:00:00Z`);
    let uids = (((await client.search(Object.keys(criteria).length ? criteria : { all: true }, { uid: true })) || []) as number[]).sort((a, b) => b - a);
    if (args.cursor) uids = uids.filter((u) => u < args.cursor!);
    const page = uids.slice(0, limit);
    if (uids.length > page.length) nextCursor = page[page.length - 1];

    const isHidden = hiddenFilter(ctx.userId, ctx.accountId);
    const envelopes: { uid: number; subject: string; messageId: string; date: Date; size: number; pdf: boolean }[] = [];
    if (page.length) {
      for await (const msg of client.fetch(page.join(","), { uid: true, envelope: true, bodyStructure: true, size: true } as any, { uid: true })) {
        if (isHidden(msg.envelope?.from)) continue;
        envelopes.push({
          uid: msg.uid, subject: msg.envelope?.subject || "", date: msg.envelope?.date ? new Date(msg.envelope.date) : new Date(),
          messageId: msg.envelope?.messageId || `<uid-${uidvalidity}-${msg.uid}@${folder}>`, size: Number(msg.size || 0), pdf: hasPdfPart(msg.bodyStructure),
        });
      }
    }
    envelopes.sort((a, b) => b.uid - a.uid);
    const db = getDb();
    const knownStmt = db.prepare("SELECT * FROM receipts WHERE account_id = ? AND message_id = ?");
    for (const e of envelopes) {
      examined++;
      if (!worthReading(e.subject, e.pdf)) continue;
      candidates++;
      const already = knownStmt.get(ctx.accountId, e.messageId) as Row | undefined;
      if (already) {
        known++;
        db.prepare("UPDATE receipts SET folder = ?, uid = ?, uidvalidity = ?, updated_at = ? WHERE id = ?").run(folder, e.uid, uidvalidity, nowIso(), already.id);
        found.push(publicReceipt({ ...already, folder, uid: e.uid }));
        continue;
      }
      if (read >= READ_MAX) { nextCursor = e.uid + 1; examined--; candidates--; break; }
      if (e.size > MAIL_MAX_BYTES) { tooLarge++; continue; }
      const msg: any = await client.fetchOne(String(e.uid), { uid: true, source: { maxLength: MAIL_MAX_BYTES } } as any, { uid: true });
      read++;
      if (!msg?.source) continue;
      let x: Receipt;
      try { x = await recogniseSource(msg.source, e.date); } catch { continue; }
      if (!x.isReceipt) continue;
      const id = upsert(ctx, folder, e.uid, uidvalidity, e.messageId, e.date, x);
      found.push(publicReceipt(db.prepare("SELECT * FROM receipts WHERE id = ?").get(id) as Row));
    }
  } finally {
    lock.release();
  }
  return {
    account: getAccount(ctx.accountId)?.label, folder, examined, candidates, downloaded: read, alreadyKnown: known, tooLarge,
    receipts: found, nextCursor,
    note: nextCursor ? "More mail in this range: call again with cursor=nextCursor." : "Done for this range.",
    stored: "Only metadata (vendor, numbers, amount, date, location) is kept on the server; the mail and its PDF stay in the mailbox.",
  };
}

function superseding(rows: Row[]): Map<number, number> {
  // An order confirmation is superseded by an invoice for the same order from the same mailbox
  const out = new Map<number, number>();
  const invoices = new Map<string, number>();
  for (const r of rows) if (r.kind === "invoice" && r.order_no) invoices.set(`${r.account_id}|${r.order_no}`, r.id);
  for (const r of rows) {
    if (r.kind !== "order_confirmation" || !r.order_no) continue;
    const inv = invoices.get(`${r.account_id}|${r.order_no}`);
    if (inv) out.set(r.id, inv);
  }
  return out;
}

export function receiptRowsForUser(userId: string, opts: { accountIds?: string[]; year?: number; review?: string; kind?: string } = {}): Row[] {
  const where = ["user_id = ?"];
  const params: unknown[] = [userId];
  if (opts.year) { where.push("doc_date >= ? AND doc_date < ?"); params.push(`${opts.year}-01-01`, `${opts.year + 1}-01-01`); }
  if (opts.review) { where.push("review = ?"); params.push(opts.review); }
  if (opts.kind) { where.push("kind = ?"); params.push(opts.kind); }
  let rows = getDb().prepare(`SELECT * FROM receipts WHERE ${where.join(" AND ")} ORDER BY doc_date DESC, id DESC`).all(...params) as Row[];
  if (opts.accountIds) rows = rows.filter((r) => opts.accountIds!.includes(r.account_id));
  return rows;
}

export function listReceipts(ctx: TokenContext, args: { year?: number; review?: "new" | "confirmed" | "ignored"; kind?: string; includeSuperseded?: boolean; limit?: number; offset?: number }) {
  checkPermission(ctx.scopes, "mail:read");
  const rows = receiptRowsForUser(ctx.userId, { accountIds: ctx.accountIds, year: args.year, review: args.review, kind: args.kind });
  const sup = superseding(receiptRowsForUser(ctx.userId, { accountIds: ctx.accountIds }));
  const visible = rows.filter((r) => args.includeSuperseded || !sup.has(r.id));
  const limit = Math.min(Math.max(1, args.limit ?? 50), 200);
  const offset = Math.max(0, args.offset ?? 0);
  const totals: Record<string, number> = {};
  for (const r of visible) if (r.amount_cents != null && r.review !== "ignored" && r.kind !== "order_confirmation") {
    const key = r.currency || "?";
    totals[key] = (totals[key] || 0) + (r.kind === "credit_note" ? -r.amount_cents : r.amount_cents);
  }
  return {
    count: visible.length, offset, receipts: visible.slice(offset, offset + limit).map((r) => publicReceipt(r, sup.get(r.id))),
    sum: Object.fromEntries(Object.entries(totals).map(([c, v]) => [c, money(v, c)])),
    sumNote: "Sum of invoices and payment requests minus credit notes, without ignored ones and order confirmations. Not a tax figure.",
    hidden: rows.length - visible.length ? `${rows.length - visible.length} order confirmation(s) hidden because an invoice for the same order exists (includeSuperseded=true shows them)` : undefined,
  };
}

function ownReceipt(ctx: TokenContext, id: number): Row {
  const r = getDb().prepare("SELECT * FROM receipts WHERE id = ? AND user_id = ?").get(id, ctx.userId) as Row | undefined;
  if (!r || !ctx.accountIds.includes(r.account_id)) throw new Error("Receipt not found");
  return r;
}

export function getReceipt(ctx: TokenContext, args: { receiptId: number }) {
  checkPermission(ctx.scopes, "mail:read");
  const r = ownReceipt(ctx, args.receiptId);
  return {
    ...publicReceipt(r), messageId: r.message_id, mailDate: r.mail_date,
    howToOpen: r.uid >= 0 ? `read_message with account, folder "${r.folder}" and uid ${r.uid}; the PDF with read_attachment` : "Location unknown after a move; run scan_receipts on the folder again",
  };
}

const AMOUNT = /^\d{1,7}([.,]\d{1,2})?$/;

export function setReceiptReview(ctx: TokenContext, args: {
  receiptId: number; review: "new" | "confirmed" | "ignored";
  vendor?: string; amount?: string; currency?: string; invoiceNo?: string; date?: string; kind?: "invoice" | "credit_note" | "payment_request" | "order_confirmation";
}) {
  checkPermission(ctx.scopes, "mail:modify");
  const r = ownReceipt(ctx, args.receiptId);
  const sets: string[] = ["review = ?", "updated_at = ?"];
  const params: unknown[] = [args.review, nowIso()];
  let corrected = false;
  if (args.vendor !== undefined) { sets.push("vendor = ?"); params.push(args.vendor.trim().slice(0, 80) || null); corrected = true; }
  if (args.amount !== undefined) {
    if (!AMOUNT.test(args.amount.trim())) throw new Error("amount: use e.g. 51,50 or 51.50");
    const [i, f = ""] = args.amount.trim().replace(",", ".").split(".");
    sets.push("amount_cents = ?"); params.push(Number(i) * 100 + Number((f + "00").slice(0, 2))); corrected = true;
  }
  if (args.currency !== undefined) { if (!/^[A-Z]{3}$/.test(args.currency)) throw new Error("currency: three letters, e.g. EUR"); sets.push("currency = ?"); params.push(args.currency); corrected = true; }
  if (args.invoiceNo !== undefined) { sets.push("invoice_no = ?"); params.push(args.invoiceNo.trim().slice(0, 40) || null); corrected = true; }
  if (args.date !== undefined) { if (!/^\d{4}-\d{2}-\d{2}$/.test(args.date)) throw new Error("date: YYYY-MM-DD"); sets.push("doc_date = ?"); params.push(args.date); corrected = true; }
  if (args.kind !== undefined) { sets.push("kind = ?"); params.push(args.kind); corrected = true; }
  if (corrected) sets.push("corrected = 1");
  getDb().prepare(`UPDATE receipts SET ${sets.join(", ")} WHERE id = ?`).run(...params, r.id);
  return publicReceipt(getDb().prepare("SELECT * FROM receipts WHERE id = ?").get(r.id) as Row);
}

// ------------------------------------------------------------------ filing

async function separator(client: ImapFlow): Promise<string> {
  const list: any[] = await client.list();
  return list.find((f) => f.delimiter)?.delimiter || "/";
}

/**
 * Plans to move confirmed receipts of one mailbox to Belege/<year> (one plan per source folder and year).
 * Changes nothing. Only confirmed, not yet filed receipts with a known location.
 */
export async function previewReceiptFiling(ctx: TokenContext, args: { year?: number; receiptIds?: number[] }) {
  checkPermission(ctx.scopes, "mail:modify");
  let rows = receiptRowsForUser(ctx.userId, { accountIds: [ctx.accountId], year: args.year, review: "confirmed" }).filter((r) => !r.filed_at && r.uid >= 0);
  if (args.receiptIds?.length) rows = rows.filter((r) => args.receiptIds!.includes(r.id));
  if (!rows.length) return { plans: [], note: "Nothing to file: only confirmed receipts that are not filed yet (set_receipt_review) are moved." };
  const client = await clientFor(ctx.accountId);
  const sep = await separator(client);
  const existing = new Set(((await client.list()) as any[]).map((f) => f.path));
  const groups = new Map<string, { source: string; dest: string; uids: number[]; ids: number[] }>();
  for (const r of rows) {
    const dest = `${RECEIPTS_ROOT}${sep}${r.doc_date.slice(0, 4)}`;
    if (r.folder === dest) continue;
    const key = `${r.folder}\u0000${dest}`;
    const g = groups.get(key) ?? { source: String(r.folder), dest, uids: [] as number[], ids: [] as number[] };
    g.uids.push(r.uid); g.ids.push(r.id);
    groups.set(key, g);
  }
  const plans: Record<string, unknown>[] = [];
  for (const g of groups.values()) {
    const p = await createUidPlan(ctx, { source: g.source, uids: g.uids, dest: g.dest, actions: { moveTo: g.dest, fileReceipts: true }, label: { receiptIds: g.ids } });
    plans.push({ ...p, folderExists: existing.has(g.dest), receipts: g.ids.length });
  }
  return {
    account: getAccount(ctx.accountId)?.label, plans,
    next: "Show this to the user. After their OK call apply_receipt_filing with each planId. Missing Belege folders are created then. undo_job takes it back.",
  };
}

export async function applyReceiptFiling(ctx: TokenContext, args: { planId: string }) {
  checkPermission(ctx.scopes, "mail:modify");
  const plan = getDb().prepare("SELECT * FROM bulk_plans WHERE id = ? AND user_id = ?").get(args.planId, ctx.userId) as Row | undefined;
  if (!plan || !ctx.accountIds.includes(plan.account_id)) throw new Error("Plan not found");
  const actions = JSON.parse(plan.actions_json);
  if (!actions.fileReceipts) throw new Error("This is not a receipt filing plan");
  const sep = await separator(await clientFor(plan.account_id));
  if (!String(plan.dest).startsWith(`${RECEIPTS_ROOT}${sep}`)) throw new Error("Receipt filing only moves into the Belege folders");
  const client = await clientFor(plan.account_id);
  const list: any[] = await client.list();
  for (const path of [RECEIPTS_ROOT, plan.dest]) {
    if (list.some((f) => f.path === path)) continue;
    await client.mailboxCreate(path);
    try { await client.mailboxSubscribe(path); } catch { /* not every server needs it */ }
  }
  return applyBulkAction({ ...ctx, accountId: plan.account_id }, { planId: args.planId }, { receiptFiling: true });
}

// ------------------------------------------------------------------ export (dashboard, on demand)

function csvCell(v: unknown): string {
  let s = v == null ? "" : String(v);
  // No formulas in spreadsheets (CSV injection)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function receiptsCsv(userId: string, year: number): string {
  const rows = receiptRowsForUser(userId, { year }).filter((r) => r.review !== "ignored");
  const sup = superseding(receiptRowsForUser(userId));
  const head = ["Datum", "Anbieter", "Art", "Rechnungsnummer", "Bestellnummer", "Betrag", "Währung", "Postfach", "Ordner", "PDF", "Prüfung", "Abgelegt"];
  const kinds: Record<string, string> = { invoice: "Rechnung", credit_note: "Gutschrift", payment_request: "Zahlungsaufforderung", order_confirmation: "Bestellbestätigung" };
  const lines = [head.join(";")];
  for (const r of rows) {
    if (sup.has(r.id)) continue;
    lines.push([
      r.doc_date, r.vendor, kinds[r.kind] || r.kind, r.invoice_no, r.order_no,
      r.amount_cents == null ? "" : (r.amount_cents / 100).toFixed(2).replace(".", ","), r.currency,
      getAccount(r.account_id)?.label ?? "", r.folder, r.has_pdf ? "ja" : "nein",
      r.review === "confirmed" ? "geprüft" : "offen", r.filed_at ? "ja" : "nein",
    ].map(csvCell).join(";"));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

/** PDFs of the confirmed receipts of a year, fetched from IMAP for this download only. */
export async function* receiptPdfs(userId: string, year: number): AsyncGenerator<{ name: string; data: Buffer }> {
  const rows = receiptRowsForUser(userId, { year, review: "confirmed" }).filter((r) => r.has_pdf && r.uid >= 0);
  const used = new Set<string>();
  for (const r of rows) {
    const client = await clientFor(r.account_id);
    const lock = await client.getMailboxLock(r.folder, { readOnly: true });
    let source: Buffer | undefined;
    try {
      const msg: any = await client.fetchOne(String(r.uid), { uid: true, source: { maxLength: MAIL_MAX_BYTES } } as any, { uid: true });
      source = msg?.source;
    } catch { /* moved meanwhile */ } finally {
      lock.release();
    }
    if (!source) continue;
    const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
    let n = 0;
    for (const a of parsed.attachments || []) {
      if (!isDocumentPdf({ filename: a.filename || null, contentType: (a.contentType || "").toLowerCase() })) continue;
      const vendor = String(r.vendor || "Beleg").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "Beleg";
      const no = String(r.invoice_no || r.order_no || r.id).replace(/[^\p{L}\p{N}]+/gu, "-").slice(0, 30);
      let name = `${r.doc_date}_${vendor}_${no}${n ? `_${n + 1}` : ""}.pdf`;
      while (used.has(name)) name = name.replace(/\.pdf$/, "_x.pdf");
      used.add(name);
      n++;
      yield { name, data: a.content };
    }
  }
}
