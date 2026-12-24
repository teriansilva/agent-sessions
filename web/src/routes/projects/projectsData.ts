/** The reads behind HQ → Projects (#2143). Each source is read on its own and fails on its own:
 *  a list that cannot be read says so in place (with Retry) while everything else keeps working,
 *  and a failed read is never shown as an empty one ("Empty is never an error"). */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { keep, type Said } from "../../lib/i18n/said";
import { readProjectMemory } from "../../lib/projectMemoryStore";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import type { MemoryProject } from "../../types/memory";

/** One read's state: `null` data while the first read is out, `error` set when the LAST read
 *  failed (the previous data, if any, is kept — the page says it may be stale). */
export interface Read<T> {
  data: T | null;
  error: Said | null;
  retry: () => void;
}

/** The server's own words for a failed read, or a fallback — ONE clause with no closing full stop
 *  (every caller ends the sentence), and the HTTP status said once: appended only when the message
 *  does not already carry it.
 *
 *  A kept fallback (`keep(id)`, #2614) gives a kept answer, read in the language active when it is
 *  shown: its catalog text is the clause already (no full stop), and the status is a message around
 *  it (`projects.read.withStatus`). A plain-string fallback gives the plain string, as before. */
export function readError(e: unknown, fallback: string): string;
export function readError(e: unknown, fallback: Said): Said;
export function readError(e: unknown, fallback: Said): Said {
  const clause = (s: string) => s.trim().replace(/[.\s]+$/, "");
  const server = e instanceof ApiError && e.message && e.message !== String(e.status) ? e.message : null;
  if (typeof fallback === "string") {
    if (e instanceof ApiError) {
      const text = clause(server ?? fallback);
      return e.status && !text.includes(String(e.status)) ? `${text} (HTTP ${e.status})` : text;
    }
    return clause(fallback);
  }
  if (e instanceof ApiError) {
    const text: Said = server !== null ? clause(server) : fallback;
    const carries = typeof text === "string" && text.includes(String(e.status));
    return e.status && !carries ? keep("projects.read.withStatus", { text, status: String(e.status) }) : text;
  }
  return fallback;
}

// A read's fallback is a dependency of its reload: each is ONE kept value, made once (`keep` only
// names the message; it is translated where it is shown).
const PROJECT_LIST_FAILED = keep("projects.read.projectList");
const MEMORY_FAILED = keep("projects.read.memory");
const PLAYBOOKS_FAILED = keep("projects.read.playbooks");
const DISCOVERY_FAILED = keep("projects.read.discovery");

/** A read that starts on mount and on `retry()`. A newer read always wins over an older one. The
 *  fallback must keep its identity across renders (a module constant): it is a dependency of the
 *  reload. */
export function useRead<T>(load: () => Promise<T>, fallback: Said): Read<T> & { reload: () => Promise<T | null> } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const seq = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  // Every state change happens when the read SETTLES (never synchronously in the effect).
  const reload = useCallback(() => {
    const mine = ++seq.current;
    return load().then(
      (next) => {
        if (live.current && mine === seq.current) {
          setData(next);
          setError(null);
        }
        return next;
      },
      (e) => {
        if (live.current && mine === seq.current) setError(readError(e, fallback));
        return null;
      },
    );
  }, [load, fallback]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const retry = useCallback(() => void reload(), [reload]);
  return { data, error, retry, reload };
}

export interface ProjectRoster extends Read<ProjectPickerEntity[]> {
  /** Only a successful counted read establishes counts, absence and an empty list. */
  counts: ReadonlyMap<string, number> | null;
  reload: () => Promise<void>;
}

/** Both initial reads include archived owners. The fast read can show project details while
 *  discovery runs. The counted response replaces the whole list, never joins across revisions.
 *  Retrying or reloading after a write retires both initial reads and keeps the form mounted. */
