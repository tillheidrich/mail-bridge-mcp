/**
 * Receipt recognition, deterministic and in memory. No external AI, no network, no file on disk.
 *
 * Input: subject, sender, date, the decoded mail text and (optionally) the text of PDF attachments.
 * Output: a few metadata fields. The mail and the PDF stay in IMAP; nothing of the text is kept.
 *
 * Deliberately NOT extracted: due dates (no reminders), IBANs, account or card numbers, addresses.
 */

export type ReceiptKind = "invoice" | "credit_note" | "payment_request" | "order_confirmation" | "shipping" | "other";

export interface ReceiptInput {
  subject: string;
  fromAddress: string;
  fromName?: string;
  replyTo?: string[];
  /** Date of the mail */
  date: Date;
  /** Decoded text of the mail (plain text or HTML rendered to text) */
  text: string;
  attachments: { filename: string | null; contentType: string; size?: number }[];
  /** Text of PDF attachments that look like documents (not terms and conditions) */
  pdfText?: string;
}

export interface Receipt {
  isReceipt: boolean;
  kind: ReceiptKind;
  vendor: string | null;
  vendorDomain: string | null;
  invoiceNo: string | null;
  orderNo: string | null;
  /** YYYY-MM-DD: invoice date when found, otherwise the mail date (Europe/Berlin) */
  docDate: string;
  amountCents: number | null;
  currency: string | null;
  hasPdf: boolean;
  /** 0..1, how sure the recognition is; under 0.6 the user should look */
  confidence: number;
  /** Short reasons in English, no mail content */
  notes: string[];
}

/** Shop platforms and mail services: the real seller is in the display name or Reply-To. */
const PLATFORM_DOMAINS = [
  "ecwid.com", "shopify.com", "shopifyemail.com", "myshopify.com", "amazonses.com", "sendgrid.net", "mailchimp.com", "mcsv.net",
  "mtasv.net", "postmarkapp.com", "mailgun.org", "sparkpostmail.com", "rechnungsversand.de", "billbee.io", "plentymarkets.eu",
  "jimdo.com", "wix.com", "squarespace.com", "etsy.com", "ebay.com", "ebay.de", "paypal.com", "paypal.de", "stripe.com",
];

/** Payment services: mentioned in the text, but never the seller of a purchase. */
const PAYMENT_SERVICES = /\b(riverty|klarna|paypal|ratepay|afterpay|billpay|stripe|mollie|sofort|giropay)\b/i;

/** Attachments that are never the receipt itself. */
const NOT_A_DOCUMENT = /(agb|terms|widerruf|datenschutz|privacy|hinweis|lieferhinweise|conditions|muster|formular)/i;

const lc = (s: string) => s.toLocaleLowerCase("de-DE");

function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at < 0 ? "" : address.slice(at + 1).toLowerCase().trim();
}

/** "mail.shop.example.co.uk" → "example.co.uk"; "news.amazon.de" → "amazon.de" */
export function baseDomain(domain: string): string {
  const parts = domain.split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const twoLevel = /^(co|com|org|net|gov|ac)\.[a-z]{2}$/.test(parts.slice(-2).join("."));
  return parts.slice(twoLevel ? -3 : -2).join(".");
}

function isPlatform(domain: string): boolean {
  const base = baseDomain(domain);
  return PLATFORM_DOMAINS.some((p) => base === p || domain === p || domain.endsWith(`.${p}`));
}

function looksLikeAddressOrRobot(name: string): boolean {
  return !name.trim() || name.includes("@") || /^(no-?reply|noreply|info|service|support|notifications?|mailer|kundenservice|rechnung(en)?|billing|invoice)$/i.test(name.trim());
}

