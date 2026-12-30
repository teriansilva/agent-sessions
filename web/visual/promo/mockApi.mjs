// ONE `/api/**` handler, dispatched by pathname (a catch-all registered beside specific routes
// shadows them — the last registered wins). Unknown paths answer `{}` and are reported.
import * as F from "./fixtures.mjs";
import * as X from "./extras.mjs";
import * as MS from "./missionStates.mjs";

const json = (body, status = 200) => ({ status, body });

export async function routeApi(page, state) {
  const { unhandled } = state;
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const q = url.searchParams;
    const method = req.method();
    let res;
    try {
      res = await answer(path, q, method, req, state);
    } catch (e) {
      console.log(`  [mock error] ${method} ${path}: ${e}`);
    }
    if (!res) {
      unhandled.add(`${method}:${path}`);
      res = json({});
    }
    if (res.raw) return route.fulfill(res.raw);
    return route.fulfill({ status: res.status, json: res.body });
  });
}

async function answer(path, q, method, req, state) {
  // ---- order matters: specific before prefix ------------------------------------------------
  // `galleryCompare` (a sweep state, #1574): a local skill behind the gallery's newer version.
  if (state.galleryCompare) {
    if (path === "/api/gallery" || path === "/api/gallery/refresh") return json(X.galleryListing());
    if (path.startsWith("/api/gallery/content/")) return json(X.galleryContent());
    if (path === "/api/gallery/compare" && method === "POST") return json(X.galleryComparison());
    if (path === "/api/library/skills") return json({ skills: [X.localSkill()] });
    if (path === "/api/library/skills/my-skill") return json(X.localSkill());
  }
  // `galleryShowcase` (a sweep state, #1574): the browse page with three skills.
  if (state.galleryShowcase && (path === "/api/gallery" || path === "/api/gallery/refresh"))
    return json(X.galleryShowcase());
  // `automationsShowcase` (a sweep state, #1574): one automation, and its run history.
  if (state.automationsShowcase) {
    const rm = /^\/api\/automations\/runs\/([^/]+)$/.exec(path);
    if (rm && method === "GET") {
      const run = X.automationRuns("a-nightly-audit").runs.find((r) => r.id === decodeURIComponent(rm[1]));
      return run ? json(run) : json({ detail: "not found" }, 404);
    }
    const am = /^\/api\/automations\/([^/]+)(\/runs|\/flow)?$/.exec(path);
    if (am && am[1] !== "origins" && method === "GET") {
      const id = decodeURIComponent(am[1]);
      if (am[2] === "/flow") return json(X.automationFlow(id));
      if (am[2]) return json(X.automationRuns(id));
      const a = X.automationsShowcase().find((x) => x.id === id);
      return a ? json(a) : json({ detail: "not found" }, 404);
    }
  }
  if (/^\/api\/sessions\/[^/]+\/draft$/.test(path))
    return json({ id: decodeURIComponent(path.split("/")[3]), text: "", attachments: [], updated_at: null });

  // Surfaces newer than the promo set (#2280 recapture). Valid, empty answers in each type's
  // shape (web/src/lib/federation.ts, types/api.ts HqTaskList, types/voice.ts, types/mission*.ts):
  // no peers share anything, no artifacts are published, HQ runs no task, calls are set up locally, and the mission's plan has no
  // approval card, team or steps of its own beyond what the shared fixtures show.
  if (method === "GET") {
    if (path === "/api/federation/remote") return json({ remote: [] });
    if (path === "/api/artifacts") return json({ items: [], total: 0, next_cursor: null });
    if (path === "/api/federation/suggestions") return json({ suggestions: [] });
    if (path === "/api/federation/grants")
      return json({ grants: [], generation: 0, levels: [], default_expires_in: {}, max_expires_in: 0 });
    if (path === "/api/hq/tasks")
      return json({ tasks: [], recent: [], counts: { running: 0, queued: 0, question: 0 }, queue_max: 3 });
    if (path === "/api/voice/capabilities")
      return json({
        // Calls set up on this machine (a headline feature of the promo shots): the speech server
        // and the AI endpoint are local, so the card offers Call rather than Set up calls.
        configured: true,
        runtime: true,
        available: true,
        reason: "",
        destinations: {
          stt: "loopback",
          tts: "loopback",
          ai: "loopback",
          stt_host: "127.0.0.1",
          tts_host: "127.0.0.1",
          ai_host: "127.0.0.1",
        },
        captions: false,
        mic: "open",
        active_call: null,
      });
    const mp = /^\/api\/missions\/([^/]+)\/(plan\/approval|plan\/team|steps)$/.exec(path);
    if (mp) {
      const id = decodeURIComponent(mp[1]);
      if (mp[2] === "plan/approval")
        return json({
          mission_id: id,
          revision: null,
          card: null,
          approval: null,
          consent: null,
          consent_offer: null,
          consent_days: { default: 7, max: 30 },
        });
      if (mp[2] === "plan/team") return json({ revision: null, team: null });
      return json({ mission_id: id, revision: null, concurrency: null, steps: [] });
    }
  }

  // PR4b library A (#1574): a project's memory, its import preview and its pass.
  if (state.memory && path.startsWith("/api/memory")) {
    const body = X.memoryAnswer(path, method, state);
    if (body) return json(body);
  }

  switch (path) {
    case "/api/templates/suggestions":
      if (method === "GET" && state.suggestions) return json(X.SUGGESTIONS);
      if (method === "GET") return json({ result: null, configured: true });
      break;
    case "/api/prefs":
      // The map persists its layout (expanded groups, window slots); accept and echo it.
      if (method === "POST") return json(req.postDataJSON() ?? {});
      return null;
    case "/api/config":
      return json({
        ...F.CONFIG,
        theme: state.theme ?? "dark",
        // `clusters` (a sweep state, #1997): session clusters on; "unconfigured" = no AI endpoint.
        ...(state.clusters
          ? { clusters: { ...F.CLUSTERS_ON, configured: state.clusters !== "unconfigured" } }
          : {}),
        ...(state.config ?? {}),
      });
    case "/api/hq/contacts":
      return json(F.HQ_ROSTER);
    case "/api/share/imports":
      return json({ imports: {} });
    case "/api/federation/library/shared":
      return json({ shared: [], mirrored: [], owner: true });
    case "/api/version":
      return json({ version: "0.20.1" });
    case "/api/telemetry":
      // The NIGHTJAR footer's live readouts (#1531): invented, steady values.
      return json({
        cpu_pct: 23,
        mem: { used: 19.6 * 2 ** 30, total: 32 * 2 ** 30, pct: 61.3 },
        hq: { ctx_tokens: 18200, ctx_estimated: false, today_tokens: 412000, today_estimated: false, at: F.NOW - 120 },
        as_of: F.NOW,
      });
    case "/api/engines":
      return json({ engines: F.ROSTER.engines, problems: [] });
    case "/api/projects":
      return json(F.projectsList());
    case "/api/folders": {
      const folders = F.PROJECTS.map((p) => ({ cwd: p.folders[0], label: p.name }));
      // `scratchFolder` (a sweep state): one folder no project owns, which Settings offers to rename.
      if (state.scratchFolder) folders.push({ cwd: `${F.HOME}/scratch`, label: "scratch" });
      return json({ folders });
    }
    case "/api/pulse/notifications":
      return json({ notifications: [], unread: 0, uncertain: 0, settled: [] });
    case "/api/pulse/needs-you":
      return json(F.needsYou());
    case "/api/pulse/recap":
      return json(F.RECAP);
    case "/api/pulse":
      // `missionDecisions` (a sweep state): the decisions waiting on the mission ride their sessions' cards.
      return json({ cards: state.missionDecisions ? MS.decisionCards() : [], generated_at: F.NOW - 60, window_days: 1 });
    case "/api/pulse/orchestrator":
      // A healthy, quiet orchestrator: suggest tier, nothing pending, the last pass succeeded.
      return json({
        config: {
          enabled: true,
          autonomy: "suggest",
          allowed_verbs: [],
          auto_verbs_ceiling: [],
          confidence_min: 0.8,
          interval_minutes: 5,
          max_actions_per_pass: 3,
          proposal_ttl_minutes: 60,
          stale_hours: 24,
          nudge_template: "",
          notify: "escalations",
          configured: true,
          default_nudge_template: "",
          auto_ai_directions: false,
          ai_direction_confidence_min: 0.95,
          ai_direction_confidence_floor: 0.9,
          ai_direction_confidence_max: 1,
        },
        pending: [],
        feed: [],
        expired_now: 0,
        delivering_verbs: [],
        last: { orchestrator: { finished_at: F.NOW - 120, ok: true, consecutive_failures: 0 } },
      });
    case "/api/dashboard/sessions":
      return json(F.DASH);
    case "/api/agents/usage":
      return json(F.USAGE);
    case "/api/missions":
      if (method === "GET") {
        // `archivedMission` (a sweep state): the archived scope holds one mission to bring back.
        if (state.archivedMission && q.get("archived") === "1") return json(X.archivedMissionsList());
        return json(F.missionsList(q));
      }
      break;
    case "/api/ask/unread":
      return json({ unread: false, conversations: 0 });
    case "/api/automations/origins":
      return json({ origins: {} });
    // The Library and Automations pages read their limits from these (#1531 sweep): a `{}` answer
    // crashed them into the error fallback. Valid, empty catalogs — the pages' own empty states.
    case "/api/automations":
      if (method === "GET")
        return json({
          // `disabledAutomation` (a sweep state): one automation that is off, so Enable… asks consent.
          automations: state.automationsShowcase
            ? X.automationsShowcase()
            : state.disabledAutomation
              ? [X.disabledAutomation()]
              : [],
          engines: state.automationsShowcase ? X.AUTOMATION_ENGINES : [],
          loop: { enabled: true, owner: true },
          limits: state.automationsShowcase ? X.AUTOMATION_LIMITS : {
            interval_min_minutes: 15,
            max_runs_per_day_max: 48,
            max_concurrent_max: 4,
            pause_after_failures_max: 10,
            triggers: ["schedule"],
            actions: ["prompt"],
            autonomy: ["ask", "auto"],
            timezone: "Europe/Bucharest",
          },
        });
      break;
    case "/api/library/skills":
      return json({ skills: [] });
    // The template library (#1531 sweep): the picker, the session chooser and their delete confirm.
    case "/api/templates":
      if (method === "GET") return json(X.TEMPLATES);
      break;
    case "/api/template-variables":
      if (method === "GET") return json({ variables: [], limits: { secret_min: 8 } });
      break;
    case "/api/fs/dirs":
      return json(X.fsDirs(q));
    case "/api/shares":
      if (method === "GET") return json({ available: true, reason: null, shares: [] });
      break;
    case "/api/memory":
      // `projectsAdmin` (a sweep state, #2143): HQ → Projects shows each project's memory state.
      if (method === "GET" && state.projectsAdmin)
        return json({
          projects: F.PROJECTS.map((p, i) => ({ id: p.id, name: p.name, color: p.color, enabled: i < 2, notes: [42, 17, 0][i] ?? 0, pending: i ? 0 : 3, quarantined: 0, last_write: F.NOW - 600 })),
        });
      if (method === "GET") return json({ projects: [] });
      break;
    case "/api/variables":
      if (method === "GET" && state.variables) return json(X.VARIABLES_LIB);
      if (method === "GET")
        return json({
          variables: [],
          collections: [],
          migration_required: false,
          limits: { variables_max: 200, value_max: 4096, name_max: 64, secret_min: 8, collections_max: 20 },
        });
      break;
    case "/api/ask/conversations":
      state.ask ??= [];
      if (method === "GET")
        return json({ conversations: state.ask.map(X.askSummary), configured: true });
      if (method === "POST") {
        const c = { id: "ask_" + "c0ffee".padEnd(32, "0"), created_at: F.NOW - 30, updated_at: F.NOW - 30, turns: [] };
        state.ask.push(c);
        return json(X.askBody(c), 201);
      }
      break;
    case "/api/clusters":
      if (method !== "GET") break;
      // The list's counts are the facets' (one fleet, counted once).
      return json({
        ...F.CLUSTER_LIST,
        clusters: F.CLUSTER_LIST.clusters.map((c) => ({
          ...c,
          count: F.clusterFacets().clusters.find((x) => x.id === c.id)?.count ?? 0,
        })),
      });
    case "/api/sessions": {
      if (method !== "GET") break;
      // `clusters` (a sweep state, #1997): rows with cluster chips, the cluster facets, and the
      // `cluster` filter the tree sets.
      if (state.clusters === true) {
        const cluster = q.get("cluster");
        const all = F.clusterSessions();
        const picked = cluster ? all.filter((r) => r.cluster?.id === cluster) : all;
        return json({ ...F.sessionsPage(picked), facets: F.clusterFacets() });
      }
      if (state.clusters === "unconfigured")
        return json({ ...F.sessionsPage(), facets: { ...F.SESSIONS_FACETS, clusters: [] } });
      let rows = F.SESSIONS;
      const running = q.get("running");
      if (running === "live") rows = rows.filter((r) => r.running);
      if (running === "working") rows = rows.filter((r) => r.working);
      const project = q.get("project");
      if (project) rows = rows.filter((r) => r.project.id === project);
      const engine = q.get("engine");
      if (engine) rows = rows.filter((r) => r.engine === engine);
      if (q.get("archived") === "1") rows = [];
      // `nestedFolders` (a sweep state, #1531 Phase 9): two sessions in sub-folders of a project
      // folder, one of them working — the map's Folders layout draws hierarchy edges, one live.
      if (state.nestedFolders && !project && !engine && !running) rows = [...rows, ...F.nestedSessions()];
      // `partialMap` (a sweep state): the walk never says "done", so the map stops at its page cap
      // and shows the partial-results banner. Later pages carry no rows (no duplicate ids).
      if (state.partialMap) {
        const offset = Number(q.get("offset") ?? 0);
        return json({ ...F.sessionsPage(offset ? [] : rows), next_offset: offset + 1 });
      }
      return json(F.sessionsPage(rows));
    }
  }

  const stream = /^\/api\/ask\/conversations\/(ask_[0-9a-f]{32})\/message\/stream$/.exec(path);
  if (stream) return X.askStream(stream[1], req, state);

  const askConv = /^\/api\/ask\/conversations\/(ask_[0-9a-f]{32})$/.exec(path);
  if (askConv) {
    const c = (state.ask ?? []).find((x) => x.id === askConv[1]);
    return c ? json(X.askBody(c)) : json({ detail: "no such conversation" }, 404);
  }

  const one = /^\/api\/sessions\/([^/]+)$/.exec(path);
  if (one && method === "GET") {
    const id = decodeURIComponent(one[1]);
    const row = F.SESSIONS.find((s) => s.id === id) ?? X.extraSession(id);
    return row ? json(row) : json({ detail: "not found" }, 404);
  }

  return X.answerExtra?.(path, q, method, req, state);
}
