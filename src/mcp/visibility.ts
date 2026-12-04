import { getHiddenSenders } from "../settings.js";
import { isHiddenSender } from "./addressRules.js";

/**
 * Hidden senders (dashboard): mail from them does not exist for agents. Every tool that looks at a
 * message checks this; a hidden message behaves like a missing one ("not found", left out of lists).
 */
export function hiddenFilter(userId: string, accountId: string): (envelopeFrom: any[] | undefined) => boolean {
  const patterns = getHiddenSenders(userId, accountId);
  if (!patterns.length) return () => false;
  return (from) => isHiddenSender(patterns, (from || []).map((a: any) => a?.address));
}

/** Throws the same error as a missing message when the sender is hidden. */
export function assertVisible(isHidden: (from: any[] | undefined) => boolean, envelopeFrom: any[] | undefined, uid: number | string): void {
  if (isHidden(envelopeFrom)) throw new Error(`Message UID ${uid} not found`);
}
