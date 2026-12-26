/** The public viewers' language (#2614 L1): the visitor's browser chooses it, nothing of the
 *  operator's does, and only public namespaces load. */
import { afterEach, expect, test, vi } from "vitest";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { LANGUAGE_STORAGE_KEY } from "./languages";
import PUBLIC_NAMESPACES from "./publicNamespaces.json";
import { activateLanguage, resetI18nForTests } from "./runtime";
import { i18n, startVisitorLanguage, t, visitorLanguage } from "./viewer";

const ID = "publicPage.test.hello";
const de = (msg: string) => () => Promise.resolve({ "test.hello": compileMessage(msg) });

afterEach(() => {
  resetI18nForTests();
  localStorage.clear();
  document.cookie = "agent_sessions=; max-age=0; path=/";
  document.documentElement.lang = "en";
  vi.restoreAllMocks();
});

test("the browser's languages choose: the first shipped one, else English", () => {
  expect(visitorLanguage(["de-AT", "en"])).toBe("de");
  expect(visitorLanguage(["fr-FR", "de"])).toBe("de");
  expect(visitorLanguage(["xx", "yy"])).toBe("en");
  expect(visitorLanguage([])).toBe("en");
});

test("the operator's stored language and cookie choose nothing", async () => {
  // The operator's own browser, opening their own link: the operator app's device cache says
  // German and an admin cookie is set; the browser itself asks for English.
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "de");
  document.cookie = "agent_sessions=operator; path=/";
  const getItem = vi.spyOn(Storage.prototype, "getItem");
  const load = vi.fn(de("Hallo"));
  expect(await startVisitorLanguage(["publicPage"], ["en-US"], { "de/publicPage.json": load })).toBe("en");
  expect(load).not.toHaveBeenCalled();
  expect(getItem).not.toHaveBeenCalled();
  expect(document.documentElement.lang).toBe("en");
});

test("a German browser reads German, laid over English", async () => {
  const load = vi.fn(de("Hallo"));
  expect(await startVisitorLanguage(["publicPage"], ["de-DE"], { "de/publicPage.json": load })).toBe("de");
  expect(load).toHaveBeenCalledTimes(1);
  expect(i18n.locale).toBe("de");
  expect(t(ID)).toBe("Hallo");
  expect(document.documentElement.lang).toBe("de");
});

test("a catalog that fails leaves the page in English", async () => {
  const fail = () => Promise.reject(new Error("offline"));
  expect(await startVisitorLanguage(["publicPage"], ["de"], { "de/publicPage.json": fail })).toBe("en");
  expect(i18n.locale).toBe("en");
  expect(document.documentElement.lang).toBe("en");
});

test("only public namespaces load", async () => {
  await expect(startVisitorLanguage(["settings"], ["de"], {})).rejects.toThrow(/not a public namespace/);
  expect(PUBLIC_NAMESPACES).not.toContain("app");
  expect(PUBLIC_NAMESPACES).not.toContain("shell");
});

test("every public namespace has a German catalog the build can serve", async () => {
  const { default: files } = await import("virtual:i18n-public-catalogs");
  for (const ns of PUBLIC_NAMESPACES) expect(Object.keys(files)).toContain(`de/${ns}.json`);
  // …and nothing else: the viewers' map never lists an operator namespace.
  expect(Object.keys(files).filter((k) => !PUBLIC_NAMESPACES.includes(k.split("/")[1].replace(/\.json$/, "")))).toEqual([]);
});

test("a catalog that lands after the page handed the language over changes nothing", async () => {
  // Hermes review 10610: the connect page mounts the operator app, whose runtime shares this
  // Lingui instance. The operator's English is active by the time a slow German catalog lands.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let owns = true;
  const load = async () => {
    await held;
    return { "test.hello": compileMessage("Hallo") };
  };
  const started = startVisitorLanguage(["publicPage"], ["de-DE"], { "de/publicPage.json": load }, () => owns);
  owns = false;
  await activateLanguage("en");
  release();
  expect(await started).toBe("en");
  expect(i18n.locale).toBe("en");
  expect(t(ID)).not.toBe("Hallo");
  expect(document.documentElement.lang).not.toBe("de");
});
