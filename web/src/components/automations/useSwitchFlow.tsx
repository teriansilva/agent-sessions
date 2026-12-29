/** "Switch to API client" (#1728 Phase 2): the fresh-consent sheet naming the new client, its
 *  model and its permission mode; Confirm saves through the ordinary validated `PATCH`, and an
 *  enabled automation then gets the server's own consent dialog (its lines, its digest). The
 *  terminal's permission grant is never carried over. Shared by the list and the editor. */
import { useCallback, useState } from "react";

import { engineLabel } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import {
  SCOPE_MOVED_NOTE,
  consentFromError,
  reconsent,
  switchBody,
} from "../../lib/automations";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Automation, ConsentRequired } from "../../types/automations";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { ConsentDialog } from "./ConsentDialog";
import styles from "./automations.module.css";
import { errorSaid } from "./errorSaid";

type Phase = { a: Automation; engine: string; consent: ConsentRequired | null };

/** The switch flow: the fresh-consent sheet, then (for an enabled automation) the server's consent
 *  dialog. `onDone` gets the saved automation. Shared by the list and the editor. */
export function useSwitchFlow(onDone: (a: Automation) => void) {
  const t = useT();
  const [phase, setPhase] = useState<Phase | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [returnTo, setReturnTo] = useState<HTMLElement | null>(null);

  const open = useCallback((a: Automation, engine: string) => {
    setReturnTo(document.activeElement as HTMLElement | null);
    setError(null);
    setPhase({ a, engine, consent: null });
  }, []);
  const close = useCallback(() => {
    setPhase(null);
    setError(null);
  }, []);

  const save = useCallback(
    async (digest?: string) => {
      if (!phase) return;
      const body = switchBody(phase.a, phase.engine);
      if (!body) {
        setError(keep("automations.switch.notSession"));
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const a = await api.patchAutomation(phase.a.id, {
          ...body,
          ...(digest ? { consent: true, scope_digest: digest } : {}),
        });
        setPhase(null);
        onDone(a);
      } catch (e) {
        const need = consentFromError(e);
        if (need) {
          // An enabled automation: the server's own scope lines and digest, asked once more.
          setPhase((p) => (p ? { ...p, consent: digest ? reconsent(need, p.consent) : need } : p));
          setError(digest ? SCOPE_MOVED_NOTE : null);
        } else if (e instanceof ApiError && e.status === 409) {
          setError(keep("automations.switch.changed", { message: e.message }));
        } else {
          setError(errorSaid(e, keep("automations.switch.failed")));
        }
      } finally {
        setBusy(false);
      }
    },
    [phase, onDone],
  );

  let dialog = null;
  if (phase && phase.consent) {
    dialog = (
      <ConsentDialog
        name={phase.a.name}
        mode="save"
        consent={phase.consent}
        busy={busy}
        error={error}
        onCancel={close}
        onConfirm={(d) => void save(d)}
        returnFocusTo={returnTo}
      />
    );
  } else if (phase) {
    const from = phase.a.action?.kind === "start_session" ? phase.a.action.engine : "";
    dialog = (
      <ConfirmDialog
        tag={t("automations.switch.tag")}
        title={t("automations.switch.title", { name: phase.a.name, agent: engineLabel(phase.engine) })}
        confirmLabel={t("automations.switch.confirm")}
        busy={busy}
        onCancel={close}
        onConfirm={() => void save()}
        returnFocusTo={returnTo}
        markers={{
          dialog: { "data-testid": "automation-switch-sheet" },
          confirm: { "data-testid": "automation-switch-confirm" },
        }}
      >
        <p>{t("automations.switch.body")}</p>
        <dl className={styles.switchFacts} data-testid="automation-switch-facts">
          <dt>{t("automations.switch.runs")}</dt>
          <dd>
            <s>{engineLabel(from)}</s> → <b>{engineLabel(phase.engine)}</b>
          </dd>
          <dt>{t("automations.switch.model")}</dt>
          <dd>{t("automations.switch.modelValue")}</dd>
          <dt>{t("automations.switch.permissions")}</dt>
          <dd>{t("automations.switch.permissionsValue")}</dd>
        </dl>
        {phase.a.enabled && (
          <p>{t("automations.switch.enabledNext")}</p>
        )}
        {error && (
          <p className={styles.error} role="alert" data-testid="automation-switch-error">
            {said(t, error)}
          </p>
        )}
      </ConfirmDialog>
    );
  }
  return { open, dialog };
}
