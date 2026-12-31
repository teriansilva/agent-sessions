/** Choosing a part away from the palette (#3013): the menu at the end of an arrow, or the phone's
 *  sheet. Mounted only while open. */
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../lib/i18n/useT";
import type { FlowNode } from "../../types/flowNodes";
import { useModalDrawer } from "../pulse/useModalDrawer";
import buttons from "../ui/actionButton.module.css";
import { NodePalette, type PaletteUse, type PartsRead } from "./NodePalette";
import styles from "./palette.module.css";

interface Props {
  title: string;
  hint?: ReactNode;
  parts: PartsRead;
  use?: PaletteUse;
  onPick: (part: FlowNode) => void;
  onClose: () => void;
}

/** Beside the point it was asked for, inside its positioned parent. */
export function AddPartMenu({ at, title, hint, parts, use, onPick, onClose }: Props & { at: { left: number; top: number; maxHeight: number } }) {
  const root = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Element)) close.current();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, []);
  return (
    <div
      ref={root}
      role="dialog"
      aria-label={title}
      className={styles.menu}
      style={at}
      data-testid="add-part-menu"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className={styles.head}>
        <h2>{title}</h2>
      </div>
      {hint && <p>{hint}</p>}
      <NodePalette parts={parts} use={use} onPick={onPick} autoFocus />
    </div>
  );
}

export function AddPartSheet({
  title,
  hint,
  parts,
  use,
  onPick,
  onClose,
  openerRef,
}: Props & { openerRef: RefObject<HTMLElement | null> }) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useModalDrawer({ active: true, panelRef, initialFocusRef: closeRef, triggerRef: openerRef, onClose });
  return createPortal(
    <>
      <div className={styles.scrim} />
      <div ref={panelRef} role="dialog" aria-modal="true" aria-label={title} className={styles.sheet} data-testid="add-part-sheet">
        <div className={styles.head}>
          <div>
            <h2>{title}</h2>
            {hint && <p>{hint}</p>}
          </div>
          <button ref={closeRef} type="button" className={buttons.ghost} onClick={onClose}>
            {t("builder.close")}
          </button>
        </div>
        <NodePalette parts={parts} use={use} onPick={onPick} />
      </div>
    </>,
    document.body,
  );
}
