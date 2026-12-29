/** Settings → AI → HQ calls → Each General's voice, and the call language (#1397 P3).
 *
 *  Every General starts from their own defaults (the server's `contact_defaults`: a Woman/Man
 *  voice group, the voice an untouched row speaks (their own when the server lists it, #1859), a
 *  speaking style, a speed). An override is saved whole per General and **Reset**
 *  removes it. A voice per language speaks while the call is in that language. What the TTS server
 *  offers is what was discovered from it, never assumed: the style column shows only when it
 *  advertised styles, and a saved voice it no longer lists is marked **Missing** with what speaks
 *  instead. Each row's controls name their General, so a screen reader never hears thirteen
 *  identical "Preview" buttons. */
import { ChevronDown, ChevronUp, Play, Plus, RotateCcw, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { EMPTY_ROSTER, shortName, type HqContact } from "../components/hq/contacts";
import { useHqRoster } from "../components/hq/hqRoster";
import { HqPlaceholder } from "../components/hq/HqPortrait";
import b from "../components/ui/actionButton.module.css";
import { api, ApiError } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { ContactDefaults, ContactVoice, VoiceSettings, VoiceSettingsPatch } from "../types/voice";
import { languageName, playWav } from "./hqCallsAudio";
import { VoicePicker } from "./VoicePicker";
import h from "./HqCallsSettings.module.css";
import styles from "./Settings.module.css";

const SPEEDS = [0.75, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.2, 1.35, 1.5];
const LANGUAGE_VOICES_MAX = 12;

const speedWord = (n: number) => `${Number(n.toFixed(2))}×`;

/** A profile with only the fields that are set, or null when nothing is (= the defaults). */
/** One queued change to a General's profile, applied to the profile it lands on. */
type Edit = (p: ContactVoice) => ContactVoice;

function clean(p: ContactVoice): ContactVoice | null {
  const out: ContactVoice = {};
  if (p.voice?.trim()) out.voice = p.voice.trim();
  if (p.style) out.style = p.style;
  if (typeof p.speed === "number") out.speed = p.speed;
  const lv = Object.fromEntries(
    Object.entries(p.language_voices ?? {}).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]),
  );
  if (Object.keys(lv).length) out.language_voices = lv;
  return Object.keys(out).length ? out : null;
}

interface RowProps {
  c: HqContact;
  def: ContactDefaults;
  saved: ContactVoice | undefined;
  groupVoice: string;
  /** What the dropdowns offer: saved, and still on the server. */
  voices: string[];
  /** The server publishes no voice list: voices are typed (never inferred from `voices`). */
  typeVoices: boolean;
  /** What the server has now (a fresh Read list, else the saved list): a saved voice not in it
   *  is Missing. `null`: no list to judge by, so nothing is called Missing. */
  available: string[] | null;
  styleList: string[];
  languages: string[];
  /** Languages the server can preview in (its fixed sentences). */
  previewable: ReadonlySet<string>;
  onSave: (id: string, profile: ContactVoice | null) => Promise<boolean>;
}

