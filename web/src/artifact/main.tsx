import { I18nProvider } from "@lingui/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../index.css";
import { PageBrandProvider } from "../app/brand";
import { i18n, startVisitorLanguage } from "../lib/i18n/viewer";
import { bootPageTheme } from "../theme/applyTheme";
import { applyMotion, prefersReducedMotion, resolveMotion } from "../theme/motion";
import { ArtifactViewer } from "./ArtifactViewer";

/** The public artifact viewer's entry (#2068): `artifact.html`, served at `/artifacts/p/<id>/`.
 *
 *  Its own small bundle, like the session-share and reply viewers: no service worker, no operator
 *  session, no cookie. It reads the link's `~meta` and frames the artifact's `~/` content in a
 *  sandbox; a password link (#2217) first posts `~unlock` and frames `~u/<token>/` instead.
 *  `artifactBundle.test.ts` keeps it that way. */
bootPageTheme();
applyMotion(resolveMotion("system", prefersReducedMotion()));
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <PageBrandProvider>
        <ArtifactViewer />
      </PageBrandProvider>
    </I18nProvider>
  </StrictMode>,
);
// The visitor's own language (#2614 L1), after the first paint: the page never waits for it.
void startVisitorLanguage(["publicPage", "artifactViewer"]);
