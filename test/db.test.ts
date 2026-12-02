import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test run gets its own empty database (data/ below the working directory)
before(() => {
  process.chdir(mkdtempSync(join(tmpdir(), "mail-bridge-test-")));
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  process.env.NODE_ENV = "test";
  process.env.ENCRYPTION_KEY = "a1".repeat(32);
  process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
});

async function load() {
  const users = await import("../src/auth/users.js");
  const accounts = await import("../src/imap/accounts.js");
  const resolve = await import("../src/mcp/accountResolve.js");
  const settings = await import("../src/settings.js");
  const db = await import("../src/db/database.js");
  const budget = await import("../src/mcp/sendBudget.js");
  return { ...users, ...accounts, ...resolve, ...settings, ...db, ...budget };
}

function account(m: any, userId: string, label: string) {
  return m.createAccount({ userId, label, imapHost: "imap.example.org", imapPort: 993, imapTls: true, username: `${label}@example.org`, password: "geheim-123", smtpHost: "smtp.example.org", smtpPort: 465, smtpTls: true });
}

test("IDOR: eine Verbindung erreicht nur freigegebene Postfächer des eigenen Nutzers", async () => {
  const m = await load();
  const alice = m.createUser("alice", "passwort-alice-123");
  const bob = m.createUser("bob", "passwort-bob-12345");
  const a1 = account(m, alice.id, "alice1");
  const a2 = account(m, alice.id, "alice2");
  const b1 = account(m, bob.id, "bob1");

  const ctx = { userId: alice.id, accountId: "", accountIds: [a1.id], scopes: ["mail:read"], clientId: "c" };
  assert.equal(m.resolveAccount(ctx).id, a1.id);
  assert.throws(() => m.resolveAccount(ctx, a2.id), /Unknown account/);
  assert.throws(() => m.resolveAccount(ctx, "bob1@example.org"), /Unknown account/);

  // Even if a token listed a foreign account id, it is filtered out
  const forged = { ...ctx, accountIds: [a1.id, b1.id] };
  assert.deepEqual(m.allowedAccounts(forged).map((a: any) => a.id), [a1.id]);
  assert.throws(() => m.resolveAccount(forged, b1.id), /Unknown account/);

  // Several mailboxes without 'account' must not pick one silently
  assert.throws(() => m.resolveAccount({ ...ctx, accountIds: [a1.id, a2.id] }), /Several accounts/);

  // Bob cannot delete Alice's mailbox
  assert.equal(m.deleteAccount(a1.id, bob.id), false);
  assert.ok(m.getAccount(a1.id));
});

test("Postfach löschen entfernt Signatur, Aliasse und Absendername", async () => {
  const m = await load();
  const u = m.createUser("carla", "passwort-carla-123");
  const a = account(m, u.id, "carla1");
  m.setSignature(u.id, a.id, { text: "Gruß", html: null });
  m.setAliases(u.id, a.id, ["Info@Example.org"]);
  m.setFromName(u.id, a.id, "Carla <evil>\r\nBcc: x");
  assert.deepEqual(m.getAliases(u.id, a.id), ["info@example.org"]);
  assert.equal(m.getFromName(u.id, a.id), "Carla evilBcc: x");
  assert.equal(m.deleteAccount(a.id, u.id), true);
  assert.equal(m.getSignature(u.id, a.id), null);
  assert.deepEqual(m.getAliases(u.id, a.id), []);
  assert.equal(m.getFromName(u.id, a.id), null);
});

test("Sendelimit: Standard 100, 0 heißt unbegrenzt, Unsinn fällt auf 100 zurück", async () => {
  const m = await load();
  const u = m.createUser("dora", "passwort-dora-1234");
  delete process.env.SEND_DAILY_LIMIT;
  assert.equal(m.getSendDailyLimit(u.id), 100);
  m.setSetting(u.id, "send_daily_limit", "0");
  assert.equal(m.getSendDailyLimit(u.id), 0);
  m.setSetting(u.id, "send_daily_limit", "-5");
  assert.equal(m.getSendDailyLimit(u.id), 100);
  m.setSetting(u.id, "send_daily_limit", "25");
  assert.equal(m.getSendDailyLimit(u.id), 25);
});