function ContactRow({
  c,
  def,
  saved,
  groupVoice,
  voices,
  typeVoices,
  available,
  styleList,
  languages,
  previewable,
  onSave,
}: RowProps) {
  const t = useT();
  const uid = useId();
  const [voice, setVoice] = useState(saved?.voice ?? "");
  const [open, setOpen] = useState(false);
  const [langDraft, setLangDraft] = useState<Record<string, string>>(saved?.language_voices ?? {});
  const [addLang, setAddLang] = useState("");
  const [addVoice, setAddVoice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<Said | null>(null);
  // The last profile the SERVER confirmed for this row (undefined: follow the `saved` props), and
  // the edits queued on top of it.
  const confirmed = useRef<ContactVoice | null | undefined>(undefined);
  const queued = useRef<Edit[]>([]);
  const chain = useRef<Promise<void>>(Promise.resolve());
  // A new saved profile (this row's save, a Reset) resets the drafts — during render, so the row
  // keeps its identity and focus stays where it is. A field edited since the previous saved
  // profile keeps the edit: typing a voice while an earlier edit of this row is saving must not
  // lose what is typed (#1640 second review).
  const savedKey = JSON.stringify(saved ?? null);
  const [seen, setSeen] = useState(savedKey);
  if (seen !== savedKey) {
    const prev = JSON.parse(seen) as ContactVoice | null;
    setSeen(savedKey);
    if (voice === (prev?.voice ?? "")) setVoice(saved?.voice ?? "");
    const prevLv = prev?.language_voices ?? {};
    const next: Record<string, string> = { ...(saved?.language_voices ?? {}) };
    for (const [lang, v] of Object.entries(langDraft)) if (v !== prevLv[lang]) next[lang] = v;
    for (const lang of Object.keys(prevLv)) if (!(lang in langDraft)) delete next[lang]; // removed here
    setLangDraft(next);
  }
  useEffect(() => {
    if (!queued.current.length) confirmed.current = undefined; // the props caught up: follow them
  }, [savedKey]);
  const custom = !!saved;
  const known = (v: string) => available === null || available.includes(v);
  // What an untouched row speaks (#1859): the server's resolved default, the General's own voice
  // when the server lists it, else the group voice.
  const defaultVoice = def.voice || groupVoice;
  const ownDefault = !!def.voice && def.voice !== groupVoice;
  const ownVoice = saved?.voice && known(saved.voice) ? saved.voice : defaultVoice;
  const lvSaved = saved?.language_voices ?? {};
  // The fallback group, as the messages' `select` names it: anything but "man" reads Woman.
  const group = def.group === "man" ? "man" : "woman";
  const groupVoiceWord = t("hqCalls.row.groupVoice", { group });

  // A profile is saved WHOLE (#1640 reviews). Each control queues an EDIT — "this voice", "drop
  // the French voice", "speed 1.1" — not a whole profile built at click time. Edits are sent one
  // after another, each applied to the profile the server last CONFIRMED: two quick edits keep
  // each other, and a refused edit simply drops out — a later one never carries it along.
  const base = (): ContactVoice =>
    (confirmed.current === undefined ? saved : confirmed.current) ?? {};
  /** What the row will hold once every queued edit lands (the controls compare against it). */
  const current = (): ContactVoice => queued.current.reduce((p, e) => e(p), base());
  /** Queue an edit; resolves to whether the server took it. */
  const save = (edit: Edit): Promise<boolean> => {
    queued.current.push(edit);
    setErr(null);
    const done = chain.current.then(async () => {
      const next = clean(edit(base())); // null: nothing left (Reset)
      const ok = await onSave(c.id, next);
      queued.current.shift();
      if (ok) confirmed.current = next;
      else setErr(keep("hqCalls.saveFailed"));
      return ok;
    });
    chain.current = done.then(() => undefined);
    return done;
  };
  const commitVoiceAs = (typed: string) => {
    const v = typed.trim();
    if ((current().voice ?? "") === v) return Promise.resolve(true);
    return save((p) => ({ ...p, voice: v || undefined }));
  };
  const commitVoice = () => void commitVoiceAs(voice);
  const commitLangAs = (lang: string, typed: string) => {
    const v = typed.trim();
    if (!v || v === (current().language_voices ?? {})[lang]) return Promise.resolve(true);
    return save((p) => ({ ...p, language_voices: { ...(p.language_voices ?? {}), [lang]: v } }));
  };
  const commitLang = (lang: string) => void commitLangAs(lang, langDraft[lang] ?? "");
  const removeLang = (lang: string) => {
    setLangDraft((d) => {
      const n = { ...d };
      delete n[lang];
      return n;
    });
    void save((p) => {
      const rest = { ...(p.language_voices ?? {}) };
      delete rest[lang];
      return { ...p, language_voices: rest };
    });
  };
  const add = () => {
    const lang = addLang;
    const v = addVoice.trim();
    if (!lang || !v) return;
    setLangDraft((d) => ({ ...d, [lang]: v }));
    void save((p) => ({ ...p, language_voices: { ...(p.language_voices ?? {}), [lang]: v } }));
    setAddLang("");
    setAddVoice("");
  };
  const preview = async (key: string, v?: string, language?: string) => {
    setBusy(key);
    setErr(null);
    try {
      await playWav(await api.voicePreviewContact(c.id, v, language));
    } catch (e) {
      setErr(e instanceof ApiError && e.message ? e.message : keep("hqCalls.previewFailed"));
    } finally {
      setBusy(null);
    }
  };

  const langs = Object.keys(lvSaved);
  const addable = languages.filter((l) => !(l in lvSaved));
  const voiceMissing = !!saved?.voice && !known(saved.voice);
  // Preview what a call would speak: a saved voice gone from the server falls back to the default
  // voice (the server resolves it), unless another voice is typed in its place (#1640 review 6912).
  const typed = voice.trim();
  const previewVoice = typed && !(voiceMissing && typed === saved?.voice) ? typed : undefined;
  return (
    <li className={`${h.prow} ${styleList.length ? "" : h.noStyle}`} data-testid="hq-calls-contact" data-contact={c.id} data-custom={custom}>
      {c.poster ? <img className={h.ppic} src={c.poster} alt="" /> : <HqPlaceholder className={h.ppic} />}
      <div className={h.pname}>
        <b>{c.name}</b>
        <span data-testid="hq-calls-contact-kind">{custom ? t("hqCalls.row.custom") : t("hqCalls.row.default")}</span>
      </div>
      <div className={`${h.pfield} ${h.pvoice}`}>
        <VoicePicker
          voices={voices}
          typed={typeVoices}
          className={styles.aiInput}
          ariaLabel={t("hqCalls.row.voiceFor", { name: c.name })}
          emptyLabel={t("hqCalls.row.defaultValue", { value: defaultVoice || groupVoiceWord })}
          placeholder={defaultVoice || groupVoiceWord}
          value={voice}
          onChange={(v) => {
            setVoice(v);
            if (typeVoices) return; // typed: it saves when the field is left
            // A dropdown pick is a decision: save it now. A refused save puts the dropdown back
            // on what is stored, so choosing the same voice again is a new change and retries.
            void commitVoiceAs(v).then((ok) => {
              if (!ok) setVoice(current().voice ?? "");
            });
          }}
          onCommit={commitVoice}
          testId="hq-calls-contact-voice"
        />
        {voiceMissing ? (
          <span className="nj-stamp is-warn" data-testid="hq-calls-contact-missing">
            {t("hqCalls.row.missing")}
          </span>
        ) : null}
      </div>
      {styleList.length ? (
        <select
          className={`${styles.aiInput} ${h.pfield} ${h.pstyle}`}
          aria-label={t("hqCalls.row.styleFor", { name: c.name })}
          value={saved?.style ?? ""}
          onChange={(e) => {
            const style = e.target.value || undefined;
            void save((p) => ({ ...p, style }));
          }}
          data-testid="hq-calls-contact-style"
        >
          <option value="">{t("hqCalls.row.defaultValue", { value: def.style })}</option>
          {styleList.map((st) => (
            <option key={st} value={st}>
              {st}
            </option>
          ))}
        </select>
      ) : null}
      <select
        className={`${styles.aiInput} ${h.pfield} ${h.pspeed}`}
        aria-label={t("hqCalls.row.speedFor", { name: c.name })}
        value={saved?.speed === undefined ? "" : String(saved.speed)}
        onChange={(e) => {
          const speed = e.target.value === "" ? undefined : Number(e.target.value);
          void save((p) => ({ ...p, speed }));
        }}
        data-testid="hq-calls-contact-speed"
      >
        <option value="">{t("hqCalls.row.defaultValue", { value: speedWord(def.speed) })}</option>
        {SPEEDS.map((n) => (
          <option key={n} value={String(n)}>
            {speedWord(n)}
          </option>
        ))}
      </select>
      <div className={h.pacts}>
        <button
          type="button"
          className={b.icon}
          aria-label={t("hqCalls.row.previewNamed", { name: c.name })}
          title={t("hqCalls.preview")}
          disabled={busy !== null}
          onClick={() => void preview("own", previewVoice)}
          data-testid="hq-calls-contact-preview"
        >
          <Play size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={b.ghost}
          aria-expanded={open}
          aria-controls={`${uid}-lv`}
          aria-label={t("hqCalls.row.languagesFor", { name: c.name })}
          onClick={() => setOpen(!open)}
          data-testid="hq-calls-contact-languages"
        >
          {langs.length ? t("hqCalls.row.languagesCount", { n: String(langs.length) }) : t("hqCalls.row.languages")}
          {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        </button>
        {custom ? (
          <button
            type="button"
            className={b.icon}
            aria-label={t("hqCalls.row.resetNamed", { name: c.name })}
            title={t("hqCalls.row.reset")}
            onClick={() => void save(() => ({}))}
            data-testid="hq-calls-contact-reset"
          >
            <RotateCcw size={16} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {voiceMissing ? (
        <p className={h.pnote} data-testid="hq-calls-contact-missing-note">
          {ownDefault
            ? t("hqCalls.row.missingOwn", { voice: saved!.voice, name: shortName(c), own: defaultVoice })
            : groupVoice
              ? t("hqCalls.row.missingGroup", { voice: saved!.voice, name: shortName(c), group, groupVoice })
              : t("hqCalls.row.missingGroupUnset", { voice: saved!.voice, name: shortName(c), group })}
        </p>
      ) : null}
      {err ? (
        <p className={`${styles.err} ${h.pnote}`} role="alert">
          {said(t, err)}
        </p>
      ) : null}
      {open ? (
        <div className={h.lv} id={`${uid}-lv`} data-testid="hq-calls-contact-lv">
          <span className={h.lvh}>{t("hqCalls.row.lvTitle")}</span>
          {langs.map((lang) => {
            const name = languageName(lang);
            const missing = !known(lvSaved[lang]);
            return (
              <div key={lang} className={h.lvrow} data-testid="hq-calls-lv-row" data-lang={lang}>
                <span className={h.lang}>{lang.toUpperCase()}</span>
                <VoicePicker
                  voices={voices}
                  typed={typeVoices}
                  className={styles.aiInput}
                  ariaLabel={t("hqCalls.row.langVoiceFor", { language: name, name: c.name })}
                  value={langDraft[lang] ?? lvSaved[lang]}
                  onChange={(v) => {
                    setLangDraft((d) => ({ ...d, [lang]: v }));
                    if (typeVoices) return; // typed: it saves when the field is left
                    void commitLangAs(lang, v).then((ok) => {
                      if (ok) return;
                      setLangDraft((d) => {
                        const n = { ...d };
                        delete n[lang]; // back to what is stored
                        return n;
                      });
                    });
                  }}
                  onCommit={() => commitLang(lang)}
                />
                <div className={h.pacts}>
                  {missing || !previewable.has(lang) ? null : (
                    <button
                      type="button"
                      className={b.icon}
                      aria-label={t("hqCalls.row.previewNamedIn", { name: c.name, language: name })}
                      title={t("hqCalls.row.previewIn", { language: name })}
                      disabled={busy !== null}
                      onClick={() => void preview(lang, lvSaved[lang], lang)}
                    >
                      <Play size={16} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className={b.icon}
                    aria-label={t("hqCalls.row.removeLangVoice", { language: name, name: c.name })}
                    title={t("hqCalls.row.remove")}
                    onClick={() => removeLang(lang)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
                {missing ? (
                  <p className={h.lvnote}>
                    <span className="nj-stamp is-warn" data-testid="hq-calls-lv-missing">
                      {t("hqCalls.row.missing")}
                    </span>{" "}
                    {ownVoice
                      ? t("hqCalls.row.lvMissing", { voice: lvSaved[lang], language: name, name: shortName(c), own: ownVoice })
                      : t("hqCalls.row.lvMissingGroup", { voice: lvSaved[lang], language: name, name: shortName(c), group })}
                  </p>
                ) : !previewable.has(lang) ? (
                  <p className={h.lvnote} data-testid="hq-calls-lv-no-preview">
                    {t("hqCalls.row.noPreview", { language: name })}
                  </p>
                ) : null}
              </div>
            );
          })}
          {langs.length < LANGUAGE_VOICES_MAX && addable.length ? (
            <div className={h.lvadd}>
              <select
                className={styles.aiInput}
                aria-label={t("hqCalls.row.addLangFor", { name: c.name })}
                value={addLang}
                onChange={(e) => setAddLang(e.target.value)}
                data-testid="hq-calls-lv-add-lang"
              >
                <option value="">{t("hqCalls.row.addLang")}</option>
                {addable.map((l) => (
                  <option key={l} value={l}>
                    {languageName(l)}
                  </option>
                ))}
              </select>
              <VoicePicker
                voices={voices}
                typed={typeVoices}
                className={styles.aiInput}
                ariaLabel={t("hqCalls.row.newLangVoiceFor", { name: c.name })}
                emptyLabel={t("hqCalls.row.voiceEmpty")}
                placeholder={t("hqCalls.row.voicePlaceholder")}
                value={addVoice}
                onChange={setAddVoice}
                testId="hq-calls-lv-add-voice"
              />
              <button
                type="button"
                className={b.ghost}
                disabled={!addLang || !addVoice.trim()}
                onClick={add}
                data-testid="hq-calls-lv-add"
              >
                <Plus size={14} aria-hidden="true" /> {t("hqCalls.row.add")}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function HqCallsProfiles({
  settings,
  saveBlock,
  voiceList,
  availableVoices,
  voicesListed,
  unsavedRead = false,
}: {
  settings: VoiceSettings;
  /** A settings write through the page's single queue; the page shows what it stores. */
  saveBlock: (patch: VoiceSettingsPatch) => Promise<VoiceSettings>;
  /** The TTS server's voices as SAVED: a General's pick saves at once, and a call only uses a
   *  voice the saved list holds. */
  voiceList: string[];
  /** What the server has now, for marking a saved voice Missing: a fresh Read list, else the
   *  saved list; `null` when there is no list to judge by. Absent: `voiceList`. */
  availableVoices?: string[] | null;
  /** The server has a voice list (fresh or saved), even one with nothing pickable in it. Absent:
   *  whether `voiceList` has anything. */
  voicesListed?: boolean;
  /** A Read list found voices the saved list lacks: they are offered here once saved. */
  unsavedRead?: boolean;
}) {
  const listed = voicesListed ?? voiceList.length > 0;
  const roster = useHqRoster() ?? EMPTY_ROSTER;
  const onlyGenerals = roster.contacts.every((c) => c.builtin);
  const t = useT();
  const [langErr, setLangErr] = useState<Said | null>(null);
  const previewLanguages = settings.preview_languages ?? ["en"];
  const previewable = new Set(previewLanguages);
  // Offered when the TTS server lists no languages: the ones a Preview can speak.
  const languages = settings.tts_languages.length ? settings.tts_languages : previewLanguages;
  const callLanguages = Array.from(
    new Set(["en", ...languages, ...(settings.language !== "auto" ? [settings.language] : [])]),
  );

  const saveContact = async (id: string, profile: ContactVoice | null) => {
    try {
      await saveBlock({ contacts: { [id]: profile } });
      return true;
    } catch {
      return false;
    }
  };
  const saveLanguage = async (language: string) => {
    setLangErr(null);
    try {
      await saveBlock({ language });
    } catch (e) {
      setLangErr(e instanceof ApiError && e.message ? e.message : keep("hqCalls.saveFailed"));
    }
  };

  return (
    <>
      <section className={styles.section} aria-labelledby="hq-calls-lang-h">
        <h2 id="hq-calls-lang-h">{t("hqCalls.lang.title")}</h2>
        <div className={styles.aiField}>
          <select
            className={styles.aiInput}
            aria-labelledby="hq-calls-lang-h"
            value={settings.language}
            onChange={(e) => void saveLanguage(e.target.value)}
            data-testid="hq-calls-language"
          >
            <option value="auto">{t("hqCalls.lang.auto")}</option>
            {callLanguages.map((l) => (
              <option key={l} value={l}>
                {languageName(l)}
              </option>
            ))}
          </select>
        </div>
        <p className={styles.hint} data-testid="hq-calls-language-hint">
          {settings.language !== "auto"
            ? t("hqCalls.lang.fixed", { language: languageName(settings.language) })
            : settings.stt_detects_language === true
              ? t("hqCalls.lang.autoDetects")
              : settings.stt_detects_language === false
                ? t("hqCalls.lang.autoNoDetect")
                : t("hqCalls.lang.autoUntested")}{" "}
          {settings.stt_detects_language === null
            ? t("hqCalls.lang.confirmUntested")
            : t("hqCalls.lang.confirmEnglish")}
        </p>
        {langErr ? (
          <p className={styles.err} role="alert">
            {said(t, langErr)}
          </p>
        ) : null}
      </section>

      <section className={styles.section} aria-labelledby="hq-calls-generals-h">
        <h2 id="hq-calls-generals-h">
          {onlyGenerals ? t("hq.calls.eachVoice") : t("hq.calls.eachVoiceContacts")}
        </h2>
        <p className={styles.hint}>
          {onlyGenerals ? t("hq.calls.eachStyle") : t("hq.calls.eachStyleContacts")}
        </p>
        {unsavedRead ? (
          <p className={styles.hint} data-testid="hq-calls-unsaved-read">
            {rich(t("hqCalls.profiles.unsavedRead"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
          </p>
        ) : null}
        <ul className={h.plist} data-testid="hq-calls-contacts">
          {roster.contacts.map((c) => {
            const def = settings.contact_defaults?.[c.id] ?? {
              group: c.voiceGroup,
              style: c.callStyle,
              speed: c.callSpeed,
            };
            return (
              <ContactRow
                key={c.id}
                c={c}
                def={def}
                saved={settings.contacts?.[c.id]}
                groupVoice={settings.voices[def.group] || settings.voices.woman}
                voices={voiceList}
                typeVoices={!listed}
                available={availableVoices === undefined ? (listed ? voiceList : null) : availableVoices}
                styleList={settings.tts_styles}
                languages={languages}
                previewable={previewable}
                onSave={saveContact}
              />
            );
          })}
        </ul>
      </section>

      {!settings.tts_styles.length || settings.stt_detects_language === false ? (
        <section className={styles.section} aria-labelledby="hq-calls-unsup-h" data-testid="hq-calls-unsupported">
          <h2 id="hq-calls-unsup-h">{t("hqCalls.unsup.title")}</h2>
          {!settings.tts_styles.length ? (
            <p className={h.unsup}>
              <span className="nj-stamp">{t("hqCalls.unsup.styles")}</span>
              <span>{t("hqCalls.unsup.stylesHint")}</span>
            </p>
          ) : null}
          {settings.stt_detects_language === false ? (
            <p className={h.unsup}>
              <span className="nj-stamp">{t("hqCalls.unsup.languages")}</span>
              <span>{t("hqCalls.unsup.languagesHint")}</span>
            </p>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
