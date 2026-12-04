import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeImap } from "./fakeImap.js";

before(() => {
  process.chdir(mkdtempSync(join(tmpdir(), "mail-bridge-bulk-")));
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  process.env.NODE_ENV = "test";
  process.env.ENCRYPTION_KEY = "b2".repeat(32);
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
});

const JET = "support+monitor@jetpack.com";

async function setup(name: string) {
  const users = await import("../src/auth/users.js");
  const accounts = await import("../src/imap/accounts.js");
  const db = await import("../src/db/database.js");
  const bulk = await import("../src/mcp/bulk.js");
  const settings = await import("../src/settings.js");
  const u = users.createUser(`bulk-${name}`, `passwort-${name}-123456`);
  const a = accounts.createAccount({ userId: u.id, label: `${name}@example.org`, imapHost: "imap.example.org", imapPort: 993, imapTls: true, username: `${name}@example.org`, password: "geheim-123", smtpHost: "smtp.example.org", smtpPort: 587, smtpTls: false });
  const d = db.getDb();
  d.prepare("INSERT OR IGNORE INTO oauth_clients (client_id, redirect_uris, grant_types, response_types) VALUES ('bulk-c', '[]', 'authorization_code', 'code')").run();
  const tokenId = `tok-${name}`;
  d.prepare("INSERT INTO oauth_tokens (id, access_token, client_id, user_id, account_id, account_ids, scopes, access_token_expires_at) VALUES (?, ?, 'bulk-c', ?, ?, ?, 'mail:folders mail:read mail:search mail:modify', ?)")
    .run(tokenId, `hash-${name}`, u.id, a.id, a.id, new Date(Date.now() + 3600e3).toISOString());
  const imap = new FakeImap();
  imap.addFolder("INBOX", "\\Inbox", 7n);
  imap.addFolder("Archive", "\\Archive", 9n);
  imap.addFolder("Trash", "\\Trash", 11n);
  imap.addFolder("Spam", "\\Junk", 13n);
  bulk.setBulkClientProviderForTests(async () => imap as any);
  const ctx = { userId: u.id, accountId: a.id, accountIds: [a.id], scopes: ["mail:folders", "mail:read", "mail:search", "mail:modify"], clientId: "bulk-c", tokenId };
  const runAll = async () => { for (let i = 0; i < 50; i++) await bulk.tickJobs(); };
  return { bulk, settings, db: d, imap, ctx, a, u, runAll };
}

const jetpackMatch = { fromExact: JET, subjectAll: ["Blog von Till Junker"], subjectAny: ["wieder online", "offline oder reagiert nicht"] };

test("Jetpack: nur die alte Blog-Meldung, Schutzfälle bleiben, Vorschau ändert nichts", async () => {
  const { bulk, imap, ctx } = await setup("jet");
  for (let i = 0; i < 5; i++) imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!");
  imap.add("INBOX", JET, "Achtung: Blog von Till Junker ist anscheinend offline oder reagiert nicht", ["\\Seen"]);
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!", ["\\Flagged"]);
  imap.add("INBOX", JET, "Achtung: PMPNZNG Shop ist offline oder reagiert nicht"); // anderes Projekt
  imap.add("INBOX", "fake-" + JET, "Blog von Till Junker ist wieder online!"); // anderer Absender
  imap.add("INBOX", JET, "Deine Rechnung: Blog von Till Junker ist wieder online"); // sieht nach Beleg aus

  const p = await bulk.previewBulkAction(ctx as any, { match: jetpackMatch, actions: { markRead: true, moveTo: "archive" } });
  assert.equal(p.matched, 8);
  assert.equal(p.inPlan, 6);
  assert.deepEqual(p.protected, { flagged: 1, looks_like_receipt_or_contract: 1 });
  assert.equal(p.destination, "Archive");
  assert.equal([...imap.folders.get("INBOX")!.msgs.values()].filter((m) => m.flags.has("\\Seen")).length, 1, "Vorschau markiert nichts als gelesen");
  assert.equal(imap.folders.get("Archive")!.msgs.size, 0);

  const job = bulk.applyBulkAction(ctx as any, { planId: p.planId });
  assert.throws(() => bulk.applyBulkAction(ctx as any, { planId: p.planId }), /already started/);
  // Nach der Vorschau neu eingegangen: darf nicht mitgenommen werden
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!");
  const { runAll } = { runAll: async () => { for (let i = 0; i < 5; i++) await bulk.tickJobs(); } };
  await runAll();
  const j = bulk.getJob(ctx as any, { jobId: job.jobId });
  assert.equal(j.state, "done");
  assert.equal(j.ok, 6);
  const archive = [...imap.folders.get("Archive")!.msgs.values()];
  assert.equal(archive.length, 6);
  assert.ok(archive.every((m) => m.flags.has("\\Seen")));
  const inbox = [...imap.folders.get("INBOX")!.msgs.values()];
  assert.equal(inbox.length, 5, "Stern, anderes Projekt, falscher Absender, Rechnung, neue Mail bleiben");
});

