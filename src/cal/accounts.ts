import { randomUUID } from "crypto";
import { getDb } from "../db/database.js";
import { encrypt, decrypt } from "../imap/crypto.js";

export interface CalendarAccount {
  id: string;
  user_id: string;
  label: string;
  base_url: string;
  username: string;
  password_encrypted: string;
  password_iv: string;
  created_at: string;
}

export function createCalendarAccount(input: { userId: string; label: string; baseUrl: string; username: string; password: string }): CalendarAccount {
  const db = getDb();
  const id = randomUUID();
  const { ciphertext, iv } = encrypt(input.password);
  db.prepare(`
    INSERT INTO calendar_accounts (id, user_id, label, base_url, username, password_encrypted, password_iv)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.userId, input.label, input.baseUrl, input.username, ciphertext, iv);
  return db.prepare("SELECT * FROM calendar_accounts WHERE id = ?").get(id) as CalendarAccount;
}

export function getCalendarAccountsByUser(userId: string): CalendarAccount[] {
  return getDb().prepare("SELECT * FROM calendar_accounts WHERE user_id = ? ORDER BY created_at").all(userId) as CalendarAccount[];
}

export function getCalendarPassword(a: CalendarAccount): string {
  return decrypt(a.password_encrypted, a.password_iv);
}

export function deleteCalendarAccount(id: string, userId: string): boolean {
  return getDb().prepare("DELETE FROM calendar_accounts WHERE id = ? AND user_id = ?").run(id, userId).changes > 0;
}
