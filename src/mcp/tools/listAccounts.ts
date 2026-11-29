import type { TokenContext } from "../../types.js";
import { allowedAccounts } from "../accountResolve.js";
import { getAliases } from "../../settings.js";

export async function listAccounts(ctx: TokenContext) {
  return {
    accounts: allowedAccounts(ctx).map((a) => ({
      account: a.username,
      label: a.label,
      aliases: getAliases(ctx.userId, a.id),
      canCreateDrafts: ctx.scopes.includes("mail:draft"),
    })),
    hint: "Pass the 'account' value to the other tools. Mails sent to aliases arrive in these mailboxes; create_draft replies from the address the mail was sent to; for new mails pass 'from' with one of the listed aliases.",
  };
}
