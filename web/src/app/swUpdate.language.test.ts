import { afterEach, expect, test, vi } from "vitest";

/** The worker's first control asks for the active language once more, so the worker keeps it
 *  (#2614 L0); a later swap does not. */

const keepActiveLanguage = vi.fn(async () => {});
vi.mock("../lib/i18n/runtime", () => ({ keepActiveLanguage }));

afterEach(() => {
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

test("the first claim keeps the active language; a swap does not ask again", async () => {
  const listeners: Record<string, (() => void)[]> = {};
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      controller: null,
      addEventListener: (type: string, cb: () => void) => {
        (listeners[type] ??= []).push(cb);
      },
    },
  });
  const mod = await import("./swUpdate");
  void mod.initSWUpdates();
  expect(keepActiveLanguage).not.toHaveBeenCalled();
  listeners["controllerchange"]?.forEach((cb) => cb()); // first claim after install
  expect(keepActiveLanguage).toHaveBeenCalledTimes(1);
  listeners["controllerchange"]?.forEach((cb) => cb()); // a swap: the new worker serves the same cache
  expect(keepActiveLanguage).toHaveBeenCalledTimes(1);
});