export function useProjectEntities(): ProjectRoster {
  const [data, setData] = useState<ProjectPickerEntity[] | null>(null);
  const [counts, setCounts] = useState<ProjectRoster["counts"]>(null);
  const [error, setError] = useState<Said | null>(null);
  const latest = useRef<symbol | null>(null);
  const read = useCallback((initial: boolean) => {
    const request = Symbol();
    latest.current = request;
    if (initial) {
      void api.projectPickerEntities({ includeArchived: true }).then(
        ({ projects }) => {
          if (request === latest.current) setData(projects);
        },
        () => {}, // The counted request can still provide the entire list.
      );
    }
    return api.projectEntities({ includeArchived: true }).then(
      ({ projects }) => {
        if (request !== latest.current) return;
        latest.current = null;
        setData(projects);
        const totals = new Map<string, number>();
        for (const p of projects) {
          if (!Number.isSafeInteger(p.session_count) || p.session_count < 0) {
            setError(keep("projects.read.incompleteCounts"));
            return;
          }
          totals.set(p.id, p.session_count);
        }
        setCounts(totals);
        setError(null);
      },
      (e) => {
        if (request !== latest.current) return;
        // A generic transport error includes the entire request URL. Show the status
        // without exposing the API path in the counts notice or the initial error.
        setError(
          e instanceof ApiError && e.message.startsWith("GET /api/projects")
            ? keep("projects.read.serverStatus", { status: String(e.status) })
            : readError(e, PROJECT_LIST_FAILED),
        );
      },
    );
  }, []);
  useEffect(() => {
    void read(true);
    return () => {
      latest.current = null;
    };
  }, [read]);
  const reload = useCallback(() => {
    setCounts(null);
    setError(null);
    return read(false);
  }, [read]);
  return { data, counts, error, retry: reload, reload };
}

/** Each project's memory row (flag + note counts), read through the shared memory store so the
 *  switch on any surface agrees with it. */
export function useMemoryRows() {
  return useRead<MemoryProject[]>(
    useCallback(() => readProjectMemory(), []),
    MEMORY_FAILED,
  );
}

/** A project's playbook, as the fleet read reports it: which playbook, its state, and whether a
 *  newer revision waits (`update_available`). The fleet read never runs verify. */
export interface ProjectPlaybookInfo {
  playbookId: string;
  name: string;
  /** The playbook's current version label, if it declares one. */
  version: string | null;
  state: string;
  updateAvailable: boolean;
}

/** project id → its playbook, from `GET /api/playbooks` plus one `GET …/projects` per playbook.
 *  A project with no deployment has no entry. One playbook's fleet read failing fails the whole
 *  column (a partial column would read as "No playbook" for the ones it missed). */
export function usePlaybookFleet() {
  return useRead<Record<string, ProjectPlaybookInfo>>(
    useCallback(async () => {
      const list = await api.playbooks();
      const fleets = await Promise.all(
        list.playbooks.filter((p) => p.ok).map(async (p) => ({ p, fleet: await api.playbookProjects(p.id) })),
      );
      const out: Record<string, ProjectPlaybookInfo> = {};
      for (const { p, fleet } of fleets) {
        for (const row of fleet.projects) {
          out[row.project_id] = {
            playbookId: p.id,
            name: p.name || p.id,
            version: p.version ?? null,
            state: row.state,
            updateAvailable: row.update_available,
          };
        }
      }
      return out;
    }, []),
    PLAYBOOKS_FAILED,
  );
}

/** The folders discovery offers (unfiltered: curation surfaces offer every discovered dir). */
export function useDiscoveredFolders(key: string) {
  return useRead(
    // `key` re-runs the read when the discovery scope changes (#470).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useCallback(() => api.folders().then((d) => d.folders), [key]),
    DISCOVERY_FAILED,
  );
}

/** Active and archived projects, each in the server's order (as Settings → Projects listed them). */
export function splitProjects(all: ProjectPickerEntity[]) {
  return {
    active: all.filter((e) => !e.archived),
    archived: all.filter((e) => e.archived),
  };
}
