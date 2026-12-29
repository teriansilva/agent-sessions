import type { PluginOperation } from "../../types/plugins";

/** The Add-agent flow's ONE bar (#2619): three phases, each the existing server operations.
 *
 *  - Download: `review` + `install`.
 *  - Check: `verify` (the full verification the server requires before any activation), and a
 *    `signin` when the check needs one.
 *  - Turn on: the activation preview + `activate`, bound to the roster read at the operator's click.
 *
 *  Everything here is pure: the flow hands in what it knows, these say what is on screen. */
export const PHASE_COUNT = 3;
type Translate = (id: string, values?: Record<string, unknown>) => string;
/** The phases' labels, in the language of `t` (read at render, never at import, #2614). */
export const phaseLabels = (t: Translate): readonly string[] =>
  [t("plugins.phase.download"), t("plugins.phase.check"), t("plugins.phase.turnOn")];
/** The bar's status line while phase `i` runs. */
export const phaseStatus = (t: Translate, i: number): string =>
  [t("plugins.phaseStatus.download"), t("plugins.phaseStatus.check"), t("plugins.phaseStatus.turnOn")][i];
/** Past the last phase: everything passed. */
export const DONE = PHASE_COUNT;

export type Screen = "pick" | "update" | "progress" | "signin" | "error" | "resume" | "turnon" | "done";

type Op = Pick<PluginOperation, "kind" | "state">;

export const settledFailed = (op: Op | null | undefined) => !!op && (op.state === "failed" || op.state === "interrupted");
const pending = (op: Op | null | undefined) => !!op && ["planned", "running", "ready", "cleanup_pending"].includes(op.state);

export interface SetupFacts {
  /** An installed copy (a generation) is on screen. */
  generation: boolean;
  /** That copy passed every required check for its exact review. */
  verified: boolean;
  /** That copy is the agent's enabled, active generation. */
  enabled: boolean;
  /** The last operation read for this setup. */
  operation: Op | null;
  /** A request was sent whose outcome has not been read yet. */
  unknownOperation: boolean;
  /** The operator's Install / Update / Finish setup click is being carried through. */
  chain: boolean;
  /** The last request failed (its message is on screen). */
  error: boolean;
  /** The sign-in panel is open (or a sign-in operation is still running). */
  signin: boolean;
  /** `?update=1` with nothing started yet: the one confirmation. */
  updateConfirm: boolean;
  /** The activation preview refuses this copy (an API client's version floor, #1852). */
  refused: boolean;
  /** A moved roster needs the operator's fresh confirmation before turning on (#1741). */
  reconfirm: boolean;
}

/** Where the bar stands: 0 Download · 1 Check · 2 Turn on · 3 done. */
export function phaseOf(f: Pick<SetupFacts, "generation" | "verified" | "enabled" | "operation">): number {
  const op = f.operation;
  if (f.enabled) return DONE;
  if (op?.kind === "activate") return op.state === "complete" ? DONE : 2;
  if (op?.kind === "install" && op.state !== "installed") return 0;
  if ((op?.kind === "verify" || op?.kind === "signin") && (pending(op) || settledFailed(op))) return 1;
  if (f.verified) return 2;
  return f.generation ? 1 : 0;
}

/** The phase stopped on a failure, or false. */
export function failedOf(f: SetupFacts): boolean {
  return settledFailed(f.operation) || f.error || (phaseOf(f) === 2 && f.refused);
}

/** Which screen the flow shows. Order matters: a running chain or operation is never hidden by an
 *  older error, and the sign-in panel stays while its terminal does. */
export function screenOf(f: SetupFacts): Screen {
  const op = f.operation;
  if (f.enabled) return "done";
  if (f.updateConfirm) return "update";
  if (f.signin) return "signin";
  if (f.unknownOperation || pending(op) || f.chain) return "progress";
  if (!f.generation && !op) return "pick";
  if (f.reconfirm) return "turnon";
  if (failedOf(f)) return "error";
  if (f.verified) return "turnon";
  return f.generation ? "resume" : "pick";
}

export type Cell = "done" | "on" | "failed" | "off";

/** The bar's segments: green when everything passed; the phases behind (and half the current one)
 *  lit while it runs; on a failure, the phases behind lit and one red segment where it stopped. */
export function barCells(phase: number, failed: boolean, segments = 24): Cell[] {
  const per = segments / PHASE_COUNT;
  return Array.from({ length: segments }, (_, i) => {
    if (phase >= DONE) return "done";
    const start = phase * per;
    if (i < start) return "on";
    if (failed) return i === start ? "failed" : "off";
    return i < start + per / 2 ? "on" : "off";
  });
}

/** The bar's value for `aria-valuenow`, 0–100. */
export function barValue(phase: number, failed: boolean): number {
  if (phase >= DONE) return 100;
  return Math.round(((phase + (failed ? 0 : 0.5)) / PHASE_COUNT) * 100);
}

/** One phase label's state. */
export function phaseState(i: number, phase: number, failed: boolean): "done" | "current" | "failed" | "next" {
  if (i < phase) return "done";
  if (i > phase) return "next";
  return failed ? "failed" : "current";
}
