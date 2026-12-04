import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeImap } from "./fakeImap.js";

before(() => {
  process.chdir(mkdtempSync(join(tmpdir(), "mail-bridge-receipts-")));
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  process.env.NODE_ENV = "test";
  process.env.ENCRYPTION_KEY = "c3".repeat(32);
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
});

// --------------------------------------------------------------- recognition (pure)
// The fixtures copy the structure of real mails (shop on a platform, Amazon "Kauf auf Rechnung"), with invented data.

const shopInvoiceText = "Steuerrechnung für Bestellung #15564 – Filmlabor Beispiel Hallo, Till, hier ist Ihre Rechnung für die Bestellung #15564. " +
  "Steuerrechnung #26/1904 Sie können die Rechnung jetzt herunterladen. 1904_für_Bestellung_15564.pdf(94KB) Ihre Bestellung " +
  "Filmentwicklung C41 (35mm) 6 × €6,00 Filmentwicklung BW (35mm) 1 × €8,00 Artikel €44,00 Versand €7,50 Gesamtpreis exkl. Steuern €43,27 " +
  "Mehrwertsteuer 19% €8,23 Gesamtsumme €51,50 Inkl. Mehrwertsteuer €8,23 Zahlungsart PayPal Vielen Dank für Ihren Einkauf!";

const amazonText = `Deine Rechnung ist zur Zahlung bereit

Deine am 03 Dez 2026 aufgegebene Amazon-Bestellung wurde in Rechnung gestellt. Du hast 14 Tage Zeit, zu zahlen. Deine Zahlung ist am 17 Dez 2026 fällig.

Rechnungsübersicht
* Fälligkeitsdatum - 17 Dez 2026
* Gesamtbetrag - EUR 58,57
* Offener Betrag - EUR 58,57

Begünstigter                                        Riverty für Amazon
IBAN                                                DE00123456780000000000
Referenznummer                                      000000000000001
Kauf auf Rechnung ist eine Zahlungsart, die von Amazon in Zusammenarbeit mit Riverty betrieben wird.
Amazon‑Rechnungen sind keine Rechnungen mit ausgewiesener USt. Mit freundlichen Grüßen Riverty Bank S.A.`;

test("Shop-Rechnung über eine Shop-Plattform: Betrag, Nummern, Anbieter aus Anzeigename", async () => {
  const { extractReceipt } = await import("../src/receipts/extract.js");
  const r = extractReceipt({
    subject: "Steuerrechnung für Bestellung #15564 – Filmlabor Beispiel", fromAddress: "notifications@ecwid.com", fromName: "Filmlabor Beispiel",
    replyTo: ["info@filmlabor-beispiel.de"], date: new Date("2026-08-11T09:38:38Z"), text: shopInvoiceText,
    attachments: [{ filename: "1904_für_Bestellung_15564.pdf", contentType: "application/pdf" }],
  });
  assert.equal(r.kind, "invoice");
  assert.equal(r.isReceipt, true);
  assert.equal(r.amountCents, 5150, "Gesamtsumme, nicht Netto, Steuer, Artikel oder Versand");
  assert.equal(r.currency, "EUR");
  assert.equal(r.invoiceNo, "26/1904");
  assert.equal(r.orderNo, "15564");
  assert.equal(r.vendor, "Filmlabor Beispiel");
  assert.equal(r.vendorDomain, "filmlabor-beispiel.de");
  assert.equal(r.hasPdf, true);
  assert.equal(r.docDate, "2026-08-11");
  assert.ok(r.confidence >= 0.9);
});

test("Versandmail derselben Bestellung ist kein Beleg; AGB-PDFs zählen nicht", async () => {
  const { extractReceipt, worthReading } = await import("../src/receipts/extract.js");
  const subject = "Ihre Bestellung #15564 wurde versandt — Filmlabor Beispiel";
  assert.equal(worthReading(subject, true), false, "Versandmails werden gar nicht erst geladen");
  const r = extractReceipt({
    subject, fromAddress: "notifications@ecwid.com", fromName: "Filmlabor Beispiel", date: new Date("2026-08-11T09:40:12Z"),
    text: "Ihre Bestellung #15564 wurde mit DHL verschickt. Gesamtsumme €51,50",
    attachments: [{ filename: "AGB.pdf", contentType: "application/pdf" }, { filename: "Preis-,_Bestell-_&_Lieferhinweise.pdf", contentType: "application/pdf" }],
  });
  assert.equal(r.kind, "shipping");
  assert.equal(r.isReceipt, false);
  assert.equal(r.hasPdf, false);
  const code = extractReceipt({ subject: "607573 ist Ihr Zugangscode", fromAddress: "notifications@ecwid.com", fromName: "Filmlabor Beispiel", date: new Date(), text: "Code", attachments: [{ filename: "AGB.pdf", contentType: "application/pdf" }] });
  assert.equal(code.isReceipt, false);
});

