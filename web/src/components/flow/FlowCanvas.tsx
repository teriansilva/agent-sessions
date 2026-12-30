/** A flow as a picture (#2981 P1a). Read-only: nodes can't be moved or connected, and nothing here
 *  animates. Selecting a node shows its facts beside the canvas. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "../hud/reactFlow.css";
import { useT } from "../../lib/i18n/useT";
import { useTheme } from "../../theme/themeStore";
import buttons from "../ui/actionButton.module.css";
import { FlowFacts, KindWord, NodeState } from "./FlowFacts";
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
        <NodeState state={node.state} />
      </button>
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

/** The bounded way back: over the nodes, dashed, with its rule. */
function BackEdge({ id, sourceX, sourceY, targetX, targetY, label, markerEnd }: EdgeProps) {
  const y = Math.min(sourceY, targetY) - 60;
  return (
    <>
      <BaseEdge
        id={id}
        path={`M ${sourceX},${sourceY} C ${sourceX},${y} ${targetX},${y} ${targetX},${targetY}`}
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
    </>
  );
}

const nodeTypes = { part: Part, box: ObjectiveBox };
const edgeTypes = { back: BackEdge };
/** Below this a part's words can't be read: the picture opens at its start instead of shrinking. */
const READABLE = 0.65;
const OPEN_AT = 0.8;
const EDGE = 24;
const marker = { type: MarkerType.ArrowClosed, color: "var(--text-2)" };

export function FlowCanvas({ picture }: { picture: FlowPicture }) {
  return (
    <ReactFlowProvider>
      <Canvas picture={picture} />
    </ReactFlowProvider>
  );
}

function Canvas({ picture }: { picture: FlowPicture }) {
  const t = useT();
  const rf = useReactFlow();
  const { theme } = useTheme();
  const [picked, setPicked] = useState<string | null>(null);
  const key = layoutKey(picture);
  // Keyed on ids and arrows: a state change is not a new layout.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => layoutFlow(picture), [key]);
  const titles = new Map(picture.nodes.map((n) => [n.id, n.title]));
  const chosen = picture.nodes.find((n) => n.id === picked) ?? null;
  const frame = useRef<HTMLDivElement>(null);

  /** Everything, when it can be read at that size; otherwise the start, at a size that can. */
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

  const nodes: (PartNode | BoxNode)[] = [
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
        data: { node, selected: node.id === picked, onPick: setPicked },
      }),
    ),
  ];
  const edges: Edge[] = picture.edges.map((e) => {
    const back = e.kind === "rework";
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      sourceHandle: back ? "again" : "out",
      targetHandle: back ? "back" : "in",
      type: back ? "back" : "smoothstep",
      label: e.label || undefined,
      ariaLabel: back
        ? t("flow.backAria", { from: titles.get(e.from), to: titles.get(e.to), rule: e.label })
        : t("flow.orderAria", { from: titles.get(e.from), to: titles.get(e.to) }),
      markerEnd: marker,
      style: { stroke: "var(--text-2)", strokeWidth: 1.5 },
    };
  });
  return (
    <div className={styles.canvasWrap}>
      <div className={styles.canvasSide}>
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
        </div>
        <div className={styles.canvas} role="group" aria-label={t("flow.canvas")} data-testid="flow-canvas" ref={frame}>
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
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--border)" />
          </ReactFlow>
        </div>
      </div>
      {chosen ? (
        <section className={styles.facts} aria-label={t("flow.selected")} data-testid="flow-facts">
          <div className={styles.factsHead}>
            <KindWord kind={chosen.kind} />
            <button type="button" className={buttons.icon} aria-label={t("flow.close")} onClick={() => setPicked(null)}>
              ×
            </button>
          </div>
          <h2 className={styles.rowTitle}>{chosen.title}</h2>
          <FlowFacts node={chosen} />
        </section>
      ) : (
        <p className={styles.detail}>{t("flow.pick")}</p>
      )}
    </div>
  );
}
