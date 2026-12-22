import { describe, expect, test } from "vitest";
import { checkCatalogs, englishHash, idsInSource, placeholders } from "./catalogCheck";

const en = {
  "a.hello": "Hello {name}",
  "a.files": "{count, plural, one {# file} other {# files}}",
  "a.squad": "Squad",
  "a.squad_neutral": "Team",
};
async function metaFor(lang: string, cat: Record<string, string>) {
  const source: Record<string, string> = {};
  for (const id of Object.keys(cat)) source[id] = await englishHash(en[id as keyof typeof en]);
  return { [lang]: { source } };
}

describe("checkCatalogs", () => {
  test("a complete, fresh, well-formed translation passes", async () => {
    const pl = {
      "a.hello": "Cześć {name}",
      "a.files": "{count, plural, one {# plik} few {# pliki} many {# plików} other {# pliku}}",
      "a.squad": "Oddział",
      "a.squad_neutral": "Zespół",
    };
    const r = await checkCatalogs({ en, pl }, ["en", "pl"], await metaFor("pl", pl));
    expect(r.errors).toEqual([]);
  });

  test("each rule names what is wrong", async () => {
    const de = {
      "a.hello": "Hallo {nme}",
      "a.files": "{count, plural, one {# Datei} few {# Dateien} other {# Dateien}}",
      "a.extra": "Gibt es nicht",
    };
    const meta = await metaFor("de", { "a.hello": "", "a.files": "" });
    meta.de.source["a.files"] = "000000000000";
    const { errors } = await checkCatalogs({ en, de }, ["en", "de"], meta);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^de a\.hello: placeholders \{nme\} differ from English \{name\}/),
        expect.stringMatching(/^de a\.files: \{count, plural\} needs exactly one\/other; has few/),
        expect.stringMatching(/^de a\.files: stale/),
        expect.stringMatching(/^de a\.extra: not in English/),
        expect.stringMatching(/^de a\.squad: missing/),
        expect.stringMatching(/^de a\.squad: English has a neutral variant, de has none/),
      ]),
    );
  });

  test("English is held to the subset and its own plural categories", async () => {
    const { errors } = await checkCatalogs(
      { en: { "a.x": "{n, plural, one {#} few {#} other {#}}", "a.y": "{n, number}" } },
      ["en"],
    );
    expect(errors).toHaveLength(2);
  });

  test("a translation keeps its English markup tags (rich.tsx renders them as elements)", async () => {
    const en = { "a.b": "<0>Never sent</0>: names" };
    const de = { "a.b": "Nie gesendet: Namen" };
    const meta = { de: { source: { "a.b": await englishHash(en["a.b"]) } } };
    const { errors } = await checkCatalogs({ en, de }, ["en", "de"], meta);
    expect(errors).toEqual(["de a.b: markup (none) differs from English </0><0>"]);
    const ok = await checkCatalogs({ en, de: { "a.b": "<0>Nie gesendet</0>: Namen" } }, ["en", "de"], meta);
    expect(ok.errors).toEqual([]);
  });

  test("keys used in code must exist; unused keys only warn", async () => {
    const r = await checkCatalogs({ en }, ["en"], {}, new Set(["a.hello", "a.squad", "a.nope"]));
    expect(r.errors).toEqual(["en a.nope: used in code, not in English"]);
    expect(r.warnings).toEqual(["en a.files: nothing in the code names it"]);
  });
});

test("placeholders are the message's argument names", () => {
  expect(placeholders("{a} {n, plural, one {{b}} other {#}} {s, select, x {{c}} other {}}")).toEqual(["a", "b", "c", "n", "s"]);
});

test("ids are read from t() calls and <Trans id>", () => {
  expect(idsInSource('t("shell.nav.sessions"); t(`hq.title`, {x}); <Trans id="onboarding.welcome" /> t(dyn)')).toEqual([
    "shell.nav.sessions",
    "hq.title",
    "onboarding.welcome",
  ]);
});

test("ids are read from the runtime t imported as tr and from kept messages, not from other calls ending in t", () => {
  expect(idsInSource('tr("terminal.compose.send"); keep("sidebar.list.reviewDone"); sort("a.b"); attr("x.y"); upkeep("p.q")')).toEqual([
    "terminal.compose.send",
    "sidebar.list.reviewDone",
  ]);
});
