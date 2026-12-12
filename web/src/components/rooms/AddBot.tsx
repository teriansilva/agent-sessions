/** Rooms (#2527 P1, mockup board 4): add a bot to a room. A bot runs on a specialist from the
 *  pool or on any API agent, gets a nickname, and starts in a folder. Shown in the page, not as a
 *  dialog, so the folder picker is the only modal on screen.
 *
 *  Tool requests: a bot asks first unless its owner chooses "Skips approvals" here (off by
 *  default; `rooms.md`, "A bot"). A project picks the folder: the project's default folder.
 *
 *  `peer` (#2597, mockup board 2): this operator's own bot in a room a paired instance hosts. The
 *  same agent and folder pickers; it runs HERE, always asks before a tool (no "skip approvals"),
 *  answers only its owner unless chosen otherwise, and the four facts of what that means are
 *  stated before it is added. */
import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { TriangleAlert } from "lucide-react";

import { ApiError, api } from "../../lib/api";
import { useConfig } from "../../app/config";
import { useProjectPicker } from "../../app/useProjectPicker";
import { clientChoices, engineLabel, useEngineRoster } from "../../app/engineRoster";
import { specialistOptions } from "../../lib/specialistLaunch";
import type { SpecialistList } from "../../types/specialists";
import type { AddBotBody, AnswersTo, PeerBot, Room, RoomMember } from "../../types/rooms";
import { FolderPickerModal } from "../FolderPickerModal";
import { Seg } from "../hud/Controls";
import { nickProblem, nickProblemAmong } from "./roomModel";
import page from "../artifacts/artifacts.module.css";
import styles from "./rooms.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