function prettyFromDomain(domain: string): string {
  const label = baseDomain(domain).split(".")[0] || domain;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Who sold it: display name for shop platforms, otherwise the sender's domain. */
export function vendorOf(input: Pick<ReceiptInput, "fromAddress" | "fromName" | "replyTo">): { vendor: string | null; vendorDomain: string | null } {
  const fromDomain = domainOf(input.fromAddress);
  const replyDomain = (input.replyTo || []).map(domainOf).find((d) => d && !isPlatform(d)) || null;
  const name = (input.fromName || "").replace(/["']/g, "").trim();
  const domain = isPlatform(fromDomain) ? (replyDomain || null) : baseDomain(fromDomain) || null;
  let vendor: string | null = null;
  if (name && !looksLikeAddressOrRobot(name) && !PAYMENT_SERVICES.test(name)) vendor = name.slice(0, 80);
  else if (domain) vendor = prettyFromDomain(domain);
  else if (fromDomain && !isPlatform(fromDomain)) vendor = prettyFromDomain(fromDomain);
  return { vendor, vendorDomain: domain ? baseDomain(domain) : null };
}

// ------------------------------------------------------------------ amounts

/** "51,50" "1.234,56" "1,234.56" "58.57" "8" → cents; null when it is not a plain amount */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s/g, "").replace(/[€$£]|EUR|USD|GBP|CHF/gi, "");
  if (!/^-?\d{1,3}([.,'’]\d{3})*([.,]\d{1,2})?$|^-?\d+([.,]\d{1,2})?$/.test(s)) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  const decimalSep = lastComma > lastDot ? "," : ".";
  const decimals = s.length - 1 - Math.max(lastComma, lastDot);
  if ((lastComma >= 0 || lastDot >= 0) && decimals > 2) {
    // only thousands separators, e.g. "1.234"
    s = s.replace(/[.,'’]/g, "");
    return Math.round(Number(s) * 100);
  }
  const [intPart, frac = ""] = s.split(decimalSep === "," ? /,(?=\d{1,2}$)/ : /\.(?=\d{1,2}$)/);
  const n = Number(intPart.replace(/[.,'’]/g, "")) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isFinite(n) ? Math.round(n) : null;
}

const CURRENCY = String.raw`(?:€|EUR|USD|\$|£|GBP|CHF)`;
const NUMBER = String.raw`-?\d{1,3}(?:[.,'’]\d{3})*(?:[.,]\d{2})|-?\d+(?:[.,]\d{2})`;
/** An amount with currency before or after it */
const MONEY = new RegExp(String.raw`(${CURRENCY})\s?(${NUMBER})|(${NUMBER})\s?(${CURRENCY})`, "i");

/** Labels for the total, best first. */
const TOTAL_LABELS = [
  "gesamtsumme", "rechnungsbetrag", "rechnungssumme", "gesamtbetrag", "endbetrag", "zu zahlender betrag", "zahlbetrag",
  "gesamt \\(inkl", "summe inkl", "gesamtpreis inkl", "bruttobetrag", "betrag brutto", "grand total", "order total", "total due",
  "amount due", "total paid", "total", "gesamt", "summe", "betrag",
];
/** Next to these words a number is never the total. */
const NOT_TOTAL = /(exkl|excl|zzgl|netto|net\b|zwischensumme|subtotal|mehrwertsteuer|mwst|ust\b|umsatzsteuer|vat|tax|steuer|versand|shipping|artikel\b|rabatt|discount|gutschein|offener betrag|bereits bezahlt|anzahlung)/i;

function currencyCode(sym: string): string {
  const s = sym.toUpperCase();
  if (s === "€" || s === "EUR") return "EUR";
  if (s === "$" || s === "USD") return "USD";
  if (s === "£" || s === "GBP") return "GBP";
  return s;
}

/** The total of the document: the amount next to the best total label. */
export function findTotal(text: string): { cents: number; currency: string; label: string } | null {
  const flat = text.replace(/[ \t ]+/g, " ");
  for (const label of TOTAL_LABELS) {
    const re = new RegExp(String.raw`(?:^|[^a-zäöüß])(${label})`, "gi");
    const hits: { cents: number; currency: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(flat))) {
      const start = m.index + m[0].length - m[1].length;
      const after = flat.slice(start, start + m[1].length + 45);
      const money = MONEY.exec(after);
      if (!money) continue;
      // Words between the label and the amount (or right before the label) that make it something else
      const head = flat.slice(Math.max(0, start - 12), start) + after.slice(0, money.index);
      if (NOT_TOTAL.test(head.replace(/\b(inkl|incl|including|einschl)\.?\s+[a-zäöüß.%0-9]+/gi, ""))) continue;
      const cents = parseAmount(money[2] ?? money[3]);
      if (cents == null || cents <= 0) continue;
      hits.push({ cents, currency: currencyCode(money[1] ?? money[4]) });
    }
    // The last hit of the best label wins (totals come at the end, items before)
    if (hits.length) return { ...hits[hits.length - 1], label: label.replace(/\\/g, "") };
  }
  return null;
}

// ------------------------------------------------------------------ numbers

/** IBAN, card or account numbers are never kept. */
function looksLikeAccountNumber(s: string): boolean {
  const c = s.replace(/[\s-]/g, "");
  return /^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/i.test(c) || /^\d{13,19}$/.test(c);
}

function firstMatch(text: string, patterns: RegExp[]): string | null {
  for (const p of patterns) {
    const m = p.exec(text);
    if (m) {
      const v = m[1].replace(/[.,;:)]+$/, "").trim();
      if (v.length >= 2 && v.length <= 40 && /\d/.test(v) && !looksLikeAccountNumber(v)) return v;
    }
  }
  return null;
}

const INVOICE_NO = [
  /(?:steuer)?rechnung\s*#\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
  /rechnungs-?\s?(?:nummer|nr\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
  /rechnung\s+nr\.?\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
  /invoice\s*(?:number|no\.?|#)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
  /beleg-?\s?(?:nummer|nr\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
  /gutschrift(?:s-?nummer|\s*nr\.?|\s*#)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-\/._]{1,39})/i,
];
const ORDER_NO = [
  /bestellung\s*(?:nr\.?\s*)?#\s*([A-Z0-9][A-Z0-9\-]{1,39})/i,
  /bestell-?\s?(?:nummer|nr\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-]{1,39})/i,
  /auftrags-?\s?(?:nummer|nr\.?)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-]{1,39})/i,
  /order\s*(?:number|no\.?|#|id)\s*[:#]?\s*([A-Z0-9][A-Z0-9\-]{1,39})/i,
];
const INVOICE_DATE = /(?:rechnungsdatum|invoice date|belegdatum|datum der rechnung)\s*[:]?\s*(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})/i;

function berlinDate(d: Date): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

// ------------------------------------------------------------------ kind

const W = {
  credit: /\b(gutschrift|credit note|erstattung|rückerstattung|refund)\b/i,
  paymentRequest: /(zur zahlung bereit|zahlungsaufforderung|bitte (?:um )?zahlung|payment request|kauf auf rechnung)/i,
  invoice: /\b(rechnung|steuerrechnung|invoice|quittung|receipt|beleg|kaufbeleg|zahlungsbest(ä|ae)tigung|payment confirmation|ihre zahlung)\b/i,
  shipping: /\b(versandt|versendet|verschickt|unterwegs|zugestellt|shipped|on its way|out for delivery|sendung)\b/i,
  order: /\b(bestellbest(ä|ae)tigung|bestellung|auftragsbest(ä|ae)tigung|order confirmation|your order|ihre bestellung|deine bestellung)\b/i,
  notVat: /keine rechnungen? mit ausgewiesener (ust|mwst|umsatzsteuer)/i,
};

export function kindOf(subject: string, text: string, hasDocPdf: boolean): ReceiptKind {
  const s = subject || "";
  if (W.credit.test(s)) return "credit_note";
  if (W.paymentRequest.test(s) || W.notVat.test(text)) return "payment_request";
  if (W.invoice.test(s)) return "invoice";
  if (W.shipping.test(s)) return "shipping";
  if (W.order.test(s)) return "order_confirmation";
  if (hasDocPdf && /(rechnungsnummer|invoice number|rechnungsdatum|steuerrechnung)/i.test(text)) return "invoice";
  return "other";
}

// ------------------------------------------------------------------ main

export function extractReceipt(input: ReceiptInput): Receipt {
  const notes: string[] = [];
  const docPdfs = input.attachments.filter((a) =>
    (a.contentType === "application/pdf" || /\.pdf$/i.test(a.filename || "")) && !NOT_A_DOCUMENT.test(a.filename || ""));
  const hasPdf = docPdfs.length > 0;
  const text = `${input.text || ""}\n${input.pdfText || ""}`;
  const kind = kindOf(input.subject, text, hasPdf);
  const { vendor, vendorDomain } = vendorOf(input);

  const subjectAndText = `${input.subject}\n${text}`;
  const invoiceNo = kind === "shipping" ? null : firstMatch(subjectAndText, INVOICE_NO);
  const orderNo = firstMatch(subjectAndText, ORDER_NO);

  // The PDF is the document when there is one; its total wins over the mail text
  const total = (input.pdfText && findTotal(input.pdfText)) || findTotal(input.text || "");
  const d = INVOICE_DATE.exec(text);
  let docDate = berlinDate(input.date);
  if (d) {
    const iso = `${d[3]}-${d[2].padStart(2, "0")}-${d[1].padStart(2, "0")}`;
    if (!Number.isNaN(Date.parse(iso))) docDate = iso; else notes.push("invoice date unreadable, mail date used");
  }

  if (PAYMENT_SERVICES.test(text) && kind !== "other") notes.push("a payment service is named; it is payment information, not the seller");
  if (kind === "payment_request") notes.push("payment request, not a VAT invoice: the invoice itself is with the seller");
  if (kind === "order_confirmation") notes.push("order confirmation: the invoice may follow in a separate mail");
  if (!total && kind !== "shipping" && kind !== "other") notes.push("no total found");

  const isReceipt = ["invoice", "credit_note", "payment_request", "order_confirmation"].includes(kind) && (!!total || hasPdf);
  let confidence = 0.2;
  if (isReceipt) {
    confidence = 0.4;
    if (total) confidence += 0.25;
    if (invoiceNo) confidence += 0.15;
    if (hasPdf) confidence += 0.1;
    if (vendor) confidence += 0.05;
    if (kind === "invoice" || kind === "credit_note") confidence += 0.05;
    if (kind === "order_confirmation") confidence -= 0.15;
  }

  return {
    isReceipt, kind, vendor, vendorDomain, invoiceNo, orderNo, docDate,
    amountCents: total?.cents ?? null, currency: total?.currency ?? null,
    hasPdf, confidence: Math.max(0, Math.min(1, Math.round(confidence * 100) / 100)), notes,
  };
}

/** PDFs worth reading for the total (skip terms, privacy notices, forms). */
export function isDocumentPdf(a: { filename: string | null; contentType: string }): boolean {
  return (a.contentType === "application/pdf" || /\.pdf$/i.test(a.filename || "")) && !NOT_A_DOCUMENT.test(a.filename || "");
}

/** Cheap pre-filter on the envelope: is this mail worth downloading? */
export function worthReading(subject: string, hasPdfAttachment: boolean): boolean {
  const s = lc(subject || "");
  if (W.shipping.test(s) && !W.invoice.test(s)) return false;
  return W.invoice.test(s) || W.credit.test(s) || W.paymentRequest.test(s) || W.order.test(s) || hasPdfAttachment;
}
