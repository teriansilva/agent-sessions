/** A flow's agent windows (#3004): the map's own window layer over the flow's canvas. It is a
 *  sibling of `<ReactFlow>`, never a node inside its transform (`docs/invariants/map-window-layer.md`);
 *  each window is the session's own pane, joined to its step by a line. */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useReactFlow } from "@xyflow/react";
import { useNavigate } from "react-router-dom";

import { useSessionLookup } from "../../app/useSessionRow";
import { parseSessionKey, sessionPathFromKey } from "../../lib/format";
import type { useWorkspace } from "../overview/useWorkspace";
import { WindowLayer } from "../overview/WindowLayer";
import { canHostWindow, MIN_SIZE, type Rect } from "../overview/workspace";
import { SessionMenuHost } from "../sessions/SessionMenuHost";
import { usePaneSessionHandlers } from "../sessions/usePaneSessionHandlers";
import type { MenuAnchor, RowMenuEntry } from "../sidebar/RowMenu";
import type { Session } from "../../types/api";
import type { FlowAgent } from "./flowProjection";
import { NODE } from "./flowLayout";
import { besideRect, boxOf, GAP } from "./flowWindowRect";

export interface FlowWindowsProps {
  ws: ReturnType<typeof useWorkspace>;
  /** An agent to open once the canvas is on screen and measured. */
  request: FlowAgent | null;
  onSettled: () => void;
  /** The canvas is too small for a window. */
  onSheet: (agent: FlowAgent) => void;
  /** The node a session's line starts at, or none while the shown picture doesn't hold it. */
  anchorOf: (key: string) => string | null;
}

/** Once the closed window is gone. */
function focusStep(frame: RefObject<HTMLDivElement | null>, step: string) {
  requestAnimationFrame(() =>
    frame.current
      ?.querySelector<HTMLElement>(`[data-testid=flow-part][data-node="${CSS.escape(step)}"]`)
      ?.focus({ preventScroll: true }),
  );
}

