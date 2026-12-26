/** Settings → About → Edition (#2858): switch the white-label edition on and off in the app.
 *
 *  The server decides everything (`GET` / `PUT /api/brand/edition`): whether the switch is locked
 *  (an explicit `AGENT_SESSIONS_EDITION`, a mounted pack), whether switching back changes what the
 *  deck shows (`customised`), and the switch itself, one transaction like a brand save. A choice
 *  applies at once; then the config is re-read, so the nav, the brand and every page follow in
 *  this tab without a reload (the cache contract of #2827 applies the new hash in place). Only a
 *  switch back to BattleLab from a customised brand asks first, naming what returns; nothing is
 *  deleted, so it is not a destructive confirm. */
import { Lock, Palette } from "lucide-react";
import { useEffect, useState } from "react";

import { useBrand } from "../../app/brand";
import { useConfigReload } from "../../app/config";
import { api, ApiError } from "../../lib/api";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import page from "../../routes/Settings.module.css";
import type { BrandEdition, Edition } from "../../types/brandEditor";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { BUILTIN_NAME } from "./brandForm";
import s from "./BrandSettings.module.css";
import { useMakeItYours } from "./MakeItYoursContext";

type Note = { kind: "ok" | "err"; text: string };

/** The refusal's own words: `{locked, message}` (409) or `{field, message}` (422). */
function reasonOf(e: unknown): string {
  const detail = e instanceof ApiError ? (e.record as { detail?: unknown } | undefined)?.detail : undefined;
  if (detail && typeof detail === "object" && typeof (detail as { message?: unknown }).message === "string") {
    return (detail as { message: string }).message;
  }
  return typeof detail === "string" ? detail : "";
}

