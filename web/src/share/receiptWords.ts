import type { ReceiptState } from "../components/chat/receipt";

/** What a message's symbol says (#2866), in the visitor's words. */
export function receiptWord(t: (id: string) => string, state: ReceiptState): string {
  switch (state) {
    case "pending":
      return t("publicPage.receipt.pending");
    case "sent":
      return t("publicPage.receipt.sent");
    case "delivered":
      return t("publicPage.receipt.delivered");
    case "read":
      return t("publicPage.receipt.read");
    case "failed":
      return t("publicPage.receipt.failed");
    default:
      return t("publicPage.receipt.unknown");
  }
}