test("Passwörter der Postfächer liegen verschlüsselt in der Datenbank", async () => {
  const m = await load();
  const u = m.createUser("emil", "passwort-emil-1234");
  const a = account(m, u.id, "emil1");
  const row = m.getDb().prepare("SELECT password_encrypted FROM imap_accounts WHERE id = ?").get(a.id) as any;
  assert.ok(!String(row.password_encrypted).includes("geheim-123"));
  assert.equal(m.getAccountPassword(m.getAccount(a.id)), "geheim-123");
});

test("Sendelimit: Plätze werden vor dem Senden reserviert", async () => {
  const m = await load();
  const u = m.createUser("frida", "passwort-frida-1234");
  m.setSetting(u.id, "send_daily_limit", "2");
  const a = m.reserveSend(u.id);
  const b = m.reserveSend(u.id);
  assert.throws(() => m.reserveSend(u.id), /Daily send limit/);
  m.settleSend(b.id, false); // failed send frees its slot
  const c = m.reserveSend(u.id);
  m.settleSend(a.id, true);
  m.settleSend(c.id, true);
  assert.equal(m.sentLast24h(u.id), 2);
  m.setSetting(u.id, "send_daily_limit", "0");
  m.settleSend(m.reserveSend(u.id).id, true); // 0 = unlimited
});

test("Verbindungen: 'alle Postfächer' überleben das Löschen eines Postfachs, feste Listen werden getrennt", async () => {
  const m = await load();
  const u = m.createUser("gerd", "passwort-gerd-12345");
  const a = account(m, u.id, "gerd1");
  const b = account(m, u.id, "gerd2");
  const db = m.getDb();
  const ins = db.prepare(`INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, account_id, account_ids, scopes, access_token_expires_at, refresh_token_expires_at, all_accounts)
    VALUES (?, ?, ?, 'c', ?, ?, ?, 'mail:read', '2999-01-01', '2999-01-01', ?)`);
  ins.run("fest", "h1", "r1", u.id, a.id, `${a.id},${b.id}`, 0);
  ins.run("alle", "h2", "r2", u.id, a.id, `${a.id},${b.id}`, 1);
  assert.equal(m.deleteAccount(b.id, u.id), true);
  const st = (id: string) => (db.prepare("SELECT revoked FROM oauth_tokens WHERE id = ?").get(id) as any).revoked;
  assert.equal(st("fest"), 1);
  assert.equal(st("alle"), 0);
});

test("Mehrere Signaturen: Standard, Auswahl per Name, alte Einzelsignatur wird übernommen", async () => {
  const m = await load();
  const u = m.createUser("hanna", "passwort-hanna-1234");
  const a = account(m, u.id, "hanna1");
  // Old single signature shows up as "Standard"
  m.setSignature(u.id, a.id, { text: "Alt", html: null });
  assert.deepEqual(m.getSignatures(u.id, a.id).map((s: any) => [s.name, s.isDefault]), [["Standard", true]]);

  m.setSignatures(u.id, a.id, [
    { name: "Dienstlich", text: "Till Heidrich\nHeidrich Digital", html: null, isDefault: true },
    { name: "Privat", text: "Till", html: null, isDefault: false },
  ]);
  const list = m.getSignatures(u.id, a.id);
  assert.equal(list.length, 2);
  assert.equal(m.pickSignature(list)?.name, "Dienstlich");
  assert.equal(m.pickSignature(list, "privat")?.text, "Till");
  assert.throws(() => m.pickSignature(list, "Uni"), /Available: Dienstlich, Privat/);
  assert.equal(m.getSignature(u.id, a.id), null); // old key emptied

  assert.throws(() => m.setSignatures(u.id, a.id, [
    { name: "A", text: "x", html: null, isDefault: true }, { name: "a", text: "y", html: null, isDefault: false },
  ]), /used twice/);
  // Two defaults → only the first stays default
  m.setSignatures(u.id, a.id, [
    { name: "A", text: "x", html: null, isDefault: true }, { name: "B", text: "y", html: null, isDefault: true },
  ]);
  assert.deepEqual(m.getSignatures(u.id, a.id).map((s: any) => s.isDefault), [true, false]);

  assert.equal(m.deleteAccount(a.id, u.id), true);
  assert.deepEqual(m.getSignatures(u.id, a.id), []);
});
