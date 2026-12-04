import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeImap } from "./fakeImap.js";
import { parsePatterns, matchesPattern, isHiddenSender, disallowedRecipients } from "../src/mcp/addressRules.js";
import { authResults, authVerdict, extractLinks, parseInvitations } from "../src/imap/signals.js";
import { parseMessage } from "../src/imap/parse.js";

before(() => {
  process.chdir(mkdtempSync(join(tmpdir(), "mail-bridge-protection-")));
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  process.env.NODE_ENV = "test";
  process.env.ENCRYPTION_KEY = "d4".repeat(32);
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
});

test("Adresslisten: Domain-Kurzform, Muster, kein Durchrutschen über ähnliche Domains", () => {
  assert.deepEqual(parsePatterns("Bank.de\npraxis@beispiel.de, *@*.kasse.de"), ["*@bank.de", "praxis@beispiel.de", "*@*.kasse.de"]);
  assert.throws(() => parsePatterns("*@*"), /every address/);
  assert.throws(() => parsePatterns("kein eintrag"), /Not an address/);
  assert.equal(matchesPattern("*@bank.de", "Service@BANK.de"), true);
  assert.equal(matchesPattern("*@bank.de", "a@bank.de.evil.com"), false);
  assert.equal(matchesPattern("*@bank.de", "a@evilbank.de"), false);
  assert.equal(matchesPattern("*@*.kasse.de", "info@post.kasse.de"), true);
  assert.equal(isHiddenSender(["*@bank.de"], ["x@bank.de"]), true);
  assert.equal(isHiddenSender(["*@bank.de"], ["x@shop.de"]), false);
  assert.equal(isHiddenSender(["*@bank.de"], ["x@shop.de", "y@shop.de"]), true, "mehrere Absender bei aktiver Liste: versteckt");
  assert.equal(isHiddenSender([], ["x@bank.de"]), false);
  assert.deepEqual(disallowedRecipients([], ["a@b.de"]), [], "leere Liste: keine Einschränkung");
  assert.deepEqual(disallowedRecipients(["*@kunde.de"], ["a@kunde.de", "b@fremd.de"]), ["b@fremd.de"]);
});

test("Signale: Absenderprüfung nur aus dem obersten Header, Links, Einladungen", () => {
  const a = authResults(["mx.strato.de; spf=pass smtp.mailfrom=x; dkim=pass header.d=x; dmarc=pass", "evil; spf=fail"]);
  assert.deepEqual(a, { spf: "pass", dkim: "pass", dmarc: "pass", by: "mx.strato.de" });
  assert.equal(authVerdict(a), "pass");
  assert.equal(authVerdict(authResults(["mx; spf=softfail; dmarc=fail"])), "fail");
  assert.equal(authVerdict(null), "unknown");
  assert.equal(authVerdict(authResults(["strato.com; spf=permerror; dkim=pass; dmarc=pass"])), "pass", "echte Amazon-Mail: SPF-Fehler beim Anbieter, DMARC entscheidet");
  assert.equal(authVerdict(authResults(["mx; spf=fail"])), "fail");
  assert.equal(authVerdict(authResults(["mx; spf=permerror"])), "unknown");
  const links = extractLinks('<a href="https://shop.example/a?x=1&amp;y=2">x</a><a href="javascript:alert(1)">y</a>', "Siehe https://example.org/info. oder mailto:info@example.org");
  assert.deepEqual(links, ["https://shop.example/a?x=1&y=2", "https://example.org/info", "mailto:info@example.org"]);
  const inv = parseInvitations("BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nSUMMARY:Abstimmung\\, Website\r\nDTSTART:20261210T090000Z\r\nDTEND:20261210T100000Z\r\nORGANIZER:mailto:kunde@example.org\r\nUID:abc\r\nEND:VEVENT\r\nEND:VCALENDAR");
  assert.equal(inv.length, 1);
  assert.equal(inv[0].title, "Abstimmung, Website");
  assert.equal(inv[0].method, "REQUEST");
  assert.equal(inv[0].organizer, "kunde@example.org");
});

