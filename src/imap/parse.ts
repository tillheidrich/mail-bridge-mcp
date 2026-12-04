import { simpleParser } from "mailparser";
import type { AddressObject } from "mailparser";
import { authResults, authVerdict, extractLinks, parseInvitations } from "./signals.js";

/** Max. raw bytes fetched for body previews (list/search with includeBody). */
export const PREVIEW_FETCH_BYTES = 256 * 1024;
/** Max. raw bytes parsed for read_message (larger mails are read partially; attachments are skipped anyway). */
export const READ_FETCH_BYTES = 10 * 1024 * 1024;
/** Max. raw bytes fetched for read_attachment (the whole message must be parsed to get at a part). */
export const ATTACHMENT_FETCH_BYTES = 30 * 1024 * 1024;
/** Max. characters of body text returned by read_message. */
export const MAX_BODY_CHARS = 100_000;

export function mapAddresses(list: any[] | undefined): { name?: string; address?: string }[] {
  return (list || []).map((a: any) => ({ name: a.name || undefined, address: a.address }));
}

function flattenAddressObject(a: AddressObject | AddressObject[] | undefined): { name?: string; address?: string }[] {
  if (!a) return [];
  const arr = Array.isArray(a) ? a : [a];
  return arr.flatMap((o) => o.value.map((v) => ({ name: v.name || undefined, address: v.address })));
}

/**
 * Turn raw RFC 822 source into readable text: decodes MIME/quoted-printable/base64 and charsets,
 * falls back to a text rendering of the HTML part. Attachments are listed, never returned.
 */
export async function parseMessage(source: Buffer | undefined, maxChars: number, opts: { offset?: number; signals?: boolean } = {}) {
  if (!source || source.length === 0) {
    return { body: "", truncated: false, attachments: [] as any[], replyTo: [], references: undefined as string[] | undefined };
  }
  const parsed = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true });
  let body = (parsed.text || "").trim();
  if (!body && typeof parsed.html === "string") {
    body = htmlToText(parsed.html);
  }
  const fullLength = body.length;
  const offset = Math.max(0, Math.min(opts.offset ?? 0, fullLength));
  body = body.slice(offset);
  const truncated = body.length > maxChars;
  if (truncated) body = body.slice(0, maxChars);

  let signals: Record<string, unknown> | undefined;
  if (opts.signals) {
    const raw = parsed.headerLines?.filter((h) => h.key === "authentication-results").map((h) => h.line.replace(/^[^:]*:\s*/, "")) ?? [];
    const auth = authResults(raw);
    const invitations = (parsed.attachments || [])
      .filter((a) => (a.contentType || "").toLowerCase() === "text/calendar" || /\.ics$/i.test(a.filename || ""))
      .flatMap((a) => parseInvitations(a.content.toString("utf8")));
    signals = {
      senderCheck: { verdict: authVerdict(auth), ...(auth || {}) },
      links: extractLinks(typeof parsed.html === "string" ? parsed.html : null, parsed.text || null),
      invitations,
    };
  }

  const refs = parsed.references;
  return {
    body,
    truncated,
    offset,
    fullLength,
    nextOffset: truncated ? offset + maxChars : null,
    signals,
    replyTo: flattenAddressObject(parsed.replyTo),
    references: refs ? (Array.isArray(refs) ? refs : [refs]) : undefined,
    attachments: (parsed.attachments || []).map((att, index) => ({
      index,
      filename: att.filename || null,
      contentType: att.contentType,
      size: att.size,
      inline: att.contentDisposition === "inline",
    })),
  };
}

const HTML_TEXT_MAX = 2_000_000;

/**
 * HTML → text without regular expressions that can backtrack. Every step is a single forward scan,
 * so the time grows linearly with the input. (Regexes like /<[^>]+>/g or /[ \t]+\n/g take quadratic
 * time on input such as "<<<<…" or long runs of spaces, and one hostile HTML mail would block the
 * whole server while an agent reads it.)
 */
const NEWLINE_TAGS = new Set(["br", "/p", "/div", "/tr", "/li", "/h1", "/h2", "/h3", "/h4", "/h5", "/h6"]);

/** Remove <script>, <style> and <head> blocks. An unclosed block keeps its text (only the tag goes). */
function stripBlocks(html: string): string {
  const open = /<(script|style|head)\b/gi;
  const unclosed = new Set<string>(); // a close tag that was not found once will not be found later either
  let out = "";
  let i = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(html))) {
    const tag = m[1].toLowerCase();
    if (unclosed.has(tag)) continue;
    const close = new RegExp(`</${tag}\\b`, "gi");
    close.lastIndex = open.lastIndex;
    const c = close.exec(html);
    if (!c) { unclosed.add(tag); continue; }
    out += html.slice(i, m.index);
    const gt = html.indexOf(">", close.lastIndex);
    i = gt < 0 ? html.length : gt + 1;
    open.lastIndex = i;
  }
  return out + html.slice(i);
}

/** Drop all tags in one pass; <br> and the end of block elements become line breaks. */
function stripTags(html: string): string {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    const gt = html.indexOf(">", lt + 1);
    if (gt < 0) { out += html.slice(lt); break; } // no closing ">" anywhere: the rest is text
    const name = /^\/?[a-z0-9]+/i.exec(html.slice(lt + 1, Math.min(gt, lt + 12)))?.[0].toLowerCase() ?? "";
    if (NEWLINE_TAGS.has(name)) out += "\n";
    i = gt + 1;
  }
  return out;
}

/** Very small HTML → text fallback (mailparser only derives text when a text/plain part exists). */
export function htmlToText(html: string): string {
  const text = stripTags(stripBlocks(html.slice(0, HTML_TEXT_MAX)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&");
  // Trim trailing spaces per line and collapse empty lines, line by line (no backtracking)
  const lines: string[] = [];
  let empty = 0;
  for (const line of text.split("\n")) {
    const l = line.trimEnd();
    if (l === "") { if (++empty > 1) continue; } else empty = 0;
    lines.push(l);
  }
  return lines.join("\n").trim();
}
