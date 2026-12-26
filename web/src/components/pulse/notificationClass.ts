/** A bell row's type and priority as the app draws them (#2745). The server decides both
 *  (`notify_class`): this only gives each its icon and word, and reads a row from an older server,
 *  which carries neither, as System / Info. */
import { Flag, Gauge, Link2, MessageCircleQuestion, Radio, Repeat, Send, Wrench } from "lucide-react";

import type { NotificationCategory, NotificationPriority } from "../../types/api";

/** Each type's icon and the catalog id of its word (#2745). The server decides the type; this only
 *  draws it. */
export const CATEGORY_LOOK: Record<NotificationCategory, { icon: typeof Flag; word: string }> = {
  needs_you: { icon: MessageCircleQuestion, word: "shell.bell.type.needs_you" },
  limit: { icon: Gauge, word: "shell.bell.type.limit" },
  shared: { icon: Link2, word: "shell.bell.type.shared" },
  mission: { icon: Flag, word: "shell.bell.type.mission" },
  automation: { icon: Repeat, word: "shell.bell.type.automation" },
  hq: { icon: Radio, word: "shell.bell.type.hq" },
  system: { icon: Wrench, word: "shell.bell.type.system" },
  auto_sent: { icon: Send, word: "shell.bell.type.auto_sent" },
};

/** The catalog id of the priority's word (#2745). The row shows none for Info: it is the absence
 *  of a demand. */
export const PRIORITY_WORD: Record<NotificationPriority, string> = {
  act: "shell.bell.priority.act",
  problem: "shell.bell.priority.problem",
  info: "shell.bell.priority.info",
};

/** A listed row's type and priority, with an older server's row read as System / Info. */
export function classOf(n: { category?: string; priority?: string }): {
  category: NotificationCategory;
  priority: NotificationPriority;
} {
  const category = (
    n.category && n.category in CATEGORY_LOOK ? n.category : "system"
  ) as NotificationCategory;
  const priority = (
    n.priority && n.priority in PRIORITY_WORD ? n.priority : "info"
  ) as NotificationPriority;
  return { category, priority };
}

/** A row's age as the first line shows it — `now`, `13m`, `2h`, `3d` in English — as a catalog id
 *  and its values, for `t(...shortAge(ts))`. The full words (`relTime`) go to a screen reader
 *  beside it. */
export function shortAge(
  epoch: number,
  now: number = Date.now() / 1000,
): [string, { n: number }] {
  const s = Math.max(0, Math.floor(now - epoch));
  if (s < 60) return ["shell.bell.age.now", { n: 0 }];
  if (s < 3600) return ["shell.bell.age.minutes", { n: Math.floor(s / 60) }];
  if (s < 86400) return ["shell.bell.age.hours", { n: Math.floor(s / 3600) }];
  return ["shell.bell.age.days", { n: Math.floor(s / 86400) }];
}
