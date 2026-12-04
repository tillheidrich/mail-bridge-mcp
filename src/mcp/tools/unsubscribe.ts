import { getImapClient } from "../../imap/client.js";
import { checkPermission } from "../permissions.js";
import { hiddenFilter, assertVisible } from "../visibility.js";
import { parseListUnsubscribe, parseMailto, postOneClick } from "../../net/oneClick.js";
import { createDraft } from "./createDraft.js";
import { assertNotDrafts, assertCanMove } from "../folders.js";
import type { TokenContext } from "../../types.js";

function headerMap(buf: Buffer | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!buf) return out;
  const unfolded = buf.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    if (!(k in out)) out[k] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * Unsubscribe from a newsletter using only what the mail itself offers (List-Unsubscribe):
 * 1. RFC 8058 one-click (https POST) when the sender supports it. Needs mail:modify.
 * 2. Otherwise a mailto address: an unsubscribe mail is created as a DRAFT (needs mail:draft).
 *    Sending it is a separate send_draft call, so the send permission and daily limit still apply.
 * 3. Otherwise only a web link exists: it is returned for the user to open. The server does not
 *    visit unsubscribe web pages, because those often need clicks or confirm other things.
 * Optionally the newsletter is moved to a folder afterwards (moveTo).
 */
export async function unsubscribe(ctx: TokenContext, args: { folder?: string; uid: number; moveTo?: string; dryRun?: boolean }) {
  checkPermission(ctx.scopes, "mail:read");
  const folder = args.folder || "INBOX";
  const client = await getImapClient(ctx.accountId);

  let hdr: Record<string, string> = {};
  let subject = "";
  let from = "";
  const lock = await client.getMailboxLock(folder, { readOnly: true });
  try {
    const msg: any = await client.fetchOne(String(args.uid), {
      envelope: true, headers: ["list-unsubscribe", "list-unsubscribe-post", "list-id"],
    }, { uid: true });
    if (!msg) throw new Error(`Message ${args.uid} not found in ${folder}`);
    assertVisible(hiddenFilter(ctx.userId, ctx.accountId), msg.envelope?.from, args.uid);
    hdr = headerMap(msg.headers);
    subject = String(msg.envelope?.subject || "");
    from = String(msg.envelope?.from?.[0]?.address || "");
  } finally {
    lock.release();
  }

  const lu = parseListUnsubscribe(hdr["list-unsubscribe"], hdr["list-unsubscribe-post"]);
  const base = { from, subject, listId: hdr["list-id"] || null };
  if (lu.https.length === 0 && lu.mailto.length === 0) {
    return { ...base, done: false, method: "none", note: "This mail has no List-Unsubscribe header. Look for an unsubscribe link in the body and tell the user." };
  }

  let outcome: Record<string, unknown>;
  if (lu.oneClick && lu.https.length > 0) {
    checkPermission(ctx.scopes, "mail:modify");
    if (args.dryRun) return { ...base, done: false, method: "one-click", url: lu.https[0], dryRun: true };
    const r = await postOneClick(lu.https[0]);
    const ok = r.status >= 200 && r.status < 300;
    outcome = { done: ok, method: "one-click", httpStatus: r.status,
      note: ok ? "Unsubscribe request accepted by the sender." : "The sender did not confirm the request. Check again later or unsubscribe manually." };
  } else if (lu.mailto.length > 0) {
    const target = lu.mailto.map(parseMailto).find(Boolean);
    if (!target) return { ...base, done: false, method: "mailto", note: "The mailto address in List-Unsubscribe is not usable." };
    if (args.dryRun) return { ...base, done: false, method: "mailto", to: target.to, dryRun: true };
    const draft = await createDraft(ctx, { to: target.to, subject: target.subject, body: target.body, signature: false });
    outcome = { done: false, method: "mailto", draftUid: draft.uid, to: target.to,
      note: "An unsubscribe mail was created as a draft. Send it with send_draft (if allowed) or let the user send it." };
  } else {
    return { ...base, done: false, method: "web-link", url: lu.https[0],
      note: "The sender only offers a web page. The server does not open it; give the link to the user." };
  }

  // Move only when the unsubscribe went through (one-click) or an unsubscribe mail was prepared
  if (args.moveTo && (outcome.done === true || outcome.method === "mailto")) {
    checkPermission(ctx.scopes, "mail:modify");
    await assertNotDrafts(client, args.moveTo);
    assertCanMove(client);
    const l2 = await client.getMailboxLock(folder);
    try {
      await client.messageMove(String(args.uid), args.moveTo, { uid: true });
      outcome.movedTo = args.moveTo;
    } catch (e: any) {
      outcome.moveError = e?.message || String(e);
    } finally {
      l2.release();
    }
  }
  return { ...base, ...outcome };
}
