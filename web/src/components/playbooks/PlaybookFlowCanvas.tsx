/** Accessible workflow graph, and the builder's canvas (#3013). Selection and layout stay outside
 *  the saved bundle. */
import { memo, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from "react";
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
  getBezierPath,
  useReactFlow,
  useUpdateNodeInternals,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "../hud/reactFlow.css";
import { useIsMobile } from "../../lib/useIsMobile";
import { useTheme } from "../../theme/themeStore";
import type { Positions } from "../../types/flowNodes";
import type { StartView } from "../flow/startEdits";
import { PART_MIME, isPartDrag } from "../flow/partDrag";
import type { Step } from "./playbookDraft";
import { PlaybookActor } from "./PlaybookCard";
import { hqMarkWord, type HqMark, type HqMarks } from "./hqChanges";
import { dependencyProblem, graphLayout, isNote, nodeHeight } from "./playbookGraph";
import { COORD_MAX, NODE_H, NODE_W, placeSteps } from "./stepOps";
import { gets, give, has, leave, portWord, takeProblem, valueWord, type Got } from "./stepValues";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbookCanvas.module.css";

type StepNode = Node<
  { step: Step; index: number; editable: boolean; mark?: HqMark; gets: Got[]; blocked?: boolean },
  "step"
>;
type StartNode = Node<{ start: StartView; open: boolean }, "start">;
type AnyNode = StepNode | StartNode;
/** A start's node id. Step ids hold no colon. */
const START = "start:";
/** The value a source handle hands over. */
const given = (handle?: string | null) => (handle?.startsWith("give:") ? handle.slice(5) : undefined);
const startRef = (id?: string) => (id?.startsWith(START) ? id.slice(START.length) : undefined);
const START_GAP = 96;
const START_ROW = 132;
/** Who does a step, as the playbook screens say it. */
export function StepActor({ step }: { step: Step }) {
  return (
    <PlaybookActor
      step={{
        ...step,
        actor: step.actor as Parameters<typeof PlaybookActor>[0]["step"]["actor"],
        after: step.after ?? [],
        note: isNote(step),
      }}
    />
  );
}

/** What HQ did to a step (#3047), in words. */
export function HqChip({ mark }: { mark: HqMark }) {
  const t = useT();
  return (
    <span className={styles.chips}>
      <span className={styles.chip} data-mark={mark}>
        {hqMarkWord(t, mark)}
      </span>
    </span>
  );
}

/** What a step gets, on its left edge, and has for later ones, on its right (#3054). On a touch
 *  screen they are drawn only: the step's properties do the same. */
function Ports({ id, step, taken, editable }: { id: string; step: Step; taken: Got[]; editable: boolean }) {
  const t = useT();
  const mine = has(step);
  const update = useUpdateNodeInternals();
  const key = JSON.stringify([taken.map((g) => g.name), mine.map((v) => v.name)]);
  useEffect(() => update(id), [update, id, key]);
  if (!taken.length && !mine.length) return null;
  return (
    <div className={styles.ports}>
      {taken.map((g) => (
        <div key={`take:${g.from}`} className={styles.port} data-missing={!g.value || undefined}>
          <Handle
            type="target"
            id={`take:${g.name}`}
            position={Position.Left}
            isConnectable={editable}
            className={styles.dot}
            data-type={g.value?.type}
            aria-label={t("builder.values.port.gets", { title: step.title, name: valueWord(t, g.name) })}
          />
          <span>{valueWord(t, g.name)}</span>
          <em>{g.value ? portWord(t, g.value.type) : t("builder.values.port.missing")}</em>
        </div>
      ))}
      {mine.map((v) => (
        <div key={`give:${v.name}`} className={styles.port} data-out>
          <em>{v.fact ? t("builder.values.checked") : portWord(t, v.type)}</em>
          <span>{valueWord(t, v.name)}</span>
          <Handle
            type="source"
            id={`give:${v.name}`}
            position={Position.Right}
            isConnectable={editable}
            className={styles.dot}
            data-type={v.type}
            aria-label={t("builder.values.port.gives", { title: step.title, name: valueWord(t, v.name) })}
          />
        </div>
      ))}
    </div>
  );
}

const FlowStep = memo(function FlowStep({ id, data, selected }: NodeProps<StepNode>) {
  const t = useT();
  const { step, index, editable, mark } = data;
  const ports = data.gets.length > 0 || has(step).length > 0;
  return (
    <div
      className={styles.node}
      data-selected={selected}
      data-kind={step.actor.kind}
      data-hq={mark}
      data-ports={ports || undefined}
      data-blocked={data.blocked || undefined}
    >
      <Handle
        type="target"
        id="after"
        position={Position.Left}
        isConnectable={editable}
        aria-label={t("playbooks.canvas.prerequisiteInput", { title: step.title })}
      />
      <span className={styles.meta}>{t("playbooks.canvas.stepNumber", { n: String(index + 1) })}</span>
      <strong>{step.title}</strong>
      <StepActor step={step} />
      <span className={styles.meta}>
        {isNote(step)
          ? t("playbooks.canvas.noteGatesNothing")
          : t("playbooks.canvas.completionRules", {
              count: step.checklist?.length ?? 0,
              n: String(step.checklist?.length ?? 0),
            })}
      </span>
      {step.memory && step.memory !== "none" && (
        <span className={styles.meta}>{t("playbooks.canvas.memory", { memory: step.memory })}</span>
      )}
      {mark && <HqChip mark={mark} />}
      <Ports id={id} step={step} taken={data.gets} editable={editable} />
      <Handle
        type="source"
        id="next"
        position={Position.Right}
        isConnectable={editable && !isNote(step)}
        aria-label={t("playbooks.canvas.nextStepFrom", { title: step.title })}
      />
      <Handle
        type="source"
        id="rework-from"
        position={Position.Top}
        isConnectable={false}
        className={styles.reworkHandle}
      />
      <Handle
        type="target"
        id="rework-to"
        position={Position.Top}
        isConnectable={false}
        className={styles.reworkHandle}
      />
    </div>
  );
});

/** The words a start is drawn with, on the canvas and in the list. */
export function StartWords({ start }: { start: StartView }) {
  const t = useT();
  const { saved, mark } = start;
  return (
    <>
      <span className={styles.startLine}>{[start.when, start.project].filter(Boolean).join(" · ")}</span>
      <span className={styles.chips}>
        <span className={styles.chip} data-on={saved?.enabled || undefined}>
          {mark === "new"
            ? t("canvas.mark.staysOff")
            : saved?.enabled
              ? t("canvas.mark.on")
              : t("canvas.mark.off")}
        </span>
        {start.hq ? (
          <span className={styles.chip} data-mark={start.hq}>
            {hqMarkWord(t, start.hq)}
          </span>
        ) : (
          mark && (
            <span className={styles.chip} data-mark={mark}>
              {mark === "new" ? t("canvas.mark.new") : t("canvas.mark.changed")}
            </span>
          )
        )}
        {start.problem ? (
          <span className={styles.chip} data-problem>
            {t("canvas.mark.unfinished")}
          </span>
        ) : (
          (start.waits || saved?.reapproval_reason) && (
            <span className={styles.chip} data-problem>
              {start.waits ? t("canvas.mark.waits") : t("canvas.mark.approve")}
            </span>
          )
        )}
      </span>
    </>
  );
}

const FlowStart = memo(function FlowStart({ data }: NodeProps<StartNode>) {
  const t = useT();
  return (
    <div className={`${styles.node} ${styles.start}`} data-selected={data.open}>
      <strong>{data.start.name || t("canvas.start.unnamed")}</strong>
      <StartWords start={data.start} />
      <Handle type="source" id="starts" position={Position.Right} isConnectable={false} className={styles.startPort} />
    </div>
  );
});

function ReworkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  label,
  markerEnd,
}: EdgeProps) {
  const y = Math.min(sourceY, targetY) - 70;
  const path = `M ${sourceX},${sourceY} C ${sourceX},${y} ${targetX},${y} ${targetX},${targetY}`;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        // The rework path reads as a degraded loop (#1574), never the failure red: it is bounded.
        style={{ stroke: "var(--status-degraded)", strokeDasharray: "6 4" }}
      />
      <EdgeLabelRenderer>
        <span
          className={`${styles.edgeLabel} nodrag nopan`}
          style={{
            transform: `translate(-50%, -100%) translate(${(sourceX + targetX) / 2}px,${y + 14}px)`,
          }}
        >
          {label}
        </span>
      </EdgeLabelRenderer>
    </>
  );
}
/** A value's line. `data.below`: a step stands between, and the line goes under it, or it would look
 *  like that step's own. */
