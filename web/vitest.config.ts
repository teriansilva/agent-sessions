import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { i18nCatalogs } from "./src/lib/i18n/catalogPlugin";

// Unit + component tests (vitest + jsdom + RTL). The Playwright e2e specs in
// e2e/ are excluded — they run via `npm run test:e2e`, not here.
export default defineConfig({
  // Tests read the catalogs as the app ships them: compiled (#2614).
  plugins: [i18nCatalogs(), react()],
  // Tests run as an unstamped build (#661) — the hook accepts an injected version where a
  // test needs a stamped one. The PWA plugin's virtual module doesn't exist under vitest,
  // so it resolves to a no-op stub.
  define: {
    __APP_VERSION__: JSON.stringify("dev"),
  },
  resolve: {
    alias: {
      "virtual:pwa-register": new URL("./src/lib/pwaRegisterStub.ts", import.meta.url).pathname,
    },
  },
  test: {
    // Each CI job shares the host with other checks and live agents (#1016). Vitest's
    // CPU-count default permits 63 workers here; bound this suite's processes without
    // changing its assertions or retries. The CLI can override for profiling.
    maxWorkers: 4,
    // Deadlines for a loaded runner, not for the code: a test that types into a form took over
    // the default 5 s there, and each such red costs a full CI round.
    testTimeout: 15_000,
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
    include: ["src/**/*.{test,spec}.{ts,tsx}", "visual/**/*.{test,spec}.{ts,tsx}"],
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
  },
});
