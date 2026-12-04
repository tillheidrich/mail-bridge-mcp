import { randomUUID } from "crypto";
import { getDb } from "../db/database.js";
import { encrypt, decrypt } from "./crypto.js";
import type { ImapAccount } from "../types.js";

interface CreateAccountInput {
  userId: string;
  label: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  username: string;
  password: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpTls?: boolean;
}

export function createAccount(input: CreateAccountInput): ImapAccount {
  const db = getDb();
  const id = randomUUID();
  const { ciphertext, iv } = encrypt(input.password);
  db.prepare(`
    INSERT INTO imap_accounts (id, user_id, label, imap_host, imap_port, imap_tls, username, password_encrypted, password_iv, smtp_host, smtp_port, smtp_tls)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, input.userId, input.label, input.imapHost, input.imapPort,
    input.imapTls ? 1 : 0, input.username, ciphertext, iv,
    input.smtpHost || null, input.smtpPort || 587, input.smtpTls !== false ? 1 : 0
  );
  return db.prepare("SELECT * FROM imap_accounts WHERE id = ?").get(id) as ImapAccount;
}

/** Change the settings of an account. Without a new password the stored one stays. */
export function updateAccount(id: string, userId: string, input: Omit<CreateAccountInput, "userId" | "password"> & { password?: string }): boolean {
  const db = getDb();
  const cur = db.prepare("SELECT * FROM imap_accounts WHERE id = ? AND user_id = ?").get(id, userId) as ImapAccount | undefined;
  if (!cur) return false;
  let enc = cur.password_encrypted, iv = cur.password_iv;
  if (input.password) {
    const e = encrypt(input.password);
    enc = e.ciphertext;
    iv = e.iv;
  }
  db.prepare(`
    UPDATE imap_accounts SET label = ?, imap_host = ?, imap_port = ?, imap_tls = ?, username = ?,
      password_encrypted = ?, password_iv = ?, smtp_host = ?, smtp_port = ?, smtp_tls = ?
    WHERE id = ? AND user_id = ?
  `).run(
    input.label, input.imapHost, input.imapPort, input.imapTls ? 1 : 0, input.username, enc, iv,
    input.smtpHost || null, input.smtpPort || 587, input.smtpTls !== false ? 1 : 0, id, userId,
  );
  return true;
}

export function getAccountsByUser(userId: string): ImapAccount[] {
  return getDb().prepare("SELECT * FROM imap_accounts WHERE user_id = ? ORDER BY created_at").all(userId) as ImapAccount[];
}

export function getAccount(id: string): ImapAccount | null {
  return (getDb().prepare("SELECT * FROM imap_accounts WHERE id = ?").get(id) as ImapAccount) || null;
}

export function getAccountPassword(account: ImapAccount): string {
  return decrypt(account.password_encrypted, account.password_iv);
}

/** Deletes the account and revokes every agent token that was bound to it. */
export function deleteAccount(id: string, userId: string): boolean {
  const db = getDb();
  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM imap_accounts WHERE id = ? AND user_id = ?").get(id, userId)) return false;
    // Pending authorization codes reference the account (FK) → remove them first
    // Codes/tokens may list the account in account_ids (several mailboxes per connection)
    const listed = "(account_id = ? OR instr(',' || COALESCE(account_ids, '') || ',', ',' || ? || ',') > 0)";
    db.prepare(`DELETE FROM oauth_codes WHERE ${listed}`).run(id, id);
    // Connections with a fixed list are revoked (fail closed); "all mailboxes" connections just lose this one
    db.prepare(`UPDATE oauth_tokens SET revoked = 1 WHERE all_accounts = 0 AND ${listed}`).run(id, id);
    db.prepare("DELETE FROM imap_accounts WHERE id = ? AND user_id = ?").run(id, userId);
    // Per-mailbox settings (signature, aliases, sender name) go with the mailbox
    db.prepare("DELETE FROM user_settings WHERE user_id = ? AND key IN (?, ?, ?, ?, ?, ?, ?, ?)").run(userId, `signature:${id}`, `signatures:${id}`, `aliases:${id}`, `fromname:${id}`, `access:${id}`, `hidden_senders:${id}`, `allowed_recipients:${id}`, `options:${id}`);
    // Mails waiting in the outbox of this mailbox do not go out any more
    db.prepare("UPDATE send_queue SET state = 'cancelled', finished_at = datetime('now'), info = 'mailbox removed' WHERE account_id = ? AND state = 'pending'").run(id);
    db.prepare("UPDATE bulk_jobs SET state = 'cancelled', error = 'mailbox removed' WHERE account_id = ? AND state IN ('pending', 'running', 'paused')").run(id);
    db.prepare("DELETE FROM bulk_plans WHERE account_id = ?").run(id);
    db.prepare("UPDATE mail_rules SET state = 'archived', last_error = 'mailbox removed' WHERE account_id = ?").run(id);
    // Receipt metadata of this mailbox goes too (the mails themselves are in the mailbox, not here)
    db.prepare("DELETE FROM receipts WHERE account_id = ?").run(id);
    return true;
  })();
}