export function FlowWindows({
  ws,
  request,
  onSettled,
  onSheet,
  anchorOf,
  frame,
}: FlowWindowsProps & { frame: RefObject<HTMLDivElement | null> }) {
  const rf = useReactFlow();
  const navigate = useNavigate();
  const layerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ x: 0, y: 0, w: 0, h: 0 });
  // The page scrolls under this canvas, unlike the map's, so its place on screen is read again
  // whenever something scrolls. A pane's own scroll changes nothing here and renders nothing.
  // An effect, not a layout effect: the canvas is this component's parent, and a parent's ref is
  // set after its children's layout effects ran.
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const next = { x: r.left + el.clientLeft, y: r.top + el.clientTop, ...boxOf(el) };
      setBox((was) => (was.x === next.x && was.y === next.y && was.w === next.w && was.h === next.h ? was : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("scroll", measure, { capture: true, passive: true });
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("scroll", measure, { capture: true });
      window.removeEventListener("resize", measure);
    };
  }, [frame]);
  const bounds = useMemo(() => ({ w: box.w, h: box.h }), [box.w, box.h]);

  const { open: openWindow, windows } = ws;
  const count = windows.length;
  useEffect(() => {
    if (!request) return;
    // Two frames: the canvas has grown for the windows and placed its picture.
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => {
        const el = frame.current;
        const at = parseSessionKey(request.key);
        onSettled();
        if (!el || !at) return;
        const size = boxOf(el);
        if (!canHostWindow(size)) {
          onSheet(request);
          return;
        }
        const nodeId = anchorOf(request.key);
        const node = nodeId ? rf.getNode(nodeId) : undefined;
        const { x, y, zoom } = rf.getViewport();
        const spot: Rect = node
          ? { x: node.position.x * zoom + x, y: node.position.y * zoom + y, w: NODE.width * zoom, h: NODE.height * zoom }
          : { x: 0, y: 0, w: 0, h: 0 };
        const fits =
          spot.x >= 0 && spot.y >= 0 && spot.y + spot.h <= size.h && spot.x + spot.w + GAP + MIN_SIZE.w <= size.w;
        if (node && !fits) {
          // The step moves to the left edge, so the window has room beside it.
          spot.x = GAP / 2;
          spot.y = (size.h - spot.h) / 2;
          void rf.setViewport({ zoom, x: spot.x - node.position.x * zoom, y: spot.y - node.position.y * zoom });
        }
        el.scrollIntoView({ block: "nearest" });
        openWindow(
          { key: request.key, engine: at.engine, id: at.uuid, title: request.title },
          null,
          size,
          undefined,
          besideRect(spot, count, size),
        );
      });
    });
    return () => cancelAnimationFrame(id);
    // One request is one opening: a refresh or another window must not run it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const anchorCandidates = useCallback(
    (key: string) => {
      const id = anchorOf(key);
      return id ? [id] : [];
    },
    [anchorOf],
  );
  // Read through a ref: a refresh must not hand the memoized windows a new callback.
  const anchor = useRef(anchorOf);
  useEffect(() => {
    anchor.current = anchorOf;
  }, [anchorOf]);
  const { close } = ws;
  /** Closing the window the focus is in puts the focus on its step, never on the page's body. */
  const onClose = useCallback(
    (key: string) => {
      const inside = layerRef.current?.contains(document.activeElement);
      const step = anchor.current(key);
      close(key);
      if (!inside || !step) return;
      focusStep(frame, step);
    },
    [close, frame],
  );
  const onFullScreen = useCallback(
    (key: string) => {
      const to = sessionPathFromKey(key);
      if (to) void navigate(to);
    },
    [navigate],
  );
  const [menu, setMenu] = useState<Menu | null>(null);
  const onMenu = useCallback(
    (key: string, anchor: MenuAnchor, opener: HTMLElement | null, paneItems?: RowMenuEntry[], omit?: ReadonlySet<string>) =>
      setMenu({ key, anchor, opener, paneItems, omit }),
    [],
  );

  if (!count) return null;
  return (
    <>
      <WindowLayer
        layerRef={layerRef}
        windows={windows}
        focusedKey={ws.focusedKey}
        flashKey={ws.flashKey}
        notice={ws.notice}
        bounds={bounds}
        originX={box.x}
        originY={box.y}
        topInset={0}
        anchorCandidates={anchorCandidates}
        onFocus={ws.focus}
        onMinimize={ws.minimize}
        onClose={onClose}
        onFullScreen={onFullScreen}
        onRect={ws.setRect}
        onRole={ws.setRole}
        onReconcile={ws.reconcile}
        onMenu={onMenu}
      />
      {menu && <WindowMenu key={menu.key} menu={menu} onChange={setMenu} />}
    </>
  );
}

interface Menu {
  key: string;
  /** Null once the menu closed while a dialog it opened is still up. */
  anchor: MenuAnchor | null;
  opener: HTMLElement | null;
  paneItems?: RowMenuEntry[];
  omit?: ReadonlySet<string>;
}
type MenuProps = { menu: Menu; onChange: (next: Menu | null) => void };

/** A window's one menu, as on the map and on the session's page. */
function WindowMenu(props: MenuProps) {
  const { row } = useSessionLookup(props.menu.key);
  return row ? <SessionMenu {...props} session={row} /> : null;
}

function SessionMenu({ menu, onChange, session }: MenuProps & { session: Session }) {
  const handlers = usePaneSessionHandlers(session);
  return (
    <SessionMenuHost
      session={session}
      anchor={menu.anchor}
      handlers={handlers}
      onMenuClose={(refocus) => {
        onChange({ ...menu, anchor: null });
        if (refocus) menu.opener?.focus();
      }}
      onDone={() => onChange(null)}
      // A review started here keeps this host mounted until it settles.
      reviewInFlight={false}
      paneItems={menu.paneItems}
      omit={menu.omit}
    />
  );
}
