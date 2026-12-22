/** Settings → AI → HQ → Calls (#1397 P1, P3, P4; #2040 model rows live in HQ models).
 *
 *  Speech is configured like the HQ model: speech-to-text and text-to-speech are each an
 *  OpenAI-compatible endpoint — a URL, an OPTIONAL token (a self-hosted server usually has none)
 *  and a model. Tokens never come back from the server: a stored one shows as "Saved" (never a
 *  suffix), a blank field keeps it, Remove clears it. **Test both** runs the compatibility check on
 *  what is typed, without saving. Voices, how a call feels, and where the call's audio goes.
 *
 *  What the speech server can do is discovered, never assumed (#1397 P3): saving records the voice,
 *  style and language lists from the last **Read list** of THIS text-to-speech endpoint, and the
 *  language capabilities from the last **Test both** of THESE endpoints. Endpoints that changed
 *  without a test are saved with both language capabilities off (fail closed: no `language` is
 *  sent to a server that was never shown to accept it). */
import { Play } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { useBrand } from "../app/brand";
import { useCall } from "../components/call/callContext";
import { Seg, Switch } from "../components/hud/Controls";
import { api, ApiError } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type {
  AnswerLength,
  ConformanceReport,
  HostKind,
  MicMode,
  SpeechSidePatch,
  TurnTaking,
  VoiceCapabilities,
  VoiceGroup,
  VoiceLists,
  VoiceSettings,
  VoiceSettingsPatch,
} from "../types/voice";
import { playWav } from "./hqCallsAudio";
import { HqCallsLocal } from "./HqCallsLocal";
import { HqCallsProfiles } from "./HqCallsProfiles";
import { VoicePicker } from "./VoicePicker";
import { ConformanceReportView } from "./HqCallsReport";
import styles from "./Settings.module.css";
import h from "./HqCallsSettings.module.css";

type Side = "stt" | "tts";

/** The endpoints form as a write was sent: what a stored answer may replace. */
interface Form {
  draft: Record<Side, SideDraft>;
  voices: Record<VoiceGroup, string>;
}

interface SideDraft {
  base_url: string;
  model: string;
  /** A new token typed here (blank = keep the stored one). */
  token: string;
  /** Remove the stored token on save. */
  remove: boolean;
}

type Translate = (id: string, values?: Record<string, unknown>) => string;

const SIDE_LABEL: Record<Side, (t: Translate) => string> = {
  stt: (t) => t("hqCalls.side.stt"),
  tts: (t) => t("hqCalls.side.tts"),
};
const SIDE_WHAT: Record<Side, (t: Translate) => string> = {
  stt: (t) => t("hqCalls.side.sttWhat"),
  tts: (t) => t("hqCalls.side.ttsWhat"),
};
const KIND_WORD: Record<HostKind, (t: Translate) => string> = {
  loopback: (t) => t("hqCalls.dest.kind.loopback"),
  lan: (t) => t("hqCalls.dest.kind.lan"),
  remote: (t) => t("hqCalls.dest.kind.remote"),
  invalid: (t) => t("hqCalls.dest.kind.invalid"),
};
/** Example values in the empty fields: data a typical self-hosted server answers to, never
 *  translated. */
const EXAMPLE_URL: Record<Side, string> = { stt: "http://gpu-1.lan:8000/v1", tts: "http://gpu-1.lan:8880/v1" };
const EXAMPLE_MODEL: Record<Side, string> = { stt: "whisper-1", tts: "tts" };
const EXAMPLE_VOICE: Record<VoiceGroup, string> = { woman: "aria", man: "atlas" };

type ConvKey = "turn_taking" | "interrupt" | "mic" | "answers" | "captions";
/** Runs one settings write after every earlier one (the page's single write queue). */
export type SettingsWrite = <T>(fn: () => Promise<T>) => Promise<T>;
const CONV_KEYS: ConvKey[] = ["turn_taking", "interrupt", "mic", "answers", "captions"];