const SPEC = "specialist:";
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
}: {
  room: Room | null;
  onAdded: (member: RoomMember | PeerBot) => void;
  onCancel: () => void;
  peer?: PeerAddTarget;
}) {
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
  const [picking, setPicking] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
        setError(
          `${message(err)} The bot may already be in the room. Try again finishes this same bot.`,
        );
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
  return (
    <section
      className={styles.addBot}
      aria-label={peer ? "Add my bot" : "Add a bot"}
      data-testid={peer ? "peer-add-bot" : "room-add-bot"}
    >
      {peer && (
        <p className={page.kicker}>
          Room <span aria-hidden="true">//</span> {peer.roomTitle} · hosted by {peer.hostName}
        </p>
      )}
      <h2 className={page.sh2}>
        {peer ? `Add your bot to “${peer.roomTitle}”` : "Add a bot to this room"}
      </h2>
      <form id={formId} className={styles.form} onSubmit={(e) => void submit(e)}>
        <fieldset className={styles.fields} disabled={held !== null} data-testid="bot-fields">
        <label className={page.fieldLbl}>
          Runs on
          <select
            className={page.optInput}
            value={chosen}
            onChange={(e) => setRunsOn(e.target.value)}
            disabled={none}
            data-testid="bot-runs-on"
          >
            {specialists.length > 0 && (
              <optgroup label="Specialists">
                {specialists.map((o) => (
                  <option key={o.id} value={`${SPEC}${o.id}`} disabled={o.blocked !== null}>
                    {o.text}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="API agents">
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
            ? "No API agent can start right now. Set one up in Settings → Agents; a terminal agent can’t be a bot."
            : peer
              ? "An API session on this BattleLab. Specialists work too."
              : "A specialist from your pool, or any API agent. It is a session of its own on this BattleLab, with your login."}
        </p>
        <label className={page.fieldLbl}>
          Nickname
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
            placeholder="pixel"
            data-testid="bot-nickname"
          />
        </label>
        <p id={nickHint} className={problem ? page.error : page.note}>
          {problem ??
            (peer
              ? `How the room addresses it: @${nick || "nickname"}.`
              : `You address it as @${nick || "nickname"}. Unique in the room.`)}
        </p>
        <div className={styles.segRow}>
          <span className={styles.segLabel}>Works in</span>
          <Seg
            label="Works in"
            value={where}
            onChange={setWhereChoice}
            testId="bot-where"
            options={[
              { value: "project", label: "A project" },
              { value: "folder", label: "A folder" },
            ]}
          />
        </div>
        {where === "project" ? (
          <>
            <label className={page.fieldLbl}>
              Project
              <select
                className={page.optInput}
                value={project?.id ?? ""}
                onChange={(e) => setProjectChoice(e.target.value)}
                disabled={projects.length === 0}
                data-testid="bot-project"
              >
                {projects.length === 0 && <option value="">No project with a folder</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <p className={page.note} data-testid="bot-project-folder">
              {project
                ? `Its session starts in the project's default folder, ${project.default_folder}, and is listed under this project.`
                : picker.projects === null && !picker.failed
                  ? "Loading your projects…"
                  : "No project has a folder yet. Pick a folder instead."}
            </p>
          </>
        ) : (
          <div className={styles.folder}>
            <label className={page.fieldLbl}>
              Folder
              <input
                className={page.optInput}
                value={cwd}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/home/you/projects/shop-web"
                data-testid="bot-folder"
              />
            </label>
            <button
              type="button"
              className={page.ghost}
              onClick={(e) => setPicking({ returnTo: e.currentTarget })}
            >
              Choose folder…
            </button>
          </div>
        )}
        <p className={page.note}>
          {peer
            ? `One of this BattleLab's folders. Where @${nick || "it"} starts; not a sandbox.`
            : "This is not a sandbox: the bot can reach what your account can."}
        </p>
        <div className={styles.segRow}>
          <span className={styles.segLabel} id={`${formId}-answers`}>
            Answers to
          </span>
          <Seg
            label="Answers to"
            value={answersTo}
            onChange={setAnswersTo}
            testId="bot-answers"
            options={
              peer
                ? [
                    { value: "only_me", label: "Only me" },
                    { value: "everyone", label: "Everyone in the room" },
                  ]
                : [
                    { value: "everyone", label: "Everyone in the room" },
                    { value: "only_me", label: "Only me" },
                  ]
            }
          />
        </div>
        <p className={page.note}>
          {peer
            ? "Who can start its turns, not who reads its answers: everyone in the room reads those. You can change it later."
            : "Who may address it. Today that is you either way; it matters once other people join a room."}
        </p>
        {peer ? (
          <div className={page.warn} data-testid="peer-bot-warning">
            <TriangleAlert size={16} aria-hidden="true" />
            <p>
              <b>Before you add {nick ? `@${nick}` : "it"}</b>
            </p>
            <ul className={page.bullets}>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>
                  <b>Where it runs:</b> here, on this BattleLab, in the folder you pick, with your
                  login.
                </span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>
                  <b>Who starts its turns:</b> only you, or with <b>Everyone in the room</b> also{" "}
                  {peer.hostName}&rsquo;s operator and other members.
                </span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>
                  <b>Approvals:</b> it always asks before a tool, in its session here. A room
                  can&rsquo;t switch that off.
                </span>
              </li>
              <li>
                <span className={page.sq} aria-hidden="true" />
                <span>
                  <b>What leaves:</b> its answers, posted to the room on {peer.hostName}, which
                  everyone in the room reads. Text that looks like a secret is redacted first.
                </span>
              </li>
            </ul>
          </div>
        ) : (
        <>
        <div className={styles.segRow}>
          <span className={styles.segLabel}>Tool requests</span>
          <Seg
            label="Tool requests"
            value={skip && canSkip ? "skip" : "ask"}
            onChange={(v) => setSkip(v === "skip")}
            testId="bot-approvals"
            options={[
              { value: "ask", label: "Asks me first" },
              ...(canSkip ? [{ value: "skip" as const, label: "Skips approvals" }] : []),
            ]}
          />
        </div>
        <p className={skip && canSkip ? page.error : page.note} data-testid="bot-approvals-note">
          {skip && canSkip
            ? "It will run commands and change files without asking you first, with your login. This cannot be turned off again for this bot: to make it ask, remove it and add it again."
            : canSkip
              ? "It asks you before it uses a tool, in its own session. You can let it skip approvals later too."
              : "It asks you before it uses a tool, in its own session. This agent cannot skip approvals."}
        </p>
        </>
        )}
        </fieldset>
        {error && (
          <p className={page.error} role="alert">
            {error}
          </p>
        )}
        <div className={page.btnRow}>
          <button type="button" className={page.ghost} onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          {held && (
            <button type="button" className={page.ghost} onClick={startOver} disabled={busy}>
              Start over
            </button>
          )}
          <button type="submit" className={page.primary} disabled={!ready} data-testid="bot-add">
            {busy
              ? "Starting its session…"
              : held
                ? "Try again"
                : peer
                  ? `Add ${nick ? `@${nick}` : "my bot"}`
                  : "Add bot"}
          </button>
        </div>
      </form>
      {picking && (
        <FolderPickerModal
          initialPath={cwd || undefined}
          title="Where the bot's session starts"
          onPick={(p) => {
            setCwd(p);
            setPicking(null);
          }}
          onCancel={() => setPicking(null)}
          returnFocusTo={picking.returnTo}
        />
      )}
    </section>
  );
}
