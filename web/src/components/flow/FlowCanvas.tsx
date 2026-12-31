/** A flow as a picture (#2981). Read-only: nodes can't be moved or connected. What moves is
 *  `FlowMotion.tsx`'s. Selecting a node shows its facts beside the canvas. */
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  getSmoothStepPath,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "../hud/reactFlow.css";
import { useT } from "../../lib/i18n/useT";
import { useTheme } from "../../theme/themeStore";
import buttons from "../ui/actionButton.module.css";
import { KindWord, NodeState } from "./FlowFacts";
import { HandOff, Working } from "./FlowMotion";
import { boxOf } from "./flowWindowRect";
import { FlowWindows, type FlowWindowsProps } from "./FlowWindows";
import { layoutFlow, layoutKey, NODE } from "./flowLayout";
import { START, type FlowNode, type FlowPicture } from "./flowProjection";
import styles from "./flow.module.css";

type PartNode = Node<{ node: FlowNode; selected: boolean; onPick: (id: string) => void }, "part">;
type BoxNode = Node<{ title: string }, "box">;

function Part({ data }: NodeProps<PartNode>) {
  const { node, selected, onPick } = data;
  const rf = useReactFlow();
  return (
    <>
      <Handle type="target" id="in" position={Position.Left} isConnectable={false} className={styles.port} />
      <Handle type="target" id="back" position={Position.Top} isConnectable={false} className={styles.port} />
      <button
        type="button"
        className={`${styles.part} nodrag nopan`}
        data-kind={node.kind}
        data-testid="flow-part"
        data-working={node.working || undefined}
        data-node={node.id}
        aria-pressed={selected}
        onClick={() => onPick(node.id)}
        onFocus={(e) => {
          // Tabbing to a node off screen brings it into view.
          if (!e.currentTarget.matches(":focus-visible")) return;
          const at = rf.getNode(node.id)?.position;
          if (at)
            void rf.setCenter(at.x + NODE.width / 2, at.y + NODE.height / 2, {
              zoom: Math.max(0.75, rf.getZoom()),
            });
        }}
      >
        <KindWord kind={node.kind} />
        <span className={styles.partTitle} data-testid="flow-title">
          {node.title}
        </span>
        <span className={styles.partDetail}>{node.detail}</span>
        {node.why && <span className={styles.partWhy}>{node.why}</span>}
        <NodeState state={node.state} />
      </button>
      {node.working && <Working />}
      <Handle type="source" id="out" position={Position.Right} isConnectable={false} className={styles.port} />
      <Handle type="source" id="again" position={Position.Top} isConnectable={false} className={styles.port} />
    </>
  );
}

function ObjectiveBox({ data }: NodeProps<BoxNode>) {
  return (
    <div className={styles.box}>
      <span className={styles.boxTitle}>{data.title}</span>
    </div>
  );
}

interface FlowEdgeData extends Record<string, unknown> {
  live: boolean;
}

function OrderEdge(props: EdgeProps) {
  const [path] = getSmoothStepPath(props);
  return (
    <>
      <BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} />
      {(props.data as FlowEdgeData).live && <HandOff path={path} />}
    </>
  );
}

/** The bounded way back: over the nodes, dashed, with its rule. */
function BackEdge({ id, sourceX, sourceY, targetX, targetY, label, markerEnd, data }: EdgeProps) {
  const y = Math.min(sourceY, targetY) - 60;
  const path = `M ${sourceX},${sourceY} C ${sourceX},${y} ${targetX},${y} ${targetX},${targetY}`;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{ stroke: "var(--status-degraded)", strokeDasharray: "6 4" }}
      />
      <EdgeLabelRenderer>
        <span
          className={styles.edgeLabel}
          style={{ transform: `translate(-50%, -50%) translate(${(sourceX + targetX) / 2}px,${y + 15}px)` }}
        >
          {label}
        </span>
      </EdgeLabelRenderer>
      {(data as FlowEdgeData).live && <HandOff path={path} />}
    </>
  );
}

const NO_ATTRIBUTION = { hideAttribution: true };
const nodeTypes = { part: Part, box: ObjectiveBox };
const edgeTypes = { order: OrderEdge, back: BackEdge };
/** Below this a part's words can't be read: the picture opens at its start instead of shrinking. */
const READABLE = 0.65;
const OPEN_AT = 0.8;
const EDGE = 24;
const marker = { type: MarkerType.ArrowClosed, color: "var(--text-2)" };

interface Props {
  picture: FlowPicture;
  windows: FlowWindowsProps;
  picked: string | null;
  onPick: (id: string) => void;
  /** Takes the height around it, as in an editor. */
  fill?: boolean;
}

export function FlowCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

