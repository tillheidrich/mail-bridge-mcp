import { getImapClient } from "../../imap/client.js";
import { findSpecialFolder, assertCanMove } from "../folders.js";
import { checkPermission } from "../permissions.js";
import { hiddenFilter, assertVisible } from "../visibility.js";
import type { TokenContext } from "../../types.js";

export const flagMessageDef = {
  name: "flag_message" as const,
  description: "Set or remove flags on an email message (seen, flagged, deleted)",
  inputSchema: {
    type: "object" as const,
    properties: {
      folder: { type: "string" as const, description: "Mailbox folder path", default: "INBOX" },
      uid: { type: "number" as const, description: "Message UID" },
      seen: { type: "boolean" as const, description: "Mark as read (true) or unread (false)" },
      flagged: { type: "boolean" as const, description: "Star/flag the message" },
      deleted: { type: "boolean" as const, description: "Move to Trash (never deleted for good)" },
    },
    required: ["uid" as const],
  },
};


/**
 * Mail Bridge: "deleted: true" moves the message to the Trash folder. The \Deleted flag is never set,
 * because many mail apps expunge flagged messages automatically and the mail would be gone for good.
 */
export async function flagMessage(ctx: TokenContext, args: {
  folder?: string; uid: number; seen?: boolean; flagged?: boolean; deleted?: boolean;
}) {
  checkPermission(ctx.scopes, "mail:modify");
  const client = await getImapClient(ctx.accountId);
  const folder = args.folder || "INBOX";

  const addFlags: string[] = [];
  const removeFlags: string[] = [];
  let movedTo: string | null = null;

  const lock = await client.getMailboxLock(folder);
  try {
    const msg: any = await client.fetchOne(String(args.uid), { uid: true, envelope: true }, { uid: true });
    if (!msg) throw new Error(`Message UID ${args.uid} not found`);
    assertVisible(hiddenFilter(ctx.userId, ctx.accountId), msg.envelope?.from, args.uid);
    if (args.seen === true) addFlags.push("\\Seen");
    if (args.seen === false) removeFlags.push("\\Seen");
    if (args.flagged === true) addFlags.push("\\Flagged");
    if (args.flagged === false) removeFlags.push("\\Flagged");
    // Undo an old \Deleted mark, never set one
    if (args.deleted === false) removeFlags.push("\\Deleted");

    if (addFlags.length > 0) {
      await client.messageFlagsAdd(String(args.uid), addFlags, { uid: true });
    }
    if (removeFlags.length > 0) {
      await client.messageFlagsRemove(String(args.uid), removeFlags, { uid: true });
    }
  } finally {
    lock.release();
  }

  if (args.deleted === true) {
    const trash = await findSpecialFolder(client, "trash");
    if (!trash) throw new Error("No Trash folder found in this account; nothing was deleted");
    assertCanMove(client);
    if (trash === folder) throw new Error("The message is already in the Trash folder. Emptying the trash is up to the user.");
    const l2 = await client.getMailboxLock(folder);
    try {
      const moved: any = await client.messageMove(String(args.uid), trash, { uid: true });
      if (!moved) throw new Error(`Message ${args.uid} not found in ${folder}`);
      movedTo = trash;
    } finally {
      l2.release();
    }
  }

  return { success: true, added: addFlags, removed: removeFlags, movedToTrash: movedTo };
}
