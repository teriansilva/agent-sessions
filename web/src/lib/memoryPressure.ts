import { STOCK_BRAND } from "../app/brand";
import type { MemoryPressure } from "../types/api";
import { t } from "./i18n/runtime";

const GIB = 1024 ** 3;

/** Bytes as the GB the operator's limit is set in (binary, like systemd's `G`): one decimal below
 *  10 GB, whole numbers above, never a trailing ".0". */
export function gb(bytes: number): string {
  const value = bytes / GIB;
  const shown = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return String(shown);
}

/** The product name the copy names when no brand is passed (callers may pass `brand.name`). */
const PRODUCT = STOCK_BRAND.name;

const level = (p: MemoryPressure) =>
  p.level === "critical" ? t("memoryPressure.pressure.level.critical") : t("memoryPressure.pressure.level.high");

/** The row chip (#1643), after a memory icon: "HIGH 6.4/8 GB" / "CRIT 7.6/8 GB". The level is in
 *  the words, not only the colour (Hermes on #1651): a throttled session reads critical with the
 *  same bytes. Short, because it must fit the narrowest sidebar's meta line. */
export function memoryChip(p: MemoryPressure): string {
  const values = { used: gb(p.working_set), max: gb(p.max) };
  return p.level === "critical" ? t("memoryPressure.pressure.chipCritical", values) : t("memoryPressure.pressure.chipHigh", values);
}

/** The chip's accessible name (#1643): the words a screen reader says for it. */
export function memoryLabel(p: MemoryPressure): string {
  const values = { level: level(p), used: gb(p.working_set), max: gb(p.max) };
  return isShared(p) ? t("memoryPressure.pressure.labelShared", values) : t("memoryPressure.pressure.label", values);
}

/** A group this session shares, capped outside BattleLab (#1643): its own limit setting won't
 *  help, so the copy says so and the pane offers no Resource limits shortcut. */
export function isShared(p: MemoryPressure): boolean {
  return p.scope === "shared";
}

/** The row chip's tooltip (#1643). */
export function memoryTitle(p: MemoryPressure, product: string = PRODUCT): string {
  const values = { level: level(p), used: gb(p.working_set), max: gb(p.max), product };
  return isShared(p) ? t("memoryPressure.pressure.titleShared", values) : t("memoryPressure.pressure.title", values);
}

/** Can the operator's own Resource limits setting help (#1643)? When the figures are this
 *  session's own, or this session is the one being throttled at its own limit. */
export function ownLimitHelps(p: MemoryPressure): boolean {
  // Not when the only throttling seen is a shared group's: raising this session's limit can't
  // lift that (Hermes on #1651).
  return p.throttled === "session" || (!isShared(p) && p.throttled !== "shared");
}

/** Close to a hard cap by the figures alone (90%, the server's critical ratio). */
const NEAR = 0.9;

/** The pane banner's sentence (#1643): two independent parts (Hermes on #1651).
 *  - Closeness, from the figures: the most urgent group's (`scope`), session or shared.
 *  - Throttling, only on evidence (`throttled`), named by WHOSE limit is holding it back — a
 *    shared group's throttling is never presented as this session's own, whichever ratio shows. */
export function memorySentence(p: MemoryPressure, product: string = PRODUCT): string {
  const values = { used: gb(p.working_set), max: gb(p.max), product };
  // At the cap the kernel kills ONE process it selects (#1732): usually the largest tool.
  const near = p.working_set / p.max >= NEAR;
  const closeness = isShared(p)
    ? near
      ? t("memoryPressure.pressure.nearShared", values)
      : t("memoryPressure.pressure.inShared", values)
    : near
      ? t("memoryPressure.pressure.nearOwn", values)
      : t("memoryPressure.pressure.inOwn", values);
  const throttle =
    p.throttled === "session"
      ? t("memoryPressure.pressure.throttledOwn")
      : p.throttled === "shared"
        ? t("memoryPressure.pressure.throttledShared", values)
        : isShared(p)
          ? t("memoryPressure.pressure.ownWontHelp")
          : "";
  return closeness + throttle;
}

/** An OOM notice (#1732): processes the kernel killed in this session, counted, never named. */
export function oomKillSentence(count: number): string {
  return t("memoryPressure.pressure.oomKilled", { count, n: String(count) });
}