test("Amazon Kauf auf Rechnung: Zahlungsaufforderung über 58,57 EUR, Verkäufer Amazon, Riverty nur Zahlungsweg, keine IBAN", async () => {
  const { extractReceipt } = await import("../src/receipts/extract.js");
  const r = extractReceipt({
    subject: "Deine Rechnung ist zur Zahlung bereit", fromAddress: "no-reply@amazon.de", fromName: "no-reply@amazon.de",
    date: new Date("2026-12-03T15:27:11Z"), text: amazonText, attachments: [],
  });
  assert.equal(r.kind, "payment_request");
  assert.equal(r.isReceipt, true);
  assert.equal(r.amountCents, 5857);
  assert.equal(r.vendor, "Amazon");
  assert.equal(r.vendorDomain, "amazon.de");
  assert.equal(r.hasPdf, false);
  assert.equal(r.docDate, "2026-12-03");
  assert.ok(r.notes.some((n) => /payment service/.test(n)));
  assert.ok(r.notes.some((n) => /not a VAT invoice/.test(n)));
  const json = JSON.stringify(r);
  assert.ok(!json.includes("DE00") && !json.includes("000000000000001") && !json.includes("17"), "keine IBAN, keine Referenz, kein Fälligkeitsdatum");
});

test("Beträge und Summenzeilen: inkl. Versand zählt, netto und Zwischensumme nicht", async () => {
  const { parseAmount, findTotal, extractReceipt } = await import("../src/receipts/extract.js");
  assert.equal(parseAmount("1.234,56"), 123456);
  assert.equal(parseAmount("1,234.56"), 123456);
  assert.equal(parseAmount("58.57"), 5857);
  assert.equal(parseAmount("abc"), null);
  assert.equal(findTotal("Gesamtbetrag inkl. Versand 51,50 €")?.cents, 5150);
  assert.equal(findTotal("Zwischensumme 10,00 €\nVersand 4,90 €\nGesamt\n14,90 €")?.cents, 1490);
  assert.equal(findTotal("Summe netto 100,00 €\nRechnungsbetrag 119,00 €")?.cents, 11900);
  assert.equal(findTotal("Order total: $12.99")?.currency, "USD");
  const credit = extractReceipt({ subject: "Ihre Gutschrift GS-2026-0042", fromAddress: "buchhaltung@laden.example", date: new Date("2026-03-02T10:00:00Z"),
    text: "Gutschriftsnummer GS-2026-0042 Gesamtbetrag 19,99 EUR", attachments: [{ filename: "Gutschrift.pdf", contentType: "application/pdf" }] });
  assert.equal(credit.kind, "credit_note");
  assert.equal(credit.amountCents, 1999);
  assert.equal(credit.vendor, "Laden");
  const iban = extractReceipt({ subject: "Rechnung", fromAddress: "a@b.example", date: new Date(), text: "Rechnungsnummer DE89370400440532013000 Gesamt 5,00 €", attachments: [] });
  assert.equal(iban.invoiceNo, null, "eine IBAN ist keine Rechnungsnummer");
});

// --------------------------------------------------------------- scan, review, filing (fake IMAP, real DB)

async function setup(name: string) {
  const users = await import("../src/auth/users.js");
  const accounts = await import("../src/imap/accounts.js");
  const db = await import("../src/db/database.js");
  const bulk = await import("../src/mcp/bulk.js");
  const receipts = await import("../src/receipts/receipts.js");
  const u = users.createUser(`rc-${name}`, `passwort-${name}-123456`);
  const a = accounts.createAccount({ userId: u.id, label: `${name}@example.org`, imapHost: "imap.example.org", imapPort: 993, imapTls: true, username: `${name}@example.org`, password: "geheim-123", smtpHost: "smtp.example.org", smtpPort: 587, smtpTls: false });
  const d = db.getDb();
  d.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, redirect_uris, grant_types, response_types) VALUES ('rc-c', '[]', 'authorization_code', 'code')").run();
  const tokenId = `tok-rc-${name}`;
  d.prepare("INSERT INTO oauth_tokens (id, access_token, client_id, user_id, account_id, account_ids, scopes, access_token_expires_at) VALUES (?, ?, 'rc-c', ?, ?, ?, 'mail:folders mail:read mail:search mail:modify', ?)")
    .run(tokenId, `hash-rc-${name}`, u.id, a.id, a.id, new Date(Date.now() + 3600e3).toISOString());
  d.prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  const imap = new FakeImap();
  imap.addFolder("INBOX", "\\Inbox", 7n);
  imap.addFolder("Archive", "\\Archive", 9n);
  bulk.setBulkClientProviderForTests(async () => imap as any);
  receipts.setReceiptClientProviderForTests(async () => imap as any);
  const ctx = { userId: u.id, accountId: a.id, accountIds: [a.id], scopes: ["mail:folders", "mail:read", "mail:search", "mail:modify"], clientId: "rc-c", tokenId };
  const runAll = async () => { for (let i = 0; i < 20; i++) await bulk.tickJobs(); };
  return { bulk, receipts, db: d, imap, ctx, runAll };
}