function ValueEdge({ id, sourceX, sourceY, targetX, targetY, data, style }: EdgeProps) {
  const y = data?.below as number | undefined;
  const path =
    y === undefined
      ? getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition: Position.Right, targetPosition: Position.Left })[0]
      : `M ${sourceX},${sourceY} C ${sourceX + 50},${sourceY} ${sourceX + 10},${y} ${sourceX + 70},${y} L ${targetX - 70},${y} C ${targetX - 10},${y} ${targetX - 50},${targetY} ${targetX},${targetY}`;
  return <BaseEdge id={id} path={path} style={style} />;
}
const nodeTypes = { step: FlowStep, start: FlowStart };
const edgeTypes = { rework: ReworkEdge, value: ValueEdge };
type Props = {
  steps: Step[];
  selection?: string[];
  selectionEpoch?: number;
  onSelection?: (ids: string[], how: "pointer" | "key") => void;
  onBackground?: () => void;
  /** False when the edit was refused and the page says why. */
  onChange?: (steps: Step[]) => boolean | void;
  /** The stored layout. With `onLayout` the parent keeps it; without, this canvas does. */
  positions?: Positions;
  /** A gesture settled. `{}` places every step automatically. */
  onLayout?: (positions: Positions, merge?: string) => void;
  /** Another layout or workflow is shown: bring it into view. */
  fitKey?: string;
  onDropPart?: (type: string, at: [number, number]) => void;
  /** An arrow was pulled from `source` into empty space. */
  onPull?: (source: string, at: [number, number], clientX: number, clientY: number) => void;
  tools?: ReactNode;
  /** What starts this workflow: a fixed column left of the steps (#3033). */
  starts?: StartView[];
  /** What HQ changed (#3047), by step id. */
  marks?: HqMarks;
  openStart?: string | null;
  onStart?: (ref: string) => void;
  /** Shown instead of the drawing, which stays mounted and keeps its view. */
  list?: ReactNode;
};