export function EditionCard() {
  const t = useT();
  const product = useBrand();
  const reloadConfig = useConfigReload();
  const openWizard = useMakeItYours();
  const [state, setState] = useState<BrandEdition | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  /** The radio that asked for the confirmation (focus goes back to it), while it is open. */
  const [confirming, setConfirming] = useState<HTMLElement | null>(null);

  // Read on open and whenever the brand changes (a switch or a save here or in another tab).
  useEffect(() => {
    let live = true;
    api.brandEdition().then(
      (r) => {
        if (!live) return;
        setState(r);
        setFailed(false);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [product.hash]);

  const upstream = BUILTIN_NAME;

  const apply = async (edition: Edition) => {
    setBusy(true);
    setNote(null);
    try {
      const r = await api.setBrandEdition(edition);
      setState(r.edition);
      if (!(await reloadConfig())) {
        // Switched on the server; only this tab's read of it failed (or was overtaken).
        setNote({ kind: "err", text: t("settings.about.edition.savedNotShown") });
        return;
      }
      const name = r.brand?.name ?? product.name;
      if (edition === "whitelabel" && r.brand?.problem) {
        // Switched, as a start would: the saved brand is skipped, services off, until it is fixed.
        setNote({ kind: "err", text: t("settings.about.edition.savedOnProblem", { upstream, problem: r.brand.problem }) });
        return;
      }
      setNote({
        kind: "ok",
        text:
          edition === "battlelab"
            ? t("settings.about.edition.savedOff", { upstream })
            : r.edition.renamed
              ? t("settings.about.edition.savedOnRenamed", { product: name })
              : t("settings.about.edition.savedOn", { upstream }),
      });
    } catch (e) {
      const installError = e instanceof ApiError ? (e.record as { install_error?: unknown } | undefined)?.install_error : undefined;
      if (typeof installError === "string") {
        // Committed on disk, not running yet: the next start runs it.
        setNote({ kind: "err", text: t("settings.about.edition.installError", { reason: installError }) });
      } else {
        const reason = reasonOf(e);
        setNote({
          kind: "err",
          text: reason ? t("settings.about.edition.failed", { reason }) : t("settings.about.edition.failedUnknown"),
        });
      }
      // The server's view again (a lock that appeared, a switch made elsewhere).
      api.brandEdition().then(setState, () => setFailed(true));
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  const choose = (edition: Edition, trigger: HTMLElement) => {
    if (!state || state.locked || busy || edition === state.edition) return;
    if (edition === "battlelab" && state.customised) {
      setConfirming(trigger);
      return;
    }
    void apply(edition);
  };

  const options: [Edition, string, string][] = [
    ["battlelab", upstream, t("settings.about.edition.battlelabDesc", { upstream })],
    ["whitelabel", t("settings.about.edition.whitelabel"), t("settings.about.edition.whitelabelDesc")],
  ];
  const code = (c: string) => <code>{c}</code>;

  return (
    <section className={page.section} aria-labelledby="edition-h" data-testid="about-edition">
      <h2 id="edition-h">{t("settings.about.edition.title")}</h2>
      <p className={page.blurb}>
        {t(state?.locked ? "settings.about.edition.blurbLocked" : "settings.about.edition.blurb")}
      </p>
      {failed && !state && (
        <p className={page.err} role="alert">
          {t("settings.about.edition.unreadable")}
        </p>
      )}
      {state && (
        <>
          <div className={s.styles} role="radiogroup" aria-label={t("settings.about.edition.label")} data-testid="edition-choice">
            {options.map(([edition, label, desc]) => (
              <button
                key={edition}
                type="button"
                role="radio"
                aria-checked={state.edition === edition}
                className={`${s.style} ${state.edition === edition ? s.on : ""}`}
                disabled={busy || state.locked !== null}
                onClick={(e) => choose(edition, e.currentTarget)}
                data-testid={`edition-${edition}`}
              >
                <span className={s.styleName}>{label}</span>
                <span className={s.styleDesc}>{desc}</span>
              </button>
            ))}
          </div>
          {state.locked && (
            <p className={s.lockline} data-testid="edition-locked" data-locked={state.locked}>
              <Lock size={14} aria-hidden="true" />
              <span>
                {state.locked === "environment"
                  ? rich(t("settings.about.edition.lockedEnvironment"), [code])
                  : rich(t("settings.about.edition.lockedPack"), [code])}
              </span>
            </p>
          )}
          <div className={page.hint} data-testid="edition-status">
            {note?.kind === "err" ? (
              <p className={page.err} role="alert">
                {note.text}
              </p>
            ) : (
              <p role="status">
                {note?.text ??
                  (state.edition === "battlelab" && !state.locked ? t("settings.about.edition.offHint") : "")}
              </p>
            )}
            {state.edition === "whitelabel" && openWizard && (
              <button type="button" className={page.secBtnGhost} onClick={openWizard} data-testid="edition-open-wizard">
                <Palette size={14} aria-hidden="true" /> {t("settings.about.edition.openWizard")}
              </button>
            )}
          </div>
        </>
      )}
      {confirming && (
        <ConfirmDialog
          tag={t("settings.about.edition.confirm.tag")}
          title={t("settings.about.edition.confirm.title", { upstream })}
          confirmLabel={t("settings.about.edition.confirm.go", { upstream })}
          busy={busy}
          returnFocusTo={confirming}
          onCancel={() => setConfirming(null)}
          onConfirm={() => void apply("battlelab")}
          markers={{ dialog: { "data-testid": "edition-confirm" }, confirm: { "data-testid": "edition-confirm-go" } }}
        >
          <p>{t("settings.about.edition.confirm.lead", { upstream })}</p>
          <ul>
            <li>{t("settings.about.edition.confirm.identity", { upstream })}</li>
            <li>{t("settings.about.edition.confirm.generals")}</li>
            <li>{t("settings.about.edition.confirm.services", { upstream })}</li>
          </ul>
          <p>{t("settings.about.edition.confirm.kept", { product: product.name })}</p>
        </ConfirmDialog>
      )}
    </section>
  );
}
