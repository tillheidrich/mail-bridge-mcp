import { getImapClient } from "./client.js";
import { parseMessage, PREVIEW_FETCH_BYTES } from "./parse.js";
import { findSpecialFolder } from "../mcp/folders.js";

import { guessSignature } from "./signatureGuess.js";

/** Read up to 12 recent mails from the Sent folder (text only, size-limited) and guess the signature. */
export async function suggestSignatureFromSent(accountId: string): Promise<{ signature: string | null; looked: number }> {
  const client = await getImapClient(accountId);
  const sent = await findSpecialFolder(client, "sent");
  if (!sent) return { signature: null, looked: 0 };
  const texts: string[] = [];
  const lock = await client.getMailboxLock(sent, { readOnly: true });
  try {
    const total = (client.mailbox && typeof client.mailbox === "object" ? client.mailbox.exists : 0) || 0;
    if (total === 0) return { signature: null, looked: 0 };
    const from = Math.max(1, total - 11);
    for await (const msg of client.fetch(`${from}:*`, { source: { maxLength: PREVIEW_FETCH_BYTES } } as any)) {
      const parsed = await parseMessage((msg as any).source, 20_000);
      if (parsed.body) texts.push(parsed.body);
    }
  } finally {
    lock.release();
  }
  return { signature: guessSignature(texts), looked: texts.length };
}
