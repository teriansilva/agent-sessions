/** Routes the SPA's navigation fallback must NEVER shadow (#64, #558, #726 Phase 3).
 *
 *  This list used to be inline in `vite.config.ts` and *generated* into the service worker by
 *  workbox's `generateSW`. Moving to `injectManifest` means we hand-write the SW — and the
 *  single biggest risk in that migration is silently dropping an entry. A missing one doesn't
 *  fail a build or throw at runtime: the SW simply starts answering a server-rendered route
 *  with the cached React shell, and the user hits a page that renders the SPA where a login
 *  form or a JSON body should be. That failure is invisible until someone is locked out.
 *
 *  So the list lives HERE, imported by both the service worker and its test, and the test
 *  asserts every server-rendered surface is covered. One source of truth, one place to add to
 *  when a new server-rendered route lands.
 *
 *  What belongs on this list: anything the FastAPI app serves itself — Jinja pages, JSON APIs,
 *  websockets, and the standalone Home Free connect shell. What does NOT: SPA routes like
 *  `/mission` (and its legacy `/pulse` redirect) or `/s/:engine/:id`, which need the fallback to survive a direct load or a reload.
 */
export const NAVIGATE_FALLBACK_DENYLIST: RegExp[] = [
  /^\/api/,
  /^\/ws/,
  /^\/term/,
  /^\/login/,
  /^\/logout/,
  // The forced first-login change has no SPA route; without this the SW serves the React
  // shell there and login dead-ends (#463).
  /^\/change-password/,
  // Device-link QR sign-in (#650): server-rendered approval page + JSON routes.
  /^\/link/,
  // Public share viewer (#1404): `/p/<token>` is served by its own route from `share.html`. The
  // SPA shell answering it would boot the operator app (and bounce a visitor to /login), and a
  // cached copy keyed by a token-bearing URL must not exist at all.
  /^\/p\//,
  // A reply link (#1956): `/r/<id>` is served by its own route from `reply.html`, and its key is
  // in the fragment — no SPA shell, and no cached copy of the page under it.
  /^\/r\//,
  // Hosted artifacts (#1932): agent-written pages served sandboxed by the app itself. The SPA
  // shell answering one would boot the operator app where the artifact should be, and a cached
  // copy keyed by a view-token URL must not exist at all.
  /^\/artifacts(?:\/|$|\?)/,
  // The webhook addresses (#2221, and #2202's retired `/hooks/a/`): server routes a sender POSTs
  // to. Never a page, so no navigation to one may be answered with the SPA shell.
  /^\/hooks\//,
  // The brand's public files (#2551 W1): `/brand/<hash>/…`, served by the app from the brand
  // snapshot. Never a page, so no navigation to one may be answered with the SPA shell.
  /^\/brand\//,
  /^\/healthz/,
  // The standalone Home Free connect page is its own precached shell — the SPA index.html
  // fallback must not shadow it for browsers already controlled by the app's SW (#27/#558).
  // Anchored on end-or-query, NOT bare `$`: workbox matches against `pathname + search`, so
  // a plain `$` would let `/connect.html?foo=1` fall through to the SPA shell.
  /^\/connect\.html(?:$|\?)/,
];

/** Every server-rendered path that MUST be excluded, as concrete examples. The test walks
 *  these and fails if any is not matched — regexes are easy to typo in ways that still look
 *  right (`/^\/logout/` vs `/^\/log-out/`), and a concrete path catches that. */
export const SERVER_RENDERED_PATHS: string[] = [
  "/api/sessions",
  "/api/pulse/orchestrator",
  "/api/pulse/evidence/claude:abc",
  "/ws/term/abc",
  "/term/abc",
  "/login",
  "/logout",
  "/change-password",
  "/link/approve",
  "/hooks/w/abc123",
  "/hooks/a/abc123",
  "/brand/0123abcd/lockup_dark.svg",
  "/p/k3Jx9aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-",
  "/r/Q3J9AAAAAAAAAAAAAAAAAA",
  "/artifacts/5449-5592-2107-4372/",
  "/artifacts/5449-5592-2107-4372@2/docs/index.html",
  "/artifacts/v/eyJhIjoiazNKeDlhQmNEZUZnSGlKayJ9.ZzYw.sig/",
  "/artifacts/p/k3Jx9aBcDeFgHiJkLmNoPq/",
  "/healthz",
  "/connect.html",
];

/** SPA routes that must KEEP the navigation fallback — denying one of these breaks a direct
 *  load or a reload of a real page, which is the opposite failure and just as bad. */
export const SPA_PATHS: string[] = [
  "/",
  "/mission",
  // The pre-#948 mission path. It is a client-side redirect, so it needs the SPA shell too.
  "/pulse",
  "/overview",
  // #1058: Ask became a route of its own, and Templates was already one but had never been
  // listed here — both are section-nav destinations an operator can bookmark and reload.
  "/ask",
  // #1123: the dashboard. (`/ask` replace-redirects to HQ's page client-side since #1776.)
  "/dashboard",
  // #1776: HQ's page, and a conversation on it — the link an external message carries, opened
  // straight from outside, must get the SPA shell.
  "/hq",
  "/hq/c/ask_0123456789abcdef0123456789abcdef",
  "/templates",
  "/templates/new",
  // …and an EXISTING template's editor URL, which is as bookmarkable as the gallery and answers
  // the same navigate-fallback question (Hermes on #1058). The list is concrete paths by design,
  // so the dynamic route needs its own example rather than being covered by `/templates/new`.
  "/templates/tpl_abc123",
  // #1294: Library → Playbooks.
  "/library/playbooks",
  // #1932: Library → Artifacts and one artifact's page. They share `artifacts` with the hosted
  // `/artifacts/…` prefix the list above denies, but sit under `/library`, so they keep the shell.
  "/library/artifacts",
  "/library/artifacts/5449-5592-2107-4372",
  "/settings",
  "/settings/ai-endpoint",
  // The pre-#956 AI tab. A client-side redirect now, so it needs the SPA shell too.
  "/settings/ai-review",
  "/s/claude/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  // #2055: the read-only pane of a session another instance shares. It begins with `/r`, like
  // the reply links the list above denies (`/r/<id>`), and must not be caught by that rule.
  "/remote/m5tr2kxwq7ahd3ny6bpev4czj2osu7fl/g7Jx9aBcDeFgHiJkLmNoPq",
];

export function isDenied(pathname: string): boolean {
  return NAVIGATE_FALLBACK_DENYLIST.some((re) => re.test(pathname));
}
