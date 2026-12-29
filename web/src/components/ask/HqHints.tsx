import { ArrowRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useT } from "../../lib/i18n/useT";
import type { HqSuggestion } from "../../types/hq";
import a from "./AskConsole.module.css";
import {
  browserStore,
  HINTS,
  SET_SIZE,
  KIND_LABELS,
  lastSet,
  loadShown,
  pickHints,
  recordShown,
  type Hint,
} from "./hqHints";

/** "TRY ASKING HQ" in the empty thread (#2265): three example questions, a new set each time the
 *  empty thread mounts (the parent keys it by thread, so New conversation remounts it). A pick
 *  only hands the question to `onPick`, which fills the composer: nothing is ever sent from here.
 *  While the composer holds a draft (text or a staged file) the hints are disabled and say so in
 *  plain view. */
export function HqHints({
  locked,
  onPick,
  plain = false,
  own = [],
  now = Date.now,
}: {
  locked: boolean;
  onPick: (text: string, suggestion?: string) => void;
  /** Home's quiet rows (#2850): the question alone, without its kind. */
  plain?: boolean;
  /** HQ's own suggestions (#2850): shown first, the examples fill what is left of three. */
  own?: HqSuggestion[];
  /** Tests inject the clock. */
  now?: () => number;
}) {
  const t = useT();
  // Chosen once per mount (a re-render keeps the set); recorded by the effect below.
  const [set, setSet] = useState<Hint[]>(() => {
    const shown = loadShown(browserStore());
    return pickHints(HINTS, shown, lastSet(shown));
  });
  const clock = useRef(now);
  const room = Math.max(0, SET_SIZE - own.length);
  // Recorded when THIS set is put on screen: once per set, never on a re-render.
  useEffect(() => {
    if (room) recordShown(browserStore(), set.slice(0, room), clock.current());
  }, [set, room]);

  const other = () => {
    const shown = loadShown(browserStore());
    setSet(pickHints(HINTS, shown, new Set(set.map((h) => h.id))));
  };

  if (!set.length && !own.length) return null;
  return (
    <section
      className={`${a.hqHints} ${plain ? a.hqHintsPlain : ""}`}
      aria-labelledby="hq-hints-label"
      data-testid="hq-hints"
    >
      <div className={a.hqHintsHead}>
        {/* A label, not a heading: the panel's title is its one h2, and the hints are part of the
            empty thread, not a section of the page. It names the region for assistive tech. */}
        <p id="hq-hints-label" className={a.hqHintsLabel}>
          {t(own.length ? "hqSteps.hints.own" : "hqSteps.hints.label")}
        </p>
        {room ? (
          <button
            type="button"
            className={a.hqHintsMore}
            onClick={other}
            data-testid="hq-hints-more"
          >
            <span aria-hidden="true">↻ </span>
            {t("hqSteps.hints.other")}
          </button>
        ) : null}
      </div>
      {locked ? (
        <p
          className={a.hqHintsLock}
          data-testid="hq-hints-locked"
          id="hq-hints-lock"
        >
          {t("hqSteps.hints.locked")}
        </p>
      ) : null}
      <ul className={a.hqHintList}>
        {own.map((s) => (
          <li key={s.id}>
            <button
              type="button"
              className={a.hqHint}
              disabled={locked}
              aria-describedby={locked ? "hq-hints-lock" : undefined}
              onClick={() => onPick(s.text, s.id)}
              data-testid="hq-suggestion"
            >
              <ArrowRight size={15} aria-hidden="true" />
              <span className={a.hqHintText}>
                {s.text}
                <span className={a.hqHintWhy}>{s.reason}</span>
              </span>
            </button>
          </li>
        ))}
        {set.slice(0, room).map((h) => (
          <li key={h.id}>
            <button
              type="button"
              className={a.hqHint}
              disabled={locked}
              aria-describedby={locked ? "hq-hints-lock" : undefined}
              onClick={() => onPick(h.text)}
              data-testid="hq-hint"
              data-hint={h.id}
            >
              {plain ? (
                <ArrowRight size={15} aria-hidden="true" />
              ) : (
                <span className={a.hqHintKind}>{KIND_LABELS[h.kind]}</span>
              )}
              <span className={a.hqHintText}>{h.text}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
