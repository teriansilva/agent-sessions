/** Settings → AI → HQ → Contacts (#2634 W3, white-label edition): the Generals package switch and
 *  the brand's own contacts — create, edit, reorder, remove — each with a face, a role, a voice
 *  and a personality the operator writes.
 *
 *  Every change is one write of the server's (`/api/hq/contacts…`, the brand's save transaction):
 *  its answer carries the new roster, which every HQ face takes at once (`applyHqRoster`), and the
 *  editor. A picked portrait or loop stays in the browser until Create/Save, and a refused one
 *  keeps the previous file. A managed brand pack makes the page read-only, naming the pack. Who
 *  answers by default stays the gallery below (Random, a contact, Off). */
import { ArrowDown, ArrowUp, Lock, Pencil, Plus, Upload, Volume2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { useConfigReload } from "../../app/config";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { ApiError, api } from "../../lib/api";
import { withSubject } from "../../lib/fieldSentence";
import type {
  ContactFields,
  ContactMedia,
  ContactsEditor,
  ContactsSaved,
  EditorContact,
} from "../../types/hqContacts";
import settings from "../../routes/Settings.module.css";
import { Switch } from "../hud/Controls";
import { HqPlaceholder } from "./HqPortrait";
import { applyHqRoster, reloadHqRoster } from "./hqRoster";
import s from "./HqContactsEditor.module.css";

const SPEEDS = [0.75, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.2, 1.35, 1.5];
const STYLES = ["neutral", "calm", "cheerful", "serious"];
const FIELD_NAMES = ["name", "role", "personality", "voice_group", "voice", "call_style", "call_speed"];

const speedWord = (n: number) => `${Number(n.toFixed(2))}×`;
const cap = (w: string) => (w ? w[0].toUpperCase() + w.slice(1) : w);
const mb = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;

type Translate = (id: string, values?: Record<string, unknown>) => string;

/** One line about how a contact sounds: its voice (or the fallback group), style, speed. */
function voiceLine(t: Translate, c: ContactFields): string {
  const voice = c.voice || t("hqCalls.contacts.fallbackGroup", { group: c.voice_group === "man" ? "man" : "woman" });
  return `${voice} · ${cap(c.call_style || "neutral")} · ${speedWord(c.call_speed || 1)}`;
}

/** What a picked file is, by its first bytes (the server sniffs again, fully). */
async function sniff(file: File): Promise<string | null> {
  const h = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const at = (i: number, ...b: number[]) => b.every((v, k) => h[i + k] === v);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return "video/webm";
  if (at(4, 0x66, 0x74, 0x79, 0x70)) return "video/mp4";
  return null;
}

const ACCEPT: Record<ContactMedia, string[]> = {
  portrait: ["image/jpeg", "image/png", "image/webp"],
  loop: ["video/webm", "video/mp4"],
};

/** A refusal for a picked file, or null when it may be staged. */
async function checkMedia(kind: ContactMedia, file: File, ed: ContactsEditor): Promise<Said | null> {
  const max = kind === "portrait" ? ed.limits.portrait_max_bytes : ed.limits.loop_max_bytes;
  const type = await sniff(file);
  if (!type || !ACCEPT[kind].includes(type)) {
    return kind === "portrait" ? keep("hqCalls.contacts.notImage") : keep("hqCalls.contacts.notVideo");
  }
  if (file.size > max) {
    return kind === "portrait"
      ? keep("hqCalls.contacts.imageTooLarge", { max: mb(max) })
      : keep("hqCalls.contacts.videoTooLarge", { max: mb(max) });
  }
  return null;
}

/** A refusal's field, as the form names it: `hq.contacts.<id>.<field>` → `<field>`. */
function fieldOf(field: string | undefined): string {
  const last = (field ?? "").split(".").at(-1) ?? "";
  return FIELD_NAMES.includes(last) || last === "portrait" || last === "loop" ? last : "";
}

function problemOf(e: unknown): { field: string; message: Said } {
  if (e instanceof ApiError) {
    const rec = e.record as { field?: string; message?: string } | undefined;
    if (rec && typeof rec.message === "string") return { field: fieldOf(rec.field), message: rec.message };
    return { field: "", message: e.message };
  }
  return { field: "", message: keep("hqCalls.saveFailed") };
}

function Face({ src, className }: { src: string | null; className: string }) {
  return src ? <img className={className} src={src} alt="" /> : <HqPlaceholder className={className} />;
}

export function HqContactsEditor() {
  const [editor, setEditor] = useState<ContactsEditor | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [err, setErr] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<{ kind: "list" } | { kind: "new" } | { kind: "edit"; id: string }>({
    kind: "list",
  });
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // Where the list picks up after the form closes: the row that was edited (or created), so a
  // long list doesn't leave the operator mid-page.
  const [backTo, setBackTo] = useState<string | null>(null);
  const reload = useConfigReload();
  const t = useT();
  useEffect(() => {
    if (mode.kind !== "list" || !backTo) return;
    const row = document.querySelector(`[data-testid="hq-contact-row"][data-contact="${CSS.escape(backTo)}"]`);
    (row ?? document.querySelector('[data-testid="hq-contacts-editor"]'))?.scrollIntoView?.({ block: "nearest" });
  }, [mode, backTo]);

  useEffect(() => {
    let live = true;
    api.hqContactsEditor().then(
      (ed) => live && setEditor(ed),
      () => live && setLoadErr(true),
    );
    // The stored choice's fate (`chosen_removed`) is read fresh where it is shown.
    void reloadHqRoster();
    return () => {
      live = false;
    };
  }, []);

  /** Take a write's answer: the editor here, the roster everywhere, then the config (the brand's
   *  hash moved). */
  const took = (saved: ContactsSaved) => {
    setEditor(saved.editor);
    applyHqRoster(saved.roster);
    if (saved.install_error) setErr(keep("hqCalls.contacts.installError", { error: saved.install_error }));
    void reload?.();
  };

  const run = async (write: () => Promise<ContactsSaved>) => {
    setBusy(true);
    setErr(null);
    try {
      took(await write());
      return true;
    } catch (e) {
      setErr(problemOf(e).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (loadErr) {
    return (
      <p className={settings.err} role="alert" data-testid="hq-contacts-load-error">
        {t("hqCalls.contacts.loadFailed")}
      </p>
    );
  }
  if (!editor) return <div className={s.loading} aria-busy="true" data-testid="hq-contacts-loading" />;

  const ro = !editor.editable;
  const contacts = editor.contacts;
  const full = contacts.length >= editor.limits.contacts_max;

  if (mode.kind !== "list" && !ro) {
    const editing = mode.kind === "edit" ? contacts.find((c) => c.id === mode.id) ?? null : null;
    return (
      <ContactForm
        key={mode.kind === "edit" ? mode.id : "new"}
        editor={editor}
        contact={editing}
        onCancel={() => {
          setBackTo(mode.kind === "edit" ? mode.id : null);
          setMode({ kind: "list" });
        }}
        onSaved={(saved) => {
          took(saved);
          const ids = saved.editor.contacts.map((c) => c.id);
          setBackTo(mode.kind === "edit" ? mode.id : (ids.find((id) => !contacts.some((c) => c.id === id)) ?? null));
          setMode({ kind: "list" });
        }}
      />
    );
  }

  const move = (i: number, by: -1 | 1) => {
    const ids = contacts.map((c) => c.id);
    [ids[i], ids[i + by]] = [ids[i + by], ids[i]];
    void run(() => api.orderContacts(ids));
  };

  return (
    <div className={s.editor} data-testid="hq-contacts-editor">
      {editor.managed ? (
        <p className={s.lockline} data-testid="hq-contacts-managed">
          <Lock size={14} aria-hidden="true" /> {t("hqCalls.contacts.managed", { pack: editor.pack_id })}
        </p>
      ) : null}

      <div className={s.pack} data-testid="hq-generals">
        <span className={s.packText}>
          <span className={s.packName} id="hq-generals-name">
            {t("hq.generals.name")}
          </span>
          <span className={settings.hint}>{t("hq.generals.desc")}</span>
        </span>
        {/* The switch and its word are one target (a label activates the button it holds). */}
        <label className={s.packSwitch} data-testid="hq-generals-toggle">
          <Switch
            checked={editor.generals}
            label={t("hq.generals.name")}
            disabled={ro || busy}
            onChange={(on) => void run(() => api.setGenerals(on))}
            testId="hq-generals-switch"
          />
          {editor.generals ? t("hqCalls.on") : t("hqCalls.off")}
        </label>
      </div>

      <h3 className={s.subhead} id="hq-own-h">
        {rich(t("hqCalls.contacts.title", protect({ n: String(contacts.length) })), [
          (x) => <span className={s.count}>{x}</span>,
        ])}
      </h3>
      <p className={settings.hint}>{t("hqCalls.contacts.intro")}</p>
      {contacts.length ? (
        <ul className={s.list} aria-labelledby="hq-own-h" data-testid="hq-own-contacts">
          {contacts.map((c, i) => (
            <ContactRow
              key={c.id}
              c={c}
              first={i === 0}
              last={i === contacts.length - 1}
              ro={ro}
              busy={busy}
              confirming={confirmRemove === c.id}
              onUp={() => move(i, -1)}
              onDown={() => move(i, 1)}
              onEdit={() => setMode({ kind: "edit", id: c.id })}
              onRemove={() => setConfirmRemove(c.id)}
              onKeep={() => setConfirmRemove(null)}
              onConfirm={async () => {
                if (await run(() => api.deleteContact(c.id))) setConfirmRemove(null);
              }}
            />
          ))}
        </ul>
      ) : (
        <p className={s.empty} data-testid="hq-own-empty">
          {editor.generals
            ? t("hqCalls.contacts.empty")
            : t("hq.generals.none")}
        </p>
      )}
      {err ? (
        <p className={settings.err} role="alert" data-testid="hq-contacts-error">
          {said(t, err)}
        </p>
      ) : null}
      {!ro ? (
        <div className={s.newrow}>
          <button
            type="button"
            className={settings.secBtnGhost}
            disabled={busy || full}
            onClick={() => setMode({ kind: "new" })}
            data-testid="hq-contact-new"
          >
            <Plus size={15} aria-hidden="true" /> {t("hqCalls.contacts.new")}
          </button>
          <span className={s.meta}>
            {full
              ? t("hqCalls.contacts.full", { max: String(editor.limits.contacts_max) })
              : t("hqCalls.contacts.meta", { n: String(contacts.length), max: String(editor.limits.contacts_max) })}
          </span>
        </div>
      ) : null}
    </div>
  );
}

function ContactRow({
  c,
  first,
  last,
  ro,
  busy,
  confirming,
  onUp,
  onDown,
  onEdit,
  onRemove,
  onKeep,
  onConfirm,
}: {
  c: EditorContact;
  first: boolean;
  last: boolean;
  ro: boolean;
  busy: boolean;
  confirming: boolean;
  onUp: () => void;
  onDown: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onKeep: () => void;
  onConfirm: () => void;
}) {
  // A pack's contact is reset to the pack's, never deleted; without in-app changes there is
  // nothing to reset.
  const t = useT();
  const removable = c.source === "state" || c.overridden;
  const pack = c.source === "pack";
  const removeWord = pack ? t("hqCalls.contacts.resetToPack") : t("hqCalls.contacts.remove");
  const removeNamed = pack
    ? t("hqCalls.contacts.resetToPackNamed", { name: c.name })
    : t("hqCalls.contacts.removeNamed", { name: c.name });
  return (
    <li className={s.row} data-testid="hq-contact-row" data-contact={c.id}>
      <Face src={c.media.poster} className={s.face} />
      <span className={s.who}>
        <span className={s.name}>{c.name}</span>
        {c.role ? <span className={s.role}>{c.role}</span> : null}
        <span className={s.voice}>
          <Volume2 size={13} aria-hidden="true" />
          {voiceLine(t, c)}
        </span>
      </span>
      {!ro ? (
        <span className={s.acts}>
          {confirming ? (
            <>
              <button
                type="button"
                className={settings.danger}
                disabled={busy}
                onClick={onConfirm}
                data-testid="hq-contact-remove-confirm"
              >
                {removeNamed}
              </button>
              <button type="button" className={settings.secBtnGhost} onClick={onKeep}>
                {t("hqCalls.contacts.keep")}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={`${settings.secBtnGhost} ${s.mv}`}
                aria-label={t("hqCalls.contacts.moveUp", { name: c.name })}
                aria-disabled={first || busy}
                onClick={() => !first && !busy && onUp()}
                data-testid="hq-contact-up"
              >
                <ArrowUp size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={`${settings.secBtnGhost} ${s.mv}`}
                aria-label={t("hqCalls.contacts.moveDown", { name: c.name })}
                aria-disabled={last || busy}
                onClick={() => !last && !busy && onDown()}
                data-testid="hq-contact-down"
              >
                <ArrowDown size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={settings.secBtnGhost}
                aria-label={t("hqCalls.contacts.editNamed", { name: c.name })}
                disabled={busy}
                onClick={onEdit}
                data-testid="hq-contact-edit"
              >
                <Pencil size={14} aria-hidden="true" /> <span className={s.word}>{t("hqCalls.contacts.edit")}</span>
              </button>
              {removable ? (
                <button
                  type="button"
                  className={settings.danger}
                  aria-label={removeNamed}
                  disabled={busy}
                  onClick={onRemove}
                  data-testid="hq-contact-remove"
                >
                  {removeWord}
                </button>
              ) : null}
            </>
          )}
        </span>
      ) : null}
    </li>
  );
}

function Field({
  label,
  hint,
  error,
  wide,
  children,
}: {
  label: string;
  hint?: ReactNode;
  error?: Said;
  wide?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <label className={`${settings.aiField} ${s.field} ${wide ? s.wide : ""}`}>
      <span className={settings.aiFieldLabel}>{label}</span>
      {children}
      {hint ? <span className={settings.hint}>{hint}</span> : null}
      {error ? (
        <span className={settings.err} role="alert">
          {withSubject(label, said(t, error))}
        </span>
      ) : null}
    </label>
  );
}

function ContactForm({
  editor,
  contact,
  onCancel,
  onSaved,
}: {
  editor: ContactsEditor;
  /** The contact being edited; null for a new one. */
  contact: EditorContact | null;
  onCancel: () => void;
  onSaved: (saved: ContactsSaved) => void;
}) {
  const t = useT();
  const uid = useId();
  const limits = editor.limits;
  const [f, setF] = useState<ContactFields>(() => ({
    name: contact?.name ?? "",
    role: contact?.role ?? "",
    personality: contact?.personality ?? editor.default_personality,
    voice_group: contact?.voice_group ?? "woman",
    voice: contact?.voice ?? "",
    call_style: contact?.call_style ?? "neutral",
    call_speed: contact?.call_speed ?? 1,
  }));
  const [staged, setStaged] = useState<Partial<Record<ContactMedia, File>>>({});
  const [removed, setRemoved] = useState<ContactMedia[]>([]);
  const [errors, setErrors] = useState<Record<string, Said>>({});
  const [formErr, setFormErr] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const [voices, setVoices] = useState<string[]>([]);
  const [styles, setStyles] = useState<string[]>(STYLES);
  const formRef = useRef<HTMLFormElement>(null);
  // Opened from a row far down the list, the form starts at its own top, not mid-page.
  useEffect(() => formRef.current?.scrollIntoView?.({ block: "start" }), []);

  useEffect(() => {
    let live = true;
    api.voiceSettings().then(
      (v) => {
        if (!live) return;
        setVoices(v.tts_voices ?? []);
        if (v.tts_styles?.length) setStyles(Array.from(new Set(["neutral", ...v.tts_styles])));
      },
      () => undefined, // no speech server settings: the voice is typed, the styles are the four
    );
    return () => {
      live = false;
    };
  }, []);

  const portraitUrl = useMemo(
    () => (staged.portrait ? URL.createObjectURL(staged.portrait) : null),
    [staged.portrait],
  );
  useEffect(() => () => void (portraitUrl && URL.revokeObjectURL(portraitUrl)), [portraitUrl]);
  const poster = portraitUrl ?? (removed.includes("portrait") ? null : (contact?.media.poster ?? null));
  const hasLoop =
    !!staged.loop || (!removed.includes("loop") && !!(contact?.media.webm || contact?.media.mp4));

  const set = (patch: Partial<ContactFields>) => {
    setF((prev) => ({ ...prev, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(patch)) delete next[k];
      return next;
    });
  };

  const pick = async (kind: ContactMedia, file: File | undefined) => {
    if (!file) return;
    const refusal = await checkMedia(kind, file, editor);
    if (refusal) {
      setErrors((prev) => ({ ...prev, [kind]: refusal }));
      return;
    }
    setErrors((prev) => {
      const next = { ...prev };
      delete next[kind];
      return next;
    });
    setStaged((prev) => ({ ...prev, [kind]: file }));
    setRemoved((prev) => prev.filter((k) => k !== kind));
  };

  /** Let go of a staged file only: the saved one, and any Remove already chosen, stand. */
  const unstage = (kind: ContactMedia) =>
    setStaged((prev) => {
      const next = { ...prev };
      delete next[kind];
      return next;
    });

  const drop = (kind: ContactMedia) => {
    setStaged((prev) => {
      const next = { ...prev };
      delete next[kind];
      return next;
    });
    if (contact) setRemoved((prev) => (prev.includes(kind) ? prev : [...prev, kind]));
  };

  const save = async () => {
    if (!f.name.trim()) {
      setErrors((prev) => ({ ...prev, name: keep("hqCalls.contacts.needsName") }));
      return;
    }
    setBusy(true);
    setFormErr(null);
    try {
      const fields = { ...f, name: f.name.trim(), role: f.role.trim(), voice: f.voice.trim() };
      onSaved(await api.saveContact(contact?.id ?? null, fields, staged, removed));
    } catch (e) {
      const p = problemOf(e);
      if (p.field) {
        setErrors((prev) => ({ ...prev, [p.field]: p.message }));
        // A refused upload keeps the previous file: only the refused one is let go. It is never a
        // removal of the saved file (`drop` is the operator's Remove, which is).
        if (p.field === "portrait" || p.field === "loop") unstage(p.field);
      } else {
        setFormErr(p.message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      ref={formRef}
      className={s.form}
      data-testid="hq-contact-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 className={s.subhead}>
        {contact ? t("hqCalls.contacts.editNamed", { name: contact.name }) : t("hqCalls.contacts.new")}
      </h3>
      <div className={s.formGrid}>
        <div className={s.media}>
          <Face src={poster} className={s.bigFace} />
          <label className={`${settings.secBtnGhost} ${s.upload}`}>
            <Upload size={15} aria-hidden="true" /> {poster ? t("hqCalls.contacts.replaceImage") : t("hqCalls.contacts.uploadImage")}
            <input
              type="file"
              className={s.hiddenInput}
              accept="image/jpeg,image/png,image/webp"
              onChange={(e) => {
                void pick("portrait", e.target.files?.[0]);
                e.target.value = "";
              }}
              data-testid="hq-contact-portrait-input"
            />
          </label>
          {poster ? (
            <button type="button" className={settings.secBtnGhost} onClick={() => drop("portrait")}>
              {t("hqCalls.contacts.removeImage")}
            </button>
          ) : null}
          <label className={`${settings.secBtnGhost} ${s.upload}`}>
            <Upload size={15} aria-hidden="true" /> {hasLoop ? t("hqCalls.contacts.replaceVideo") : t("hqCalls.contacts.uploadVideo")}
            <input
              type="file"
              className={s.hiddenInput}
              accept="video/mp4,video/webm"
              onChange={(e) => {
                void pick("loop", e.target.files?.[0]);
                e.target.value = "";
              }}
              data-testid="hq-contact-loop-input"
            />
          </label>
          {hasLoop ? (
            <button type="button" className={settings.secBtnGhost} onClick={() => drop("loop")}>
              {t("hqCalls.contacts.removeVideo")}
            </button>
          ) : null}
          {errors.portrait ? (
            <p className={settings.err} role="alert" data-testid="hq-contact-portrait-error">
              {withSubject(t("hqCalls.contacts.image"), said(t, errors.portrait))}
            </p>
          ) : null}
          {errors.loop ? (
            <p className={settings.err} role="alert" data-testid="hq-contact-loop-error">
              {withSubject(t("hqCalls.contacts.video"), said(t, errors.loop))}
            </p>
          ) : null}
          <p className={settings.hint}>
            {t("hqCalls.contacts.mediaHint", {
              portraitMax: mb(limits.portrait_max_bytes),
              loopMax: mb(limits.loop_max_bytes),
            })}
          </p>
          <p className={settings.hint}>{t("hqCalls.contacts.mediaShown")}</p>
        </div>

        <div className={s.fields}>
          <Field label={t("hqCalls.contacts.name")} error={errors.name}>
            <input
              className={settings.aiInput}
              value={f.name}
              maxLength={limits.contact_name_max}
              aria-required="true"
              onChange={(e) => set({ name: e.target.value })}
              data-testid="hq-contact-name"
            />
          </Field>
          <Field label={t("hqCalls.contacts.role")} hint={t("hqCalls.contacts.roleHint")} error={errors.role}>
            <input
              className={settings.aiInput}
              value={f.role}
              maxLength={limits.contact_role_max}
              onChange={(e) => set({ role: e.target.value })}
              data-testid="hq-contact-role"
            />
          </Field>
          <Field
            label={t("hqCalls.contacts.personality")}
            wide
            error={errors.personality}
            hint={
              <>
                {rich(t("hqCalls.contacts.personalityHint", protect({ nameToken: "{name}", userToken: "{user}" })), [
                  (x) => <code>{x}</code>,
                  (x) => <code>{x}</code>,
                ])}
              </>
            }
          >
            <textarea
              className={`${settings.aiInput} ${s.personality}`}
              value={f.personality}
              maxLength={limits.personality_max}
              rows={8}
              onChange={(e) => set({ personality: e.target.value })}
              data-testid="hq-contact-personality"
            />
            <span className={s.counter} data-testid="hq-contact-personality-count">
              {f.personality.length} / {limits.personality_max}
            </span>
          </Field>
          <Field
            label={t("hqCalls.contacts.voice")}
            hint={t("hqCalls.contacts.voiceHint")}
            error={errors.voice}
          >
            <input
              className={settings.aiInput}
              value={f.voice}
              list={voices.length ? `${uid}-voices` : undefined}
              placeholder={voices.length ? t("hqCalls.contacts.voicePick") : t("hqCalls.contacts.voiceType")}
              spellCheck={false}
              onChange={(e) => set({ voice: e.target.value })}
              data-testid="hq-contact-voice"
            />
            {voices.length ? (
              <datalist id={`${uid}-voices`}>
                {voices.map((v) => (
                  <option key={v} value={v} />
                ))}
              </datalist>
            ) : null}
          </Field>
          <Field label={t("hqCalls.contacts.fallbackVoice")} error={errors.voice_group}>
            <select
              className={settings.aiInput}
              value={f.voice_group}
              onChange={(e) => set({ voice_group: e.target.value === "man" ? "man" : "woman" })}
              data-testid="hq-contact-voice-group"
            >
              <option value="woman">{t("hqCalls.group.woman")}</option>
              <option value="man">{t("hqCalls.group.man")}</option>
            </select>
          </Field>
          <Field label={t("hqCalls.contacts.style")} error={errors.call_style}>
            <select
              className={settings.aiInput}
              value={f.call_style}
              onChange={(e) => set({ call_style: e.target.value })}
              data-testid="hq-contact-style"
            >
              {Array.from(new Set([...styles, f.call_style])).map((st) => (
                <option key={st} value={st}>
                  {cap(st)}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("hqCalls.contacts.speed")} error={errors.call_speed}>
            <select
              className={settings.aiInput}
              value={String(f.call_speed)}
              onChange={(e) => set({ call_speed: Number(e.target.value) })}
              data-testid="hq-contact-speed"
            >
              {SPEEDS.filter((n) => n >= limits.call_speed_min && n <= limits.call_speed_max).map(
                (n) => (
                  <option key={n} value={String(n)}>
                    {speedWord(n)}
                  </option>
                ),
              )}
            </select>
          </Field>
        </div>
      </div>
      {formErr ? (
        <p className={settings.err} role="alert" data-testid="hq-contact-form-error">
          {said(t, formErr)}
        </p>
      ) : null}
      <div className={s.formActs}>
        <button type="button" className={settings.secBtnGhost} onClick={onCancel} disabled={busy}>
          {t("hqCalls.contacts.cancel")}
        </button>
        <button type="submit" className={settings.secBtn} disabled={busy} data-testid="hq-contact-save">
          {contact ? t("hqCalls.contacts.save") : t("hqCalls.contacts.create")}
        </button>
      </div>
    </form>
  );
}
