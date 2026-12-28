# White-label edition

The white-label edition runs BattleLab under **your** name, logo, colours, links and HQ contacts,
on the unchanged Nightjar design. One build serves both editions; switch in the app or choose when
you install.

The complete guide is
[`docs/whitelabel.md`](https://github.com/teriansilva/agent-sessions/blob/main/docs/whitelabel.md)
in the source. It is also in every install, at
`~/.local/share/agent-sessions/current/src/docs/whitelabel.md`. It covers choosing an edition, the
brand pack format with a reference of every field generated from the loader, the Northwind sample
pack, endpoints and trust roots, and your licence duties. This page summarises it.

## Switch it on in the app {#switch-it-on-in-the-app}

**Settings → About → Edition**: choose **White-label**. It applies at once and changes nothing you
can see: the deck stays BattleLab, with BattleLab's services, until you rename it. Settings → Brand,
HQ's Contacts and "Make it yours" appear. Choose **BattleLab** to go back: a renamed deck asks first
and names what returns (BattleLab's name, logo, Generals and services). Your brand stays saved, and
turning white-label on again brings it back. The Home Free relay agent follows the switch within
seconds.

When the install sets the edition (`install.sh --whitelabel`, or `AGENT_SESSIONS_EDITION` in its
environment), that setting wins and the card is read-only. A mounted brand pack keeps the deck
white-label.

## Install

```sh
# Branded in the app (Settings → Brand)
curl -fsSL <install url>/install.sh | sh -s -- --whitelabel

# Running a brand pack
curl -fsSL <install url>/install.sh | sh -s -- --whitelabel --brand-dir /etc/northwind/brand
```

Before anything is switched, the installer checks the pack with the new release's own loader, the
same check start-up runs. A refused pack names the field and changes nothing: the env file, both
units and the running release stay as they were. Upgrades keep the edition and the pack, and check
the pack again first. Your brand's name appears in the units' descriptions, the installer's output
and `agent-sessions doctor`. The unit names stay `agent-sessions`.

## Brand it

- **Settings → General → Brand**: name, short name, tagline, the source link, the logo kit, the
  accent colour per theme, links, the link-preview image and the wording, with a live preview.
  **Export brand pack** and **Import brand pack** move a brand between decks.
  The top bar shows your lockup on a computer and your square mark on narrow screens and phones.
  An empty logo or colour field shows the default it falls back to. Until you change the name,
  tagline, links, colours or a logo, the deck keeps BattleLab's own logos and icon, even after
  you save HQ settings or the wording.
- **Settings → AI → HQ → Contacts**: your own HQ contacts (portrait, looping video, personality,
  voice), and whether BattleLab's Generals stay.
- **Make it yours**: a short wizard a white-label deck opens once, also in the operator menu.
- **Neutral wording** ([Settings → Brand](/guide/settings)): the app and HQ say your display name,
  contacts and workspace instead of Commander, Generals and deck. Some screens still use the
  BattleLab words while their text is prepared for it (the rest of #2662, coming).

A **brand pack** is a folder (`brand.toml`, `kit/`, `og.png`, `hq/`, `trust/`) in the same format
the app exports. Set `managed = true` in it to make the brand read-only in the app. A pack's own
manual pages (`docs/`) are coming with
#2663.

## The installed app

An installed deck (on a phone's home screen, or as its own window on a computer) keeps a copy of
its page and of your brand's files on the device. It opens with your name, icon and colours, also
offline, and its notifications show your icon. After a brand change, the next time the app opens it
reloads once and shows the new brand. If you already started typing, it switches in place instead.
Offline, it shows the last brand it downloaded completely. The browser refreshes the name and icon
your phone or computer shows for the installed app on its own schedule, which can take a while.

## Your own services

A renamed deck, or any deck with a pack, never reaches a service BattleLab runs: the relay, the
gallery, the plugin feed, update checks and analytics are off until the pack points each at your
own service in `[endpoints]`, with the trust root that signs it in `trust/`. A deck that keeps the
BattleLab name and has no pack keeps BattleLab's services and updates, whatever else you save on
the Brand page. When updates are off, Settings → Updates says so. Settings → About → Services shows what this deck reaches and who runs it. The loader requires the pack to be owned by
the service user or root and not group- or world-writable. A root-owned, read-only pack also keeps
the trust roots safe from the service user itself.

## Licence duties

The code is AGPL-3.0-or-later, and the BattleLab name and logo are a trademark the licence doesn't
grant. A renamed deck must:

- link to the source it runs, **with your changes** (`links.source_url`, AGPL-3.0 §13);
- keep the "based on BattleLab" attribution, which can't be turned off;
- not use BattleLab's name or logo as its own.

The attribution is in Settings → About, and under the card on the sign-in, two-step, change
password and device-link pages: "*Your name* is based on BattleLab · Source", the Source link
being your `links.source_url`. A renamed deck also drops BattleLab's own links: the setup and Usage
analytics pages link to your `links.docs` (none if you leave it empty), and What's new shows no
BattleLab release notes, only which release the deck is based on.

The guide's
[Licence duties](https://github.com/teriansilva/agent-sessions/blob/main/docs/whitelabel.md#licence-duties)
section explains each.
