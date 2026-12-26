import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

import {
  appmodeAgentBinary,
  hermeticGitEnv,
  killGroupsAndWait,
  reapRunOwnedMasters,
  removeTree,
  withTempHome,
  STARTUP_BUDGET_MS,
} from "./harness";

/** A real app-mode stack for the Home Free E2E (#579, #806, #807, #1147).
 *
 *  Every piece here is production except the relay and the agent BINARY. The relay is a stand-in
 *  that loses nothing: it is **blind** by design — it authenticates the agent by signature, pairs
 *  a viewer with it, and pipes ciphertext. `tests/appmode/relay.py` does exactly that, including
 *  the Ed25519 registration check and the ALTCHA challenge the connect page will not proceed
 *  without. The agent is the run's own fixture (`e2e/fake-agent.sh`, set through the manifest's
 *  `AGENT_SESSIONS_CLAUDE_BIN`): no spec here asserts Claude Code behaviour, and letting the
 *  harness find the operator's real `claude` leaked a spinning agent per run (#1147).
 *
 *  So what these tests actually exercise is the whole real path: the browser's connect page, the
 *  real Noise-style handshake, the real mux with its real flow control, `tunnel.fetch`, the real
 *  agent process (running the stand-in), `AppProxyTarget`'s Origin/CSRF rewriting, the real
 *  FastAPI app, and a real git repository on disk. That is the boundary #806/#807 name as
 *  acceptance evidence, and it is not reachable from a test that mocks `/api/**` at the edge.
 */

const REPO_ROOT = resolve(process.cwd(), "..");

/** Is the Python half of the stack reachable from here?
 *
 *  `web-ci` is deliberately Node-only — its own header says it never touches the gated Python
 *  workflow. A shared runner can still have `uv` on PATH, so also require a provisioned project
 *  venv. Otherwise the first relay boot would download packages inside its readiness budget.
 *  These specs get their own workflow (`appmode-e2e.yml`) which runs `uv sync --extra dev` first;
 *  prepare the same environment locally. Inspect installed metadata without importing the app:
 *  an application import failure must still fail the real transport test, never skip it.
 */
