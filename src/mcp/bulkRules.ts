/**
 * Pure parts of bulk actions (no IMAP, no database), tested on their own.
 */

export interface BulkMatch {
  /** Sender address, exact (case-insensitive). */
  fromExact?: string;
  /** Sender address or name contains this text. */
  fromContains?: string;
  /** Recipient contains this text. */
  toContains?: string;
  /** Subject must contain every one of these. */
  subjectAll?: string[];
  /** Subject must contain at least one of these. */
  subjectAny?: string[];
  /** Subject must contain none of these. */
  subjectNone?: string[];
  since?: string; // YYYY-MM-DD
  before?: string; // YYYY-MM-DD
  /** true: only read mail, false: only unread mail */
  seen?: boolean;
}

export interface BulkActions {
  markRead?: boolean;
  /** "archive" (the account's Archive folder) or a folder path */
  moveTo?: string;
  /** Internal, only set by receipt filing: invoice words do not protect (the target is the receipts folder) */
  fileReceipts?: boolean;
}

export interface Candidate {
  uid: number;
  fromAddresses: string[];
  fromNames: string[];
  to: string[];
  subject: string;
  flags: string[];
  hasAttachment?: boolean;
}

/**
 * Words that point to an invoice, credit note or contract. A bulk action never touches such mail unless
 * the plan names the protection explicitly off (not offered yet): receipts must not vanish into an archive
 * before they are registered.
 */
export const RECEIPT_WORDS = /\b(rechnung|invoice|beleg|quittung|gutschrift|receipt|zahlungsbest(ä|ae)tigung|vertrag|k(ü|ue)ndigung)\b/i;

const lc = (s: string) => s.toLocaleLowerCase("de-DE");

/** Does the candidate match the criteria exactly? (IMAP SEARCH is only a coarse pre-filter.) */
export function matches(c: Candidate, m: BulkMatch): boolean {
  const subject = lc(c.subject || "");
  if (m.fromExact && !c.fromAddresses.some((a) => lc(a) === lc(m.fromExact!))) return false;
  if (m.fromContains) {
    const needle = lc(m.fromContains);
    if (![...c.fromAddresses, ...c.fromNames].some((a) => lc(a).includes(needle))) return false;
  }
  if (m.toContains && !c.to.some((a) => lc(a).includes(lc(m.toContains!)))) return false;
  if (m.subjectAll && !m.subjectAll.every((s) => subject.includes(lc(s)))) return false;
  if (m.subjectAny && m.subjectAny.length && !m.subjectAny.some((s) => subject.includes(lc(s)))) return false;
  if (m.subjectNone && m.subjectNone.some((s) => subject.includes(lc(s)))) return false;
  if (m.seen === true && !c.flags.includes("\\Seen")) return false;
  if (m.seen === false && c.flags.includes("\\Seen")) return false;
  return true;
}

/** Why a matching mail is left alone, or null. Protection always wins over a rule. */
export function protectionReason(c: Candidate, opts: { receiptFiling?: boolean; readOnlyChange?: boolean } = {}): string | null {
  // Marking as read moves nothing and is undone exactly by undo_job: protection is about where mail lives
  if (opts.readOnlyChange) return null;
  if (c.flags.includes("\\Flagged")) return "flagged";
  if (c.flags.includes("\\Draft")) return "draft";
  if (!opts.receiptFiling && RECEIPT_WORDS.test(c.subject || "")) return "looks_like_receipt_or_contract";
  return null;
}

/** A match needs at least one sender or subject condition: "everything in the inbox" is not a rule. */
export function assertSpecific(m: BulkMatch): void {
  const hasSender = !!(m.fromExact || m.fromContains);
  const hasSubject = !!((m.subjectAll && m.subjectAll.length) || (m.subjectAny && m.subjectAny.length));
  if (!hasSender && !hasSubject) throw new Error("A bulk action needs a sender (fromExact/fromContains) or subject condition");
  for (const s of [m.fromExact, m.fromContains, m.toContains, ...(m.subjectAll || []), ...(m.subjectAny || [])]) {
    if (s !== undefined && s.trim().length < 3) throw new Error("Match texts must be at least 3 characters long");
  }
}

/** Only "mark as read", no move: protection does not apply (see protectionReason). */
export function isReadOnlyChange(a: BulkActions): boolean {
  return !!a.markRead && !a.moveTo;
}

export function assertActions(a: BulkActions): void {
  if (!a.markRead && !a.moveTo) throw new Error("Nothing to do: set markRead and/or moveTo");
}

/** Split into chunks for the worker. */
export function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