function Canvas({ picture, picked, onPick, windows, fill }: Props) {
  const t = useT();
  const rf = useReactFlow();
  const { theme } = useTheme();
  const key = layoutKey(picture);
  // Keyed on ids and arrows: a state change is not a new layout.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => layoutFlow(picture), [key]);
  const titles = useMemo(() => new Map(picture.nodes.map((n) => [n.id, n.title])), [picture]);
  const frame = useRef<HTMLDivElement>(null);

  // Where a run is worked on when the view opens; read there only, so a refresh never pans.
  const atWork = useRef<string | undefined>(undefined);
  useEffect(() => {
    atWork.current = picture.nodes.find((n) => n.working)?.id;
  }, [picture]);

  /** Everything, when it can be read at that size; otherwise the part at work, or the start. */
  const home = useCallback(() => {
    const el = frame.current;
    if (!el) return;
    const spots = [...layout.nodes.values()];
    const boxes = [...layout.groups.values()];
    const left = Math.min(...spots.map((n) => n.x), ...boxes.map((b) => b.x));
    const top = Math.min(...spots.map((n) => n.y), ...boxes.map((b) => b.y));
    const width = Math.max(...spots.map((n) => n.x + NODE.width), ...boxes.map((b) => b.x + b.width)) - left;
    const height = Math.max(...spots.map((n) => n.y + NODE.height), ...boxes.map((b) => b.y + b.height)) - top;
    const all = Math.min(1, (el.clientWidth - 2 * EDGE) / width, (el.clientHeight - 2 * EDGE) / height);
    const zoom = all >= READABLE ? all : OPEN_AT;
    const now = all < READABLE && atWork.current ? layout.nodes.get(atWork.current) : undefined;
    if (now) {
      void rf.setCenter(now.x + NODE.width / 2, now.y + NODE.height / 2, { zoom });
      return;
    }
    const first = layout.nodes.get(START)!;
    void rf.setViewport({
      zoom,
      x: all >= READABLE ? (el.clientWidth - width * zoom) / 2 - left * zoom : EDGE - left * zoom,
      y:
        all >= READABLE
          ? (el.clientHeight - height * zoom) / 2 - top * zoom
          : el.clientHeight / 2 - (first.y + NODE.height / 2) * zoom,
    });
  }, [layout, rf]);

  // Another run, or steps shown or hidden: the new picture is brought into view.
  useEffect(() => {
    const id = requestAnimationFrame(home);
    return () => cancelAnimationFrame(id);
  }, [home]);

  // A part picked from the history may be off screen: it is brought in, at the same zoom.
  useEffect(() => {
    const el = frame.current;
    const at = picked ? layout.nodes.get(picked) : undefined;
    if (!el || !at) return;
    const id = requestAnimationFrame(() => {
      const { x, y, zoom } = rf.getViewport();
      const [left, top] = [at.x * zoom + x, at.y * zoom + y];
      const seen =
        left >= 0 && top >= 0 && left + NODE.width * zoom <= el.clientWidth && top + NODE.height * zoom <= el.clientHeight;
      if (!seen) void rf.setCenter(at.x + NODE.width / 2, at.y + NODE.height / 2, { zoom });
    });
    return () => cancelAnimationFrame(id);
  }, [picked, layout, rf]);

  // Memoized: a window being dragged renders this component on every pointer move, and must not
  // hand React Flow new nodes (`docs/invariants/map-window-layer.md`).
  const nodes = useMemo<(PartNode | BoxNode)[]>(() => [
    ...picture.groups.map((g): BoxNode => {
      const b = layout.groups.get(g.id)!;
      return {
        id: `box:${g.id}`,
        type: "box",
        position: { x: b.x, y: b.y },
        width: b.width,
        height: b.height,
        zIndex: -1,
        selectable: false,
        data: { title: g.title },
      };
    }),
    ...picture.nodes.map(
      (node): PartNode => ({
        id: node.id,
        type: "part",
        position: layout.nodes.get(node.id)!,
        width: NODE.width,
        height: NODE.height,
        data: { node, selected: node.id === picked, onPick },
      }),
    ),
  ], [picture, layout, picked, onPick]);
  const edges = useMemo<Edge[]>(() => picture.edges.map((e) => {
    const back = e.kind === "rework";
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: back ? "again" : "out",
      targetHandle: back ? "back" : "in",
      type: back ? "back" : "order",
      label: e.label || undefined,
      data: { live: e.live } satisfies FlowEdgeData,
      ariaLabel: back
        ? t("flow.backAria", { from: titles.get(e.from), to: titles.get(e.to), rule: e.label })
        : t("flow.orderAria", { from: titles.get(e.from), to: titles.get(e.to) }),
      markerEnd: marker,
      style: { stroke: "var(--text-2)", strokeWidth: 1.5 },
    };
  }), [picture, titles, t]);
  const { ws } = windows;
  const open = ws.windows.length > 0;
  return (
    <div className={styles.canvasSide} data-fill={fill || undefined}>
        <div className={styles.tools} role="group" aria-label={t("flow.zoom")}>
          <button type="button" className={buttons.ghost} aria-label={t("flow.zoomOut")} onClick={() => void rf.zoomOut()}>
            −
          </button>
          <button type="button" className={buttons.ghost} aria-label={t("flow.zoomIn")} onClick={() => void rf.zoomIn()}>
            +
          </button>
          <button type="button" className={buttons.ghost} onClick={() => void rf.fitView({ padding: 0.08, maxZoom: 1 })}>
            {t("flow.fit")}
          </button>
          {open && (
            <>
              <button type="button" className={buttons.ghost} onClick={() => frame.current && ws.arrange(boxOf(frame.current))}>
                {t("flow.agent.arrange")}
              </button>
              <button type="button" className={buttons.ghost} onClick={ws.closeAll}>
                {t("flow.agent.closeAll")}
              </button>
            </>
          )}
        </div>
        <div className={styles.canvas} role="group" aria-label={t("flow.canvas")} data-testid="flow-canvas" data-windows={open || windows.request ? true : undefined} ref={frame}>
          <ReactFlow
            colorMode={theme}
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onInit={home}
            minZoom={0.1}
            maxZoom={1.5}
            nodesDraggable={false}
            nodesConnectable={false}
            nodesFocusable={false}
            edgesFocusable={false}
            elementsSelectable={false}
            deleteKeyCode={null}
            zoomOnScroll={false}
            preventScrolling={false}
            proOptions={NO_ATTRIBUTION}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--border)" />
          </ReactFlow>
          <FlowWindows {...windows} frame={frame} />
        </div>
    </div>
  );
}
