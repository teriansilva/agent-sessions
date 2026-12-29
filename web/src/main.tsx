import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./app/App.tsx";
import { bootTheme } from "./theme/applyTheme";
import { bootAccent } from "./theme/applyAccent";
import { bootMotion } from "./theme/motion";
import { initSWUpdates } from "./app/swUpdate";
import { HandoffStub } from "./components/links/HandoffStub";
import { isStandalone, peekBootEntry } from "./lib/bootEntry";
import { offerLink } from "./lib/linkHandoff";
import { bootLanguage } from "./lib/i18n/boot";
import { setNeutralWording } from "./lib/i18n/translate";
import { bootWording } from "./app/brand";
import { watchInteraction } from "./app/brandWorker";

// From the first script on: once the operator pressed, tapped or typed, a brand change is applied
// in place, never by a reload (#2551 W1, brandWorker.ts).
watchInteraction();

// Re-apply the device-cached theme, accent and motion mode in case the inline pre-paint script in
// index.html was stripped (e.g. a strict CSP). No-op when it already ran (same values).
bootTheme();
bootAccent();
bootMotion();

// Explicit SW registration + update checks (#661) — replaces the injected registerSW.js
// (vite.config sets injectRegister: null) so a long-lived tab actually notices releases.
void initSWUpdates();

// The UI language (#2614): `<html lang>` from the device cache, and a cached non-English language
// loaded before the first render (bounded), so the app doesn't paint in English first.
const languageReady = bootLanguage();
// The brand's wording style (#2551 W4), from the page or this device's last brand, before paint.
setNeutralWording(bootWording());

const root = createRoot(document.getElementById("root")!);
const paintApp = () =>
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
// English (the default, and every test) renders synchronously, as before.
const renderApp = () => (languageReady ? void languageReady.then(paintApp) : paintApp());

// A tab opened ON a session or mission link first offers it to a BattleLab tab that is already
// open (#1232), and becomes a short "opened there" page when one takes it. The installed app
// skips this: `launch_handler` already routes the link into its existing window. The offer waits
// at most `HANDOFF_WAIT_MS`; with no other tab it falls through to booting here, as before.
const bootEntry = isStandalone() ? null : peekBootEntry();
if (bootEntry) {
  void offerLink(bootEntry).then((taken) => {
    if (!taken) return renderApp();
    root.render(
      <StrictMode>
        <HandoffStub entry={bootEntry} onOpenHere={renderApp} />
      </StrictMode>,
    );
  });
} else {
  renderApp();
}
