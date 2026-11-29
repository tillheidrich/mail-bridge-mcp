import { checkPermission } from "../permissions.js";
import { getAccount } from "../../imap/accounts.js";
import { getSignature, setSignature } from "../../settings.js";
import type { TokenContext } from "../../types.js";

export async function getSignatureTool(ctx: TokenContext) {
  checkPermission(ctx.scopes, "mail:read");
  const account = getAccount(ctx.accountId);
  return { account: account?.username, signature: getSignature(ctx.userId, ctx.accountId) };
}

export async function setSignatureTool(ctx: TokenContext, args: { text: string; html?: string }) {
  checkPermission(ctx.scopes, "mail:draft");
  const account = getAccount(ctx.accountId);
  const text = args.text.replace(/^\s*--\s*\n/, "").trim();
  if (!text) throw new Error("Signature text must not be empty");
  setSignature(ctx.userId, ctx.accountId, { text, html: args.html?.trim() || null });
  return { saved: true, account: account?.username, hasHtml: !!args.html };
}