test("1.000 Mails in einer Freigabe, Neustart mitten drin, Rücknahme mit Konflikten", async () => {
  const { bulk, imap, ctx, db } = await setup("thousand");
  for (let i = 0; i < 1000; i++) imap.add("INBOX", "news@shop.example", `Angebot der Woche ${i}`, i % 3 === 0 ? ["\\Seen"] : []);
  const p = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "news@shop.example", subjectAll: ["Angebot"] }, actions: { markRead: true, moveTo: "Archive" }, limit: 20000 });
  assert.equal(p.inPlan, 1000);
  const job = bulk.applyBulkAction(ctx as any, { planId: p.planId });

  // Verbindung bricht nach dem 2. MOVE ab: Job steht auf Fehler, Fortschritt bleibt erhalten
  imap.failMoveAfter = 2;
  await bulk.tickJobs();
  let j = bulk.getJob(ctx as any, { jobId: job.jobId });
  assert.equal(j.state, "failed");
  assert.equal(j.ok, 400);
  // Weiter wie nach einem Neustart: Job wieder anstoßen
  imap.failMoveAfter = Infinity;
  db.prepare("UPDATE bulk_jobs SET state = 'running' WHERE id = ?").run(job.jobId);
  bulk.startJobs(); bulk.stopJobs(); // setzt 'running' auf 'pending' wie beim Start
  for (let i = 0; i < 10; i++) await bulk.tickJobs();
  j = bulk.getJob(ctx as any, { jobId: job.jobId });
  assert.equal(j.state, "done");
  assert.equal(imap.folders.get("Archive")!.msgs.size, 1000);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 0);
  assert.equal(j.ok, 1000, "jede Mail genau einmal erfasst");

  // Nutzer verschiebt eine Mail aus dem Archiv weg und liest eine ungelesene: Rücknahme lässt die Verschobene in Ruhe
  const arch = imap.folders.get("Archive")!;
  const first = [...arch.msgs.keys()][0];
  const moved = arch.msgs.get(first)!; arch.msgs.delete(first); imap.folders.get("Trash")!.msgs.set(1, moved);
  const dry = bulk.undoJob(ctx as any, { jobId: job.jobId, dryRun: true }) as any;
  assert.equal(dry.wouldMoveBack, 1000);
  const undo = bulk.undoJob(ctx as any, { jobId: job.jobId, dryRun: false }) as any;
  for (let i = 0; i < 10; i++) await bulk.tickJobs();
  const u = bulk.getJob(ctx as any, { jobId: undo.jobId });
  assert.equal(u.state, "done");
  assert.equal(u.ok, 999);
  assert.equal(u.skipped, 1);
  const inbox = [...imap.folders.get("INBOX")!.msgs.values()];
  assert.equal(inbox.length, 999);
  assert.equal(inbox.filter((m) => m.flags.has("\\Seen")).length, 333, "vorher Gelesene bleiben gelesen, der Rest ist wieder ungelesen");
  assert.throws(() => bulk.undoJob(ctx as any, { jobId: job.jobId, dryRun: false }), /already undone/);
});

test("UIDVALIDITY ändert sich nach der Vorschau: Job stoppt, nichts wird geändert", async () => {
  const { bulk, imap, ctx } = await setup("uidv");
  for (let i = 0; i < 10; i++) imap.add("INBOX", "status@example.com", `Paket ${i} zugestellt`);
  const p = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "status@example.com" }, actions: { markRead: true, moveTo: "archive" } });
  const job = bulk.applyBulkAction(ctx as any, { planId: p.planId });
  imap.folders.get("INBOX")!.uidValidity = 8n;
  await bulk.tickJobs();
  const j = bulk.getJob(ctx as any, { jobId: job.jobId });
  assert.equal(j.state, "failed");
  assert.match(j.error, /UIDVALIDITY/);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 10);
  assert.ok([...imap.folders.get("INBOX")!.msgs.values()].every((m) => !m.flags.has("\\Seen")));
});

