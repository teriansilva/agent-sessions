/** Project → Session defaults (#2143): what a NEW session in this project starts with (#1508) and
 *  the project's artifacts default (#1932 P2), drafted together and written by ONE save bar.
 *
 *  The bar spans two stores and two writes (`PATCH /api/projects/{pid} {launch_defaults}` and
 *  `PUT /api/artifacts/activation`) that are not one transaction, so it never claims more than the
 *  server confirmed: on a partial success the written half becomes the saved state, the failed
 *  half stays unsaved with its error in place, and the bar keeps offering Save for what is left. */
import { useCallback, useEffect, useState } from "react";
import { ActivationControl } from "../../components/artifacts/ActivationControl";
import { Callsign, Panel } from "../../components/hud/Panel";
import { Led } from "../../components/hud/Meters";
import { ProjectSessionDefaults } from "../../components/projects/ProjectSessionDefaults";
import action from "../../components/ui/actionButton.module.css";
import { api, ApiError } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { cleanLaunchDefaults } from "../../lib/launchDefaults";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import type { ArtifactMode } from "../../types/artifacts";
import type { LaunchDefaults } from "../../types/api";
import { ReadFailed } from "./ProjectBits";
import { readError } from "./projectsData";
import styles from "./projects.module.css";

const same = (a: LaunchDefaults, b: LaunchDefaults) =>
  JSON.stringify(cleanLaunchDefaults(a)) === JSON.stringify(cleanLaunchDefaults(b));

