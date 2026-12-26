import { useEffect, useState } from "react";

import { useBrand } from "../../app/brand";
import { useConfig } from "../../app/config";
import { noteHqConfig, useHqChoiceState } from "./hqChoiceStore";
import {
  coerceHqChoice,
  EMPTY_ROSTER,
  msToUtcMidnight,
  resolveHqContact,
  utcDayNumber,
  type HqChoice,
  type HqContact,
  type HqRoster,
} from "./contacts";
import { useHqRoster } from "./hqRoster";

/** Random's day (the UTC day, `contacts.ts`'s day contract), which moves at UTC midnight: a timer to
 *  the next one, re-checked whenever the tab comes back (a sleeping laptop's timer fires late, or
 *  never). */
export function useContactDay(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer = 0;
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(tick, msToUtcMidnight(new Date()));
    };
    const tick = () => {
      setNow((prev) => (sameDay(prev, new Date()) ? prev : new Date()));
      arm();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") tick();
    };
    arm();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return now;
}

/** The same UTC day: Random's day contract (`contacts.ts` `utcDayNumber`). */
function sameDay(a: Date, b: Date): boolean {
  return utcDayNumber(a) === utcDayNumber(b);
}

export interface HqContactState {
  /** False until /api/config and the roster have loaded: nothing is shown yet, so Off never
   *  flashes a face. */
  ready: boolean;
  /** The stored choice, coerced: an id, "random" or "off". */
  choice: HqChoice;
  /** Who speaks today: null for Off. */
  contact: HqContact | null;
  /** What a turn request carries (`contact`): the contact's id, or "off". */
  wire: string;
  /** The roster (`GET /api/hq/contacts`); empty until it has loaded. */
  roster: HqRoster;
}

/** The ONE resolver for the HQ header, the dashboard card and a turn's `contact`, so all three
 *  always name the same contact (#1525). */
export function useHqContact(): HqContactState {
  const cfg = useConfig();
  const loaded = useHqRoster();
  const roster = loaded ?? EMPTY_ROSTER;
  const { edition } = useBrand();
  // A choice the server accepted that no config read has confirmed yet wins (`hqChoiceStore`).
  const { persisted } = useHqChoiceState();
  // Every config this app applies reconciles the store: the server's newer word retires an
  // unconfirmed local choice.
  useEffect(() => noteHqConfig(cfg), [cfg]);
  const choice = coerceHqChoice(persisted ?? cfg?.hq_contact, roster, edition);
  const day = useContactDay();
  const ready = cfg !== null && loaded !== null;
  const contact = ready ? resolveHqContact(choice, day, roster) : null;
  return { ready, choice, contact, wire: contact ? contact.id : "off", roster };
}
