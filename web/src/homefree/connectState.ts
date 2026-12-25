// Presentational connect-page states (#579, NIGHTJAR #1596): connecting and the error card. Pure
// DOM (the connect page is vanilla, no framework); no network / mux logic lives here. It is
// framework-free and side-effect-free so it can be unit-tested.
//
// Design notes it enforces (docs/design.md): the chrome colour is the LED of the step in flight,
// kept SEPARATE from the status hues — green (`up`) for a step that finished, red (`down`)
// reserved for the step that failed.
//
// Its words come from the `connect` catalog in the language active when a state is built or
// rendered (#2614 L1); the page re-renders the card when the visitor's language lands.

import { STOCK_BRAND } from "../app/brand";
import { keep, said, type Said } from "../lib/i18n/said";
import { t } from "../lib/i18n/viewer";

export type StepState = "done" | "active" | "pending" | "failed";

export type ConnectStep = {
  label: string;
  state: StepState;
};

export type ConnectState =
  | { kind: "loading"; box?: string; steps?: ConnectStep[] }
  | { kind: "error"; box?: string; title: string; message: string; steps?: ConnectStep[] };

export interface ConnectActions {
  onRetry?: () => void;
  onBack?: () => void;
}

/** The four things a connect does, in order. `reached` counts the ones that finished. */
export const CONNECT_STEPS = [
  keep("connect.step.challenge"),
  keep("connect.step.reached"),
  keep("connect.step.found"),
  keep("connect.step.exchange"),
] as const;

/** The steps with the first `reached` done, the next one `at` (active or failed), the rest pending. */
export function connectSteps(reached: number, at: "active" | "failed"): ConnectStep[] {
  return CONNECT_STEPS.map((label, i) => ({
    label: said(t, label),
    state: i < reached ? "done" : i === reached ? at : "pending",
  }));
}

/** What a failure code means to the person at the keyboard: the step it failed at, a title and a
 *  next move. Codes are the client's (`connect.ts`: captcha_unsolvable, connection_failed,
 *  protocol), the relay's (`battlelab-cloud relay/protocol.py` E_*), and `handshake` (the box and
 *  this browser disagree on the access password). An unknown code fails at the step in flight. */
/** The product a message names: the connect page ships with the stock brand. */
const product = STOCK_BRAND.name;

const FAILURES: Record<string, { step: number; title: Said; message: Said }> = {
  captcha_unsolvable: {
    step: 0,
    title: keep("connect.failure.captchaUnsolvable.title"),
    message: keep("connect.failure.captchaUnsolvable.message"),
  },
  captcha_failed: {
    step: 1,
    title: keep("connect.failure.captchaFailed.title"),
    message: keep("connect.failure.captchaFailed.message"),
  },
  connection_failed: {
    step: 1,
    title: keep("connect.failure.connectionFailed.title"),
    message: keep("connect.failure.connectionFailed.message"),
  },
  rate_limited: {
    step: 1,
    title: keep("connect.failure.rateLimited.title"),
    message: keep("connect.failure.rateLimited.message"),
  },
  paused: {
    step: 1,
    title: keep("connect.failure.paused.title"),
    message: keep("connect.failure.paused.message"),
  },
  banned: {
    step: 1,
    title: keep("connect.failure.banned.title"),
    message: keep("connect.failure.banned.message"),
  },
  bad_name: {
    step: 2,
    title: keep("connect.failure.badName.title"),
    message: keep("connect.failure.badName.message"),
  },
  offline: {
    step: 2,
    title: keep("connect.failure.offline.title"),
    message: keep("connect.failure.offline.message", { product }),
  },
  busy: {
    step: 2,
    title: keep("connect.failure.busy.title"),
    message: keep("connect.failure.busy.message"),
  },
  agent_unreachable: {
    step: 2,
    title: keep("connect.failure.agentUnreachable.title"),
    message: keep("connect.failure.agentUnreachable.message", { product }),
  },
  handshake: {
    step: 3,
    title: keep("connect.failure.handshake.title"),
    message: keep("connect.failure.handshake.message"),
  },
};

/** The error card for a failure `code`, raised after `reached` steps had finished. */
export function errorState(code: string, box: string, reached: number): ConnectState {
  const known = FAILURES[code];
  if (known) {
    return {
      kind: "error",
      box,
      title: said(t, known.title),
      message: said(t, known.message),
      steps: connectSteps(known.step, "failed"),
    };
  }
  const step = Math.max(0, Math.min(reached, CONNECT_STEPS.length - 1));
  return {
    kind: "error",
    box,
    title: step === 0 ? t("connect.failure.connectionFailed.title") : t("connect.failure.unknown.title"),
    message: step === 0 ? t("connect.failure.noAnswer.message") : t("connect.failure.unknown.message", { code }),
    steps: connectSteps(step, "failed"),
  };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const STEP_LED: Record<StepState, string> = {
  done: "hud-led up",
  active: "hud-led",
  pending: "hud-led idle",
  failed: "hud-led down",
};

function stepList(steps: ConnectStep[]): HTMLElement {
  const list = el("ul", "cs-steps");
  for (const s of steps) {
    const li = el("li", `cs-step cs-step-${s.state}`);
    const led = el("span", STEP_LED[s.state]);
    led.setAttribute("aria-hidden", "true");
    // The state is in the words too, never only in the LED's colour.
    const word =
      s.state === "done"
        ? t("connect.step.done")
        : s.state === "failed"
          ? t("connect.step.failed")
          : s.state === "active"
            ? t("connect.step.active")
            : t("connect.step.waiting");
    li.append(led, el("span", "cs-step-label", s.label), el("span", "nj-sr-only", ` — ${word}`));
    list.append(li);
  }
  return list;
}

function button(cls: string, label: string, onClick?: () => void): HTMLButtonElement {
  const b = el("button", `${cls} nj-plate`, label);
  b.type = "button";
  if (onClick) b.addEventListener("click", onClick);
  else b.disabled = true;
  return b;
}

function callsign(box: string | undefined): HTMLElement {
  const c = el("p", "nj-callsign cs-callsign");
  const notch = el("span", "nj-notch");
  notch.setAttribute("aria-hidden", "true");
  c.append(notch, el("span", undefined, t("connect.card.callsign")));
  if (box) c.append(el("span", "nj-value", box));
  return c;
}

/** Render `state` into `host`, replacing its contents. Idempotent — safe to call on every
 *  transition. `host.dataset.state` is set to the kind for styling/testing. */
export function renderConnectState(host: HTMLElement, state: ConnectState, actions: ConnectActions = {}): void {
  host.textContent = "";
  host.dataset.state = state.kind;

  if (state.kind === "loading") {
    const head = el("div", "cs-head");
    const radar = el("span", "nj-radar");
    radar.setAttribute("aria-hidden", "true");
    head.append(radar, el("h2", "cs-title", t("connect.card.connecting")));
    host.append(callsign(state.box), head);
    if (state.steps?.length) host.append(stepList(state.steps));
    const bar = el("div", "nj-acquire cs-acquire");
    bar.setAttribute("aria-hidden", "true");
    host.append(bar, el("p", "cs-note", t("connect.card.note")));
    return;
  }

  host.append(callsign(state.box), el("h2", "cs-title", state.title));
  if (state.steps?.length) host.append(stepList(state.steps));
  host.append(el("p", "cs-message", state.message));
  const row = el("div", "cs-actions");
  row.append(button("ghost", t("connect.card.back"), actions.onBack), button("primary", t("connect.card.retry"), actions.onRetry));
  host.append(row);
}