export const PY_STACK_AVAILABLE = (() => {
  try {
    execFileSync("uv", ["--version"], { stdio: "pipe" });
    const python = join(REPO_ROOT, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
    if (!existsSync(python)) return false;
    execFileSync(python, ["-I", "-c", [
      "from importlib.metadata import distribution",
      "for name in ('agent-sessions', 'fastapi', 'uvicorn', 'cryptography', 'httpx', 'websockets'): distribution(name)",
    ].join("\n")], { cwd: REPO_ROOT, stdio: "pipe", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
})();
const ACCESS_KEY = "test-access-key-0123456789abcdef";
const CONSOLE_NAME = "e2e-box";
export const SESSION_UUID = "aaaaaaaa-0000-4000-8000-0000000000e2";

export interface Stack {
  home: string;
  /** The seeded session's cwd — a real git repository. */
  repo: string;
  relayPort: number;
  appPort: number;
  /** The app's own environment (its HOME and stores), for a seeding script that must write what the
   *  running app reads (#1740). */
  env: Record<string, string>;
  /** Everything the three children printed. A failure in CI is otherwise undiagnosable: the
   *  interesting error is usually in the agent's log, not in the browser. */
  logs: Record<string, string>;
  stop: () => Promise<void>;
}

function git(cwd: string, ...args: string[]): void {
  // `hermeticGitEnv` strips EVERY `GIT_*`, not just the two config ones: `GIT_DIR` or
  // `GIT_WORK_TREE` in the caller's shell would send this fixture's `git init` and commit at a
  // repository that is not the throwaway one.
  execFileSync("git", args, { cwd, stdio: "pipe", env: hermeticGitEnv() });
}

/** Wait for a line matching `re` on a child's stdout/stderr, or reject with what it did print. */
function waitForLine(child: ChildProcess, re: RegExp, what: string, ms = 45_000): Promise<string> {
  return new Promise((res, rej) => {
    let buf = "";
    const timer = setTimeout(() => rej(new Error(`${what} never appeared. Output:\n${buf}`)), ms);
    const onData = (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(re);
      if (m) {
        clearTimeout(timer);
        res(m[1] ?? m[0]);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      rej(new Error(`${what} exited early (${code}). Output:\n${buf}`));
    });
    // Node emits `error` — NOT `exit` — for ENOENT / EAGAIN / EMFILE. With no listener that is an
    // UNCAUGHT exception, which takes the whole runner down before `withTempHome`'s catch can
    // kill the groups already started or remove the temp home. Rejecting turns it into an
    // ordinary failure that the cleanup fence handles like any other.
    child.on("error", (e) => {
      clearTimeout(timer);
      rej(new Error(`${what} failed to start: ${String(e)}\nOutput:\n${buf}`));
    });
  });
}

/** Attach an `error` listener the instant a child exists.
 *
 *  A ChildProcess `error` with no listener is an UNCAUGHT exception — Node's rule for
 *  EventEmitter — so ENOENT/EAGAIN/EMFILE would take the whole runner down before the cleanup
 *  fence could kill the groups already started or remove the temp home. The waiters reject on it
 *  too; this is the belt, covering the window before any waiter has subscribed.
 */
export function guardSpawn(child: ChildProcess, key: string): void {
  child.on("error", (e) => {
    process.stderr.write(`[${key}] spawn error: ${String(e)}\n`);
  });
}

/** Poll `url` until it answers — and if it never does, say WHY.
 *
 *  The first version threw a bare "timed out waiting for …", which is worth almost nothing in CI:
 *  it cannot distinguish "still starting under load" from "died on an unset env var". The child's
 *  captured output is the whole diagnosis, so it goes in the error, and an exited child fails
 *  immediately rather than burning the full budget first.
 */
export async function waitForHttp(
  url: string,
  child: ChildProcess,
  logs: Record<string, string>,
  key: string,
  ms = 120_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  let exited: number | null = null;
  let spawnError: string | null = null;
  child.on("exit", (code) => {
    exited = code ?? -1;
  });
  // See `waitForLine`: an unhandled `error` is an uncaught exception, not a rejected promise, and
  // it kills the runner before the cleanup fence gets to run.
  child.on("error", (e) => {
    spawnError = String(e);
  });
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      /* not up yet */
    }
    if (spawnError !== null) {
      throw new Error(`${key} failed to start: ${spawnError}. Output:\n${logs[key]}`);
    }
    if (exited !== null) {
      throw new Error(`${key} exited (${exited}) before serving ${url}. Output:\n${logs[key]}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${url}. ${key} output:\n${logs[key]}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** A port the OS says is free, rather than one derived from the pid.
 *
 *  `41900 + pid % 300` collides: the shared runner hosts several jobs at once, and two of them
 *  picking the same number is a failure that looks exactly like "the app did not start". */
export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.on("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => res(port));
    });
  });
}

/** Boot app + relay + agent against a throwaway HOME holding one seeded session and one repo. */
export async function startStack(
  opts: {
    /** Start the app through `tests/appmode/serve_local_git.py`: the same app, where git may
     *  also clone a repository that is a path on disk (#2519). Test-only; see that file. */
    localGitRemotes?: boolean;
    /** Added to the app's (and the returned `env`'s) environment, e.g. the connect page's URL a
     *  relay-only box links through (#2508). */
    appEnv?: Record<string, string>;
    /** Start the app through `tests/appmode/serve_api.py`: the same app, able to run real API
     *  sessions on a scripted Claude, so a workflow can be set up and its automation can run
     *  (#2642). Test-only; see that file. Terminal sessions keep the stand-in they always had. */
    api?: boolean;
  } = {},
): Promise<Stack> {
  if (opts.api && opts.localGitRemotes) throw new Error("startStack: api and localGitRemotes are separate launchers");
  // Declared before the fence so `killAll` can reach them from the failure path.
  const procs: ChildProcess[] = [];
  /** Kill every group started so far and WAIT for them to be gone. Safe to call twice, and
   *  never by name — a `pgrep -f "agent-sessions serve"` would also match the operator's OWN
   *  running service. Awaiting is what makes the subsequent delete safe rather than a race.
   *
   *  Then reap the run's SESSION MASTERS: the app launches each `dtach` master with
   *  `start_new_session`, deliberately outside the app's own group (the session-continuity
   *  guarantee), so the group kill above never reaches them — and each holds a real agent. They
   *  are found by the run's OWN socket paths in their argv, never by process name (#1147). The
   *  runtime dir is unique per run, so this cannot touch another job's sessions. */
  const killAll = async () => {
    await killGroupsAndWait(procs);
    if (runtimeDir) await reapRunOwnedMasters(runtimeDir);
  };
  /** Where the API stack's workers put their private sockets (`opts.api`). Short and outside the
   *  temp home on purpose: an AF_UNIX path is at most 107 bytes. Removed with the runtime dir. */
  let socketsDir = "";
  /** Where the API stack's per-launch tool capabilities live (`opts.api`): the token files of the
   *  HQ report, artifacts and secrets tools. The app mints one only on RAM-backed storage it owns
   *  (`secrets_broker._ram_backed`, a real `statfs`). Its default, `/run/user/<uid>`, is the
   *  logged-in user's and need not exist for a CI runner's account, and on a developer's machine
   *  it is the one a real instance uses. So the harness supplies a private directory on
   *  `/dev/shm` through the app's own override, the way it supplies the runtime dir below: a
   *  real tmpfs, not a relaxed check. Removed with the runtime dir. */
  let capabilitiesDir = "";
  /** The app's runtime dir (dtach sockets + the #1006 hooks-void), declared before the fence for
   *  exactly the reason `procs` is: the failure path has to be able to remove it. */
  let runtimeDir = "";

  // EVERYTHING below runs inside the fence, seeding included. The previous shape created the
  // temp home, built a git repository in it, and only then opened a try/catch around the process
  // spawns — so a setup command that failed leaked `/tmp/bl-appmode-*` on every run. Handing the
  // directory in through a callback makes "nothing fallible happens outside the fence" a property
  // of the structure rather than a rule to remember.
  return withTempHome(
    "bl-appmode-",
    async (home) => {
  const repo = join(home, "proj");

  // A real repository — the branch switch under test moves a real ref on real disk.
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "init");
  git(repo, "branch", "other");

  // One Claude-shaped session whose cwd is that repository, so the panel has somewhere to dock.
  const projSlug = repo.replace(/\//g, "-");
  const projDir = join(home, ".claude", "projects", projSlug);
  mkdirSync(projDir, { recursive: true });
  writeFileSync(
    join(projDir, `${SESSION_UUID}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: repo, message: { content: "app-mode e2e" } })}\n`,
  );

  const logs: Record<string, string> = { relay: "", app: "", agent: "" };

  // Everything `AGENT_SESSIONS_*` is STRIPPED from the inherited environment and set explicitly
  // below. Inheriting it is what made this harness pass here and fail in CI three times running:
  // this host exports `AGENT_SESSIONS_SECRET_KEY` into every shell, so the app started locally on
  // a value CI does not have and died there with `missing required env var`. A test stack that
  // reads anything from the developer's shell is not a test stack — it is a coincidence.
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_SESSIONS_")),
  ) as Record<string, string>;
  const capture = (child: ChildProcess, key: string) => {
    const add = (d: Buffer) => {
      logs[key] += d.toString();
    };
    child.stdout?.on("data", add);
    child.stderr?.on("data", add);
  };
  // The runtime dir must NOT sit under the temp HOME, and that is a production rule rather than a
  // test detail (#1006). `hooks_void()` hands git `core.hooksPath`, so it verifies that directory's
  // WHOLE ancestry is private — and the temp home is under `/tmp`, whose 1777 mode means any local
  // account can create a name we would then trust. The app refuses that by design, with no env-var
  // escape hatch, so the harness supplies a genuinely private directory instead of asking the app
  // to relax. `~/.cache` is 0700 under a home we own, which is the same shape production uses
  // (the installer sets `AGENT_SESSIONS_RUNTIME_DIR=$HOME/pty`), so this makes the stack MORE
  // faithful, not less. Without it the panel's branch switch is refused and never reaches disk —
  // measured: `appmode-git.spec.ts` failed with the repository still on `master`.
  mkdirSync(join(homedir(), ".cache"), { recursive: true });
  runtimeDir = mkdtempSync(join(homedir(), ".cache", "bl-e2e-rt-"));
  if (opts.api) socketsDir = mkdtempSync("/tmp/blapi-");
  if (opts.api && existsSync("/dev/shm")) capabilitiesDir = mkdtempSync("/dev/shm/blapi-");

  // A stand-in agent, resolved fail-closed (an absolute path, required by the manifest's
  // `binary.env_var`). Without it the app searches Claude's manifest paths and launches the
  // operator's REAL claude — which is what leaked a spinning agent per run (#1147). The fixture
  // writes a marker so a spec can prove it was actually the thing that launched.
  const agentMarker = join(home, "fake-agent-started");
  const env = {
    ...clean,
    HOME: home,
    AGENT_SESSIONS_CLAUDE_BIN: appmodeAgentBinary(),
    AGENT_SESSIONS_APPMODE_MARKER: agentMarker,
    AGENT_SESSIONS_HOME: home,
    AGENT_SESSIONS_FS_ROOT: home,
    AGENT_SESSIONS_RUNTIME_DIR: runtimeDir,
    AGENT_SESSIONS_AUTH_MODE: "none",
    // `create_app` reads these regardless of auth mode, so they are supplied rather than
    // inherited. Throwaway values for a throwaway stack.
    AGENT_SESSIONS_USERNAME: "e2e",
    AGENT_SESSIONS_PASSWORD_HASH: "x",
    AGENT_SESSIONS_SECRET_KEY: "e2e-secret-key-".padEnd(64, "0"),
    AGENT_SESSIONS_2FA_FILE: join(home, "2fa.json"),
    AGENT_SESSIONS_METADATA: join(home, "metadata.json"),
    AGENT_SESSIONS_PROJECTS: join(home, "projects.json"),
    ...(capabilitiesDir ? { AGENT_SESSIONS_SECRETS_RUNTIME: capabilitiesDir } : {}),
    ...opts.appEnv,
  };

  return await boot();

  async function boot(): Promise<Stack> {
  // ONE budget for the whole boot, not three independent ones. Each wait below gets what is
  // LEFT of it, so three slow steps cannot add up past the hook that is waiting on us.
  const bootStarted = Date.now();
  const left = () => Math.max(1_000, STARTUP_BUDGET_MS - (Date.now() - bootStarted));
  // 1. The relay (blind), on an ephemeral port it reports back.
  const relay = spawn("uv", ["run", "python", "tests/appmode/relay.py", "--port", "0"], {
    cwd: REPO_ROOT,
    env,
    // Its own process GROUP. `uv run` execs a child python, so killing the `uv` pid leaves the
    // real process behind — leaking a relay, an app and an agent per run until the host runs out
    // of threads. (It did: `Resource temporarily unavailable` from the bundler, at load 36.)
    detached: true,
  });
  procs.push(relay);
  guardSpawn(relay, "relay");
  capture(relay, "relay");
  const relayPort = Number(await waitForLine(relay, /RELAY_PORT=(\d+)/, "test relay", left()));

  // 2. The real app.
  const appPort = await freePort();
  const app = spawn(
    "uv",
    [
      "run",
      ...(opts.api
        ? ["python", "tests/appmode/serve_api.py", "--sockets", socketsDir]
        : opts.localGitRemotes
          ? ["python", "tests/appmode/serve_local_git.py"]
          : ["agent-sessions", "serve"]),
      "--host",
      "127.0.0.1",
      "--port",
      String(appPort),
    ],
    {
      cwd: REPO_ROOT,
      env: { ...env, AGENT_SESSIONS_ORIGIN: `http://127.0.0.1:${appPort}` },
      detached: true,
    },
  );
  procs.push(app);
  guardSpawn(app, "app");
  capture(app, "app");
  await waitForHttp(`http://127.0.0.1:${appPort}/healthz`, app, logs, "app", left());

  // 3. The real agent, dialling the relay and bridging to the app.
  const agent = spawn("uv", ["run", "python", "-m", "agent_sessions.homefree"], {
    cwd: REPO_ROOT,
    detached: true,
    env: {
      ...env,
      HOMEFREE_RELAY_URL: `ws://127.0.0.1:${relayPort}/relay/ws`,
      HOMEFREE_CONSOLE_NAME: CONSOLE_NAME,
      HOMEFREE_ACCESS_KEY: ACCESS_KEY,
      HOMEFREE_IDENTITY_PATH: join(home, "identity.key"),
      HOMEFREE_APP_PORT: String(appPort),
      HOMEFREE_APP_ORIGIN: `http://127.0.0.1:${appPort}`,
      PYTHONUNBUFFERED: "1",
    },
  });
  procs.push(agent);
  guardSpawn(agent, "agent");
  capture(agent, "agent");
  await waitForLine(agent, /registered console/, "home-free agent registration", left());

  return {
    home,
    repo,
    relayPort,
    appPort,
    env: { ...env, AGENT_SESSIONS_ORIGIN: `http://127.0.0.1:${appPort}` },
    logs,
    stop: async () => {
      // AWAIT the group kill AND the session-master reap before deleting. `uv run` is a
      // launcher, so the signal goes to the group; and `process.kill()` returns before the
      // processes are actually gone, so deleting straight after it raced its own children —
      // measured, a PASSING run left a temp home behind containing the agent's `.claude.json`,
      // written after the delete had walked past. `reapRunOwnedMasters` also THROWS if anything
      // still references the runtime dir: a leak is a failed run, not a silent one (#1147).
      await killAll();
      // `removeTree` stays as the belt: bounded, best-effort, never throws.
      removeTree(home);
      removeTree(runtimeDir);
      if (socketsDir) removeTree(socketsDir);
      if (capabilitiesDir) removeTree(capabilitiesDir);
    },
  };
  }
    },
    // Runs before the temp home is removed: a child still holding it as its cwd has to go first.
    // The runtime dir goes here too — `withTempHome` only knows about the home, so a boot that
    // threw would otherwise leak a `~/.cache/bl-e2e-rt-*` on every failed run, which is the same
    // accumulation `removeTree`'s own header records having been bitten by.
    async () => {
      await killAll();
      if (runtimeDir) removeTree(runtimeDir);
      if (socketsDir) removeTree(socketsDir);
      if (capabilitiesDir) removeTree(capabilitiesDir);
    },
  );
}

