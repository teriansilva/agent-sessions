import { useEffect, type RefObject } from "react";

/** Keeps the current step in sight in a rail that scrolls sideways (a phone): on every step change
 *  the `aria-current` entry is brought into view, the nearest way. A vertical rail never moves. */
export function useRailFollows(rail: RefObject<HTMLElement | null>, step: string): void {
  useEffect(() => {
    rail.current?.querySelector<HTMLElement>('[aria-current="step"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [rail, step]);
}