function errMessage(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

export function ProjectDefaults({ entity, onSaved }: { entity: ProjectPickerEntity; onSaved: () => Promise<unknown> }) {
  const t = useT();
  // What the server holds (`saved*`) and what the operator is editing (`draft*`), per store.
  const [savedLaunch, setSavedLaunch] = useState<LaunchDefaults>(entity.launch_defaults ?? {});
  const [draft, setDraft] = useState<LaunchDefaults>(entity.launch_defaults ?? {});
  // The counted roster can bring newer defaults. Keep an edit already in progress.
  const [seenLaunch, setSeenLaunch] = useState(entity.launch_defaults);
  if (seenLaunch !== entity.launch_defaults) {
    setSeenLaunch(entity.launch_defaults);
    if (same(draft, savedLaunch)) setDraft(entity.launch_defaults ?? {});
    setSavedLaunch(entity.launch_defaults ?? {});
  }
  // The artifacts default lives in its own store and is read here; unreadable is said in place
  // (never a guessed "off").
  const [artifacts, setArtifacts] = useState<{ saved: ArtifactMode | null; draft: ArtifactMode | null } | null>(null);
  const [artifactsError, setArtifactsError] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const [launchError, setLaunchError] = useState<Said | null>(null);
  const [saveArtifactsError, setSaveArtifactsError] = useState<Said | null>(null);
  const [status, setStatus] = useState<Said>("");

  const readArtifacts = useCallback(() => {
    let live = true;
    api
      .artifactActivation("project", entity.id)
      .then((a) => live && setArtifacts({ saved: a.mode, draft: a.mode }))
      .catch((e) => live && setArtifactsError(readError(e, keep("projectSettings.defaults.artifactsStore"))));
    return () => {
      live = false;
    };
  }, [entity.id]);
  useEffect(() => readArtifacts(), [readArtifacts]);

  const launchDirty = !same(draft, savedLaunch);
  const artifactsDirty = !!artifacts && artifacts.draft !== artifacts.saved;
  const dirty = launchDirty || artifactsDirty;

  const save = async () => {
    setBusy(true);
    setStatus("");
    setLaunchError(null);
    setSaveArtifactsError(null);
    let launchOk = !launchDirty;
    if (launchDirty) {
      try {
        await api.patchProject(entity.id, { launch_defaults: draft });
        setSavedLaunch(draft);
        launchOk = true;
      } catch (e) {
        setLaunchError(errMessage(e, keep("projectSettings.defaults.launchFailed")));
      }
    }
    // Retire the pre-save count as soon as PATCH succeeds. Otherwise it can replace
    // the now-clean launch draft while the independent artifacts write is pending.
    const refresh = launchDirty && launchOk ? onSaved().catch(() => {}) : null;
    let artifactsOk = !artifactsDirty;
    if (artifactsDirty && artifacts) {
      try {
        await api.setArtifactActivation("project", entity.id, artifacts.draft);
        setArtifacts({ ...artifacts, saved: artifacts.draft });
        artifactsOk = true;
      } catch (e) {
        const msg = errMessage(e, keep("projectSettings.defaults.artifactsFailed"));
        // A partial success says which half landed: never "saved" for the half that did not.
        setSaveArtifactsError(
          launchDirty && launchOk ? keep("projectSettings.defaults.partial", { reason: msg }) : msg,
        );
      }
    }
    if (refresh) await refresh;
    setBusy(false);
    if (launchOk && artifactsOk) setStatus(keep("projectSettings.defaults.saved"));
  };
  const cancel = () => {
    setDraft(savedLaunch);
    if (artifacts) setArtifacts({ ...artifacts, draft: artifacts.saved });
    setLaunchError(null);
    setSaveArtifactsError(null);
    setStatus("");
  };
  const what = [
    launchDirty && t("projectSettings.defaults.whatLaunch"),
    artifactsDirty && t("projectSettings.defaults.whatArtifacts"),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className={styles.body}>
      <Panel tone="quiet" className={styles.panel} aria-labelledby="defaults-h">
        <Callsign as="h2" id="defaults-h" title={t("projectSettings.defaults.agentTitle")} />
        <section aria-label={t("projectSettings.defaults.sectionLabel", { name: entity.name })}>
          <ProjectSessionDefaults
            value={draft}
            onChange={(next) => {
              setDraft(next);
              setStatus("");
            }}
            disabled={busy}
          />
        </section>
        {launchError && (
          <p className="nj-error" role="alert" data-testid="defaults-save-error">
            {said(t, launchError)}
          </p>
        )}
      </Panel>
      <Panel tone="quiet" className={styles.panel} aria-labelledby="artifacts-h">
        <Callsign as="h2" id="artifacts-h" title={t("projectSettings.defaults.artifactsTitle")} />
        {artifacts ? (
          <ActivationControl
            value={artifacts.draft}
            onChange={(m) => {
              setArtifacts({ ...artifacts, draft: m });
              setStatus("");
            }}
            label={t("projectSettings.defaults.mode")}
            note={t("projectSettings.defaults.modeNote")}
            busy={busy}
            source={t("projectSettings.defaults.modeSource")}
            clearLabel={t("projectSettings.defaults.clear")}
            testId="project-artifacts-default"
          />
        ) : artifactsError ? (
          <ReadFailed
            title={t("projectSettings.defaults.artifactsReadFailed")}
            detail={t("projectSettings.defaults.artifactsReadFailedDetail", { error: said(t, artifactsError) })}
            onRetry={() => {
              setArtifactsError(null);
              readArtifacts();
            }}
            testId="artifacts-read-failed"
          />
        ) : (
          <p className={styles.quiet}>{t("projectSettings.defaults.reading")}</p>
        )}
        {saveArtifactsError && (
          <p className="nj-error" role="alert" data-testid="artifacts-save-error">
            {said(t, saveArtifactsError)}
          </p>
        )}
      </Panel>
      {dirty ? (
        <div className={`nj-frame-sm ${styles.savebar}`} data-testid="defaults-savebar">
          <span className={styles.led}>
            <Led tone="draft" /> {t("projectSettings.defaults.unsaved")}
          </span>
          <span className={styles.what}>{what}</span>
          <button type="button" className={`${action.ghost} ${action.compact}`} disabled={busy} onClick={cancel}>
            {t("projectSettings.defaults.cancel")}
          </button>
          <button
            type="button"
            className={`${action.primary} ${action.compact}`}
            disabled={busy}
            onClick={() => void save()}
          >
            {t("projectSettings.defaults.save")}
          </button>
        </div>
      ) : (
        status && (
          <p className={styles.quiet} role="status">
            {said(t, status)}
          </p>
        )
      )}
    </div>
  );
}
