import { barCells, barValue, DONE, PHASES, phaseState } from "./setupPhase";
import s from "./PluginSetup.module.css";

/** The Add-agent flow's one bar (#2619): the agent and version, a segmented HUD gauge (the
 *  `nj-gauge` look), the three phase labels and one status line. It moves only when the flow's
 *  state does — no animation of its own, so reduced motion has nothing to stop. */
export function SetupBar({ name, version, phase, failed, status, aside }: {
  name: string;
  version: string | null;
  /** 0 Download · 1 Check · 2 Turn on · 3 done (`phaseOf`). */
  phase: number;
  failed: boolean;
  /** The one status line under the bar. */
  status: string;
  /** Right of the name instead of the version, e.g. "2.1.330 stays on until this passes". */
  aside?: string;
}) {
  const done = phase >= DONE;
  return <section className={s.panel} aria-label="Setup progress" data-testid="setup-bar">
    <div className={s.barHead}>
      <h2>{name}</h2>
      {(aside ?? version) && <span className={s.barAside}>{aside ?? version}</span>}
    </div>
    <div className={`nj-gauge ${s.gauge}`} role="progressbar" aria-label={`Setting up ${name}`}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={barValue(phase, failed)}
      aria-valuetext={done ? "Done" : `${PHASES[Math.min(phase, PHASES.length - 1)]}${failed ? ", stopped" : ""}`}>
      <div className="nj-track" aria-hidden="true">
        {barCells(phase, failed).map((cell, i) => <i key={i}
          className={cell === "off" ? undefined : cell === "done" ? `on ${s.cellDone}` : cell === "failed" ? `on ${s.cellFailed}` : "on"} />)}
      </div>
    </div>
    <ol className={s.phases} aria-label="Phases">
      {PHASES.map((label, i) => {
        const state = done ? "done" : phaseState(i, phase, failed);
        return <li key={label} data-state={state} aria-current={state === "current" || state === "failed" ? "step" : undefined}>
          {state === "done" && <span aria-hidden="true">✓ </span>}{state === "failed" && <span aria-hidden="true">✕ </span>}{label}
        </li>;
      })}
    </ol>
    <p className={s.barStatus} data-failed={failed || undefined} role={failed ? "alert" : "status"} aria-live={failed ? "assertive" : "polite"} data-testid="setup-status">
      <span>{done && <span aria-hidden="true">✓ </span>}{status}</span>
      <span className={s.barCount} aria-hidden="true">{done ? "Done" : `${Math.min(phase, PHASES.length - 1) + 1} of ${PHASES.length}`}</span>
    </p>
  </section>;
}
