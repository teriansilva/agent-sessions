/** The Memory graph (#1441): notes by type, `[[links]]` between them (dashed), and the sessions
 *  that wrote them, or their HQ conversation source (solid). Lazy-loaded so ReactFlow stays
 *  out of the main bundle. Clicking a note selects it; clicking a resolved session opens it. */
import { useEffect, useMemo } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "../hud/reactFlow.css";
import { useNavigate } from "react-router-dom";
import { useBrand } from "../../app/brand";
import { engineColor, engineName, useEngineRoster } from "../../app/engineRoster";
import { relTime, sessionPathFromKey } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import { ASK_CID_RE, hqConversationPath } from "../../lib/routes";
import type { MemoryNote } from "../../types/memory";
import { memoryGraph, TYPE_TAG, viaWord, type GraphSession } from "./memoryGraph";
import styles from "./memoryGraph.module.css";
import { useTheme } from "../../theme/themeStore";

type NoteData = { note: MemoryNote; selected: boolean };
type SessionData = { session: GraphSession };
type NoteNode = Node<NoteData, "note">;
type SessionNode = Node<SessionData, "session">;

function NoteCard({ data }: NodeProps<NoteNode>) {
  const t = useT();
  const { note, selected } = data;
  return (
    <div className={styles.note} data-selected={selected} data-testid={`memory-node-${note.slug}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className={styles.tag} data-type={note.type}>{TYPE_TAG[note.type]}</span>
      <strong className={styles.title}>{note.name}</strong>
      <span className={styles.meta}>
        {note.source ? t("memory.graph.hqSource", { source: viaWord(note.source.kind) }) : note.session.kind === "share" ? t("memory.fromFile") : <>
          {note.session.engine ? engineName(note.session.engine) : t("memory.unknown")}
          {note.session.kind === "import" ? t("memory.graph.imported") : note.session.resolved ? "" : t("memory.graph.unresolved")}
        </>} · {relTime(note.updated)}
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

function SessionCard({ data }: NodeProps<SessionNode>) {
  const t = useT();
  const { session, source, notes } = data.session;
  return (
    <div className={styles.session} data-testid="memory-session-node" style={{ color: source ? "var(--accent-text)" : engineColor(session.engine) }}>
      <span className={styles.engine}>
        {source ? t("memory.hqConversation") : session.kind === "share" ? t("memory.fromFile") : <>{engineName(session.engine) || t("memory.unknown")} · {session.key ? session.key.split(":")[1]?.slice(0, 8) : session.kind === "import" ? t("memory.graph.ownMemory") : t("memory.sessionUnresolved")}</>}
      </span>
      <span className={styles.kind}>
        {t("memory.graph.kindNotes", {
          kind: (source ? t("memory.graph.source") : session.kind || t("memory.agent")).toUpperCase(),
          count: notes,
          n: String(notes),
        })}
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { note: NoteCard, session: SessionCard };

type Props = { notes: MemoryNote[]; selected: string | null; onSelect: (slug: string) => void };

export default function MemoryGraph(props: Props) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}

function Canvas({ notes, selected, onSelect }: Props) {
  const t = useT();
  useEngineRoster(); // re-render once the roster (engine names and accents) arrives
  const navigate = useNavigate();
  const { theme } = useTheme(); // React Flow's colorMode follows the theme in force (#1531)
  const brand = useBrand();
  const graph = useMemo(() => memoryGraph(notes), [notes]);
  const built = useMemo<(NoteNode | SessionNode)[]>(
    () =>
      graph.nodes.map(n =>
        n.kind === "note"
          ? { id: n.id, type: "note", position: { x: n.x, y: n.y }, data: { note: n.note!, selected: false }, ariaLabel: t("memory.noteLabel", { name: n.note!.name }) }
          : { id: n.id, type: "session", position: { x: n.x, y: n.y }, data: { session: n.session! }, ariaLabel: n.session!.source ? t("memory.graph.hqSourceLabel") : t("memory.graph.sessionLabel", { engine: n.session!.session.engine }) },
      ),
    [graph, t],
  );
  const [nodes, setNodes, onNodesChange] = useNodesState<NoteNode | SessionNode>(built);
  useEffect(() => setNodes(built), [built, setNodes]);
  // Selection changes only the data flag, so measured sizes survive and nothing re-lays out.
  useEffect(() => {
    setNodes(ns =>
      ns.map(n => (n.type === "note" ? { ...n, data: { ...n.data, selected: (n.data as NoteData).note.slug === selected } } : n)),
    );
  }, [selected, setNodes]);
  const edges: Edge[] = useMemo(
    () =>
      graph.edges.map(e => {
        const from = graph.nodes.find(n => n.id === e.source);
        const stroke = e.kind === "wrote" ? from?.session?.source ? "var(--accent-text)" : engineColor(from?.session?.session.engine ?? "") : "var(--text-3)";
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          type: "smoothstep",
          ariaLabel: e.kind === "wrote" ? from?.session?.source ? t("memory.graph.source") : t("memory.graph.wrote") : t("memory.graph.linksTo"),
          style: { stroke, strokeWidth: 1.4, strokeDasharray: e.kind === "links" ? "5 4" : undefined, opacity: 0.85 },
          markerEnd: e.kind === "links" ? { type: MarkerType.ArrowClosed, color: "var(--text-3)" } : undefined,
        };
      }),
    [graph, t],
  );
  return (
    <div className={styles.canvas} data-testid="memory-graph" aria-label={t("memory.graph.label")}>
      <ReactFlow<NoteNode | SessionNode>
        colorMode={theme}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        nodesDraggable={false}
        nodesConnectable={false}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        minZoom={0.25}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, n) => {
          if (n.type === "note") onSelect((n.data as NoteData).note.slug);
          else {
            const source = (n.data as SessionData).session.source;
            if (source) {
              const cid = source.source.split("/")[0];
              if (ASK_CID_RE.test(cid)) navigate(hqConversationPath(cid));
              return;
            }
            const to = sessionPathFromKey((n.data as SessionData).session.session.key);
            if (to) navigate(to);
          }
        }}
      >
        <Background variant={BackgroundVariant.Lines} gap={48} color="var(--line)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      <div className={styles.legend}>
        <span><i className={styles.solid} /> {notes.some(n => n.source) ? t("memory.graph.source") : t("memory.graph.wrote")}</span>
        <span><i className={styles.dashed} /> {t("memory.graph.linksTo")}</span>
        <span className={styles.dim}>{t("memory.graph.readsNotDrawn", { product: brand.name })}</span>
      </div>
    </div>
  );
}
