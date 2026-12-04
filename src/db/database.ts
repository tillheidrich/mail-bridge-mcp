import Database from "better-sqlite3";
import { join } from "path";
import { mkdirSync } from "fs";
import { hashToken } from "../oauth/tokenHash.js";

let db: Database.Database;

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS imap_accounts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_tls INTEGER NOT NULL DEFAULT 1,
  username TEXT NOT NULL,
  password_encrypted TEXT NOT NULL,
  password_iv TEXT NOT NULL,
  smtp_host TEXT,
  smtp_port INTEGER DEFAULT 587,
  smtp_tls INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  grant_types TEXT NOT NULL,
  response_types TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  user_id TEXT NOT NULL REFERENCES users(id),
  account_id TEXT NOT NULL REFERENCES imap_accounts(id),
  redirect_uri TEXT NOT NULL,
  scopes TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  id TEXT PRIMARY KEY,
  access_token TEXT UNIQUE NOT NULL,
  refresh_token TEXT UNIQUE,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  scopes TEXT NOT NULL,
  access_token_expires_at TEXT NOT NULL,
  refresh_token_expires_at TEXT,
  revoked INTEGER DEFAULT 0
);
`;

/** Versioned migrations (PRAGMA user_version). Each runs exactly once, inside a transaction. */
const MIGRATIONS: ((db: Database.Database) => void)[] = [
  // 1: tokens & codes stored as SHA-256 hashes (a DB leak no longer exposes usable tokens),
  //    persistent web sessions, indexes.
  (db) => {
    const tokens = db.prepare("SELECT id, access_token, refresh_token FROM oauth_tokens").all() as
      { id: string; access_token: string; refresh_token: string | null }[];
    const updToken = db.prepare("UPDATE oauth_tokens SET access_token = ?, refresh_token = ? WHERE id = ?");
    for (const t of tokens) {
      updToken.run(hashToken(t.access_token), t.refresh_token ? hashToken(t.refresh_token) : null, t.id);
    }
    const codes = db.prepare("SELECT code FROM oauth_codes").all() as { code: string }[];
    const updCode = db.prepare("UPDATE oauth_codes SET code = ? WHERE code = ?");
    for (const c of codes) {
      updCode.run(hashToken(c.code), c.code);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
      CREATE INDEX IF NOT EXISTS idx_tokens_user ON oauth_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_tokens_account ON oauth_tokens(account_id);
      CREATE INDEX IF NOT EXISTS idx_imap_accounts_user ON imap_accounts(user_id);
    `);
  },
  // 2 (Mail Bridge): one connection may cover several mailboxes; audit log of agent actions
  //    (metadata only — never message contents, 90 days retention).
  (db) => {
    db.exec(`
      ALTER TABLE oauth_codes ADD COLUMN account_ids TEXT;
      ALTER TABLE oauth_tokens ADD COLUMN account_ids TEXT;
      UPDATE oauth_codes SET account_ids = account_id WHERE account_ids IS NULL;
      UPDATE oauth_tokens SET account_ids = account_id WHERE account_ids IS NULL;
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL DEFAULT (datetime('now')),
        user_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        account_id TEXT,
        tool TEXT NOT NULL,
        target TEXT,
        ok INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_user_ts ON audit_log(user_id, ts);
    `);
  },
  // 3 (Mail Bridge): calendar accounts (CalDAV, password encrypted like mail passwords) and per-user settings
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS calendar_accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL,
        base_url TEXT NOT NULL,
        username TEXT NOT NULL,
        password_encrypted TEXT NOT NULL,
        password_iv TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_accounts_user ON calendar_accounts(user_id);
      CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (user_id, key)
      );
    `);
  },
  // 4: send ledger. The daily send limit reserves a slot synchronously before any network call,
  //    so parallel send_draft calls cannot all pass the check (race).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS send_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        ts TEXT NOT NULL DEFAULT (datetime('now')),
        state TEXT NOT NULL CHECK (state IN ('pending', 'sent'))
      );
      CREATE INDEX IF NOT EXISTS idx_send_ledger_user_ts ON send_ledger(user_id, ts);
    `);
  },
  // 5: a connection can cover all mailboxes of the user, including ones added later
  (db) => {
    db.exec(`
      ALTER TABLE oauth_codes ADD COLUMN all_accounts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE oauth_tokens ADD COLUMN all_accounts INTEGER NOT NULL DEFAULT 0;
    `);
  },
  // 6: outbox for the undo window and scheduled sends, one-time confirmation codes for send_draft.
  //    Only references are stored (mailbox, draft UID, times), never mail content.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS send_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        send_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT,
        info TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_send_queue_due ON send_queue(state, send_at);
      CREATE INDEX IF NOT EXISTS idx_send_queue_user ON send_queue(user_id, id);
      CREATE TABLE IF NOT EXISTS send_confirmations (
        code_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        uid INTEGER NOT NULL,
        digest TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
  // 7: bulk actions. A plan is the exact, previewed set of UIDs; a job carries it out in chunks and
  //    records per message what happened (old/new UID, flags before), so it can be undone. Metadata only.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bulk_plans (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        source TEXT NOT NULL,
        uidvalidity TEXT NOT NULL,
        snapshot_max_uid INTEGER NOT NULL,
        match_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        dest TEXT,
        uids_json TEXT NOT NULL,
        matched INTEGER NOT NULL,
        eligible INTEGER NOT NULL,
        protected INTEGER NOT NULL,
        expires_at TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bulk_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        token_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('apply', 'undo')),
        plan_id TEXT,
        undo_of INTEGER,
        source TEXT NOT NULL,
        dest TEXT,
        uidvalidity TEXT NOT NULL,
        dest_uidvalidity TEXT,
        actions_json TEXT NOT NULL,
        uids_json TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        skipped INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'paused', 'done', 'failed', 'cancelled')),
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bulk_jobs_state ON bulk_jobs(state, id);
      CREATE INDEX IF NOT EXISTS idx_bulk_jobs_user ON bulk_jobs(user_id, id);
      CREATE TABLE IF NOT EXISTS bulk_job_items (
        job_id INTEGER NOT NULL,
        uid INTEGER NOT NULL,
        new_uid INTEGER,
        status TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'skipped', 'failed')),
        was_seen INTEGER,
        info TEXT,
        PRIMARY KEY (job_id, uid)
      );
    `);
  },
  // 8: standing rules for new mail. Activated only by the user in the dashboard, bound to a version.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mail_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        folder TEXT NOT NULL,
        match_json TEXT NOT NULL,
        actions_json TEXT NOT NULL,
        dest TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        state TEXT NOT NULL CHECK (state IN ('draft', 'shadow', 'active', 'paused', 'archived')),
        approved_version INTEGER,
        approved_hash TEXT,
        approved_at TEXT,
        checkpoint_uid INTEGER NOT NULL DEFAULT 0,
        uidvalidity TEXT,
        last_run_at TEXT,
        last_error TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mail_rules_user ON mail_rules(user_id, state);
      CREATE TABLE IF NOT EXISTS mail_rule_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id INTEGER NOT NULL,
        version INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('shadow', 'active')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        from_uid INTEGER,
        to_uid INTEGER,
        matched INTEGER NOT NULL DEFAULT 0,
        acted INTEGER NOT NULL DEFAULT 0,
        protected INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_mail_rule_runs_rule ON mail_rule_runs(rule_id, id);
      CREATE TABLE IF NOT EXISTS mail_rule_items (
        run_id INTEGER NOT NULL,
        uid INTEGER NOT NULL,
        new_uid INTEGER,
        was_seen INTEGER,
        PRIMARY KEY (run_id, uid)
      );
    `);
  },
  // 9: receipts. Metadata only (a few hundred bytes per receipt); the mail and the PDF stay in IMAP.
  // No text, no IBAN, no address, no due date. Amounts in cents.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        folder TEXT NOT NULL,
        uid INTEGER NOT NULL,
        uidvalidity TEXT,
        message_id TEXT NOT NULL,
        mail_date TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('invoice', 'credit_note', 'payment_request', 'order_confirmation')),
        vendor TEXT,
        vendor_domain TEXT,
        invoice_no TEXT,
        order_no TEXT,
        doc_date TEXT NOT NULL,
        amount_cents INTEGER,
        currency TEXT,
        has_pdf INTEGER NOT NULL DEFAULT 0,
        confidence REAL NOT NULL,
        notes TEXT,
        review TEXT NOT NULL DEFAULT 'new' CHECK (review IN ('new', 'confirmed', 'ignored')),
        corrected INTEGER NOT NULL DEFAULT 0,
        filed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (account_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_receipts_user ON receipts(user_id, doc_date);
      CREATE INDEX IF NOT EXISTS idx_receipts_loc ON receipts(account_id, folder, uid);
    `);
  },
  // 10: plan groups: several bulk plans approved together (mark all as read, multi-folder sorting)
  (db) => {
    db.exec(`
      ALTER TABLE bulk_plans ADD COLUMN group_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_bulk_plans_group ON bulk_plans(group_id);
    `);
  },
];

export function getDb(): Database.Database {
  if (!db) {
    const dataDir = join(process.cwd(), "data");
    mkdirSync(dataDir, { recursive: true });
    db = new Database(join(dataDir, "bridge.db"));
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    db.exec(BASE_SCHEMA);
    migrate(db);
  }
  return db;
}

function migrate(db: Database.Database): void {
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      MIGRATIONS[v](db);
      db.pragma(`user_version = ${v + 1}`);
    })();
    console.log(`Database migrated to version ${v + 1}`);
  }
}

/** Remove expired/used OAuth artifacts, stale sessions and never-used client registrations. */
export function cleanupDb(): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare("DELETE FROM oauth_codes WHERE expires_at < ? OR used = 1").run(now);
  db.prepare(`
    DELETE FROM oauth_tokens
    WHERE (refresh_token_expires_at IS NOT NULL AND refresh_token_expires_at < ?)
       OR (refresh_token_expires_at IS NULL AND access_token_expires_at < ?)
       OR (revoked = 1 AND access_token_expires_at < ?)
  `).run(now, now, new Date(Date.now() - 24 * 3600 * 1000).toISOString());
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  db.prepare("DELETE FROM audit_log WHERE ts < datetime('now', '-90 days')").run();
  db.prepare("DELETE FROM send_ledger WHERE ts < datetime('now', '-2 days')").run();
  db.prepare("DELETE FROM send_confirmations WHERE expires_at < ? OR used = 1").run(now);
  db.prepare("DELETE FROM bulk_plans WHERE expires_at < ?").run(now);
  // Rule runs without hits are only kept for a week; runs that changed mail for 180 days (undo reference)
  db.prepare("DELETE FROM mail_rule_runs WHERE acted = 0 AND started_at < ?").run(new Date(Date.now() - 7 * 86400_000).toISOString());
  db.prepare("DELETE FROM mail_rule_items WHERE run_id IN (SELECT id FROM mail_rule_runs WHERE started_at < ?)").run(new Date(Date.now() - 180 * 86400_000).toISOString());
  db.prepare("DELETE FROM mail_rule_runs WHERE started_at < ?").run(new Date(Date.now() - 180 * 86400_000).toISOString());
  db.prepare("DELETE FROM send_queue WHERE state IN ('sent', 'failed', 'cancelled') AND created_at < datetime('now', '-30 days')").run();
  // Receipt metadata is kept 10 full years after the document date (retention for tax documents), then removed
  db.prepare("DELETE FROM receipts WHERE doc_date < ?").run(`${new Date().getFullYear() - 11}-01-01`);
  // Dynamic client registrations that never received a token within 7 days (registration spam)
  db.prepare(`
    DELETE FROM oauth_clients
    WHERE created_at < datetime('now', '-7 days')
      AND client_id NOT IN (SELECT client_id FROM oauth_tokens)
      AND client_id NOT IN (SELECT client_id FROM oauth_codes)
  `).run();
}

export function closeDb(): void {
  db?.close();
}