/** Did the stand-in agent actually launch for this stack (#1147)? The fixture writes this marker
 *  as its first act, so an unavailable/refused engine cannot leave a spec green with no agent. */
export function fixtureAgentStarted(stack: Stack): boolean {
  return existsSync(join(stack.home, "fake-agent-started"));
}

/** Drive the real connect page all the way to a mounted SPA over the tunnel. `entry` is the page
 *  to open: the box's own `/connect.html` by default, or a `/connect/…` path served from the
 *  public connect build (#1735). */
export async function connect(page: Page, stack: Stack, entry = "/connect.html"): Promise<void> {
  // The human gate's hold is shortened through the page's own harness seam — the same one the
  // existing connect specs use. Nothing else is stubbed: the socket, handshake and mux are real.
  await page.addInitScript(() => {
    window.__battlelabConnectHarness = { holdMs: 50 };
  });
  await page.goto(entry);
  await fillAndConnect(page, stack);
}

/** On a connect page that is showing its gate: supply the relay and credentials (a reload restores
 *  them, so filling again is harmless), pass the human gate and connect. */
export async function fillAndConnect(page: Page, stack: Stack): Promise<void> {
  // The relay field lives behind "Custom relay" — the public deploy defaults it, a local one
  // does not, so the test supplies it the same way an operator running their own relay would.
  const options = page.locator("#relay-options");
  if ((await options.getAttribute("open")) === null) await options.locator("summary").click();
  await page.fill("#relay", `http://127.0.0.1:${stack.relayPort}`);
  await page.fill("#name", CONSOLE_NAME);
  await page.fill("#key", ACCESS_KEY);

  const hold = page.locator("#gate-hold");
  await hold.hover();
  await page.mouse.down();
  await expect(page.locator("#verify-gate")).toHaveAttribute("data-state", "verified", {
    timeout: 10_000,
  });
  await page.mouse.up();

  await page.locator("#connect").click();
  // The streamed SPA takes the screen once the tunnel is up and the app bundle has mounted into
  // the connect page's own `#app-root`. `body[data-state="connected"]` is what reveals it.
  await expect(page.locator("body")).toHaveAttribute("data-state", "connected", {
    timeout: 60_000,
  });
  await expect(page.locator("#app-root")).toBeVisible({ timeout: 60_000 });
}

/** The streamed SPA starts on HQ's page (#2850), which hides the session list. Go to Sessions the
 *  way an operator does from there: this stack has no AI model, so home offers "Start a session". (The connect shell's
 *  "Connected to …" strip sits over part of the top bar, so the section nav is not the path.) */
export async function openSessions(page: Page): Promise<void> {
  await page.getByTestId("hq-home-start-session").click({ timeout: 30_000 });
  await expect(page.getByRole("heading", { level: 1, name: "Start a new session" })).toBeVisible({
    timeout: 30_000,
  });
}