/** The endpoint a draft points at — and the credential it would use: a test or a read is only
 *  valid for exactly that (a server may answer one token differently from another). */
const sig = (...sides: SideDraft[]) =>
  JSON.stringify(sides.map((d) => [d.base_url.trim(), d.model.trim(), d.token, d.remove]));
/** The STT language verdict the server proved — never inferred from a check that couldn't run:
 *  `detects` → true, `no_language` → false, anything else → null (untested; "confirm" stays off). */
const detection = (report: ConformanceReport): boolean | null => {
  const check = report.checks.find((c) => c.id === "stt.language");
  const verdict = (check?.value as { verdict?: unknown } | null | undefined)?.verdict;
  return verdict === "detects" ? true : verdict === "no_language" ? false : null;
};
/** A discovered list as the server stores it: short strings, at most 200. */
const storable = (xs: string[] | null | undefined) =>
  (xs ?? []).filter((x) => typeof x === "string" && x.length > 0 && x.length <= 40).slice(0, 200);

function sideDraft(s: VoiceSettings[Side]): SideDraft {
  return { base_url: s.base_url, model: s.model, token: "", remove: false };
}

/** The edit form after a stored answer: each field takes the stored value unless it was edited
 *  AFTER the write was sent (`sent`: the form then) — an edit made while the save was in flight
 *  stays, a token typed meanwhile included (#1640 review 6907). */
function settleDraft(cur: SideDraft, sent: SideDraft, stored: SideDraft): SideDraft {
  const pick = <K extends keyof SideDraft>(k: K): SideDraft[K] => (cur[k] !== sent[k] ? cur[k] : stored[k]);
  return { base_url: pick("base_url"), model: pick("model"), token: pick("token"), remove: pick("remove") };
}

function sidePatch(d: SideDraft): SpeechSidePatch {
  const out: SpeechSidePatch = { base_url: d.base_url.trim(), model: d.model.trim() };
  if (d.remove) out.api_key = null;
  else if (d.token.trim()) out.api_key = d.token.trim();
  return out;
}

function TokenField({
  side,
  set,
  draft,
  onChange,
}: {
  side: Side;
  set: boolean;
  draft: SideDraft;
  onChange: (d: SideDraft) => void;
}) {
  const t = useT();
  const id = useId();
  const [editing, setEditing] = useState(false);
  // A typed token not saved yet keeps the field open, e.g. one typed while an earlier save was
  // in flight and that save stored a token (#1640 review 6907).
  const replacing = editing || draft.token !== "";
  const showInput = !set || replacing || draft.remove;
  return (
    <div className={styles.aiField}>
      <label className={styles.aiFieldLabel} {...(showInput ? { htmlFor: id } : {})}>
        {t("hqCalls.token.label")} <span className={h.optional}>{t("hqCalls.token.optional")}</span>
      </label>
      <div className={styles.aiKeyRow}>
        {showInput && !draft.remove ? (
          <input
            id={id}
            className={styles.aiInput}
            type="password"
            autoComplete="new-password"
            data-1p-ignore="true"
            data-lpignore="true"
            data-bwignore="true"
            data-form-type="other"
            spellCheck={false}
            placeholder={set ? t("hqCalls.token.newPlaceholder") : t("hqCalls.token.nonePlaceholder")}
            value={draft.token}
            onChange={(e) => onChange({ ...draft, token: e.target.value })}
            data-testid={`hq-calls-${side}-token`}
          />
        ) : draft.remove ? (
          <span className={styles.aiSecretReadout} data-testid={`hq-calls-${side}-token-state`}>
            {t("hqCalls.token.removedOnSave")}
          </span>
        ) : (
          <span className={styles.aiSecretReadout} data-testid={`hq-calls-${side}-token-state`}>
            {t("hqCalls.token.saved")}
          </span>
        )}
        {set && !replacing && !draft.remove ? (
          <>
            <button
              type="button"
              className={styles.secBtnGhost}
              onClick={() => setEditing(true)}
              data-testid={`hq-calls-${side}-token-replace`}
            >
              {t("hqCalls.token.replace")}
            </button>
            <button
              type="button"
              className={styles.secBtnGhost}
              onClick={() => onChange({ ...draft, token: "", remove: true })}
              data-testid={`hq-calls-${side}-token-remove`}
            >
              {t("hqCalls.token.remove")}
            </button>
          </>
        ) : set ? (
          <button
            type="button"
            className={styles.secBtnGhost}
            onClick={() => {
              setEditing(false);
              onChange({ ...draft, token: "", remove: false });
            }}
          >
            {t("hqCalls.token.keep")}
          </button>
        ) : null}
      </div>
      <p className={styles.hint}>{t("hqCalls.token.hint")}</p>
    </div>
  );
}