async function mime(opts: { from: string; subject: string; text: string; messageId: string; date: Date; replyTo?: string }) {
  const MailComposer = (await import("nodemailer/lib/mail-composer/index.js")).default as any;
  return await new MailComposer({ ...opts, to: "till@example.org" }).compile().build() as Buffer;
}

test("scan_receipts: findet Belege, markiert nichts als gelesen, speichert keine Inhalte; zweiter Lauf erkennt Bekanntes", async () => {
  const { receipts, imap, ctx, db } = await setup("scan");
  const d1 = new Date("2026-08-11T09:38:38Z");
  imap.add("INBOX", "notifications@ecwid.com", "Steuerrechnung für Bestellung #15564 – Filmlabor Beispiel", [], {
    messageId: "<inv-1@example>", date: d1,
    source: await mime({ from: '"Filmlabor Beispiel" <notifications@ecwid.com>', replyTo: "info@filmlabor-beispiel.de", subject: "Steuerrechnung für Bestellung #15564 – Filmlabor Beispiel", text: shopInvoiceText, messageId: "<inv-1@example>", date: d1 }),
  });
  const d2 = new Date("2026-12-03T15:27:11Z");
  imap.add("INBOX", "no-reply@amazon.de", "Deine Rechnung ist zur Zahlung bereit", [], {
    messageId: "<amz-1@example>", date: d2,
    source: await mime({ from: "no-reply@amazon.de", subject: "Deine Rechnung ist zur Zahlung bereit", text: amazonText, messageId: "<amz-1@example>", date: d2 }),
  });
  imap.add("INBOX", "news@laden.example", "Unser Newsletter im Dezember", [], { messageId: "<nl@example>", source: Buffer.from("Subject: x\r\n\r\nHallo") });

  const r1 = await receipts.scanReceipts(ctx as any, {});
  assert.equal(r1.examined, 3);
  assert.equal(r1.candidates, 2, "Newsletter wird gar nicht geladen");
  assert.equal(r1.receipts.length, 2);
  const amounts = r1.receipts.map((x: any) => x.amountCents).sort();
  assert.deepEqual(amounts, [5150, 5857]);
  assert.ok([...imap.folders.get("INBOX")!.msgs.values()].every((m) => !m.flags.has("\\Seen")), "Scan markiert nichts als gelesen");

  const stored = JSON.stringify(db.prepare("SELECT * FROM receipts").all());
  for (const secret of ["Filmentwicklung", "DE00123456780000000000", "Rotdorn", "Fälligkeit", "Riverty Bank"]) {
    assert.ok(!stored.includes(secret), `"${secret}" darf nicht in der Datenbank stehen`);
  }

  const r2 = await receipts.scanReceipts(ctx as any, {});
  assert.equal(r2.downloaded, 0, "bekannte Belege werden nicht erneut geladen");
  assert.equal(r2.alreadyKnown, 2);

  const list = receipts.listReceipts(ctx as any, { year: 2026 });
  assert.equal(list.count, 2);
  assert.equal(list.sum.EUR, "110,07 EUR");
});

