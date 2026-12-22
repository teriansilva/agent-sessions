import { expect, test, vi } from "vitest";

// A built app's loaders for English it did not ship beside the code (#2614 L1): a namespace whose
// message ids the build's source scan missed is fetched on first use instead of showing its ids.
const fetched = vi.hoisted(() => [] as string[]);
vi.mock("virtual:i18n-english", () => ({
  default: {
    unscanned: async () => {
      fetched.push("unscanned");
      return { greeting: "Welcome" };
    },
  },
}));

test("an English namespace no module brought is fetched on first use, once, and re-renders", async () => {
  vi.resetModules(); // the test setup imported the runtime before the mock
  const { i18n, t } = await import("./runtime");
  const changes = vi.fn();
  const off = i18n.on("change", changes);
  expect(t("unscanned.greeting")).toBe("unscanned.greeting");
  t("unscanned.greeting");
  await vi.waitFor(() => expect(t("unscanned.greeting")).toBe("Welcome"));
  expect(fetched).toEqual(["unscanned"]);
  await vi.waitFor(() => expect(changes).toHaveBeenCalled());
  off();
});
