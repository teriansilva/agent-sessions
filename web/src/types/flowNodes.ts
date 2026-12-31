/** `GET /api/flows/nodes` (#3010): everything that can become a node in a flow. */
export interface FlowNode {
  type: string;
  source: string;
  group: string;
  label: string;
  /** A closed word of its owner's; the SPA names it. */
  op: string | null;
  detail: string;
  now: string[];
  later: string[];
  ready: boolean;
  reason: string | null;
  /** Where the reason is put right. */
  fix?: { page: string; id: string } | null;
  /** The part of an automation it stands for. */
  saves_as?: { action?: string; inputs?: Record<string, string> } | null;
  /** What a playbook would hold for it (#3013); null when it can't be a playbook's step yet. */
  step: {
    actor: { kind: string };
    role: { skills: string[]; min_grade?: string } | null;
    /** Why it can't be a step, apart from `reason` (whether an automation could use it). */
    reason: string | null;
  } | null;
}
export interface FlowNodes {
  project_id: string | null;
  sources: { id: string; ok: boolean; reason: string | null; total: number }[];
  nodes: FlowNode[];
}
/** Where a workflow's steps lie on the canvas, by step id. */
export type Positions = Record<string, [number, number]>;
