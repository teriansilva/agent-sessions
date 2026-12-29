/** Rooms (#2527 P1, mockup board 4): add a bot to a room. A bot runs on a specialist from the
 *  pool or on any API agent, gets a nickname, and starts in a folder. A modal dialog since #2605
 *  (`ArtifactDialog`, a bottom sheet at ≤800px); the folder picker opens ABOVE it, and the dialog
 *  holds still (`paused`) while it is open.
 *
 *  Tool requests: a bot asks first unless its owner chooses "Skips approvals" here (off by
 *  default; `rooms.md`, "A bot"). A project picks the folder: the project's default folder.
 *
 *  Guardrails (#2605): the owner's words for this bot alone, sent with every turn it takes in the
 *  room, after the room's own guardrails. Optional; editable later from its ⋯ menu.
 *
 *  `peer` (#2597, mockup board 2): this operator's own bot in a room a paired instance hosts. The
 *  same agent and folder pickers; it runs HERE, always asks before a tool (no "skip approvals"),
 *  answers only its owner unless chosen otherwise, and the four facts of what that means are
 *  stated before it is added. Its guardrails stay HERE: the host never sees them. */
import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { TriangleAlert } from "lucide-react";

import { ApiError, api } from "../../lib/api";
import { useBrand } from "../../app/brand";
import { useConfig } from "../../app/config";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { useProjectPicker } from "../../app/useProjectPicker";
import { clientChoices, engineLabel, useEngineRoster } from "../../app/engineRoster";
import { specialistOptions } from "../../lib/specialistLaunch";
import type { SpecialistList } from "../../types/specialists";
import type { AddBotBody, AnswersTo, PeerBot, Room, RoomMember } from "../../types/rooms";
import { FolderPickerModal } from "../FolderPickerModal";
import { ArtifactDialog } from "../artifacts/ArtifactDialog";
import { GuardrailsField } from "../shares/GuardrailsField";
import {
  DEFAULT_BOT_GUARDRAILS,
  ROOM_GUARDRAILS_MAX,
  botGuardrailsHint,
} from "../../lib/roomGuardrails";
import { Seg } from "../hud/Controls";
import { nickProblem, nickProblemAmong } from "./roomModel";
import page from "../artifacts/artifacts.module.css";
import styles from "./rooms.module.css";

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("rooms.common.requestFailed");

const SPEC = "specialist:";
const bold = (s: string) => <b>{s}</b>;
const AGENT = "agent:";

/** Adding this operator's own bot to a room a paired instance hosts (#2597). */
export interface PeerAddTarget {
  hostName: string;
  roomTitle: string;
  /** The nicknames of the bots in the room now: a hint only, the host decides. */
  nicknames: readonly string[];
  add: (body: Omit<AddBotBody, "skip_approvals">) => Promise<PeerBot>;
}

/** Whether a failed add certainly stored nothing: a refusal (4xx) that names no recorded bot
 *  (`member` on the host's own route, `bot` on a paired instance's). */
function refusedBeforeRecorded(err: unknown): boolean {
  return (
    err instanceof ApiError &&
    err.status >= 400 &&
    err.status < 500 &&
    !(
      typeof err.record === "object" &&
      err.record !== null &&
      ("member" in err.record || "bot" in err.record)
    )
  );
}

