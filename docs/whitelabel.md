# The white-label edition

One build of BattleLab serves two editions. The white-label edition lets you run it under your own
name, logo, colours, links and HQ contacts, on the unchanged design, and keep within the licence.
This guide covers choosing an edition, installing a white-label deck, branding it in the app or
with a brand pack, pointing its network features at your own services, and what you owe under
the AGPL.

Fictional **Northwind Ops** runs through the guide. Its complete brand pack ships in
[`docs/whitelabel/example-pack/`](whitelabel/example-pack/), and the test suite loads it with the
production loader, so it stays valid.

## Contents

- [The two editions](#the-two-editions)
- [What you can change, and what stays Nightjar](#what-you-can-change-and-what-stays-nightjar)
- [Switch it on in the app](#switch-it-on-in-the-app)
- [Install a white-label deck](#install-a-white-label-deck)
- [Brand it in the app](#brand-it-in-the-app)
- [Brand packs](#brand-packs)
- [Field and file reference](#field-and-file-reference)
- [The Northwind sample pack](#the-northwind-sample-pack)
- [Endpoints and trust roots](#endpoints-and-trust-roots)
- [What stays BattleLab-named, and why](#what-stays-battlelab-named-and-why)
- [Licence duties](#licence-duties)

## The two editions

| | Stock (`battlelab`) | White-label (`whitelabel`) |
| --- | --- | --- |
| How you get it | the default: nothing to set | Settings → About → Edition, `install.sh --whitelabel`, or `AGENT_SESSIONS_EDITION=whitelabel` |
| Name, logo, colours, links | BattleLab's, fixed | yours, from a brand pack, the app, or both |
| HQ contacts | BattleLab's 13 Generals | your own, with or without the Generals |
| Settings → Brand | not shown | shown (read-only under a managed pack) |
| BattleLab's services (relay, gallery, plugin feed, freshness, update checks, usage analytics) | used | used only while the deck is unrenamed and has no pack; otherwise off, or your own (see [Endpoints](#endpoints-and-trust-roots)) |
| Attribution "based on BattleLab" | n/a | always shown once renamed |

**Choose the stock edition** to run BattleLab for yourself or your organisation under its own name.
**Choose the white-label edition** when the deck should present itself as your product: a deck you
host for customers, one you ship inside your own offering, or one your team should know under an
internal name.

You can switch the edition in the app (next section) or set it when you install. Either way every
upgrade keeps it. A white-label deck that changed nothing still looks and behaves like stock
BattleLab (it even keeps BattleLab's services) until you rename it or mount a pack.

## Switch it on in the app

**Settings → About → Edition** has two choices, *BattleLab* and *White-label*. A choice applies at
once, with no restart and no reload of the page.

- **White-label on** changes nothing you can see. The deck keeps BattleLab's name, logo, colours,
  Generals and services. It gains Settings → Brand, Settings → AI → HQ → Contacts and the "Make it
  yours" wizard, which opens once (the card also offers **Open Make it yours**).
- **Back to BattleLab** is allowed at any time. While the deck is renamed or has a saved brand, a
  confirmation says what comes back: BattleLab's name, logo and colours, the Generals, and
  BattleLab's services (usage analytics only if you allowed it for BattleLab's own collector). The
  saved brand is **kept**, not deleted: switch to White-label again and it is back, as it was.
  BattleLab's feed and gallery evidence was never touched while the deck was renamed, and is used
  again.
- **The install can decide instead.** When the environment sets `AGENT_SESSIONS_EDITION` (the
  installer's `--whitelabel`, a managed host), it always wins: the card is read-only and names the
  variable. A mounted brand pack needs the white-label edition, so the card can't switch it off.
- **Where it is kept.** The switch writes one word to `edition` in the brand's state folder
  (`~/.config/agent-sessions/brand/`), beside the saved brand. The app replaces that file in one
  step. If someone edits it to anything else, start-up refuses and names the file, as it does for an
  invalid `AGENT_SESSIONS_EDITION`.
- **A saved brand that no longer loads.** Switching white-label on still works, as a start would:
  the broken brand is skipped, the deck shows BattleLab's look with BattleLab's services **off**,
  and the card names the problem. Fix it in Settings → Brand.
- **The relay agent follows.** It reads the edition from that same file, never from the app's env
  file. While it runs it checks the file and the saved brand every 2 seconds. When the relay it
  would use changes, it stops all of its connections and its unit starts it again on the new
  brand. A renamed deck without
  its own relay then keeps the agent off, as it does after an install.

Only you can switch it: the change needs your sign-in, like every setting. HQ can't make it for you.

## What you can change, and what stays Nightjar

The design system is always Nightjar: its grounds, type, spacing, shapes, motion and status colours.
A brand changes only:

- **Identity**: the product name, a short name, a tagline.
- **The logo kit**: a lockup for dark grounds, a lockup for light grounds, the square mark (app icon,
  favicon), and the link-preview image.
- **The accent family**, per theme: `accent`, `on_accent`, `accent_text`, `hud`, `brand`,
  `brand_soft`, `badge_bg`, `badge_fg`. Whatever you leave out is derived from your accent. Every
  value must keep WCAG AA contrast on the theme's grounds, or the brand is refused.
- **Links**: your site, documentation, support address, and the source the deck runs.
- **HQ contacts**: your own contacts with portraits, looping videos, personalities and call voices,
  and whether BattleLab's Generals stay.
- **Wording**: `battlelab` (Commander, Generals, deck) or `neutral` (your display name, contacts,
  workspace), in the app and in what HQ says, in every language. Only words change: every screen,
  action and rule stays the same. In the neutral style the app and HQ's contacts address you by
  your display name (Settings → Profile), or without a name when you have none. Some screens still
  use the BattleLab words while their text is prepared for it (the rest of #2662, **coming**).
  The term table is [`docs/wording.md`](wording.md).
- **Endpoints**: your own relay, gallery, plugin feed, freshness service, update repository and
  analytics collector, each with the trust roots that sign what it serves.

You can't supply CSS, fonts, scripts or other colours. SVG logos are reduced to plain shapes and
paint when they load (no scripts, styles, links to other files or embedded images).

## Install a white-label deck

The installer is the same script as for the stock edition (see the manual's install page). Add
`--whitelabel`, and `--brand-dir` for a brand pack:

```sh
# A white-label deck you brand in the app (Settings → Brand)
curl -fsSL <install url>/install.sh | sh -s -- --whitelabel

# A white-label deck running a brand pack
curl -fsSL <install url>/install.sh | sh -s -- --whitelabel --brand-dir /etc/northwind/brand
```

`install.sh --help` lists every option. The flags set `AGENT_SESSIONS_EDITION=whitelabel` and
`AGENT_SESSIONS_BRAND_DIR`. You can set those variables instead of the flags.

**What the installer does with them:**

1. It builds the new release, then runs that release's own loader over the pack
   (`python -m agent_sessions.brand check <folder>`). This is the same check start-up runs,
   including the trust and permission checks. If the loader refuses the pack, the installer stops
   with the field it names, for example
   `error: the brand pack /etc/northwind/brand was refused: name: is longer than 48 characters`.
   Nothing has changed at that point: the env file, both units and the `current` release link are
   byte for byte as they were, and the running deck keeps serving.
2. It writes the edition and the pack folder to the env file (`~/.local/share/agent-sessions/env`).
   The app reads them from there through its unit's `EnvironmentFile=`.
3. It writes the relay agent's unit (`agent-sessions-homefree.service`, when Home Free is set up)
   with the edition and the pack, because that agent never reads the env file. An existing relay
   unit is updated on upgrade, and keeps the relay address it names.
4. It names your brand in the units' `Description=`, the installer's last lines and
   `agent-sessions doctor`. The unit **names** stay `agent-sessions` and `agent-sessions-homefree`.

**Paths and names are written safely.** A pack folder may contain spaces, quotes, `$` or `%`. The
installer quotes it for the env file and for the unit, and refuses only what neither can carry: a
control character (such as a newline), or a space at the start or end, which the app would trim
away. A brand name the loader accepts but a unit's `Description=` can't carry (one ending in a
backslash) leaves that unit with its stock description, and the install goes on.

**Upgrades keep the edition and the pack.** A later `install.sh` run, or an update from Settings →
System → Updates, reads both from the env file and checks the pack with the new release before
switching to it. An upgrade the new release's loader would refuse stops there, and the running
release keeps serving. To move the pack, re-run with `--brand-dir <new folder>`.

**Warnings.** While a link still points at an `.example` host, which only the sample pack uses, the
installer warns for each one. It also warns when the brand saved in the app no longer loads.

To return to the stock edition, switch back in Settings → About → Edition, unless the install
sets it. An install that sets it (or mounts a pack): remove the `AGENT_SESSIONS_BRAND_DIR` line
from the env file, then re-run the installer with `AGENT_SESSIONS_EDITION=battlelab`. The installer
refuses a pack without the white-label edition, so the order matters. To hand the choice back to
the app, remove the `AGENT_SESSIONS_EDITION` line from the env file and from the relay agent's
unit, then restart both.

## Brand it in the app

Everything below is visible only in the white-label edition (switch it on in Settings → About → Edition). Under a [managed](#managed-packs) pack
it is read-only.

### Settings → Brand

**Settings → General → Brand** is the whole brand on one page, with a live preview (dark and light)
of the top bar and the sign-in card:

- **Name**: *Product name*, *Short name* (home screens and narrow tabs; phones cut names at about 12
  characters), *Tagline (optional)*, and *Source code (required)* once the name is not BattleLab.
- **Logo**: the dark and light lockups and the square mark, as SVG or PNG. The top bar shows your
  lockup on a computer (it holds your mark, so the mark isn't repeated), and the mark alone where the
  bar is narrow and on phones. Without a lockup it shows your mark and your name. An empty slot shows
  what it falls back to, marked *Default*.
- An empty **Accent colour** field shows the accent in use: BattleLab's amber, or in light mode
  your dark one.
- **Accent colour**: one per theme, with the contrast verdict next to it.
- **Links**: *Website*, *Support* (`https://` or `mailto:`), *Documentation*. Empty ones are hidden.
- **Link preview image**: PNG or JPEG, 1200×630.
- **Wording**: *BattleLab* or *Neutral*. It applies to everyone who signs in as soon as you save;
  what you wrote yourself (an edited prompt, a contact's personality) keeps its words.
- **Attribution**: the locked line "*Your name* is based on BattleLab · Source".

The verdict is the server's: the page shows exactly what a save would accept. **Save** applies the
brand at once, in one step: this tab shows it immediately, and other devices on their next reload.

**Export brand pack** downloads the current brand as `<id>-brand.zip`, a brand pack you can keep,
move to another deck, or mount as its pack. **Import brand pack** loads such a zip
(at most 45 MB and 64 files) through the same checks; a refused import lists every reason and
changes nothing. Neither export nor import carries endpoints that verify signatures, or `managed`:
those only come from a mounted pack.

If a brand saved in the app stops loading after an upgrade (a check became stricter), the deck
starts with the layers below it and the page says why until you save again.

### HQ contacts

**Settings → AI → HQ → Contacts** edits the brand's HQ contacts:

- **Generals**: BattleLab's 13 Generals on or off. With them off and no contacts of your own, HQ is
  off.
- **Your contacts**: up to 12, in the order you set. Each has a portrait (JPEG, PNG or WebP), an
  optional looping video (MP4 or WebM), a name, a role, a personality (`{name}` and `{user}` are
  filled in), a voice from your speech server, a fallback voice (woman or man), a speaking style and
  a speed (0.75× to 1.5×).
- Contacts from the pack can be changed in the app. **Reset to pack** undoes those changes. A pack's
  contact can't be removed in the app; contacts made in the app can.

The operator picks their own primary contact in the gallery below. The brand's default contact
(`hq.default_contact`) is set in the pack only.

### "Make it yours"

A white-label deck opens the **Make it yours** wizard once, after any first-run setup (whose own
*Your brand* step covers the name and logo). It walks through the name and logo, the colours and
the HQ contacts, describes what wording and language will offer, and ends with a summary of what
you saved, skipped or left unchanged. Replay it from the operator menu, **Make it yours**.

## Brand packs

A brand pack is a folder. It is the same format as what the app saves and exports, so one parser and
one validator read all of them:

```text
northwind/
├── brand.toml            the settings (the only required file)
├── kit/
│   ├── lockup-dark.svg   or .png
│   ├── lockup-light.svg  or .png
│   └── mark.svg          or .png
├── og.png                or og.jpg: the link-preview image
├── hq/
│   └── c-ada/
│       ├── portrait.png  or .jpg / .webp
│       └── loop.webm     or .mp4 (optional)
├── trust/                the trust roots of your own services (optional)
│   ├── feed-signers
│   ├── catalog-signers
│   ├── freshness-signers
│   └── release-signers
└── docs/                 your own manual pages: coming, see below
```

**Layers.** The brand is built from three layers, later wins, field by field: BattleLab's built-in
brand, then the pack (`AGENT_SESSIONS_BRAND_DIR`), then what was saved in the app. As soon as any
layer renames the deck, none of BattleLab's identity carries over: a field you leave out is empty,
not BattleLab's. HQ contacts merge by id, so an in-app change to a pack's contact overrides only the
fields it changes.

**When it is checked.** At start-up, once. An invalid pack refuses start-up and the log names the
field. The installer runs the same check before it switches (see above). Nothing on a request reads
the pack again.

**What the loader requires of the folder.** The pack folder must be owned by the service user (the
account the deck runs as) or by root, and must not be group- or world-writable. No file or folder in
it may be a symlink. The `trust/` folder and its files have the same rules (see
[Endpoints and trust roots](#endpoints-and-trust-roots)).

**The pack's own manual (`docs/`)**: pages a deck shows in its in-app manual instead of BattleLab's
are **coming** with #2663. Today a
`docs/` folder in a pack is ignored, and counts only towards the pack's size.

### Managed packs

`managed = true` in the pack's `brand.toml` makes the brand the pack's alone. Settings → Brand shows
"This brand is managed by *id*…", every field is read-only, Save and Import are hidden, and the
server refuses every brand write. Export still works. In-app edits stored earlier are ignored while
the pack is managed. Only a mounted pack can set `managed`: a brand saved or imported in the app
can't, so the app can neither lock nor unlock a deck.

## Field and file reference

Generated from the loader's own field table (`python -m agent_sessions.brand fields`):
`tests/test_whitelabel_docs.py` fails when this section differs from it, and
`tests/test_brand_fields.py` drives every row through the loader.

Text fields may not hold control characters or angle brackets, and leading and trailing spaces are
removed. `<theme>` is `dark` or `light`. `hq.contacts[]` is each `[[hq.contacts]]` entry. A key the
table doesn't list is refused, in every table.

<!-- brand-reference:begin -->
| Key | Type | Limits | Required | Default | Notes |
| --- | --- | --- | --- | --- | --- |
| `id` | slug (lowercase letters, digits and dashes; starts with a letter or digit) | at most 40 characters | no | custom (battlelab while the name is BattleLab) | Names the brand in its export (`<id>-brand.zip`) and the managed banner. |
| `name` | text | at most 48 characters | yes, not empty | `BattleLab` | The product name, everywhere the deck names itself. |
| `short_name` | text | at most 48 characters | no | the name | Where space is short: the installed app's label, narrow tabs. |
| `tagline` | text | at most 80 characters | no | empty | Under the name on the sign-in page. |
| `managed` | true or false |  | no | `false` | true makes the brand read-only in the app: no in-app edits, no import. Pack only. |
| `links.site` | URL | `https:`; at most 2048 characters; a host, no user or password | no | empty |  |
| `links.docs` | URL | `https:`; at most 2048 characters; a host, no user or password | no | empty |  |
| `links.support` | URL | `https:` or `mailto:`; at most 2048 characters; a host, no user or password | no | empty |  |
| `links.source_url` | URL | `https:`; at most 2048 characters; a host, no user or password | when `name` is not BattleLab | empty | The source this deck runs, with your changes (AGPL-3.0 §13). |
| `endpoints.relay` | URL | `wss:`; at most 2048 characters; a host, no user or password | no | empty | Your Home Free relay. May not name a BattleLab service. |
| `endpoints.gallery` | URL | `https:`; at most 2048 characters; a host, no user or password | no | empty | Your public gallery. Needs `trust/feed-signers`. May not name a BattleLab service. Pack only. |
| `endpoints.plugin_feed` | URL | `https:`; at most 2048 characters; a host, no user or password | no | empty | Your plugin feed. Needs `trust/feed-signers`, `endpoints.freshness`, `trust/freshness-signers`. May not name a BattleLab service. Pack only. |
| `endpoints.freshness` | URL | `https:`; at most 2048 characters; a host, no user or password | when `endpoints.plugin_feed` is set | empty | Your freshness statements. Needs `trust/freshness-signers`. May not name a BattleLab service. Pack only. |
| `endpoints.updates_repo` | GitHub repository: owner/name (letters, digits, _ . and -) | owner and name at most 100 characters each | no | empty | Where update checks and the changelog look. Needs `trust/release-signers`. May not name a BattleLab service. Pack only. |
| `endpoints.analytics` | URL | `https:`; at most 2048 characters; a host, no user or password | when `endpoints.analytics_website_id` is set | empty | Your Umami collector. Needs `endpoints.analytics_website_id`. May not name a BattleLab service. |
| `endpoints.analytics_website_id` | the collector's website id (letters, digits and dashes) | at most 64 characters | when `endpoints.analytics` is set | empty | Needs `endpoints.analytics`. |
| `colors.<theme>.accent` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.on_accent` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.accent_text` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.hud` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.brand` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.brand_soft` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.badge_bg` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `colors.<theme>.badge_fg` | #rrggbb colour | WCAG AA (see the note) | no | empty | Must hold WCAG AA on every ground of its theme; left out, it is derived. |
| `wording.style` | choice | one of `battlelab`, `neutral` | no | `battlelab` |  |
| `hq.generals` | true or false |  | no | `true` | BattleLab's 13 Generals as HQ contacts. Always on in the stock edition. |
| `hq.default_contact` | off, random or a contact id | at most 64 characters | no | `random` |  |
| `hq.order` | list of contact ids |  | no | empty | The contacts' order; ids it doesn't list follow, ids it doesn't know are ignored. |
| `hq.contacts` | list of `[[hq.contacts]]` tables | at most 12 contacts | no | empty |  |
| `hq.contacts[].id` | c- and a slug | at most 40 characters | yes, in every contact | empty | Its media live in `hq/<id>/`. |
| `hq.contacts[].name` | text | at most 48 characters | yes, in every contact | empty |  |
| `hq.contacts[].role` | text | at most 60 characters | no | empty |  |
| `hq.contacts[].personality` | text (newlines allowed) | at most 2000 characters | yes, in every contact | empty | {name} and {user} are filled in; HQ wraps it in a fixed persona frame. |
| `hq.contacts[].voice_group` | choice | one of `woman`, `man` | no | `woman` | The call voice when voice is unset or the speech server lacks it. |
| `hq.contacts[].voice` | a voice name of your speech server | at most 120 characters | no | empty |  |
| `hq.contacts[].call_style` | a speaking style name (lowercase letters, digits, _ and -; starts with a letter) | at most 40 characters | no | `neutral` |  |
| `hq.contacts[].call_speed` | number | 0.75 to 1.5 | no | `1.0` |  |
| `attribution.based_on` | true | must be `true` | no | `true` | Cannot be turned off (AGPL-3.0, TRADEMARK.md). |

| File | What | Formats and limits | Required |
| --- | --- | --- | --- |
| `kit/lockup-dark.svg` or `kit/lockup-dark.png` | The lockup (mark and name) on a dark ground | SVG at most 256 KB, 4000 elements, 32 levels deep, viewBox width/height 2.0 to 12.0; or PNG at most 2 MB | no |
| `kit/lockup-light.svg` or `kit/lockup-light.png` | The lockup on a light ground | SVG at most 256 KB, 4000 elements, 32 levels deep, viewBox width/height 2.0 to 12.0; or PNG at most 2 MB | no |
| `kit/mark.svg` or `kit/mark.png` | The square mark: app icon, favicon, small places | SVG at most 256 KB, 4000 elements, 32 levels deep, viewBox width/height 0.8 to 1.25; or PNG at most 2 MB | no |
| `og.png` or `og.jpg` | The link-preview image (1200×630) | PNG or JPEG, at most 2 MB | no |
| `hq/<id>/portrait.*` | The contact's portrait | `.jpg`, `.png`, `.webp`, at most 2 MB | no |
| `hq/<id>/loop.*` | The contact's looping video | `.webm`, `.mp4`, at most 8 MB | no |
| `trust/feed-signers` | A trust root (OpenSSH allowed_signers) | text, at most 64 KB, at least one signer | when `endpoints.gallery` or `endpoints.plugin_feed` is set |
| `trust/catalog-signers` | A trust root (OpenSSH allowed_signers) | text, at most 64 KB, at least one signer | no |
| `trust/freshness-signers` | A trust root (OpenSSH allowed_signers) | text, at most 64 KB, at least one signer | when `endpoints.plugin_feed` or `endpoints.freshness` is set |
| `trust/release-signers` | A trust root (OpenSSH allowed_signers) | text, at most 64 KB, at least one signer | when `endpoints.updates_repo` is set |
| the whole pack | Every file in the folder | at most 40 MB, no symlinks | |
<!-- brand-reference:end -->

Further rules the table can't show in a cell:

- A renamed brand may not carry BattleLab's own logo files.
- A kit role or `og` may exist in one format only (`mark.svg` *or* `mark.png`).
- `hq/` may hold only folders of the brand's own contacts, and each only `portrait.*` and `loop.*`.
  Files are recognised by their content, not their name.
- `trust/` may hold only the four names above. Any other file there is refused, so a misspelt name
  can't pass for a missing one.

## The Northwind sample pack

[`docs/whitelabel/example-pack/`](whitelabel/example-pack/) is a complete pack: both lockups, the
mark, a link-preview image, two HQ contacts (Ada Lindqvist and Tomás Reyes) with neutral portraits
and personalities, neutral wording, and the Generals off. All its art was drawn for it: no stock
photos and no BattleLab artwork.

To try it on a test deck, copy it out of the checkout first, because the loader refuses a folder
that is group-writable or owned by someone else:

```sh
cp -r docs/whitelabel/example-pack /tmp/northwind
chmod -R go-w /tmp/northwind
install.sh --whitelabel --brand-dir /tmp/northwind
```

**Before you go live, replace:**

- `links.source_url` (`https://git.northwind.example/ops/northwind-deck`): the public address of
  **your** source, with your changes. See [Licence duties](#licence-duties).
- `links.site`, `links.docs` and `links.support` (`northwind.example` addresses): your own, or
  remove them.
- The name, the tagline, the art in `kit/`, `og.png` and `hq/`, and both contacts.

Every address in the sample uses the reserved `.example` domain, which never resolves, and the
installer warns while one is left. **Every service endpoint is disabled** (commented out in
`[endpoints]`). Turning one on needs your own service and its trust root (next section). Copying
the sample's commented addresses would only make the feature fail.

## Endpoints and trust roots

A renamed deck, or any deck with a pack, never reaches a BattleLab-run service: the relay, the
public gallery, the plugin feed, freshness statements, update checks and the changelog, usage
analytics, and BattleLab's public docs. Each such feature is off unless the brand points it at your
own service in `[endpoints]`. A brand can't name one of BattleLab's hosts there.

A feature that checks signatures also needs the trust root that signs what your service serves, in
the pack's `trust/` folder. Each file there is an OpenSSH `allowed_signers` file and replaces
exactly one built-in key list, for that feature only:

| Trust file | Signs | Needed by |
| --- | --- | --- |
| `feed-signers` | the plugin feed's and the gallery's releases | `endpoints.plugin_feed`, `endpoints.gallery` |
| `catalog-signers` | the agents-only catalog (optional: without it such cuts are refused) | |
| `freshness-signers` | the freshness statements of long-lived feed and gallery cuts | `endpoints.plugin_feed`, `endpoints.freshness` |
| `release-signers` | your release tags, which the update path verifies (`install.sh --verify-release <tag> --signers <file>`) | `endpoints.updates_repo` |

An endpoint whose trust root is missing refuses start-up, naming the endpoint. A feature never runs
unverified. Endpoints that check signatures can only be set by the pack, never in the app or by an
import, so nobody can point updates at a repository the install doesn't trust.

**The minimum the loader enforces.** `trust/` and every file in it, and the pack folder above it,
must be owned by the service user or by root, must not be group- or world-writable, and must not be
symlinks. A pack that meets this loads. It protects the trust roots against other accounts on the
machine, but not against code running as the service user, which owns them.

**The stronger setup we recommend.** Make the pack root-owned and read-only, so not even the service
user can change its trust roots:

```sh
sudo chown -R root:root /etc/northwind/brand
sudo chmod -R a-w /etc/northwind/brand
```

Or mount it read-only. Settings → About → Services lists every network feature, whose service it
uses, and for each of your own the trust file that signs it with that file's SHA-256 fingerprint.
It shows a note while a trust file in use is not protected this way.

**The relay.** The relay agent takes the brand's `endpoints.relay`. An explicit
`AGENT_SESSIONS_RELAY_URL` of your own in its unit wins. A renamed deck with neither refuses to start
its relay agent, rather than using BattleLab's. A brand saved in the app, or an edition switched
there, reaches a running agent within seconds: it stops when the relay it would use changes, and
its unit starts it again on the new brand.

**The connect page.** The page browsers use to reach a deck through a relay is a separate build.
Build your own with `VITE_CONNECT_PUBLIC_RELAY` (your relay, an `https` URL) and
`VITE_CONNECT_PUBLIC_HOSTS` (your hosts, separated by commas or spaces) set together, for example
`VITE_CONNECT_PUBLIC_RELAY=https://relay.northwind.example VITE_CONNECT_PUBLIC_HOSTS=connect.northwind.example npm run build:connect`
in `web/`. Neither may name a BattleLab host, and a bad value fails the build.

## What stays BattleLab-named, and why

Some names don't change with the brand, on purpose:

- **The attribution.** A renamed deck says it is based on BattleLab: Settings → About shows a
  *Based on* row, and Settings → Brand shows the locked line "*Your name* is based on BattleLab ·
  Source". It can't be turned off (`attribution.based_on` must stay `true`). The AGPL requires the
  copyright notices, and the [trademark policy](../TRADEMARK.md) welcomes exactly this line.
- **The Source link.** It points at **your** source (`links.source_url`), and it is how you meet
  the AGPL's network clause (next section).
- **The unit names** `agent-sessions` and `agent-sessions-homefree`, the install folder
  (`~/.local/share/agent-sessions`), the `agent-sessions` command, and the `AGENT_SESSIONS_*`
  environment variables. Your tooling, update path and documentation keep working across editions
  and upgrades. The units' descriptions carry your name.
- **Protocol identifiers**: the relay protocol (`battlelab-home-free/v1`), the tool servers agents
  see (`battlelab_memory`, `battlelab_hq`, `battlelab_secrets`, `battlelab_artifacts`) and similar
  wire names. Changing them would break the agents and the peers that speak them. Operators don't
  see them.

## Licence duties

The code is [AGPL-3.0-or-later](../LICENSE). The BattleLab name and logo are a trademark, which the
licence doesn't grant ([TRADEMARK.md](../TRADEMARK.md)). For a white-label deck this means:

1. **Link to the source you run, with your changes (AGPL-3.0 §13).** Anyone who uses your deck over
   a network must be offered its complete corresponding source, including your modifications, at no
   charge. Put that address in `links.source_url`. The loader refuses a renamed brand without it,
   and the attribution's *Source* link and Settings → About point there. Keep it current with every
   change you deploy. A brand pack, your art and your own pages are configuration, not code;
   changes to the code itself are what the source must include.
2. **Keep the attribution.** "Based on BattleLab" stays visible; the loader refuses
   `attribution.based_on = false`. Keep the copyright and licence notices in the source.
3. **Don't use BattleLab's name or logo as yours.** A renamed brand may not carry BattleLab's logo
   files (the loader refuses them). Name your deck something that can't be confused with BattleLab,
   and don't present it as official or endorsed. Nominative use ("based on BattleLab", "works with
   BattleLab") is fine.
4. **Don't point your users at BattleLab's services.** A renamed deck can't name them, and
   everything you run yourself is yours to operate: a relay, a feed, an update repository, a
   gallery, an analytics collector.

This is a summary for operators, not legal advice. The [LICENSE](../LICENSE) and
[TRADEMARK.md](../TRADEMARK.md) are what bind.
