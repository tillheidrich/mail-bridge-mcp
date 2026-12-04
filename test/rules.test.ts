import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeImap } from "./fakeImap.js";

before(() => {
  process.chdir(mkdtempSync(join(tmpdir(), "mail-bridge-rules-")));
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  process.env.NODE_ENV = "test";
  process.env.ENCRYPTION_KEY = "c3".repeat(32);
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
});

const JET = "support+monitor@jetpack.com";

async function setup(name: string) {
  const users = await import("../src/auth/users.js");
  const accounts = await import("../src/imap/accounts.js");
  const db = await import("../src/db/database.js");
  const rules = await import("../src/mcp/rules.js");
  const bulk = await import("../src/mcp/bulk.js");
  const settings = await import("../src/settings.js");
  const u = users.createUser(`rules-${name}`, `passwort-${name}-123456`);
  const a = accounts.createAccount({ userId: u.id, label: `${name}@example.org`, imapHost: "imap.example.org", imapPort: 993, imapTls: true, username: `${name}@example.org`, password: "geheim-123", smtpHost: "smtp.example.org", smtpPort: 587, smtpTls: false });
  const imap = new FakeImap();
  imap.addFolder("INBOX", "\\Inbox", 7n);
  imap.addFolder("Archive", "\\Archive", 9n);
  imap.addFolder("Trash", "\\Trash", 11n);
  imap.addFolder("Spam", "\\Junk", 13n);
  rules.setRuleClientProviderForTests(async () => imap as any);
  bulk.setBulkClientProviderForTests(async () => imap as any);
  const ctx = { userId: u.id, accountId: a.id, accountIds: [a.id], scopes: ["mail:folders", "mail:read", "mail:search", "mail:modify"], clientId: "agent-x", tokenId: "t" };
  return { rules, settings, db: db.getDb(), imap, ctx, u, a };
}

const jetpack = { fromExact: JET, subjectAll: ["Blog von Till Junker"], subjectAny: ["wieder online", "offline oder reagiert nicht"] };

test("Agent kann Regel nur vorschlagen; erst die Freigabe der gezeigten Version wirkt, und nur auf neue Mails", async () => {
  const { rules, imap, ctx, u, db } = await setup("flow");
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!"); // alt: bleibt liegen
  const r = await rules.createRule(ctx as any, { name: "Jetpack Altblog", match: jetpack, actions: { markRead: true, moveTo: "archive" } });
  assert.equal(r.state, "draft");
  // Entwurf und Simulation ändern nichts
  imap.add("INBOX", JET, "Achtung: Blog von Till Junker ist anscheinend offline oder reagiert nicht");
  await rules.setRuleStateByAgent(ctx as any, { ruleId: r.ruleId, state: "shadow" });
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!");
  await rules.tickRules();
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 3, "Simulation verschiebt nichts");
  const runs = rules.listRuleRuns(ctx as any, { ruleId: r.ruleId });
  assert.equal(runs.runs[0].mode, "shadow");
  assert.equal(runs.runs[0].matched, 1, "Simulation sieht nur die nach dem Start eingegangene Mail");

  // Aktivierung nur mit der gezeigten Version
  await assert.rejects(rules.activateRule(u.id, r.ruleId, 99), /changed in the meantime/);
  await rules.activateRule(u.id, r.ruleId, 1);
  imap.add("INBOX", JET, "Achtung: Blog von Till Junker ist anscheinend offline oder reagiert nicht");
  imap.add("INBOX", "fake@jetpack.example", "Blog von Till Junker ist wieder online!"); // falscher Absender
  imap.add("INBOX", JET, "Blog von Till Junker ist wieder online!", ["\\Flagged"]); // geschützt
  await rules.tickRules();
  const archived = [...imap.folders.get("Archive")!.msgs.values()];
  assert.equal(archived.length, 1, "genau die eine neue, passende, ungeschützte Mail");
  assert.ok(archived[0].flags.has("\\Seen"));
  assert.equal(imap.folders.get("INBOX")!.msgs.size, 5);

  // Neustart / doppelter Lauf: nichts passiert doppelt
  await rules.tickRules();
  await rules.tickRules();
  assert.equal(imap.folders.get("Archive")!.msgs.size, 1);
  const items = db.prepare("SELECT COUNT(*) AS n FROM mail_rule_items").get() as any;
  assert.equal(items.n, 1);
});