export function AddBot({
  room,
  onAdded,
  onCancel,
  peer,
  returnFocusTo,
}: {
  room: Room | null;
  onAdded: (member: RoomMember | PeerBot) => void;
  onCancel: () => void;
  peer?: PeerAddTarget;
  /** The button that opened it: focus goes back there when it closes. */
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const brand = useBrand();
  const product = brand.name;
  const formId = useId();
  const nickHint = useId();
  const config = useConfig();
  const roster = useEngineRoster();
  const choices = useMemo(
    () =>
      clientChoices(
        roster.engines,
        config?.new_session_engines ?? [],
        config?.unavailable_clients ?? [],
      ),
    [roster.engines, config?.new_session_engines, config?.unavailable_clients],
  );
  const [pool, setPool] = useState<SpecialistList | null>(null);
  useEffect(() => {
    let live = true;
    // The pool is optional here: without it the form still offers every API agent.
    api.specialists().then(
      (list) => live && setPool(list),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  // A specialist is offered when its agent is an API agent that can start now.
  const specialists = useMemo(
    () =>
      specialistOptions(pool, choices.api, choices.api).filter((o) =>
        choices.api.includes(o.spec.current.engine),
      ),
    [pool, choices.api],
  );

  const [runsOn, setRunsOn] = useState("");
  const [nick, setNick] = useState("");
  const [cwd, setCwd] = useState(config?.default_project ?? "");
  // Works in (#2527): a project (its default folder) or a folder. A project is the default
  // when there is one; the choice is the operator's from then on.
  const picker = useProjectPicker();
  const projects = useMemo(
    () => (picker.projects ?? []).filter((p) => !!p.default_folder),
    [picker.projects],
  );
  const [whereChoice, setWhereChoice] = useState<"project" | "folder" | null>(null);
  const where = whereChoice ?? (projects.length > 0 ? "project" : "folder");
  const [projectChoice, setProjectChoice] = useState("");
  const project =
    projects.find((p) => p.id === projectChoice) ??
    projects.find((p) => p.id === config?.default_project_id) ??
    projects[0];
  const folder = where === "project" ? (project?.default_folder ?? "") : cwd.trim();
  // Tool requests (#2527): the owner may let this bot skip approvals, where its agent can.
  const [skip, setSkip] = useState(false);
  // A peer's bot answers only its owner unless the owner says otherwise (the server's default).
  const [answersTo, setAnswersTo] = useState<AnswersTo>(peer ? "only_me" : "everyone");
  // Its own guardrails (#2605): optional, the owner's words for this bot alone.
  const [guardrails, setGuardrails] = useState("");
  const [picking, setPicking] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  // One id per bot being added: a retry of the same request completes the same bot.
  const [operationId, setOperationId] = useState(() => crypto.randomUUID());
  /** The request whose outcome is not known to be "nothing was stored": the bot may already be
   *  recorded. It is kept as sent, with its id, so Try again completes THAT bot; the fields are
   *  locked meanwhile, because the same id with other values is a conflict. */
  const [held, setHeld] = useState<AddBotBody | null>(null);

  const chosen = runsOn || (choices.api[0] ? `${AGENT}${choices.api[0]}` : "");
  const problem = peer ? nickProblemAmong(nick, peer.nicknames) : nickProblem(nick, room);
  const ready = !busy && (held !== null || (!!chosen && !!nick && !problem && !!folder));
  const chosenSpec = chosen.startsWith(SPEC)
    ? specialists.find((o) => o.id === chosen.slice(SPEC.length))
    : undefined;
  const engine = chosenSpec ? chosenSpec.spec.current.engine : chosen.slice(AGENT.length);
  // A peer's bot always asks before a tool (#2597): a room can't switch that off.
  const canSkip = !peer && roster.engines.find((e) => e.id === engine)?.api?.can_bypass === true;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError("");
    const spec = chosenSpec;
    const body: AddBotBody = held ?? {
      operation_id: operationId,
      nickname: nick,
      cwd: folder,
      answers_to: answersTo,
      ...(guardrails.trim() ? { guardrails: guardrails.trim() } : {}),
      ...(skip && canSkip ? { skip_approvals: true as const } : {}),
      ...(spec
        ? { specialist: { id: spec.spec.id, version: spec.spec.current.version } }
        : { engine: chosen.slice(AGENT.length) }),
    };
    try {
      if (peer) onAdded(await peer.add(body));
      else if (room) onAdded(await api.addRoomBot(room.id, body));
    } catch (err) {
      setBusy(false);
      // Only a refusal the server made BEFORE recording the bot (a 4xx that names no member) is
      // proof that nothing was stored. Everything else keeps the request: a lost answer, a
      // server error, or a bot recorded whose session did not start.
      if (refusedBeforeRecorded(err)) {
        setHeld(null);
        setOperationId(crypto.randomUUID());
        setError(message(err));
      } else {
        setHeld(body);
        setError(keep("rooms.addBot.mayBeRecorded", { reason: message(err) }));
      }
    }
  };

  /** The operator's explicit new attempt. A bot the lost request did record stays in the room's
   *  list, where it can be removed. */
  const startOver = () => {
    setHeld(null);
    setOperationId(crypto.randomUUID());
    setError("");
  };

  const none = roster.loaded && choices.api.length === 0;
  const roomTitle = peer ? peer.roomTitle : (room?.title ?? "");
  const close = () => {
    if (!busy) onCancel();
  };
  return (
    <ArtifactDialog
      tag={t("rooms.addBot.tag")}
      value={roomTitle}
      title={peer ? t("rooms.addBot.titlePeer", { room: peer.roomTitle }) : t("rooms.addBot.title")}
      onClose={close}
      returnFocusTo={returnFocusTo}
      testId={peer ? "peer-add-bot" : "room-add-bot"}
      paused={picking !== null}
      wide
      actions={
        <>
          <button type="button" className={page.ghost} onClick={close} disabled={busy}>
            {t("rooms.common.cancel")}
          </button>
          {held && (
            <button type="button" className={page.ghost} onClick={startOver} disabled={busy}>
              {t("rooms.addBot.startOver")}
            </button>
          )}
          <button
            type="submit"
            form={formId}
            className={page.primary}
            disabled={!ready}
            data-testid="bot-add"
          >
            {busy
              ? t("rooms.addBot.starting")
              : held
                ? t("rooms.addBot.tryAgain")
                : peer
                  ? nick
                    ? t("rooms.addBot.addNick", { nick })
                    : t("rooms.addBot.addMine")
                  : t("rooms.addBot.add")}
          </button>
        </>
      }
    >
      {peer && (
        <p className={page.note}>{t("rooms.addBot.hostedBy", { host: peer.hostName, product })}</p>
      )}
      <form id={formId} className={styles.form} onSubmit={(e) => void submit(e)}>
        <fieldset className={styles.fields} disabled={held !== null} data-testid="bot-fields">
        <label className={page.fieldLbl}>
          {t("rooms.addBot.runsOn")}
          <select
            className={page.optInput}
            value={chosen}
            onChange={(e) => setRunsOn(e.target.value)}
            disabled={none}
            data-testid="bot-runs-on"
          >
            {specialists.length > 0 && (
              <optgroup label={t("rooms.addBot.specialists")}>
                {specialists.map((o) => (
                  <option key={o.id} value={`${SPEC}${o.id}`} disabled={o.blocked !== null}>
                    {o.text}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label={t("rooms.addBot.apiAgents")}>
              {choices.api.map((id) => (
                <option key={id} value={`${AGENT}${id}`}>
                  {engineLabel(id)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <p className={page.note}>
          {none
            ? t("rooms.addBot.noAgent")
            : peer
              ? t("rooms.addBot.runsOnPeer", { product })
              : t("rooms.addBot.runsOnNote", { product })}
        </p>
        <label className={page.fieldLbl}>
          {t("rooms.addBot.nickname")}
          <input
            className={page.optInput}
            value={nick}
            maxLength={32}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-describedby={nickHint}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => setNick(e.target.value.trim())}
            placeholder={t("rooms.addBot.nickPlaceholder")}
            data-testid="bot-nickname"
          />
        </label>
        <p id={nickHint} className={problem ? page.error : page.note}>
          {problem ??
            (peer
              ? t("rooms.addBot.nickHintPeer", { nick: nick || t("rooms.addBot.nicknameWord") })
              : t("rooms.addBot.nickHint", { nick: nick || t("rooms.addBot.nicknameWord") }))}
        </p>
        <div className={styles.segRow}>
          <span className={styles.segLabel}>{t("rooms.addBot.worksIn")}</span>
          <Seg
            label={t("rooms.addBot.worksIn")}
            value={where}
            onChange={setWhereChoice}
            testId="bot-where"
            options={[
              { value: "project", label: t("rooms.addBot.aProject") },
              { value: "folder", label: t("rooms.addBot.aFolder") },
            ]}
          />
        </div>
        {where === "project" ? (
          <>
            <label className={page.fieldLbl}>
              {t("rooms.addBot.project")}
              <select
                className={page.optInput}
                value={project?.id ?? ""}
                onChange={(e) => setProjectChoice(e.target.value)}
                disabled={projects.length === 0}
                data-testid="bot-project"
              >
                {projects.length === 0 && <option value="">{t("rooms.addBot.noProjectOption")}</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <p className={page.note} data-testid="bot-project-folder">
              {project
                ? t("rooms.addBot.projectFolder", { folder: project.default_folder })
                : picker.projects === null && !picker.failed
                  ? t("rooms.addBot.loadingProjects")
                  : t("rooms.addBot.noProjectFolder")}
            </p>
          </>
        ) : (
          <div className={styles.folder}>
            <label className={page.fieldLbl}>
              {t("rooms.addBot.folder")}
              <input
                className={page.optInput}
                value={cwd}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setCwd(e.target.value)}
                placeholder={t("rooms.addBot.folderPlaceholder")}
                data-testid="bot-folder"
              />
            </label>
            <button
              type="button"
              className={page.ghost}
              onClick={(e) => setPicking({ returnTo: e.currentTarget })}
            >
              {t("rooms.addBot.chooseFolder")}
            </button>
          </div>
        )}
        <p className={page.note}>
          {peer
            ? t("rooms.addBot.folderNotePeer", { product, nick: nick || t("rooms.addBot.itWord") })
            : t("rooms.addBot.folderNote")}
        </p>
        <div className={styles.segRow}>
          <span className={styles.segLabel} id={`${formId}-answers`}>
            {t("rooms.addBot.answersTo")}
          </span>
          <Seg
            label={t("rooms.addBot.answersTo")}
            value={answersTo}
            onChange={setAnswersTo}
            testId="bot-answers"
            options={
              peer
                ? [
                    { value: "only_me", label: t("rooms.addBot.onlyMe") },
                    { value: "everyone", label: t("rooms.addBot.everyone") },
                  ]
                : [
                    { value: "everyone", label: t("rooms.addBot.everyone") },
                    { value: "only_me", label: t("rooms.addBot.onlyMe") },
                  ]
            }
          />
        </div>
        <p className={page.note}>
          {peer ? t("rooms.addBot.answersNotePeer") : t("rooms.addBot.answersNote")}
        </p>
        <GuardrailsField
          value={guardrails}
          onChange={setGuardrails}
          audience={t("rooms.addBot.audience")}
          label={t("rooms.addBot.guardrailsLabel", { nick: nick || t("rooms.addBot.thisBotWord") })}
          hint={
            peer
              ? t("rooms.addBot.guardrailsHintPeer", { hint: botGuardrailsHint(), product, host: peer.hostName })
              : botGuardrailsHint()
          }
          placeholder={t("rooms.room.botGuardrailsPlaceholder")}
          defaultText={DEFAULT_BOT_GUARDRAILS}
          max={ROOM_GUARDRAILS_MAX}
          testId="bot-guardrails"
        />
        {peer ? (
          <div className={page.warn} data-testid="peer-bot-warning">
            <TriangleAlert size={16} aria-hidden="true" />
            <p>
              <b>{nick ? t("rooms.addBot.beforeNick", { nick }) : t("rooms.addBot.beforeIt")}</b>
            </p>
            <ul className={page.bullets}>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>{rich(t("rooms.addBot.warnWhere", protect({ product })), [bold])}</span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>{rich(t("rooms.addBot.warnWho", protect({ host: peer.hostName })), [bold, bold])}</span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>{rich(t("rooms.addBot.warnApprovals"), [bold])}</span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>{rich(t("rooms.addBot.warnLeaves", protect({ host: peer.hostName })), [bold])}</span>
              </li>
            </ul>
          </div>
        ) : (
        <>
        <div className={styles.segRow}>
          <span className={styles.segLabel}>{t("rooms.addBot.toolRequests")}</span>
          <Seg
            label={t("rooms.addBot.toolRequests")}
            value={skip && canSkip ? "skip" : "ask"}
            onChange={(v) => setSkip(v === "skip")}
            testId="bot-approvals"
            options={[
              { value: "ask", label: t("rooms.addBot.asksFirst") },
              ...(canSkip ? [{ value: "skip" as const, label: t("rooms.addBot.skips") }] : []),
            ]}
          />
        </div>
        <p className={skip && canSkip ? page.error : page.note} data-testid="bot-approvals-note">
          {skip && canSkip
            ? t("rooms.addBot.skipNote")
            : canSkip
              ? t("rooms.addBot.askNoteCanSkip")
              : t("rooms.addBot.askNote")}
        </p>
        </>
        )}
        </fieldset>
        {error && (
          <p className={page.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </form>
      {picking && (
        <FolderPickerModal
          initialPath={cwd || undefined}
          title={t("rooms.addBot.pickerTitle")}
          onPick={(p) => {
            setCwd(p);
            setPicking(null);
          }}
          onCancel={() => setPicking(null)}
          returnFocusTo={picking.returnTo}
          aboveDialog
        />
      )}
    </ArtifactDialog>
  );
}