test("Lesen in Abschnitten und Signale aus einer echten MIME-Mail", async () => {
  const MailComposer = (await import("nodemailer/lib/mail-composer/index.js")).default as any;
  const text = "A".repeat(1500) + "ENDE https://example.org/x";
  const src: Buffer = await new MailComposer({
    from: "kunde@example.org", to: "till@example.org", subject: "Termin", text,
    headers: { "Authentication-Results": "mx.example.net; spf=pass; dkim=fail; dmarc=fail" },
    icalEvent: { method: "REQUEST", content: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Call\r\nDTSTART:20261210T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR" },
  }).compile().build();
  const p1: any = await parseMessage(src, 1000, { signals: true });
  assert.equal(p1.body.length, 1000);
  assert.equal(p1.nextOffset, 1000);
  assert.equal(p1.signals.senderCheck.verdict, "fail");
  assert.ok(p1.signals.links.includes("https://example.org/x"));
  assert.equal(p1.signals.invitations[0].title, "Call");
  const p2: any = await parseMessage(src, 1000, { offset: 1000 });
  assert.ok(p2.body.startsWith("AAAA") && p2.body.includes("ENDE"));
  assert.equal(p2.nextOffset, null);
});

async function setup(name: string) {
  const users = await import("../src/auth/users.js");
  const accounts = await import("../src/imap/accounts.js");
  const db = await import("../src/db/database.js");
  const bulk = await import("../src/mcp/bulk.js");
  const settings = await import("../src/settings.js");
  const del = await import("../src/mcp/tools/deleteMessages.js");
  const u = users.createUser(`pr-${name}`, `passwort-${name}-123456`);
  const a = accounts.createAccount({ userId: u.id, label: `${name}@example.org`, imapHost: "imap.example.org", imapPort: 993, imapTls: true, username: `${name}@example.org`, password: "geheim-123", smtpHost: "smtp.example.org", smtpPort: 587, smtpTls: false });
  const d = db.getDb();
  d.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, redirect_uris, grant_types, response_types) VALUES ('pr-c', '[]', 'authorization_code', 'code')").run();
  const tokenId = `tok-pr-${name}`;
  d.prepare("INSERT INTO oauth_tokens (id, access_token, client_id, user_id, account_id, account_ids, scopes, access_token_expires_at) VALUES (?, ?, 'pr-c', ?, ?, ?, 'mail:folders mail:read mail:search mail:modify', ?)")
    .run(tokenId, `hash-pr-${name}`, u.id, a.id, a.id, new Date(Date.now() + 3600e3).toISOString());
  d.prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  const imap = new FakeImap();
  imap.addFolder("INBOX", "\\Inbox", 7n);
  imap.addFolder("Archive", "\\Archive", 9n);
  imap.addFolder("Trash", "\\Trash", 11n);
  bulk.setBulkClientProviderForTests(async () => imap as any);
  del.setDeleteClientProviderForTests(async () => imap as any);
  const ctx = { userId: u.id, accountId: a.id, accountIds: [a.id], scopes: ["mail:folders", "mail:read", "mail:search", "mail:modify"], clientId: "pr-c", tokenId };
  return { bulk, settings, del, imap, ctx, d };
}

test("Unsichtbare Absender: tauchen in Massenaktionen nicht auf und werden auch beim Alles-gelesen übersprungen", async () => {
  const { bulk, settings, imap, ctx } = await setup("hidden");
  imap.add("INBOX", "service@bank.de", "Kontoauszug");
  imap.add("INBOX", "news@shop.de", "Angebot");
  settings.setHiddenSenders(ctx.userId, ctx.accountId, "bank.de");
  const p = await bulk.previewBulkAction(ctx as any, { match: { subjectAny: ["Kontoauszug", "Angebot"] }, actions: { markRead: true } });
  assert.equal(p.matched, 1, "die Bank-Mail existiert für den Agenten nicht");
  const all = await bulk.previewMarkAllRead(ctx as any, {});
  assert.equal(all.totalUnread, 2, "die Vorschau zählt per Suche, ohne Inhalte");
  bulk.applyPlanGroup(ctx as any, { groupId: all.groupId! });
  for (let i = 0; i < 5; i++) await bulk.tickJobs();
  const bank = [...imap.folders.get("INBOX")!.msgs.values()].find((m) => m.from === "service@bank.de")!;
  assert.equal(bank.flags.has("\\Seen"), false, "versteckte Mail bleibt unberührt");
});

test("Endgültig löschen: standardmäßig aus, mit Vorschau, Schutz bleibt", async () => {
  const { settings, del, imap, ctx } = await setup("delete");
  const a = imap.add("INBOX", "news@shop.de", "Newsletter");
  const b = imap.add("INBOX", "shop@laden.de", "Ihre Rechnung 99");
  const c = imap.add("INBOX", "x@y.de", "Wichtig", ["\\Flagged"]);
  await assert.rejects(() => del.deleteMessages(ctx as any, { uids: [a] }), /switched off/);
  settings.setMailboxOptions(ctx.userId, ctx.accountId, { allowDelete: true, allowRawImap: false, allowAttachmentLinks: false });
  const prev = await del.deleteMessages(ctx as any, { uids: [a, b, c, 999] });
  assert.deepEqual(prev.wouldDelete, [a]);
  assert.equal(prev.confirmed, false);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 3, "Vorschau löscht nichts");
  const done = await del.deleteMessages(ctx as any, { uids: [a, b, c], confirm: true });
  assert.deepEqual(done.deleted, [a]);
  assert.equal(imap.folders.get("INBOX")!.msgs.has(a), false);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 2);
});

test("Rohe IMAP-Befehle: doppelt abgeschaltet und ohne Login- oder Mehrzeilen-Tricks", async () => {
  const raw = await import("../src/mcp/tools/rawImap.js");
  assert.throws(() => raw.checkRawCommand("LOGIN a b"), /not allowed/);
  assert.throws(() => raw.checkRawCommand("SELECT INBOX\r\nA9 LOGOUT"), /single line/);
  assert.throws(() => raw.checkRawCommand("APPEND INBOX {12}"), /Literals/);
  assert.equal(raw.checkRawCommand(" UID SEARCH UNSEEN "), "UID SEARCH UNSEEN");
  const { ctx } = await setup("raw");
  await assert.rejects(() => raw.imapCommand(ctx as any, { commands: ["NOOP"] }), /switched off on this server/);
});
