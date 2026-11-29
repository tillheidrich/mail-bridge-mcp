import type { ImapFlow } from "imapflow";

const NAMES = {
  drafts: /^(drafts|draft|entw(ü|ue)rfe|entwurf)$/i,
  sent: /^(sent|sent items|sent messages|gesendet|gesendete (objekte|elemente))$/i,
  trash: /^(trash|deleted|deleted items|deleted messages|papierkorb|gel(ö|oe)schte (objekte|elemente))$/i,
};
const SPECIAL = { drafts: "\\Drafts", sent: "\\Sent", trash: "\\Trash" };

/** Path of the Drafts, Sent or Trash folder: special-use flag first, then common names. */
export async function findSpecialFolder(client: ImapFlow, kind: keyof typeof NAMES): Promise<string | null> {
  const folders: any[] = await client.list();
  const hit = folders.find((f) => f.specialUse === SPECIAL[kind]) ?? folders.find((f) => NAMES[kind].test(f.name));
  return hit ? hit.path : null;
}

/**
 * Agents may not move mail INTO the Drafts folder: send_draft sends what is there, so a received
 * (possibly hostile) mail must never become a "draft" by moving it.
 */
export async function assertNotDrafts(client: ImapFlow, destination: string): Promise<void> {
  const drafts = await findSpecialFolder(client, "drafts");
  if ((drafts && destination.toLowerCase() === drafts.toLowerCase()) || NAMES.drafts.test(destination.split(/[/.]/).pop() || "")) {
    throw new Error("Moving mail into the Drafts folder is not allowed");
  }
}

/** imapflow falls back to COPY + \Deleted + EXPUNGE without MOVE; that could delete other mail for good. */
export function assertCanMove(client: ImapFlow): void {
  if (!client.capabilities.has("MOVE")) {
    throw new Error("This mail server does not support IMAP MOVE; the bridge does not move mail there to avoid deleting anything for good");
  }
}
