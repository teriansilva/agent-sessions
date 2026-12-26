/** Settings → AI → HQ calls → "Speech on this machine" (#1397 P4).
 *
 *  `agent-sessions voice setup` installs a speech server on the machine BattleLab runs on. This
 *  block says where that stands — not set up, setup failed, stopped, running — and gives the one
 *  command for the next step. **Use this machine** points both speech sides at it SERVER-side: the
 *  server reads the access key from its own file, so the key never reaches this page and is never
 *  asked for. Copy puts the literal command on the clipboard; wrapping on a narrow screen is
 *  visual only. */
import { useCallback, useEffect, useState } from "react";

import { useBrand } from "../app/brand";
import { api, ApiError } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { ConformanceReport, VoiceLocal, VoiceSettings } from "../types/voice";
import { ConformanceReportView } from "./HqCallsReport";
import h from "./HqCallsSettings.module.css";
import styles from "./Settings.module.css";

const SETUP = "agent-sessions voice setup";
const START_UNIT = "systemctl --user start agent-sessions-speech";
const SERVE = "agent-sessions voice serve";
/** Where a failed setup leaves its details (data: the same path in every language). */
const SETUP_LOG = "voice/setup.log";
/** The models `voice/local/use` saves (`routes/voice.py`). */
const LOCAL_MODELS = { stt: "faster-whisper", tts: "kokoro-v1.0" };

type LocalState = "not_set_up" | "failed" | "stopped" | "running";

/** Which of the four states the status is in. A failed setup over a working one is still that
 *  working one (setup is transactional), with the failure named. */
function localState(st: VoiceLocal): LocalState {
  const installed = st.installed.server && st.token;
  if (!installed) return st.last_error ? "failed" : "not_set_up";
  return st.running ? "running" : "stopped";
}

function Command({ cmd, label, testId }: { cmd: string; label: string; testId: string }) {
  const t = useT();
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className={h.cmd} data-testid={testId}>
      <code className={h.cmdText} data-testid={`${testId}-text`}>
        {cmd}
      </code>
      <button
        type="button"
        className={styles.secBtnGhost}
        aria-label={label}
        onClick={() => void copy()}
        data-testid={`${testId}-copy`}
      >
        {copied ? t("hqCalls.local.copied") : t("hqCalls.local.copy")}
      </button>
      <span className="sr-only" role="status">
        {copied ? t("hqCalls.local.copiedStatus") : copied === false ? t("hqCalls.local.copyFailed") : ""}
      </span>
    </div>
  );
}