test("Stern während des Jobs schützt die Mail; widerrufene Verbindung oder 'nur lesen' stoppt", async () => {
  const { bulk, imap, ctx, db, settings, a, u } = await setup("guard");
  for (let i = 0; i < 5; i++) imap.add("INBOX", "recap@social.example", `Dein Wochenrückblick ${i}`);
  const p = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "recap@social.example" }, actions: { moveTo: "archive" } });
  imap.folders.get("INBOX")!.msgs.get(2)!.flags.add("\\Flagged");
  const job = bulk.applyBulkAction(ctx as any, { planId: p.planId });
  await bulk.tickJobs();
  const j = bulk.getJob(ctx as any, { jobId: job.jobId, problems: true }) as any;
  assert.equal(j.ok, 4);
  assert.equal(j.skipped, 1);
  assert.equal(j.problems[0].uid, 2);

  for (let i = 0; i < 3; i++) imap.add("INBOX", "recap@social.example", `Dein Wochenrückblick neu ${i}`);
  const p2 = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "recap@social.example" }, actions: { moveTo: "archive" } });
  settings.setAccessLevel(u.id, a.id, "read");
  assert.throws(() => bulk.applyBulkAction(ctx as any, { planId: p2.planId }), /read only/);
  settings.setAccessLevel(u.id, a.id, "organize");
  const job2 = bulk.applyBulkAction(ctx as any, { planId: p2.planId });
  db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE id = ?").run(ctx.tokenId);
  await bulk.tickJobs();
  const j2 = bulk.getJob(ctx as any, { jobId: job2.jobId });
  assert.equal(j2.state, "failed");
  assert.match(j2.error, /connection was removed/);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 4, "nichts verschoben");
});

test("Fremde Pläne und Jobs sind nicht erreichbar; Ziel Spam ist verboten; leere Regel wird abgelehnt", async () => {
  const s1 = await setup("owner");
  for (let i = 0; i < 3; i++) s1.imap.add("INBOX", "promo@shop.example", `Rabatt ${i}`);
  const p = await s1.bulk.previewBulkAction(s1.ctx as any, { match: { fromExact: "promo@shop.example" }, actions: { markRead: true } });
  const s2 = await setup("intruder");
  assert.throws(() => s2.bulk.applyBulkAction(s2.ctx as any, { planId: p.planId }), /Plan not found/);
  const job = s1.bulk.applyBulkAction(s1.ctx as any, { planId: p.planId });
  assert.throws(() => s2.bulk.getJob(s2.ctx as any, { jobId: job.jobId }), /Job not found/);
  assert.throws(() => s2.bulk.controlJob(s2.ctx as any, { jobId: job.jobId, action: "cancel" }), /Job not found/);
  assert.throws(() => s2.bulk.undoJob(s2.ctx as any, { jobId: job.jobId, dryRun: true }), /Job not found/);
  await assert.rejects(s1.bulk.previewBulkAction(s1.ctx as any, { match: { fromExact: "promo@shop.example" }, actions: { moveTo: "Spam" } }), /Spam/);
  await assert.rejects(s1.bulk.previewBulkAction(s1.ctx as any, { match: { seen: false }, actions: { markRead: true } }), /needs a sender/);
});

test("Jetpack in den Papierkorb: Ziel 'trash', Schutz greift, Rücknahme holt alles zurück", async () => {
  const { bulk, imap, ctx } = await setup("trash");
  // Leftover jobs of earlier tests would run against this fake server (the test client provider is global)
  (await import("../src/db/database.js")).getDb().prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  for (let i = 0; i < 4; i++) imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!");
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!", ["\\Flagged"]);
  const p = await bulk.previewBulkAction(ctx as any, { match: jetpackMatch, actions: { markRead: true, moveTo: "trash" } });
  assert.equal(p.destination, "Trash");
  assert.equal(p.inPlan, 4);
  const job = bulk.applyBulkAction(ctx as any, { planId: p.planId });
  for (let i = 0; i < 5; i++) await bulk.tickJobs();
  assert.equal(bulk.getJob(ctx as any, { jobId: job.jobId }).ok, 4);
  assert.equal(imap.folders.get("Trash")!.msgs.size, 4);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 1, "Stern bleibt im Posteingang");
  bulk.undoJob(ctx as any, { jobId: job.jobId, dryRun: false });
  for (let i = 0; i < 5; i++) await bulk.tickJobs();
  assert.equal(imap.folders.get("Trash")!.msgs.size, 0);
  const inbox = [...imap.folders.get("INBOX")!.msgs.values()];
  assert.equal(inbox.length, 5);
  assert.equal(inbox.filter((m) => !m.flags.has("\\Seen")).length, 5, "Ungelesen-Status wiederhergestellt");
});

