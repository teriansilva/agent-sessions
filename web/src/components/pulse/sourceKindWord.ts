import type { NotificationSource } from "../../types/api";

/** The kind word in the UI's language (#2614 L2), by the kind the server sends beside its English
 *  word (`notify_source.LABEL`). The product's own kind keeps the server's word (its name), and a
 *  kind a newer server added reads as sent. */
export function sourceKindWord(t: (id: string) => string, source: NotificationSource): string {
  switch (source.kind) {
    case "workflow":
      return t("shell.bell.source.workflow");
    case "mission":
      return t("shell.bell.source.mission");
    case "session":
      return t("shell.bell.source.session");
    case "automation":
      return t("shell.bell.source.automation");
    case "hq":
      return t("shell.bell.source.hq");
    case "instance":
      return t("shell.bell.source.instance");
    default:
      return source.label;
  }
}