export function HqCallsLocal({
  switchToLocal,
}: {
  /** "Use this machine", through the settings page's single write queue (it writes the
   *  settings too); the page shows what it stored. */
  switchToLocal: () => Promise<{ settings: VoiceSettings; report: ConformanceReport }>;
}) {
  const t = useT();
  const brand = useBrand();
  const [st, setSt] = useState<VoiceLocal | null>(null);
  const [failedRead, setFailedRead] = useState(false);
  const [busy, setBusy] = useState<"use" | "test" | null>(null);
  const [report, setReport] = useState<ConformanceReport | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: Said } | null>(null);

  const load = useCallback(() => {
    api
      .voiceLocal()
      .then((x) => {
        setSt(x);
        setFailedRead(false);
      })
      .catch(() => setFailedRead(true));
  }, []);
  useEffect(load, [load]);

  if (failedRead && !st) {
    return (
      <section className={styles.section} aria-labelledby="hq-calls-local-h" data-testid="hq-calls-local">
        <h2 id="hq-calls-local-h">{t("hqCalls.local.title")}</h2>
        <p className={styles.err} role="alert">
          {t("hqCalls.local.readFailed")}
        </p>
      </section>
    );
  }
  if (!st) return null;
  const state = localState(st);

  const use = async () => {
    setBusy("use");
    setMsg(null);
    setReport(null);
    try {
      const got = await switchToLocal();
      setReport(got.report);
      setMsg({ ok: true, text: keep("hqCalls.local.switched") });
    } catch (e) {
      const rec = e instanceof ApiError ? (e.record as { report?: ConformanceReport } | undefined) : undefined;
      if (rec?.report) setReport(rec.report);
      setMsg({ ok: false, text: e instanceof ApiError && e.message ? e.message : keep("hqCalls.local.switchFailed") });
    } finally {
      setBusy(null);
      load();
    }
  };

  const test = async () => {
    setBusy("test");
    setMsg(null);
    setReport(null);
    try {
      setReport(
        await api.testVoice({
          stt: { base_url: st.url, model: LOCAL_MODELS.stt },
          tts: { base_url: st.url, model: LOCAL_MODELS.tts },
          voice: st.voices.woman,
        }),
      );
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError && e.message ? e.message : keep("hqCalls.testFailed") });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      className={styles.section}
      aria-labelledby="hq-calls-local-h"
      data-testid="hq-calls-local"
      data-state={state}
    >
      <h2 id="hq-calls-local-h">{t("hqCalls.local.title")}</h2>
      <p className={styles.hint}>{t("hqCalls.local.hint")}</p>
      {state === "not_set_up" ? (
        <div className={h.local}>
          <p className={h.localHead}>
            <span className="nj-stamp">{t("hqCalls.local.notSetUp")}</span>
            <b>{t("hqCalls.local.runOnce", { product: brand.name })}</b>
          </p>
          <Command cmd={SETUP} label={t("hqCalls.local.copySetup")} testId="hq-calls-local-cmd" />
          <p className={styles.hint}>{t("hqCalls.local.download")}</p>
        </div>
      ) : state === "failed" ? (
        <div className={h.local}>
          <p className={h.localHead}>
            <span className="nj-stamp is-down">{t("hqCalls.local.setupFailed")}</span>
            <b data-testid="hq-calls-local-error">{st.last_error}</b>
          </p>
          <p className={styles.hint}>
            {rich(t("hqCalls.local.failedHint", protect({ log: SETUP_LOG })), [(x) => <span className={h.mono}>{x}</span>])}
          </p>
          <Command cmd={SETUP} label={t("hqCalls.local.copySetup")} testId="hq-calls-local-cmd" />
        </div>
      ) : state === "stopped" ? (
        <div className={h.local}>
          <p className={h.localHead}>
            <span className="nj-stamp is-warn">{t("hqCalls.local.stopped")}</span>
            <b>{t("hqCalls.local.stoppedHead")}</b>
          </p>
          <Command
            cmd={st.systemd ? START_UNIT : SERVE}
            label={t("hqCalls.local.copyStart")}
            testId="hq-calls-local-cmd"
          />
          {st.systemd ? (
            <p className={styles.hint}>
              {rich(t("hqCalls.local.noManager", protect({ command: SERVE })), [(x) => <span className={h.mono}>{x}</span>])}
            </p>
          ) : (
            <p className={styles.hint}>{t("hqCalls.local.keepTerminal")}</p>
          )}
        </div>
      ) : (
        <div className={h.local}>
          <p className={h.localHead}>
            <span className="nj-stamp is-ok">{t("hqCalls.local.running")}</span>
            <b>{t("hqCalls.local.runningHead")}</b>
            {st.in_use ? (
              <span className="nj-stamp is-hud" data-testid="hq-calls-local-in-use">
                {t("hqCalls.local.inUse")}
              </span>
            ) : null}
          </p>
          <dl className={h.facts}>
            <div>
              <dt>{t("hqCalls.local.hears")}</dt>
              <dd>{st.stt ? t("hqCalls.local.hearsModelSize", { size: st.stt }) : t("hqCalls.local.hearsModel")}</dd>
            </div>
            <div>
              <dt>{t("hqCalls.local.speaks")}</dt>
              <dd>{t("hqCalls.local.speaksModel")}</dd>
            </div>
            <div>
              <dt>{t("hqCalls.local.voices")}</dt>
              <dd>
                {st.voices.woman} · {st.voices.man}
              </dd>
            </div>
            <div>
              <dt>{t("hqCalls.local.budget")}</dt>
              <dd>{st.limits === "soft" ? t("hqCalls.local.softLimits") : t("hqCalls.local.hardLimits")}</dd>
            </div>
          </dl>
          <div className={styles.cardActions}>
            <button
              type="button"
              className={styles.secBtn}
              onClick={() => void use()}
              disabled={busy !== null}
              data-testid="hq-calls-local-use"
            >
              {busy === "use" ? t("hqCalls.local.checking") : t("hqCalls.local.use")}
            </button>
            {st.in_use ? (
              <button
                type="button"
                className={styles.secBtnGhost}
                onClick={() => void test()}
                disabled={busy !== null}
                data-testid="hq-calls-local-test"
              >
                {busy === "test" ? t("hqCalls.testing") : t("hqCalls.testBoth")}
              </button>
            ) : null}
          </div>
          <p className={styles.hint}>{t("hqCalls.local.useHint")}</p>
          {st.limits === "soft" ? (
            <p className={styles.hint} data-testid="hq-calls-local-soft">
              {t("hqCalls.local.softHint")}
            </p>
          ) : null}
        </div>
      )}
      {st.last_error && state !== "failed" ? (
        <p className={styles.hint} data-testid="hq-calls-local-last-error">
          {t("hqCalls.local.lastFailed", { error: st.last_error })}
        </p>
      ) : null}
      {msg ? (
        <p
          className={msg.ok ? styles.hint : styles.err}
          role={msg.ok ? "status" : "alert"}
          data-testid="hq-calls-local-msg"
        >
          {said(t, msg.text)}
        </p>
      ) : null}
      {report ? <ConformanceReportView report={report} testId="hq-calls-local-report" /> : null}
    </section>
  );
}