test("Änderung durch den Agenten macht die Regel wieder zum Entwurf; Pause stoppt; Agent kann nicht aktivieren", async () => {
  const { rules, imap, ctx, u } = await setup("change");
  const r = await rules.createRule(ctx as any, { name: "Recaps", match: { fromExact: "recap@social.example" }, actions: { markRead: true, moveTo: "archive" } });
  await rules.activateRule(u.id, r.ruleId, 1);
  const changed = await rules.updateRule(ctx as any, { ruleId: r.ruleId, match: { fromContains: "social.example" } });
  assert.equal(changed.state, "draft");
  assert.equal(changed.version, 2);
  imap.add("INBOX", "recap@social.example", "Dein Wochenrückblick");
  await rules.tickRules();
  assert.equal(imap.folders.get("Archive")!.msgs.size, 0, "geänderte Regel wirkt ohne neue Freigabe nicht");
  await assert.rejects(rules.setRuleStateByAgent(ctx as any, { ruleId: r.ruleId, state: "active" as any }), /only simulate, pause or archive/);
  // Unterschobene Änderung direkt in der Datenbank (ohne neue Version) wird erkannt
  await rules.activateRule(u.id, r.ruleId, 2);
  const { getDb } = await import("../src/db/database.js");
  getDb().prepare("UPDATE mail_rules SET match_json = ? WHERE id = ?").run(JSON.stringify({ fromContains: "example" }), r.ruleId);
  imap.add("INBOX", "boss@example", "Wichtig");
  await rules.tickRules();
  assert.equal(imap.folders.get("Archive")!.msgs.size, 0);
  const now = rules.listRules(ctx as any).rules.find((x: any) => x.ruleId === r.ruleId)!;
  assert.equal(now.state, "paused");
  assert.match(now.lastError!, /differs from the approved version/);
});

test("UIDVALIDITY-Wechsel: Regel fängt neu an und fasst alte UIDs nicht an; 'nur lesen' pausiert", async () => {
  const { rules, imap, ctx, u, settings, a } = await setup("uidv");
  const r = await rules.createRule(ctx as any, { name: "Status", match: { fromExact: "status@example.com" }, actions: { markRead: true } });
  await rules.activateRule(u.id, r.ruleId, 1);
  imap.folders.get("INBOX")!.uidValidity = 8n;
  imap.add("INBOX", "status@example.com", "Paket zugestellt");
  await rules.tickRules();
  assert.ok([...imap.folders.get("INBOX")!.msgs.values()].every((m) => !m.flags.has("\\Seen")));
  imap.add("INBOX", "status@example.com", "Paket zugestellt 2");
  await rules.tickRules();
  assert.equal([...imap.folders.get("INBOX")!.msgs.values()].filter((m) => m.flags.has("\\Seen")).length, 1, "nur die danach eingegangene");
  settings.setAccessLevel(u.id, a.id, "read");
  imap.add("INBOX", "status@example.com", "Paket zugestellt 3");
  await rules.tickRules();
  assert.equal([...imap.folders.get("INBOX")!.msgs.values()].filter((m) => m.flags.has("\\Seen")).length, 1);
  assert.equal(rules.listRules(ctx as any).rules[0].state, "paused");
});

test("Regeln: kein Spam als Ziel, keine Regel auf Gesendet/Papierkorb, kein Zugriff auf fremde Regeln", async () => {
  const s1 = await setup("own");
  await assert.rejects(s1.rules.createRule(s1.ctx as any, { name: "x1x", match: { fromExact: "a@b.cd" }, actions: { moveTo: "Spam" } }), /Spam/);
  await assert.rejects(s1.rules.createRule(s1.ctx as any, { name: "x2x", folder: "Trash", match: { fromExact: "a@b.cd" }, actions: { markRead: true } }), /not on Trash/);
  await assert.rejects(s1.rules.createRule(s1.ctx as any, { name: "x3x", match: { seen: false }, actions: { markRead: true } }), /needs a sender/);
  const r = await s1.rules.createRule(s1.ctx as any, { name: "ok rule", match: { fromExact: "a@b.cd" }, actions: { markRead: true } });
  const s2 = await setup("other");
  await assert.rejects(s2.rules.updateRule(s2.ctx as any, { ruleId: r.ruleId, name: "hijack" }), /Rule not found/);
  await assert.rejects(s2.rules.activateRule(s2.u.id, r.ruleId, 1), /Rule not found/);
  assert.throws(() => s2.rules.listRuleRuns(s2.ctx as any, { ruleId: r.ruleId }), /Rule not found/);
});