export function PlaybookFlowCanvas(props: Props) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

const NOTHING: string[] = [];
const NO_STARTS: StartView[] = [];
const STEP_KEYS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};
/** The line of a value, in its port's colour. */
const VALUE_STROKE: Record<string, string> = {
  text: "var(--status-draft)",
  link: "var(--status-draft)",
  artifact: "var(--status-draft)",
  number: "var(--accent)",
  branch: "var(--accent)",
  commit: "var(--accent)",
  yes_no: "var(--status-up)",
};
const bound = (n: number) => Math.round(Math.max(-COORD_MAX, Math.min(COORD_MAX, n)));

function Canvas({
  steps,
  selection = NOTHING,
  selectionEpoch = 0,
  onSelection,
  onBackground,
  onChange,
  positions: stored,
  onLayout,
  fitKey,
  onDropPart,
  onPull,
  tools,
  starts = NO_STARTS,
  marks,
  openStart,
  onStart,
  list,
}: Props) {
  const t = useT();
  const rf = useReactFlow<AnyNode>();
  const mobile = useIsMobile();
  const { theme } = useTheme(); // React Flow's colorMode follows the theme in force (#1531)
  const [navigationStep, setNavigationStep] = useState(steps[0]?.id ?? "");
  const [own, setOwn] = useState<Positions>({});
  /** Where steps are during a drag; a drag is one change, made when it ends. */
  const [moving, setMoving] = useState<Positions | null>(null);
  const [sizes, setSizes] = useState<
    Record<string, { width: number; height: number }>
  >({});
  const [message, setMessage] = useState<Said>("");
  const [edgeSelection, setEdgeSelection] = useState({
    id: "",
    epoch: selectionEpoch,
  });
  const edgeId = edgeSelection.epoch === selectionEpoch ? edgeSelection.id : "";
  const setEdgeId = (id: string) =>
    setEdgeSelection({ id, epoch: selectionEpoch });
  /** React Flow deselects the steps as it selects an arrow. That is no choice of a step: the open
   *  one stays open, or it would take the arrow's own actions away. */
  const arrowChosen = useRef(false);
  /** The value being pulled out of a step. */
  const [pulling, setPulling] = useState<{ from: string; name: string } | null>(null);
  const layout = useMemo(() => graphLayout(steps), [steps]);
  const placed = useMemo(() => placeSteps(steps, stored ?? own), [steps, stored, own]);
  const editable = !!onChange;
  const data = useMemo(
    () =>
      steps.map((step, index) => ({
        step,
        index,
        editable,
        mark: marks?.[step.id],
        gets: gets(steps, step),
        blocked: !!pulling && pulling.from !== step.id && !!takeProblem(steps, pulling.from, pulling.name, step.id),
      })),
    [steps, editable, marks, pulling],
  );
  const first = useMemo(() => steps.filter((s) => !isNote(s) && !s.after?.length), [steps]);
  /** The column ends left of the leftmost step and is centred on the steps it starts. */
  const column = useMemo(() => {
    const at = Object.values(placed);
    const x = Math.min(...(at.length ? at.map((p) => p[0]) : [0])) - NODE_W - START_GAP;
    const ys = first.map((s) => placed[s.id][1]);
    const ends = first.map((s) => placed[s.id][1] + nodeHeight(s));
    const middle = ys.length ? (Math.min(...ys) + Math.max(...ends)) / 2 : NODE_H / 2;
    return { x, y: middle - (starts.length * START_ROW) / 2 };
  }, [placed, first, starts.length]);
  const startNodes: StartNode[] = starts.map((start, i) => ({
    id: START + start.ref,
    type: "start",
    data: { start, open: start.ref === openStart },
    position: { x: column.x, y: column.y + i * START_ROW },
    measured: sizes[START + start.ref],
    draggable: false,
    selectable: false,
    ariaLabel: t("canvas.start.label", { name: start.name || t("canvas.start.unnamed") }),
  }));
  const stepNodes: StepNode[] = steps.map((step, index) => {
    const [x, y] = moving?.[step.id] ?? placed[step.id];
    return {
      id: step.id,
      type: "step",
      data: data[index],
      position: { x, y },
      measured: sizes[step.id],
      selected: selection.includes(step.id),
      ariaLabel: marks?.[step.id]
        ? t("canvas.hq.stepLabel", { title: step.title, mark: hqMarkWord(t, marks[step.id]) })
        : t("playbooks.canvas.stepLabel", { title: step.title }),
    };
  });
  const nodes: AnyNode[] = [...startNodes, ...stepNodes];
  function settle(moves: Positions, merge?: string) {
    setMoving(null);
    const next = { ...placed };
    for (const [id, [x, y]] of Object.entries(moves)) if (next[id]) next[id] = [bound(x), bound(y)];
    if (steps.every((s) => next[s.id][0] === placed[s.id][0] && next[s.id][1] === placed[s.id][1])) return;
    if (onLayout) onLayout(next, merge);
    else setOwn(next);
  }
  const fit = (duration?: number) =>
    void rf.fitView({
      padding: 0.2,
      minZoom: mobile ? 0.75 : 0.25,
      maxZoom: 1,
      duration,
      nodes: mobile && steps.length ? [{ id: steps[0].id }] : undefined,
    });
  const refit = useEffectEvent(() => fit());
  const shownFit = useRef(fitKey);
  useEffect(() => {
    if (shownFit.current === fitKey) return;
    shownFit.current = fitKey;
    const frame = requestAnimationFrame(() => refit());
    return () => cancelAnimationFrame(frame);
  }, [fitKey]);
  /** An opened start that lies outside the view, as a new one does, is brought into it. */
  const root = useRef<HTMLDivElement>(null);
  const reveal = useEffectEvent((ref: string) => {
    const box = root.current?.getBoundingClientRect();
    const at = root.current?.querySelector(`.react-flow__node[data-id="${CSS.escape(START + ref)}"]`)?.getBoundingClientRect();
    if (!box?.width || !at) return;
    if (at.left < box.left || at.right > box.right || at.top < box.top || at.bottom > box.bottom) fit();
  });
  useEffect(() => {
    if (!openStart) return;
    const frame = requestAnimationFrame(() => reveal(openStart));
    return () => cancelAnimationFrame(frame);
  }, [openStart]);
  const ids = new Set(steps.map((s) => s.id));
  const startEdges: Edge[] = starts.flatMap((start) =>
    first.map((step) => ({
      id: `starts:${start.ref}:${step.id}`,
      source: START + start.ref,
      target: step.id,
      sourceHandle: "starts",
      targetHandle: "after",
      type: "smoothstep",
      selectable: false,
      focusable: false,
      ariaLabel: t("canvas.start.edge", { start: start.name, step: step.title }),
      markerEnd: { type: MarkerType.ArrowClosed, color: "var(--status-up)" },
      style: { stroke: "var(--status-up)", strokeWidth: 1.5 },
    })),
  );
  /** Under the steps that stand between two others, if any do. */
  function below(source: string, target: string): number | undefined {
    const at = (id: string) => moving?.[id] ?? placed[id];
    const [[sx, sy], [tx, ty]] = [at(source), at(target)];
    const size = (s: Step) => sizes[s.id]?.height ?? nodeHeight(s);
    const top = Math.min(sy, ty);
    const end = Math.max(...steps.filter((s) => s.id === source || s.id === target).map((s) => at(s.id)[1] + size(s)));
    const between = steps.filter((s) => {
      const [x, y] = at(s.id);
      return x >= sx + NODE_W && x + NODE_W <= tx && y < end && y + size(s) > top;
    });
    return between.length ? Math.max(...between.map((s) => at(s.id)[1] + size(s))) + 24 : undefined;
  }
  const edges: Edge[] = steps.flatMap((step) => [
    ...(step.after ?? [])
      .filter((id) => ids.has(id))
      .map((source) => ({
        id: `after:${source}:${step.id}`,
        source,
        target: step.id,
        sourceHandle: "next",
        targetHandle: "after",
        type: "smoothstep",
        selected: edgeId === `after:${source}:${step.id}`,
        ariaLabel: t("playbooks.canvas.edgeLabel", {
          before: steps.find((s) => s.id === source)!.title,
          after: step.title,
        }),
        markerEnd: { type: MarkerType.ArrowClosed, color: "var(--text-2)" },
        style: { stroke: "var(--text-2)", strokeWidth: 1.5 },
      })),
    ...gets(steps, step)
      .filter((g) => g.value)
      .map((g) => ({
        id: `value:${g.from}:${step.id}`,
        source: g.source,
        target: step.id,
        sourceHandle: `give:${g.value!.name}`,
        targetHandle: `take:${g.name}`,
        type: "value",
        data: { from: g.from, below: below(g.source, step.id) },
        selected: edgeId === `value:${g.from}:${step.id}`,
        ariaLabel: t("builder.values.edge", {
          name: valueWord(t, g.value!.name),
          from: g.step!.title,
          to: step.title,
        }),
        style: { stroke: VALUE_STROKE[g.value!.type] ?? "var(--text-2)", strokeWidth: 2 },
      })),
    ...(step.rework && ids.has(step.rework.to)
      ? [
          {
            id: `rework:${step.id}`,
            source: step.id,
            target: step.rework.to,
            sourceHandle: "rework-from",
            targetHandle: "rework-to",
            type: "rework",
            label: t("playbooks.canvas.reworkLabel", {
              when: step.rework.when,
              max: String(step.rework.max_rounds),
            }),
            ariaLabel: t("playbooks.canvas.reworkAria", {
              title: step.title,
              max: String(step.rework.max_rounds),
            }),
            markerEnd: { type: MarkerType.ArrowClosed, color: "var(--text-2)" },
          },
        ]
      : []),
  ]);
  const selectedEdge = edges.find(
    (e) => e.id === edgeId && e.type !== "rework",
  );
  const navigationIndex = Math.max(
    0,
    steps.findIndex((s) => s.id === (selection[0] || navigationStep)),
  );
  function showNode(index: number) {
    const step = steps[index];
    if (!step) return;
    setNavigationStep(step.id);
    const node = rf.getNode(step.id);
    if (!node) return;
    void rf.setCenter(
      node.position.x + (node.measured?.width ?? 224) / 2,
      node.position.y + (node.measured?.height ?? 136) / 2,
      { zoom: Math.max(0.75, rf.getZoom()) },
    );
  }
  function removeEdge(edge: Edge) {
    const value = edge.data?.from as string | undefined;
    if (value !== undefined) {
      onChange!(steps.map((s) => (s.id === edge.target ? leave(s, value) : s)));
      setEdgeId("");
      setMessage(keep("builder.values.removed"));
      return;
    }
    onChange!(
      steps.map((s) =>
        s.id === edge.target
          ? { ...s, after: (s.after ?? []).filter((id) => id !== edge.source) }
          : s,
      ),
    );
    setEdgeId("");
    setMessage(keep("playbooks.canvas.removed"));
  }
  function connect(source: string, target: string) {
    const error = dependencyProblem(steps, source, target);
    setMessage(error || keep("playbooks.canvas.added"));
    if (!error)
      onChange!(
        steps.map((s) =>
          s.id === target ? { ...s, after: [...(s.after ?? []), source] } : s,
        ),
      );
  }
  function giveTo(source: string, name: string, target: string) {
    const error = takeProblem(steps, source, name, target);
    const title = steps.find((s) => s.id === target)?.title ?? target;
    const refused = !error && onChange!(give(steps, source, name, target)) === false;
    setMessage(refused ? "" : error || keep("builder.values.given", { name: valueWord(t, name), title }));
  }
  function keyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") setEdgeId("");
    const target = event.target as HTMLElement;
    const node = target.closest<HTMLElement>(".react-flow__node");
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (onChange && selectedEdge && (event.key === "Delete" || event.key === "Backspace")) {
      if (!target.closest(".react-flow")) return;
      handled();
      removeEdge(selectedEdge);
      return;
    }
    if (!onSelection) return;
    const id = node?.dataset.id;
    const start = startRef(id);
    if (start !== undefined) {
      if (event.key === "Enter" || event.key === " ") {
        handled();
        onStart?.(start);
      }
      return;
    }
    if (id && (event.key === "Enter" || event.key === " ")) {
      handled();
      setNavigationStep(id);
      setEdgeId("");
      if (!event.shiftKey) onSelection([id], "key");
      else
        onSelection(
          selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id],
          "pointer",
        );
      return;
    }
    const by = STEP_KEYS[event.key];
    const box = target.closest(".react-flow__nodesselection");
    if (!by || (!id && !box)) return;
    handled();
    const step = event.shiftKey ? 88 : 22;
    const ids = !id || selection.includes(id) ? selection : [id];
    settle(
      Object.fromEntries(ids.map((s) => [s, [placed[s][0] + by[0] * step, placed[s][1] + by[1] * step]])),
      `keys:${ids.join()}`,
    );
  }
  return (
    <div className={styles.root} data-fill={!!onLayout} onKeyDownCapture={keyDown}>
      <div className={styles.toolbar} aria-label={t("playbooks.canvas.controls")}>
        {tools}
        {!list && (<>
        <button
          type="button"
          className={buttons.ghost}
          onClick={() => {
            if (onLayout) onLayout({});
            else setOwn({});
            requestAnimationFrame(() => fit());
          }}
        >
          {t("playbooks.canvas.autoLayout")}
        </button>
        <button
          type="button"
          className={buttons.ghost}
          aria-label={t("playbooks.canvas.zoomOut")}
          onClick={() => void rf.zoomOut()}
        >
          −
        </button>
        <button
          type="button"
          className={buttons.ghost}
          aria-label={t("playbooks.canvas.zoomIn")}
          onClick={() => void rf.zoomIn()}
        >
          +
        </button>
        <button
          type="button"
          className={buttons.ghost}
          onClick={() =>
            void rf.fitView({ padding: 0.2, minZoom: mobile ? 0.75 : 0.25, maxZoom: 1 })
          }
        >
          {t("playbooks.canvas.fit")}
        </button>
        {mobile && steps.length > 1 && (
          <>
            <button
              type="button"
              className={buttons.ghost}
              aria-label={t("playbooks.canvas.previous")}
              disabled={navigationIndex === 0}
              onClick={() => showNode(navigationIndex - 1)}
            >
              ‹
            </button>
            <button
              type="button"
              className={buttons.ghost}
              aria-label={t("playbooks.canvas.next")}
              disabled={navigationIndex === steps.length - 1}
              onClick={() => showNode(navigationIndex + 1)}
            >
              ›
            </button>
          </>
        )}
        </>)}
      </div>
      {list}
      <div
        ref={root}
        hidden={!!list}
        className={styles.canvas}
        aria-label={t("playbooks.canvas.label")}
        data-testid="playbook-flowchart"
      >
        {steps.length || starts.length || onDropPart ? (
          <ReactFlow<AnyNode>
            colorMode={theme}
            nodes={nodes}
            edges={[...startEdges, ...edges]}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodeClick={(e, n) => {
              setMessage("");
              const start = startRef(n.id);
              if (start !== undefined) {
                setEdgeId("");
                onStart?.(start);
                return;
              }
              setNavigationStep(n.id);
              setEdgeId("");
              if (!e.shiftKey && !e.ctrlKey && !e.metaKey) onSelection?.([n.id], "pointer");
            }}
            onEdgeClick={(_, e) => {
              if (e.id.startsWith("starts:")) onStart?.(startRef(e.source)!);
              else if (e.type === "rework") onSelection?.([e.source], "pointer");
              else setEdgeId(e.id);
            }}
            onPaneClick={() => {
              setMessage("");
              setEdgeId("");
              onBackground?.();
            }}
            onNodesChange={(changes) => {
              const selects = changes.filter((c) => c.type === "select");
              if (selects.length && onSelection && !arrowChosen.current) {
                const next = new Set(selection);
                for (const c of selects) {
                  if (c.selected) next.add(c.id);
                  else next.delete(c.id);
                }
                if (next.size !== selection.length || selection.some((id) => !next.has(id)))
                  onSelection([...next], "pointer");
              }
              // Controlled nodes must retain their measured size across parent renders.
              // Otherwise React Flow briefly hides them, dropping restored keyboard focus.
              const dimensions = changes.filter(
                (c) => c.type === "dimensions" && c.dimensions,
              );
              if (dimensions.length)
                setSizes((old) => {
                  let next = old;
                  for (const c of dimensions) {
                    if (
                      c.type !== "dimensions" ||
                      !c.dimensions?.width ||
                      !c.dimensions.height
                    )
                      continue;
                    if (
                      old[c.id]?.width === c.dimensions.width &&
                      old[c.id]?.height === c.dimensions.height
                    )
                      continue;
                    if (next === old) next = { ...old };
                    next[c.id] = c.dimensions;
                  }
                  return next;
                });
              const moves: Positions = {};
              let settled = false;
              for (const c of changes)
                if (c.type === "position" && c.position) {
                  moves[c.id] = [c.position.x, c.position.y];
                  settled ||= !c.dragging;
                }
              if (settled) settle({ ...moving, ...moves });
              else if (Object.keys(moves).length) setMoving((old) => ({ ...old, ...moves }));
            }}
            onEdgesChange={(changes) => {
              for (const c of changes)
                if (c.type === "select" && c.selected) {
                  setEdgeId(c.id);
                  arrowChosen.current = true;
                  queueMicrotask(() => (arrowChosen.current = false));
                }
            }}
            onConnect={({ source, target, sourceHandle, targetHandle }) => {
              if (!onChange || !(targetHandle === "after" || targetHandle?.startsWith("take:"))) return;
              const name = given(sourceHandle);
              // An order arrow let go on a value's port still means the step.
              if (name) giveTo(source, name, target);
              else if (sourceHandle === "next") connect(source, target);
            }}
            onConnectStart={(_, { nodeId, handleId }) => {
              const name = given(handleId);
              setMessage("");
              setPulling(nodeId && name ? { from: nodeId, name } : null);
            }}
            onConnectEnd={(event, state) => {
              setPulling(null);
              const name = given(state.fromHandle?.id);
              const from = name || state.fromHandle?.id === "next" ? state.fromNode?.id : undefined;
              if (!onChange || !from || state.toHandle) return;
              const p = "changedTouches" in event ? event.changedTouches[0] : event;
              const over = document
                .elementFromPoint(p.clientX, p.clientY)
                ?.closest<HTMLElement>(".react-flow__node");
              if (over) {
                // Let go on a step, beside its handle: that is the step that was meant.
                if (over.dataset.id === from || startRef(over.dataset.id) !== undefined) return;
                if (name) giveTo(from, name, over.dataset.id!);
                else connect(from, over.dataset.id!);
                return;
              }
              if (name || !onPull) return;
              const at = rf.screenToFlowPosition({ x: p.clientX, y: p.clientY });
              onPull(from, [bound(at.x), bound(at.y - NODE_H / 2)], p.clientX, p.clientY);
            }}
            onDragOver={(e) => {
              if (!onDropPart || !isPartDrag(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDrop={(e) => {
              if (!onDropPart || !isPartDrag(e)) return;
              e.preventDefault();
              const at = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              onDropPart(e.dataTransfer.getData(PART_MIME), [bound(at.x - NODE_W / 2), bound(at.y - NODE_H / 2)]);
            }}
            fitView
            fitViewOptions={{
              padding: 0.2,
              minZoom: mobile ? 0.75 : 0.25,
              maxZoom: 1,
              nodes: mobile && steps.length ? [{ id: steps[0].id }] : undefined,
            }}
            minZoom={mobile ? 0.75 : 0.25}
            maxZoom={1.5}
            deleteKeyCode={null}
            multiSelectionKeyCode={onChange ? ["Shift", "Meta", "Control"] : null}
            selectionKeyCode={onChange ? "Shift" : null}
            nodesConnectable={!!onChange}
            nodesDraggable
            selectNodesOnDrag={false}
            ariaLabelConfig={{
              "node.a11yDescription.default": onSelection
                ? t("playbooks.canvas.nodeHelpEditable")
                : t("playbooks.canvas.nodeHelpReadOnly"),
            }}
            edgesReconnectable={false}
            panOnScroll={false}
            zoomOnScroll={false}
            proOptions={{ hideAttribution: true }}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={22}
              size={1}
              color="var(--border)"
            />
          </ReactFlow>
        ) : (
          <p>{t("playbooks.canvas.empty")}</p>
        )}
      </div>
      {onChange && selectedEdge && (
        <div className={styles.toolbar}>
          <span>{selectedEdge.ariaLabel}</span>
          <button
            type="button"
            className={buttons.ghost}
            onClick={() => removeEdge(selectedEdge)}
          >
            {selectedEdge.data?.from ? t("builder.values.removeArrow") : t("playbooks.canvas.removeDependency")}
          </button>
        </div>
      )}
      {layout.cyclic && (
        <p role="alert">{t("playbooks.canvas.cyclic")}</p>
      )}
      {layout.missing && (
        <p role="alert">{t("playbooks.canvas.missing")}</p>
      )}
      {pulling && (
        <p role="status" className={styles.hint} data-testid="pull-hint">
          {t("builder.values.pulling", {
            name: valueWord(t, pulling.name),
            title: steps.find((s) => s.id === pulling.from)?.title ?? pulling.from,
          })}
        </p>
      )}
      {message && <p role="status">{said(t, message)}</p>}
      {!list && !(onChange && mobile) && (
        <p className={styles.hint}>
          {onChange ? (
            t("builder.keys")
          ) : (
            <>
              {t("playbooks.canvas.hintReadOnly")} {t("playbooks.canvas.hintDrag")}
            </>
          )}
        </p>
      )}
    </div>
  );
}
