import { useEffect, type RefObject } from "react";

/** The session composers' auto-grow: the box follows its text up to 28% of the viewport. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement | null>, text: string): void {
  useEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round(window.innerHeight * 0.28))}px`;
  }, [ref, text]);
}