function SideFields({
  side,
  settings,
  draft,
  onChange,
  lists,
  onRead,
  reading,
}: {
  side: Side;
  settings: VoiceSettings;
  draft: SideDraft;
  onChange: (d: SideDraft) => void;
  lists: { models: string[] | null; voices: string[] | null } | null;
  onRead: () => void;
  reading: boolean;
}) {
  const t = useT();
  const id = useId();
  return (
    <fieldset className={h.side} data-testid={`hq-calls-${side}`}>
      <legend className={h.legend}>
        {SIDE_LABEL[side](t)} <span className={h.what}>{SIDE_WHAT[side](t)}</span>
      </legend>
      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${id}-url`}>
          {t("hqCalls.side.endpoint")}
        </label>
        <input
          id={`${id}-url`}
          className={styles.aiInput}
          type="url"
          spellCheck={false}
          placeholder={EXAMPLE_URL[side]}
          value={draft.base_url}
          onChange={(e) => onChange({ ...draft, base_url: e.target.value })}
          data-testid={`hq-calls-${side}-url`}
        />
      </div>
      <TokenField side={side} set={settings[side].api_key_set} draft={draft} onChange={onChange} />
      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${id}-model`}>
          {t("hqCalls.side.model")}
        </label>
        <div className={styles.aiKeyRow}>
          <input
            id={`${id}-model`}
            className={styles.aiInput}
            list={`${id}-models`}
            spellCheck={false}
            placeholder={EXAMPLE_MODEL[side]}
            value={draft.model}
            onChange={(e) => onChange({ ...draft, model: e.target.value })}
            data-testid={`hq-calls-${side}-model`}
          />
          <button
            type="button"
            className={styles.secBtnGhost}
            onClick={onRead}
            disabled={reading || !draft.base_url.trim()}
            data-testid={`hq-calls-${side}-read`}
          >
            {reading ? t("hqCalls.side.reading") : t("hqCalls.side.readList")}
          </button>
        </div>
        <datalist id={`${id}-models`}>
          {(lists?.models ?? []).map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        {lists && lists.models === null ? (
          <p className={styles.hint}>{t("hqCalls.side.noModelList")}</p>
        ) : null}
      </div>
    </fieldset>
  );
}

