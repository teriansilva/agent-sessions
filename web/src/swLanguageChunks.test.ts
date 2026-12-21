import { describe, expect, test } from "vitest";
import { isLanguageChunk, LANGUAGE_CACHE, serveLanguageChunk } from "./swLanguageChunks";

/** A Cache API stand-in: keyed by URL, keys in insertion order, as browsers keep them. */
function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  const storage = {
    async open(name: string) {
      const m = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, m);
      return {
        async match(req: Request) {
          return m.get(req.url)?.clone();
        },
        async put(req: Request, res: Response) {
          m.delete(req.url);
          m.set(req.url, res);
        },
        async keys() {
          return [...m.keys()].map((u) => new Request(u));
        },
        async delete(req: Request) {
          return m.delete(req.url);
        },
      };
    },
  } as unknown as CacheStorage;
  return { storage, urls: () => [...(stores.get(LANGUAGE_CACHE)?.keys() ?? [])] };
}

const json = (body: string) => new Response(body, { status: 200, headers: { "content-type": "application/json" } });
const ORIGIN = "https://deck.example.com";
const chunk = (name: string) => new Request(`${ORIGIN}/assets/i18n/de/${name}.json`);

describe("the language chunk cache", () => {
  test("only this origin's language chunks are routed here", () => {
    expect(isLanguageChunk(new URL(`${ORIGIN}/assets/i18n/de/shell-abc.json`), ORIGIN)).toBe(true);
    expect(isLanguageChunk(new URL(`${ORIGIN}/assets/shell-abc.json`), ORIGIN)).toBe(false);
    expect(isLanguageChunk(new URL(`${ORIGIN}/assets/i18n/de/shell-abc.js`), ORIGIN)).toBe(false);
    expect(isLanguageChunk(new URL("https://cdn.example.com/assets/i18n/de/shell-abc.json"), ORIGIN)).toBe(false);
  });

  test("a chunk is fetched once, then served from the cache", async () => {
    const { storage, urls } = fakeCaches();
    let fetches = 0;
    const fetchFn = async () => (fetches++, json("{}"));
    expect(await (await serveLanguageChunk(chunk("shell-1"), storage, fetchFn)).text()).toBe("{}");
    expect(await (await serveLanguageChunk(chunk("shell-1"), storage, fetchFn)).text()).toBe("{}");
    expect(fetches).toBe(1);
    expect(urls()).toEqual([`${ORIGIN}/assets/i18n/de/shell-1.json`]);
  });

  test("a 404 (a build that is gone) or an HTML answer is passed on and never stored", async () => {
    const { storage, urls } = fakeCaches();
    const gone = await serveLanguageChunk(chunk("shell-old"), storage, async () => new Response("", { status: 404 }));
    expect(gone.status).toBe(404);
    const html = await serveLanguageChunk(chunk("shell-old"), storage, async () =>
      new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    expect(html.headers.get("content-type")).toBe("text/html");
    expect(urls()).toEqual([]);
    // Asked again once the server has it: the page recovers.
    const ok = await serveLanguageChunk(chunk("shell-old"), storage, async () => json("ok"));
    expect(await ok.text()).toBe("ok");
    expect(urls()).toHaveLength(1);
  });

  test("a network failure reaches the page, so it can fall back to English and ask again", async () => {
    const { storage } = fakeCaches();
    await expect(serveLanguageChunk(chunk("shell-1"), storage, () => Promise.reject(new TypeError("offline")))).rejects.toThrow(
      "offline",
    );
  });

  test("the cache is bounded: the oldest chunks go first", async () => {
    const { storage, urls } = fakeCaches();
    for (const n of [1, 2, 3, 4]) await serveLanguageChunk(chunk(`ns-${n}`), storage, async () => json(String(n)), 3);
    expect(urls().map((u) => u.split("/").at(-1))).toEqual(["ns-2.json", "ns-3.json", "ns-4.json"]);
  });
  test("a cache that can't be opened, read or written is a miss: the download still answers", async () => {
    const refused = (what: "open" | "match" | "put") =>
      ({
        async open() {
          if (what === "open") throw new DOMException("refused", "SecurityError");
          return {
            async match() {
              if (what === "match") throw new DOMException("broken", "UnknownError");
              return undefined;
            },
            async put() {
              throw new DOMException("full", "QuotaExceededError");
            },
            async keys() {
              return [];
            },
            async delete() {
              return false;
            },
          };
        },
      }) as unknown as CacheStorage;
    for (const what of ["open", "match", "put"] as const) {
      const calls: string[] = [];
      const res = await serveLanguageChunk(chunk("shell-1"), refused(what), async (r) => {
        calls.push(r.url);
        return json("de");
      });
      expect(await res.text(), what).toBe("de");
      expect(calls, what).toHaveLength(1);
    }
  });
});
