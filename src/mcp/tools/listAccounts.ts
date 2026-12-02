import type { TokenContext } from "../../types.js";
import { allowedAccounts } from "../accountResolve.js";
import { getAliases, getSignatures } from "../../settings.js";

export async function listAccounts(ctx: TokenContext) {
  return {
    accounts: allowedAccounts(ctx).map((a) => ({
      account: a.username,
      label: a.label,
      aliases: getAliases(ctx.userId, a.id),
      signatures: getSignatures(ctx.userId, a.id).map((s) => (s.isDefault ? `${s.name} (default)` : s.name)),
      canCreateDrafts: ctx.scopes.includes("mail:draft"),
    })),
    hint: "Pass the 'account' value to the other tools. Mails sent to aliases arrive in these mailboxes; create_draft replies from the address the mail was sent to; for new mails pass 'from' with one of the listed aliases. With several signatures, pick the fitting one by name (create_draft signature).",
  };
}