test("Prüfen, Ablage nach Belege/<Jahr> trotz Rechnungswort, Stern bleibt, Rücknahme; fremde Belege unerreichbar", async () => {
  const { receipts, imap, ctx, db, runAll, bulk } = await setup("file");
  const ids: number[] = [];
  const insert = db.prepare(`INSERT INTO receipts (user_id, account_id, folder, uid, uidvalidity, message_id, mail_date, kind, vendor, doc_date, amount_cents, currency, has_pdf, confidence, created_at, updated_at)
    VALUES (?, ?, 'INBOX', ?, '7', ?, ?, ?, ?, ?, ?, 'EUR', 1, 0.9, ?, ?)`);
  const now = new Date().toISOString();
  for (const [subject, flags, kind, date] of [
    ["Ihre Rechnung 2026-1", [], "invoice", "2026-05-01"],
    ["Ihre Rechnung 2026-2", ["\\Flagged"], "invoice", "2026-06-01"],
    ["Ihre Rechnung 2025-9", [], "invoice", "2025-12-30"],
    ["Bestellbestätigung 777", [], "order_confirmation", "2026-07-01"],
  ] as const) {
    const uid = imap.add("INBOX", "rechnung@laden.example", subject, [...flags]);
    ids.push(Number(insert.run(ctx.userId, ctx.accountId, uid, `<m${uid}@x>`, now, kind, "Laden", date, 1000 + uid, now, now).lastInsertRowid));
  }
  // Nur Geprüftes wird abgelegt
  assert.equal((await receipts.previewReceiptFiling(ctx as any, {})).plans.length, 0);
  for (const id of ids.slice(0, 3)) receipts.setReceiptReview(ctx as any, { receiptId: id, review: "confirmed" });
  const fixed = receipts.setReceiptReview(ctx as any, { receiptId: ids[0], review: "confirmed", amount: "12,34" });
  assert.equal(fixed.amountCents, 1234);
  assert.equal(fixed.corrected, true);

  const prev = await receipts.previewReceiptFiling(ctx as any, {});
  assert.equal(prev.plans.length, 2, "ein Plan je Jahr");
  const p2026: any = prev.plans.find((p: any) => p.destination === "Belege.2026");
  assert.equal(p2026.inPlan, 1, "Rechnungswort schützt hier nicht, der Stern schon");
  assert.deepEqual(p2026.protected, { flagged: 1 });
  assert.equal(imap.folders.has("Belege.2026"), false, "Vorschau legt keine Ordner an");

  // Ein Ablageplan lässt sich nicht als normale Massenaktion starten
  assert.throws(() => bulk.applyBulkAction(ctx as any, { planId: p2026.planId }), /apply_receipt_filing/);
  const job = await receipts.applyReceiptFiling(ctx as any, { planId: p2026.planId });
  const p2025: any = prev.plans.find((p: any) => p.destination === "Belege.2025");
  await receipts.applyReceiptFiling(ctx as any, { planId: p2025.planId });
  await runAll();
  assert.equal(imap.folders.get("Belege.2026")!.msgs.size, 1);
  assert.equal(imap.folders.get("Belege.2025")!.msgs.size, 1);
  const r0 = receipts.getReceipt(ctx as any, { receiptId: ids[0] });
  assert.equal(r0.folder, "Belege.2026");
  assert.equal(r0.filed, true);

  bulk.undoJob(ctx as any, { jobId: job.jobId, dryRun: false });
  await runAll();
  const back = receipts.getReceipt(ctx as any, { receiptId: ids[0] });
  assert.equal(back.folder, "INBOX");
  assert.equal(back.filed, false);

  // CSV: keine Formeln, Semikolon-getrennt
  db.prepare("UPDATE receipts SET vendor = '=HYPERLINK(1)' WHERE id = ?").run(ids[1]);
  const csv = receipts.receiptsCsv(ctx.userId, 2026);
  assert.ok(csv.includes("'=HYPERLINK(1)"));
  assert.ok(csv.startsWith("﻿Datum;Anbieter"));

  // Anderer Nutzer sieht nichts
  const other = await setup("file-other");
  assert.throws(() => receipts.getReceipt(other.ctx as any, { receiptId: ids[0] }), /not found/);
  assert.equal(receipts.listReceipts(other.ctx as any, {}).count, 0);
});

test("Bestellbestätigung wird ausgeblendet, sobald die Rechnung zur selben Bestellung da ist", async () => {
  const { receipts, ctx, db } = await setup("sup");
  const now = new Date().toISOString();
  const ins = db.prepare(`INSERT INTO receipts (user_id, account_id, folder, uid, message_id, mail_date, kind, vendor, order_no, doc_date, amount_cents, currency, confidence, created_at, updated_at)
    VALUES (?, ?, 'INBOX', ?, ?, ?, ?, 'Shop', '4711', '2026-02-01', 5000, 'EUR', 0.8, ?, ?)`);
  ins.run(ctx.userId, ctx.accountId, 1, "<o@x>", now, "order_confirmation", now, now);
  const inv = Number(ins.run(ctx.userId, ctx.accountId, 2, "<i@x>", now, "invoice", now, now).lastInsertRowid);
  const l = receipts.listReceipts(ctx as any, {});
  assert.equal(l.count, 1);
  assert.equal(l.receipts[0].receiptId, inv);
  assert.equal(l.sum.EUR, "50,00 EUR", "nicht doppelt gezählt");
  assert.equal(receipts.listReceipts(ctx as any, { includeSuperseded: true }).count, 2);
});
