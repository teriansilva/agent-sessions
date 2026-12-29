import type { SessionCapacityFacts } from "../types/resources";
import { ApiError } from "./api";
import { t } from "./i18n/runtime";

/** The session limit's refusal, wherever a start was refused (#1819).
 *  `session_capacity.SESSION_LIMIT` on a dispatch; HTTP 429 from the API session routes, where no
 *  other refusal uses that status. */
export const SESSION_LIMIT_REFUSAL = "session_limit";

export function isSessionLimit(e: unknown): boolean {
  return e instanceof ApiError && e.status === 429;
}

type Listener = (retry: (() => void) | null) => void;
let listener: Listener | null = null;

/** Open the limit dialog (one instance, mounted by the app shell). `retry` is what its Try again
 *  does; without one it only frees a slot, and the operator starts the thing again themselves. */
export function openSessionLimit(retry?: () => void): void {
  listener?.(retry ?? null);
}

export function listenSessionLimit(next: Listener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = null;
  };
}

export const gib = (bytes: number | null): string =>
  bytes === null
    ? t("maintenance.capacity.unknown")
    : t("maintenance.capacity.gib", { n: String(Math.round(bytes / 1024 ** 3)) });

/** The one sentence that says why the recommendation is what it is (#1819). */
export function capacityReason(capacity: SessionCapacityFacts): string {
  const { limited_by: by, by_cpu: cpu, by_memory: memory, reserved_bytes: kept } = capacity;
  if (by === "memory") {
    return cpu === null
      ? t("maintenance.capacity.byMemory", { kept: gib(kept) })
      : t("maintenance.capacity.byMemoryCpu", { kept: gib(kept), cpu: String(cpu) });
  }
  if (by === "cpu") {
    return memory === null
      ? t("maintenance.capacity.byCpuNoMemory")
      : t("maintenance.capacity.byCpuMemory", { memory: String(memory), kept: gib(kept) });
  }
  return t("maintenance.capacity.unread");
}
