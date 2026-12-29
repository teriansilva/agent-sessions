import "@testing-library/jest-dom";
import { configure } from "@testing-library/react";
import { beforeEach } from "vitest";

import { setRoster } from "../app/engineRoster";
import { loadLanguagesWhole } from "../lib/i18n/runtime";
import { primeHqRoster } from "../components/hq/hqRosterStore";
import type { EngineInfo } from "../types/api";
import hqRoster from "./hqRoster.fixture.json";
import fixture from "./roster.fixture.json";

// `findBy…` and `waitFor` give up after 1 s by default. A lazily loaded chunk (the German catalog)
// takes longer on a loaded runner; a passing wait returns as soon as it holds, so this costs nothing.
configure({ asyncUtilTimeout: 4_000 });

// Every test renders agents from the roster GENERATED from the manifests (#853 P4) —
// `tests/test_web_roster_fixture.py` fails if it drifts. A test about the not-yet-loaded or an
// unusual roster calls `resetRoster()` / `setRoster(...)` itself.
// A component test activates German and then renders, so a language loads whole there, as every
// build did before per-screen loading (#2614). `runtime.test.ts` turns it off to test the
// per-screen behaviour; the real-browser specs run the build's.
loadLanguagesWhole(true);

beforeEach(() => {
  setRoster(fixture.engines as EngineInfo[], fixture.problems);
  // HQ's roster (#2634 W3) is the server's; every test starts from the stock one it serves
  // (generated, pinned by `tests/test_web_hq_roster_fixture.py`). A test about another roster
  // primes its own.
  primeHqRoster(hqRoster);
});
