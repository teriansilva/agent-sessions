import type { ReaderRow, ReceiptState } from "../components/chat/receipt";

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

/** The same for your message in a room: who has read it, not what one agent did with it. */
export function roomReceiptWord(t: (id: string) => string, state: ReceiptState): string {
  switch (state) {
    case "delivered":
      return t("shareViewer.receipt.readSome");
    case "read":
      return t("shareViewer.receipt.readAll");
    default:
      return receiptWord(t, state);
  }
}

/** The words of the reader list under a visitor's message. */
export function readerWords(t: (id: string, values?: Record<string, unknown>) => string) {
  return {
    list: t("shareViewer.receipt.readers"),
    bot: t("shareViewer.receipt.bot"),
    more: (n: number) => t("shareViewer.receipt.moreReaders", { count: n }),
    note: (r: ReaderRow): string => {
      if (r.at !== null) return new Date(r.at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      switch (r.note) {
        case "read":
          return t("shareViewer.receipt.note.read");
        case "none":
          return t("shareViewer.receipt.note.none");
        case "left":
          return t("shareViewer.receipt.note.left");
        default:
          return t("shareViewer.receipt.note.cantTell");
      }
    },
  };
}
