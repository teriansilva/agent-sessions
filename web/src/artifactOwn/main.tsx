import { I18nProvider } from "@lingui/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import "../index.css";
import { bootWording, PageBrandProvider } from "../app/brand";
import { ArtifactViewer } from "../artifact/ArtifactViewer";
import { bootLanguage } from "../lib/i18n/boot";
import { AUTO, readStoredLanguage, resolveLanguage } from "../lib/i18n/languages";
import { activateLanguage, i18n } from "../lib/i18n/runtime";
import { setNeutralWording } from "../lib/i18n/translate";
import { bootPageTheme } from "../theme/applyTheme";
import { applyMotion, prefersReducedMotion, resolveMotion } from "../theme/motion";
import { OwnShare } from "./OwnShare";

/** The operator's own artifact view (#2270): `artifact-own.html`, served at
 *  `/artifacts/o/<view token>/`.
 *
 *  The same page as a public link's (`artifact/main.tsx`) with Share in its header. It is its own
 *  entry because Share is operator code: the API client, the session cookie, the CSRF token. The
 *  public bundle must never hold those (`artifactBundle.test.ts`), so the two never share more than
 *  `ArtifactViewer` itself. The artifact stays framed as an opaque origin here too. */
bootPageTheme();
applyMotion(resolveMotion("system", prefersReducedMotion()));
setNeutralWording(bootWording());
// The operator's language, as the app last showed it on this device; else the browser's.
const languageReady =
  readStoredLanguage() === null ? activateLanguage(resolveLanguage(AUTO)).catch(() => {}) : bootLanguage();

const paint = () =>
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <I18nProvider i18n={i18n}>
        <PageBrandProvider>
          <BrowserRouter>
            <ArtifactViewer actions={(meta) => <OwnShare back={meta.back} />} />
          </BrowserRouter>
        </PageBrandProvider>
      </I18nProvider>
    </StrictMode>,
  );
if (languageReady) void languageReady.then(paint);
else paint();