test("Nur gelesen markieren: Rechnungen und Sterne zählen mit, verschoben wird nichts davon", async () => {
  const { bulk, imap, ctx } = await setup("readonly");
  (await import("../src/db/database.js")).getDb().prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  imap.add("INBOX", "shop@laden.example", "Ihre Rechnung 4711");
  imap.add("INBOX", "shop@laden.example", "Angebot der Woche", ["\\Flagged"]);
  const read = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "shop@laden.example" }, actions: { markRead: true } });
  assert.equal(read.inPlan, 2);
  assert.deepEqual(read.protected, {});
  const move = await bulk.previewBulkAction(ctx as any, { match: { fromExact: "shop@laden.example" }, actions: { markRead: true, moveTo: "archive" } });
  assert.equal(move.inPlan, 0, "verschieben bleibt geschützt");
  bulk.applyBulkAction(ctx as any, { planId: read.planId });
  for (let i = 0; i < 5; i++) await bulk.tickJobs();
  const inbox = [...imap.folders.get("INBOX")!.msgs.values()];
  assert.ok(inbox.every((m) => m.flags.has("\\Seen")));
  assert.ok(inbox.some((m) => m.flags.has("\\Flagged")), "Stern bleibt");
});

test("Alles gelesen: eine Freigabe für alle Ordner, Papierkorb bleibt, spätere Mails bleiben ungelesen, Rücknahme", async () => {
  const { bulk, imap, ctx } = await setup("allread");
  (await import("../src/db/database.js")).getDb().prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  imap.add("INBOX", "a@x.example", "Ihre Rechnung 1");
  imap.add("INBOX", "b@x.example", "Hallo Till", ["\\Flagged"]);
  imap.add("INBOX", "c@x.example", "schon gelesen", ["\\Seen"]);
  imap.add("Archive", "d@x.example", "alt 1");
  imap.add("Archive", "e@x.example", "alt 2");
  imap.add("Trash", "f@x.example", "weg");
  const p = await bulk.previewMarkAllRead(ctx as any, {});
  assert.equal(p.totalUnread, 4);
  assert.deepEqual(p.plans.map((x: any) => [x.folder, x.unread]).sort(), [["Archive", 2], ["INBOX", 2]]);
  imap.add("INBOX", "g@x.example", "kam nach der Vorschau");
  const started = bulk.applyPlanGroup(ctx as any, { groupId: p.groupId! });
  assert.equal(started.jobs.length, 2);
  assert.throws(() => bulk.applyPlanGroup(ctx as any, { groupId: p.groupId! }), /already started/);
  for (let i = 0; i < 10; i++) await bulk.tickJobs();
  const unread = (f: string) => [...imap.folders.get(f)!.msgs.values()].filter((m) => !m.flags.has("\\Seen")).length;
  assert.equal(unread("INBOX"), 1, "nur die neue Mail");
  assert.equal(unread("Archive"), 0);
  assert.equal(unread("Trash"), 1, "Papierkorb nur auf Wunsch");
  for (const j of started.jobs) bulk.undoJob(ctx as any, { jobId: j.jobId, dryRun: false });
  for (let i = 0; i < 10; i++) await bulk.tickJobs();
  assert.equal(unread("INBOX"), 3);
  assert.equal(unread("Archive"), 2);
  assert.equal([...imap.folders.get("INBOX")!.msgs.values()].find((m) => m.subject === "schon gelesen")!.flags.has("\\Seen"), true, "vorher Gelesenes bleibt gelesen");

  const other = await setup("allread-other");
  assert.throws(() => other.bulk.applyPlanGroup(other.ctx as any, { groupId: p.groupId! }), /not found/);
});

test("Mehrere Massenaktionen in einer Freigabe; leere Pläne fallen weg", async () => {
  const { bulk, imap, ctx } = await setup("multi");
  (await import("../src/db/database.js")).getDb().prepare("UPDATE bulk_jobs SET state = 'cancelled' WHERE state IN ('pending', 'running', 'paused')").run();
  for (let i = 0; i < 3; i++) imap.add("INBOX", "news@one.example", "Newsletter Eins");
  for (let i = 0; i < 2; i++) imap.add("INBOX", "news@two.example", "Newsletter Zwei");
  const p = await bulk.previewMultiBulkAction(ctx as any, { items: [
    { label: "eins", match: { fromExact: "news@one.example" }, actions: { markRead: true, moveTo: "archive" } },
    { label: "zwei", match: { fromExact: "news@two.example" }, actions: { moveTo: "trash" } },
    { label: "leer", match: { fromExact: "nobody@none.example" }, actions: { markRead: true } },
    { label: "kaputt", match: { seen: false }, actions: { markRead: true } },
  ] });
  assert.equal(p.totalInPlans, 5);
  assert.match(p.items[3].error, /needs a sender/);
  const s = bulk.applyPlanGroup(ctx as any, { groupId: p.groupId! });
  assert.equal(s.jobs.length, 2);
  for (let i = 0; i < 10; i++) await bulk.tickJobs();
  assert.equal(imap.folders.get("Archive")!.msgs.size, 3);
  assert.equal(imap.folders.get("Trash")!.msgs.size, 2);
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 0);
});
