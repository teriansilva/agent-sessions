import type { ReceiptState } from "../components/chat/receipt";

/** What a message's symbol says (#2866), in the visitor's words. */
export const RECEIPT_WORDS: Record<ReceiptState, string> = {
  pending: "sending",
  sent: "sent",
  delivered: "the agent has it",
  read: "picked up by the agent",
  failed: "not sent",
  unknown: "not confirmed",
};
