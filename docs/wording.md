# Wording style: BattleLab and Neutral (#2551 W4, #2662)

A brand's `[wording] style` (Settings → Brand → Wording) is `battlelab` (the default) or
`neutral`. **Only words change.** Every screen, action and rule stays the same, and the stock
edition always reads as BattleLab. This page is the term table both styles follow, in the UI,
in the server's copy and in what HQ and the other prompts say.

## How a style reaches the words

| Where | How | Code |
|---|---|---|
| The SPA | A message with a neutral variant has a sibling key `<key>_neutral`. While the style is neutral, `t()` / `useT()` pick it when it exists; other keys don't differ. The style is set from `brand.wording` (`/api/config`) through `setNeutralWording()`. | `web/src/lib/i18n/translate.ts` |
| Server copy | `i18n.t(…)` resolves the same sibling key. `neutral` defaults to the brand's style. | `src/agent_sessions/i18n.py` |
| Prompts | `{user}` (and `{User}` to start a sentence) renders "the Commander" or "the operator"; `{address}` is the persona frame's sentence on how to address the operator, and `{hail}` that address inside a sentence. A display name is used in both styles (#2850). Rendered with `{product}` (W1) from ONE brand snapshot. | `prompts._render` |

**The display name.** A neutral message that addresses the operator takes `{name}` from the
display name (Settings → Profile, `operator_name`, #1942). Without one it uses a second key that
drops the address (`…NoName`), never "user": "Welcome back.". Both are keys, so every
language words them itself. In the BattleLab style the app's own
messages still read as they always did; HQ, typed and on a call, already uses the name (#2850).

**Every language.** Every `_neutral` key in English exists in every shipped language (the
catalog check, `i18n:check`), and a language that failed to load reads English neutral, never
English military copy.

## The term table

| BattleLab | Neutral | Where | Keys / tokens |
|---|---|---|---|
| the display name, else Commander (addressing the operator) | the display name, else no address | home and dashboard headline, tour | `dashboard.welcome` / `welcomeNoName`, `onboarding.slide.dashboard.title` / `titleNoName` |
| the Commander (in a prompt) | the operator | every HQ prompt, the voice prompts, the persona frame | `{user}`, `{User}` |
| the display name, else "The operator is the Commander: say so when you greet them …" | "The operator's name is *Name*: use it …, never a rank or title", or no address at all | the persona frame (`hq_contacts._TEMPLATE`) | `{address}` |
| General(s) (as a role) | contact(s); "someone" where it means one of them | HQ tour slide, contact gallery, Contacts editor, Settings → HQ calls (each contact's voice), setup | `onboarding.slide.hq.*`, `onboarding.more.contact.sub`, `hq.*` (incl. `hq.calls.*`), `brand.wizard.*` |
| the display name, else Commander (the call's speaker label) | the display name, else "You" | the call layer | `hq.call.speaker` / `speakerNoName` |
| the Generals (the package) | the built-in contacts | Settings → HQ → Contacts, "Make it yours" | `hq.generals.*`, `brand.wizard.whereContacts` |
| deck | workspace | setup, tour, Settings → Brand, Settings → About | `onboarding.security.*`, `onboarding.slide.sessions.title`, `onboarding.slide.homefree.body`, `brand.*` |
| Secure your deck | Secure your account | setup, step 1 | `onboarding.security.title` |
| Tactical map | Live map | tour | `onboarding.slide.map.title` |
| Command from your phone | Work from your phone | tour | `onboarding.slide.phone.title` |

**Kept in both styles** (#2281's kept list, plain words or the brand): HQ, Missions, Map,
Sessions, Projects, Skills, Memory, Automations, Handoff, Home Free. #2281's renames (Saved
prompts, Tools, Goals/checks/proof, Notifications for dispatches, Your AI) are not wording-style
variants: they apply to both styles when that issue lands.

**Stored text keeps its words.** A record written once and shown later (a mission team change's
reason, "changed by the Commander") is data, not a message: it is never re-rendered in another
style or language. Its producer moves to neutral wording with P2, for new records only.

**Not application copy, excluded** (never rewritten, never counted): what an operator wrote
(prompt edits, contact personalities, standing rules, missions, chat), conversation history, and
contact names: the Generals package keeps its names and characters ("General Hana Seo"), W3.

## The ratchet

`web/src/lib/i18n/wording.ratchet.test.ts` counts each language's military terms
(`wording.terms.json`) in the **effective neutral text**: the `_neutral` value where one
exists, else the base value, in every shipped language (a `_neutral` value that still says
"Commander" counts), and in the UI copy not yet in a catalog, which reads English in every
language. A count may only go down. #2662's P2 is done when every count is zero.

The server's own strings have their own ratchet, `tests/test_wording_server.py`, in two
baselines per module: copy a person reads (`operator`, zero: a catalog message with a `_neutral`
sibling, `i18n.t(i18n.SOURCE, "server.…")`, or `{user}`), and text written for HQ's model or an
agent (`model`). Both are zero. Model text stays English and says `{user}` / `{User}`, rendered
where it is used by `prompts.for_model` (a tool spec by `ask_orchestrator.tool_specs`), from the
brand of that moment. A template with values goes through `prompts.for_model_format`, which
fills the tokens and the values in one pass, so a title or a quote that holds a token is never
rendered and a brand name with braces is never parsed as a field. The import-light MCP servers never load
the brand: the launch passes `AGENT_SESSIONS_WORDING=neutral` for a neutral one
(`agent_tools._with_base_env`). `tests/test_model_wording.py` pins the rendering.

## The product's name in the server's strings (#2551 W1)

The server names the product from the brand of that moment, never a literal: `brand.current().name`
in code, `{product}` in a template rendered at use by `brand.named()` (operator copy, a stored
reason read back) or `prompts.for_model()` (text for a model), and `brand.NamedWords` for a table
of reasons. The import-light MCP servers take the name from `AGENT_SESSIONS_PRODUCT`. A systemd
unit's `--description` uses `brand.unit_label()`. `tests/test_brand_product.py` counts "BattleLab"
in every non-docstring literal under `src/` and wants zero. The exceptions are listed by exact
literal in its `PROTOCOL` table with a reason: a wire or file identifier something else matches
(webhook headers, MCP `clientInfo`, the managed-region and handoff markers), or BattleLab's own
service by name (the relay, the stock Umami recipient). A second test fails when a listed literal
is gone, so the table can't keep dead entries.
