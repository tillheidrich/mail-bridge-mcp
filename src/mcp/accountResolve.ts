import { getAccount } from "../imap/accounts.js";
import type { ImapAccount, TokenContext } from "../types.js";

/** Accounts this connection may use (own accounts only, still existing). */
export function allowedAccounts(ctx: TokenContext): ImapAccount[] {
  return ctx.accountIds
    .map((id) => getAccount(id))
    .filter((a): a is ImapAccount => !!a && a.user_id === ctx.userId);
}

/**
 * Resolve the optional `account` argument (id, label or login address, case-insensitive)
 * to one of the granted accounts. Without `account`, a connection with exactly one mailbox uses it.
 * Fail closed: anything not granted to this connection is rejected.
 */
export function resolveAccount(ctx: TokenContext, account?: string): ImapAccount {
  const allowed = allowedAccounts(ctx);
  if (allowed.length === 0) throw new Error("No email account is available for this connection");
  if (!account) {
    if (allowed.length === 1) return allowed[0];
    throw new Error(`Several accounts are connected — pass 'account' (one of: ${allowed.map((a) => a.username).join(", ")})`);
  }
  const key = account.trim().toLowerCase();
  const hit = allowed.find((a) => a.id === account || a.label.toLowerCase() === key || a.username.toLowerCase() === key);
  if (!hit) throw new Error(`Unknown account '${account}' — use list_accounts`);
  return hit;
}
