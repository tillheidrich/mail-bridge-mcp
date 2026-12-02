import { checkPermission } from "../permissions.js";
import { getAccount } from "../../imap/accounts.js";
import { getSignatures, setSignatures, MAX_SIGNATURES } from "../../settings.js";
import type { TokenContext } from "../../types.js";

export async function getSignatureTool(ctx: TokenContext) {
  checkPermission(ctx.scopes, "mail:read");
  const account = getAccount(ctx.accountId);
  const list = getSignatures(ctx.userId, ctx.accountId);
  return {
    account: account?.username,
    signatures: list.map((s) => ({ name: s.name, isDefault: s.isDefault, text: s.text, hasHtml: !!s.html })),
    hint: list.length > 1
      ? "create_draft uses the default signature. Pass signature: \"<name>\" to use another one (e.g. the private one for friends and family, the business one for customers)."
      : undefined,
  };
}

/** Add or replace one named signature of the mailbox; the others stay as they are. */
export async function setSignatureTool(ctx: TokenContext, args: { name?: string; text: string; html?: string; makeDefault?: boolean }) {
  checkPermission(ctx.scopes, "mail:draft");
  const account = getAccount(ctx.accountId);
  const name = (args.name || "Standard").trim();
  const text = args.text.replace(/^\s*--\s*\n/, "").trim();
  if (!text) throw new Error("Signature text must not be empty");
  const list = getSignatures(ctx.userId, ctx.accountId);
  const i = list.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
  const entry = { name, text, html: args.html?.trim() || null, isDefault: i >= 0 ? list[i].isDefault : list.length === 0 };
  if (i >= 0) list[i] = entry;
  else {
    if (list.length >= MAX_SIGNATURES) throw new Error(`At most ${MAX_SIGNATURES} signatures per mailbox`);
    list.push(entry);
  }
  if (args.makeDefault) for (const s of list) s.isDefault = s.name.toLowerCase() === name.toLowerCase();
  setSignatures(ctx.userId, ctx.accountId, list);
  const saved = getSignatures(ctx.userId, ctx.accountId);
  return { saved: true, account: account?.username, name, isDefault: saved.find((s) => s.name.toLowerCase() === name.toLowerCase())?.isDefault ?? false, all: saved.map((s) => s.name) };
}