export function HqCallsSettings() {
  const t = useT();
  const brand = useBrand();
  const [settings, setSettings] = useState<VoiceSettings | null>(null);
  const convSeq = useRef<Partial<Record<ConvKey, number>>>({});
  // ONE write queue for the whole page (#1640 reviews): conversation settings, the endpoints,
  // the call language, each General's profile and Use this machine all write the same settings
  // block, and each answer is the WHOLE block. Run one at a time, the server commits them in
  // request order and their answers arrive in that order, so the last answer applied is always
  // what is stored — no late answer can hide another write's result.
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const write: SettingsWrite = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = writes.current.then(fn, fn);
    writes.current = run.catch(() => undefined);
    return run;
  }, []);
  const [caps, setCaps] = useState<VoiceCapabilities | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [draft, setDraft] = useState<Record<Side, SideDraft> | null>(null);
  const [voices, setVoices] = useState<Record<VoiceGroup, string>>({ woman: "", man: "" });
  const [lists, setLists] = useState<Record<Side, VoiceLists | null>>({ stt: null, tts: null });
  /** Which TTS endpoint `lists.tts` was read from, and which pair `report` tested. */
  const [listsSig, setListsSig] = useState<string | null>(null);
  const [reportSig, setReportSig] = useState<string | null>(null);
  const [reading, setReading] = useState<Side | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState<{ ok: boolean; text: Said } | null>(null);
  const [testing, setTesting] = useState(false);
  const [report, setReport] = useState<ConformanceReport | null>(null);
  const [testError, setTestError] = useState<Said | null>(null);
  const [previewing, setPreviewing] = useState<VoiceGroup | null>(null);
  const [previewError, setPreviewError] = useState<Said | null>(null);
  const voicesId = useId();

  const adopt = useCallback((s: VoiceSettings) => {
    setSettings(s);
    setDraft({ stt: sideDraft(s.stt), tts: sideDraft(s.tts) });
    setVoices({ ...s.voices });
  }, []);
  // The shell's Call buttons read the same capabilities from the call provider: every stored
  // change refreshes both, so Dashboard offers Call (or Set up calls) at once, not after a
  // reload or a tab switch (#1640 review 6912).
  const { refreshCaps: refreshShellCaps } = useCall();
  const capsGen = useRef(0);
  const refreshCaps = useCallback(() => {
    const gen = ++capsGen.current; // the newest read wins here too (#1640 review 6916)
    api
      .voiceCapabilities()
      .then((c) => {
        if (gen === capsGen.current) setCaps(c);
      })
      .catch(() => undefined);
    refreshShellCaps();
  }, [refreshShellCaps]);
  useEffect(() => {
    api
      .voiceSettings()
      .then(adopt)
      .catch(() => setLoadError(keep("hqCalls.settings.loadFailed")));
    refreshCaps();
  }, [adopt, refreshCaps]);

  if (loadError) {
    return (
      <p className={styles.err} role="alert">
        {said(t, loadError)}
      </p>
    );
  }
  if (!settings || !draft) return null;

  const saveFields = async () => {
    setSaving(true);
    setSaveMsg(null);
    const savedSides = { stt: sideDraft(settings.stt), tts: sideDraft(settings.tts) };
    const extra: VoiceSettingsPatch = {};
    if (report && reportSig === sig(draft.stt, draft.tts)) {
      const ok = (id: string) => report.checks.some((c) => c.id === id && c.ok);
      extra.stt_detects_language = detection(report);
      extra.tts_accepts_language = ok("tts.language");
    } else {
      // Untested: only the side that changed loses what its last test proved (#1640 review
      // 6912) — a new TTS server says nothing about whether the STT one detects languages.
      if (sig(draft.stt) !== sig(savedSides.stt)) extra.stt_detects_language = null; // "confirm" stays off
      if (sig(draft.tts) !== sig(savedSides.tts)) extra.tts_accepts_language = false;
    }
    if (lists.tts && listsSig === sig(draft.tts)) {
      extra.tts_voices = storable(lists.tts.voices);
      extra.tts_styles = storable(lists.tts.styles);
      extra.tts_languages = storable(lists.tts.languages);
    } else if (sig(draft.tts) !== sig(savedSides.tts)) {
      extra.tts_voices = [];
      extra.tts_styles = [];
      extra.tts_languages = [];
    }
    try {
      await writeBlock(
        () =>
          api.saveVoiceSettings({
            stt: sidePatch(draft.stt),
            tts: sidePatch(draft.tts),
            voices,
            ...extra,
          }),
        { draft, voices },
      );
      setSaveMsg({ ok: true, text: keep("hqCalls.settings.saved") });
    } catch (e) {
      setSaveMsg({
        ok: false,
        text: e instanceof ApiError && e.message ? e.message : keep("hqCalls.saveFailed"),
      });
    } finally {
      setSaving(false);
    }
  };

  /** A conversation setting saves at once (it has no draft) and shows at once. Writes go through
   *  the page's queue, so the server stores the last choice made; while a newer save of the same
   *  setting is queued, an earlier answer never shows its older value. A failed save is followed
   *  by a read of what the server ACTUALLY holds (queued behind every write), never a guess. */
  const saveOne = async (patch: Partial<Pick<VoiceSettings, ConvKey>>) => {
    const keys = Object.keys(patch) as ConvKey[];
    for (const k of keys) convSeq.current[k] = (convSeq.current[k] ?? 0) + 1;
    setSettings((cur) => (cur ? { ...cur, ...patch } : cur));
    try {
      await writeBlock(() => api.saveVoiceSettings(patch));
    } catch (e) {
      setSaveMsg({
        ok: false,
        text: e instanceof ApiError && e.message ? e.message : keep("hqCalls.saveFailed"),
      });
      const at = { ...convSeq.current };
      void write(() => api.voiceSettings())
        .then((stored) => showStored(stored, at))
        .catch(() => undefined);
    }
  };
  /** A whole stored block, except the conversation choices made AFTER its write was queued
   *  (`at`: the choices' sequence numbers then) — those are newer, and their own writes follow.
   *  `whole`: also take the stored endpoints into the drafts (a save of the endpoints themselves,
   *  or Use this machine), given as the form was when the write was sent: a field edited since
   *  keeps the edit; `"all"` takes every field. Otherwise the drafts being edited stay. */
  const showStored = (stored: VoiceSettings, at: Partial<Record<ConvKey, number>>, whole?: Form | "all") => {
    if (whole) {
      const sent = whole === "all" ? null : whole;
      setDraft((cur) =>
        cur && sent
          ? {
              stt: settleDraft(cur.stt, sent.draft.stt, sideDraft(stored.stt)),
              tts: settleDraft(cur.tts, sent.draft.tts, sideDraft(stored.tts)),
            }
          : { stt: sideDraft(stored.stt), tts: sideDraft(stored.tts) },
      );
      setVoices((cur) => ({
        woman: sent && cur.woman !== sent.voices.woman ? cur.woman : stored.voices.woman,
        man: sent && cur.man !== sent.voices.man ? cur.man : stored.voices.man,
      }));
    }
    setSettings((cur) => {
      if (!cur) return stored;
      const newer = CONV_KEYS.filter((k) => convSeq.current[k] !== at[k]);
      const keep = Object.fromEntries(newer.map((k) => [k, cur[k]]));
      return whole
        ? { ...stored, ...keep }
        : { ...cur, ...stored, stt: cur.stt, tts: cur.tts, ...keep };
    });
  };
  /** One write through the page's queue, its answer shown by `showStored`. The conversation
   *  choices' sequence is taken HERE, when the write is queued — not when it answers. */
  const writeBlock = async (fn: () => Promise<VoiceSettings>, whole?: Form | "all") => {
    const at = { ...convSeq.current };
    const next = await write(fn);
    showStored(next, at, whole);
    refreshCaps();
    return next;
  };
  const switchToLocal = async () => {
    const at = { ...convSeq.current };
    const form: Form | "all" = draft ? { draft, voices } : "all";
    const got = await write(() => api.useLocalVoice());
    showStored(got.settings, at, form);
    refreshCaps();
    return got;
  };

  const readLists = async (side: Side) => {
    setReading(side);
    try {
      const got = await api.voiceLists(side, sidePatch(draft[side]));
      setLists((l) => ({ ...l, [side]: got }));
      if (side === "tts") setListsSig(sig(draft.tts));
    } catch {
      setLists((l) => ({ ...l, [side]: { models: null, voices: null } }));
      if (side === "tts") setListsSig(null);
    } finally {
      setReading(null);
    }
  };

  const testBoth = async () => {
    setTesting(true);
    setReport(null);
    setTestError(null);
    try {
      setReport(
        await api.testVoice({
          stt: sidePatch(draft.stt),
          tts: sidePatch(draft.tts),
          voice: voices.woman.trim() || voices.man.trim(),
        }),
      );
      setReportSig(sig(draft.stt, draft.tts));
    } catch (e) {
      setTestError(e instanceof ApiError && e.message ? e.message : keep("hqCalls.testFailed"));
    } finally {
      setTesting(false);
    }
  };

  const preview = async (group: VoiceGroup) => {
    setPreviewing(group);
    setPreviewError(null);
    try {
      await playWav(await api.voicePreview(group, voices[group].trim() || undefined));
    } catch (e) {
      setPreviewError(e instanceof ApiError && e.message ? e.message : keep("hqCalls.previewFailed"));
    } finally {
      setPreviewing(null);
    }
  };

  const dest = caps?.destinations;
  const voiceList = lists.tts?.voices ?? null;
  // The voices each General may pick from: a fresh read of this endpoint, else the saved list.
  // The server's voices, with list PRESENCE kept apart from its length (Hermes 7753):
  // `undefined`: no Read list of THIS endpoint in this visit, so the saved list speaks for it;
  // `null`: a Read list found the server publishes no voice list, so voices are typed;
  // an array, even empty: a fresh list, authoritative for what is on the server now.
  const freshVoices: string[] | null | undefined =
    listsSig === sig(draft.tts) && lists.tts
      ? lists.tts.voices === null
        ? null
        : storable(lists.tts.voices)
      : undefined;
  const voicesListed = freshVoices === undefined ? settings.tts_voices.length > 0 : freshVoices !== null;
  const knownVoices = freshVoices === undefined ? settings.tts_voices : (freshVoices ?? []);
  const canTest =
    draft.stt.base_url.trim() !== "" && draft.tts.base_url.trim() !== "" && (voices.woman.trim() || voices.man.trim());

  return (
    <div data-testid="hq-calls-settings">
      <div className={styles.endpointStrip} data-testid="hq-calls-status">
        <span>
          {rich(settings.configured ? t("hqCalls.settings.callsSetUp") : t("hqCalls.settings.callsNotSetUp"), [
            (x) => <b>{x}</b>,
          ])}
        </span>
        {caps ? (
          <span className={styles.endpointStripState}>
            <span className={`hud-led ${caps.available ? "up" : "att"}`} aria-hidden="true" />
            {caps.available ? t("hqCalls.settings.ready") : caps.reason || t("hqCalls.settings.unavailable")}
          </span>
        ) : null}
      </div>
      {caps?.runtime_note ? (
        <p className={styles.hint} data-testid="hq-calls-runtime-note">
          <span className="nj-stamp is-warn">{t("hqCalls.settings.runtime")}</span> {caps.runtime_note}
        </p>
      ) : null}

      <HqCallsLocal switchToLocal={switchToLocal} />

      <section className={styles.section} aria-labelledby="hq-calls-endpoints-h">
        <h2 id="hq-calls-endpoints-h">{t("hqCalls.settings.endpointsTitle")}</h2>
        <p className={styles.hint}>{t("hqCalls.settings.endpointsHint", { product: brand.name })}</p>
        {(["stt", "tts"] as const).map((side) => (
          <SideFields
            key={side}
            side={side}
            settings={settings}
            draft={draft[side]}
            onChange={(d) => setDraft({ ...draft, [side]: d })}
            lists={lists[side]}
            onRead={() => void readLists(side)}
            reading={reading === side}
          />
        ))}
        <div className={h.turnRow}>
          <span className={styles.aiFieldLabel}>{t("hqCalls.settings.turnDetection")}</span>
          <span className={h.fixed}>{t("hqCalls.settings.turnDetectionValue")}</span>
        </div>
        <div className={styles.cardActions}>
          <button
            type="button"
            className={styles.secBtnGhost}
            onClick={() => void testBoth()}
            disabled={testing || !canTest}
            data-testid="hq-calls-test"
          >
            {testing ? t("hqCalls.testing") : t("hqCalls.testBoth")}
          </button>
        </div>
        {!canTest ? (
          <p className={styles.hint}>{t("hqCalls.settings.testNeeds")}</p>
        ) : null}
        {testError ? (
          <p className={styles.err} role="alert" data-testid="hq-calls-test-error">
            {said(t, testError)}
          </p>
        ) : null}
        {report ? <ConformanceReportView report={report} /> : null}
      </section>

      <section className={styles.section} aria-labelledby="hq-calls-voices-h">
        <h2 id="hq-calls-voices-h">{t("hqCalls.settings.voicesTitle")}</h2>
        <p className={styles.hint}>
          {rich(t("hq.calls.voicesHint"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
        </p>
        {(["woman", "man"] as const).map((g) => (
          <div className={styles.aiField} key={g}>
            <label className={styles.aiFieldLabel} htmlFor={`${voicesId}-${g}`}>
              {g === "woman" ? t("hqCalls.group.woman") : t("hqCalls.group.man")}
            </label>
            <div className={styles.aiKeyRow}>
              <VoicePicker
                id={`${voicesId}-${g}`}
                voices={knownVoices}
                typed={!voicesListed}
                className={styles.aiInput}
                placeholder={EXAMPLE_VOICE[g]}
                value={voices[g]}
                onChange={(v) => setVoices({ ...voices, [g]: v })}
                testId={`hq-calls-voice-${g}`}
              />
              <button
                type="button"
                className={styles.secBtnGhost}
                onClick={() => void preview(g)}
                disabled={previewing !== null || !settings.tts.base_url}
                data-testid={`hq-calls-preview-${g}`}
              >
                <Play size={14} aria-hidden="true" /> {previewing === g ? t("hqCalls.settings.playing") : t("hqCalls.preview")}
              </button>
            </div>
          </div>
        ))}
        {lists.tts && voiceList === null ? (
          <p className={styles.hint}>{t("hqCalls.settings.noVoiceList")}</p>
        ) : null}
        {!settings.tts.base_url ? (
          <p className={styles.hint}>{t("hqCalls.settings.previewNeeds")}</p>
        ) : null}
        {previewError ? (
          <p className={styles.err} role="alert">
            {said(t, previewError)}
          </p>
        ) : null}
      </section>

      <div className={styles.cardFoot}>
        <div className={styles.cardActions}>
          <button
            type="button"
            className={styles.secBtn}
            onClick={() => void saveFields()}
            disabled={saving}
            data-testid="hq-calls-save"
          >
            {saving ? t("hqCalls.settings.saving") : t("hqCalls.settings.save")}
          </button>
        </div>
        {saveMsg ? (
          <p
            className={saveMsg.ok ? styles.hint : styles.err}
            role={saveMsg.ok ? "status" : "alert"}
            data-testid="hq-calls-save-msg"
          >
            {said(t, saveMsg.text)}
          </p>
        ) : null}
      </div>

      <section className={styles.section} aria-labelledby="hq-calls-conv-h">
        <h2 id="hq-calls-conv-h">{t("hqCalls.conv.title")}</h2>
        <div className={h.row}>
          <div className={h.lab}>
            <b>{t("hqCalls.conv.turnTaking")}</b>
            <span>{t("hqCalls.conv.turnTakingHint")}</span>
          </div>
          <Seg<TurnTaking>
            label={t("hqCalls.conv.turnTaking")}
            value={settings.turn_taking}
            onChange={(v) => void saveOne({ turn_taking: v })}
            options={[
              { value: "quick", label: t("hqCalls.conv.quick") },
              { value: "natural", label: t("hqCalls.conv.natural") },
              { value: "patient", label: t("hqCalls.conv.patient") },
            ]}
            testId="hq-calls-turn-taking"
          />
        </div>
        <div className={h.row}>
          <div className={h.lab}>
            <b>{t("hqCalls.conv.interrupt")}</b>
            <span>{t("hqCalls.conv.interruptHint")}</span>
          </div>
          <span className={h.switchRow}>
            <Switch
              checked={settings.interrupt}
              onChange={(v) => void saveOne({ interrupt: v })}
              label={t("hqCalls.conv.interrupt")}
              testId="hq-calls-interrupt"
            />
            {settings.interrupt ? t("hqCalls.on") : t("hqCalls.off")}
          </span>
        </div>
        <div className={h.row}>
          <div className={h.lab}>
            <b>{t("hqCalls.conv.mic")}</b>
            <span>{t("hqCalls.conv.micHint")}</span>
          </div>
          <Seg<MicMode>
            label={t("hqCalls.conv.mic")}
            value={settings.mic}
            onChange={(v) => void saveOne({ mic: v })}
            options={[
              { value: "open", label: t("hqCalls.conv.openMic") },
              { value: "push", label: t("hqCalls.conv.pushToTalk"), disabled: true },
            ]}
            testId="hq-calls-mic"
          />
        </div>
        <div className={h.row}>
          <div className={h.lab}>
            <b>{t("hqCalls.conv.answers")}</b>
          </div>
          <Seg<AnswerLength>
            label={t("hqCalls.conv.answers")}
            value={settings.answers}
            onChange={(v) => void saveOne({ answers: v })}
            options={[
              { value: "brief", label: t("hqCalls.conv.brief") },
              { value: "detailed", label: t("hqCalls.conv.detailed") },
            ]}
            testId="hq-calls-answers"
          />
        </div>
        <div className={h.row}>
          <div className={h.lab}>
            <b>{t("hqCalls.conv.captions")}</b>
          </div>
          <span className={h.switchRow}>
            <Switch
              checked={settings.captions}
              onChange={(v) => void saveOne({ captions: v })}
              label={t("hqCalls.conv.captions")}
              testId="hq-calls-captions"
            />
            {settings.captions ? t("hqCalls.on") : t("hqCalls.off")}
          </span>
        </div>
      </section>

      <HqCallsProfiles
        settings={settings}
        saveBlock={(patch) => writeBlock(() => api.saveVoiceSettings(patch))}
        // Offered: voices both SAVED and still on the server. A General's pick saves at once, and a
        // call uses a voice only once the list holding it is saved (Save stores a fresh Read list,
        // Hermes 7740). Checked for Missing: the fresh Read list if there is one, else the saved
        // list, so a voice that left the server is marked at once (Hermes 7746).
        voiceList={settings.tts_voices.filter((v) => knownVoices.includes(v))}
        availableVoices={voicesListed ? knownVoices : null}
        voicesListed={voicesListed}
        unsavedRead={knownVoices.some((v) => !settings.tts_voices.includes(v))}
      />

      <section className={styles.section} aria-labelledby="hq-calls-dest-h">
        <h2 id="hq-calls-dest-h">{t("hqCalls.dest.title")}</h2>
        <dl className={h.dest} data-testid="hq-calls-destinations">
          <dt>{t("hqCalls.dest.voice")}</dt>
          <dd>
            <span className={h.host}>{dest?.stt_host || t("hqCalls.dest.notSet")}</span>
            {dest?.stt ? <span className={`nj-stamp ${dest.stt === "remote" ? "is-warn" : "is-ok"}`}>{KIND_WORD[dest.stt](t)}</span> : null}
          </dd>
          <dt>{t("hqCalls.dest.answers")}</dt>
          <dd>
            <span className={h.host}>{dest?.tts_host || t("hqCalls.dest.notSet")}</span>
            {dest?.tts ? <span className={`nj-stamp ${dest.tts === "remote" ? "is-warn" : "is-ok"}`}>{KIND_WORD[dest.tts](t)}</span> : null}
          </dd>
          <dt>{t("hqCalls.dest.questions")}</dt>
          <dd>
            <span className={h.host}>{dest?.ai_host ? t("hqCalls.dest.aiHost", { host: dest.ai_host }) : t("hqCalls.dest.notSet")}</span>
            {dest?.ai ? <span className={`nj-stamp ${dest.ai === "remote" ? "is-warn" : "is-ok"}`}>{KIND_WORD[dest.ai](t)}</span> : null}
          </dd>
          <dt>{t("hqCalls.dest.kept", { product: brand.name })}</dt>
          <dd>{t("hqCalls.dest.keptValue")}</dd>
        </dl>
      </section>
    </div>
  );
}
