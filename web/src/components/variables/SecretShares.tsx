/** Secrets shared with a paired instance (#2500 P2). The owner shares ONE global secret with ONE
 *  paired instance (`ShareSecretDialog`), follows each copy's state and revokes it
 *  (`SecretSharing`), and rotates the value (`RotateDialog`). The receiver binds what peers
 *  delivered into its projects and decides on agent access per binding (`SharedWithYou`).
 *
 *  No value is ever read or shown here: the server returns ids, revisions, states and times.
 *  A new value typed into Rotate lives in this component's state only until it is saved. */
import { useId, useState } from "react";
import { api } from "../../lib/api";
import type { FederationPeer } from "../../lib/federation";
import {
  COOPERATIVE_LINE,
  DEFAULT_END,
  DEFAULT_LEASE,
  END_CHOICES,
  LEASE_CHOICES,
  LEASE_LINE,
  SHARE_ACK,
  USE_LINE,
  bindingHint,
  canShare,
  copyRow,
  refusalRow,
  eventWords,
  grantRow,
  peerName,
  when,
  type SharedCopies,
  type SharedCopy,
  type VariableGrant,
  type VariableGrantEvent,
} from "../../lib/secretShares";
import type { SharedVariable } from "../../types/variables";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { formatSize } from "./secretFile";
import buttons from "../ui/actionButton.module.css";
import vstyles from "../../routes/Variables.module.css";
import s from "./SecretShares.module.css";

const message = (e: unknown) => (e instanceof Error ? e.message : "The request failed. Try again.");
const nowS = () => Date.now() / 1000;

function Chips({ chips }: { chips: { text: string; kind: string }[] }) {
  return (
    <>
      {chips.map((c) => (
        <span key={c.text} className={s.chip} data-kind={c.kind}>
          {c.text}
        </span>
      ))}
    </>
  );
}

function Choice({ label, options, value, onChange, disabled }: {
  label: string;
  options: readonly { value: string; label: string }[];
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className={s.field} role="group" aria-labelledby={id}>
      <span id={id}>{label}</span>
      <div className={vstyles.seg}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            className={vstyles.segOption}
            aria-pressed={value === o.value}
            disabled={disabled}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Share secrets with ONE paired instance: one secret, or (#2500 P3) an explicit selection
 *  of a collection's secrets, nothing pre-selected. Each selected secret is its own grant (one
 *  grant per value). Confirms only with an instance, at least one secret and the operator's
 *  explicit word (`accept_risk: true` is sent only then). */
export function ShareSecretDialog({ variables, collection, peers, returnFocusTo, onClose, onShared }: {
  variables: readonly SharedVariable[];
  /** The collection the choice comes from (a multi-select); absent for one secret. */
  collection?: string;
  peers: readonly FederationPeer[];
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onShared: (grants: VariableGrant[], failed: { name: string; error: string }[]) => void;
}) {
  const trusted = peers.filter((p) => p.state === "trusted");
  const single = collection === undefined && variables.length === 1;
  const [peer, setPeer] = useState(trusted.length === 1 ? trusted[0].peer_id : "");
  const [lease, setLease] = useState<string>(DEFAULT_LEASE);
  const [ends, setEnds] = useState<string>(DEFAULT_END);
  const [ack, setAck] = useState(false);
  const [chosen, setChosen] = useState<string[]>(single && variables[0].id ? [variables[0].id] : []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = peer ? peerName(peers, peer) : "The other instance";
  const selected = variables.filter((v) => v.id && chosen.includes(v.id));
  const ready = canShare(peer, ack) && selected.length > 0;
  const share = async () => {
    if (!ready) return;
    setBusy(true);
    setError("");
    const made: VariableGrant[] = [];
    const failed: { name: string; error: string }[] = [];
    // One grant per secret, one after another: each is its own consent record and its own
    // refusal; a refusal of one never undoes another.
    for (const v of selected) {
      try {
        const r = await api.createVariableGrant({
          variable_id: v.id!,
          peer_id: peer,
          expires_in: Number(ends),
          lease_seconds: Number(lease),
          accept_risk: true,
        });
        made.push(r.grant);
      } catch (e) {
        failed.push({ name: v.name, error: message(e) });
      }
    }
    if (made.length === 0 && failed.length > 0) {
      setError(failed.map((f) => `${f.name}: ${f.error}`).join(" · "));
      setBusy(false);
      return;
    }
    onShared(made, failed);
  };
  const title = single
    ? `Share “${variables[0].name}” with a paired instance`
    : `Share secrets from “${collection ?? "the library"}” with a paired instance`;
  return (
    <ConfirmDialog
      tag={single ? `SECRET // ${variables[0].name}` : `COLLECTION // ${collection ?? ""}`}
      title={title}
      confirmLabel={busy ? "Sharing…" : single ? "Share secret" : `Share ${selected.length || ""} secret${selected.length === 1 ? "" : "s"}`.replace("  ", " ")}
      confirmDisabled={!ready || busy}
      busy={busy}
      onCancel={onClose}
      onConfirm={() => void share()}
      returnFocusTo={returnFocusTo}
      markers={{ dialog: { "data-testid": "share-secret-dialog" } }}
    >
      <label className={s.field}>
        <span>Instance</span>
        <select value={peer} disabled={busy} onChange={(e) => setPeer(e.target.value)}>
          <option value="">Choose a paired instance</option>
          {trusted.map((p) => (
            <option key={p.peer_id} value={p.peer_id}>
              {p.name}
              {p.connected === false ? " (offline)" : ""}
            </option>
          ))}
        </select>
      </label>
      {trusted.length === 0 && <p className={s.lead}>Pair an instance in Settings → Peers first.</p>}
      {!single && (
        <fieldset className={s.choose} data-testid="share-secret-choice">
          <legend>Secrets to share</legend>
          <p className={s.lead}>
            Choose each one. Only the secrets you tick are shared, each as its own share; the collection
            itself, its other variables and later additions are not.
          </p>
          {variables.map((v) => (
            <label key={v.id} className={s.ack}>
              <input
                type="checkbox"
                checked={!!v.id && chosen.includes(v.id)}
                disabled={busy}
                onChange={(e) =>
                  setChosen(e.target.checked ? [...chosen, v.id!] : chosen.filter((id) => id !== v.id))
                }
              />
              <span>{v.name}</span>
            </label>
          ))}
        </fieldset>
      )}
      <div className={s.field}>
        <span>They can</span>
        <p className={s.lead}><b>Use it.</b> {USE_LINE}</p>
      </div>
      <Choice label="Copy lasts" options={LEASE_CHOICES} value={lease} onChange={setLease} disabled={busy} />
      <p className={s.lead}>{LEASE_LINE}</p>
      <Choice label="Share ends" options={END_CHOICES} value={ends} onChange={setEnds} disabled={busy} />
      <p className={s.lead}>Ends {when(nowS() + Number(ends))}. You can revoke it sooner.</p>
      <div className={s.warnbox} data-testid="share-secret-warning">
        <p>
          <b>{name} receives {single ? "the value itself" : "the value of each secret you tick"}.</b> Revoking
          deletes their copy when they confirm. If they are offline, it goes when the copy's lease ends, at
          the latest 2.5 minutes after.
        </p>
        <p>{COOPERATIVE_LINE}</p>
      </div>
      <label className={s.ack}>
        <input type="checkbox" checked={ack} disabled={busy} onChange={(e) => setAck(e.target.checked)} />
        <span>{SHARE_ACK}</span>
      </label>
      {error && <p className={vstyles.error} role="alert">{error}</p>}
    </ConfirmDialog>
  );
}

/** Rotate a shared secret's value now: a new revision reaches every instance it is shared with. */
export function RotateDialog({ variable, returnFocusTo, onClose, onRotated }: {
  variable: SharedVariable;
  returnFocusTo?: HTMLElement | null;
  onClose: () => void;
  onRotated: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const save = async () => {
    if (!variable.id || !value) return;
    setBusy(true);
    setError("");
    try {
      await api.updateVariable(variable.id, { value }, variable.updated_at);
      setValue("");
      onRotated();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  return (
    <ConfirmDialog
      tag={`SECRET // ${variable.name}`}
      title={`Rotate “${variable.name}” now`}
      confirmLabel={busy ? "Saving…" : "Save and deliver"}
      confirmDisabled={!value || busy}
      busy={busy}
      onCancel={onClose}
      onConfirm={() => void save()}
      returnFocusTo={returnFocusTo}
      markers={{ dialog: { "data-testid": "rotate-secret-dialog" } }}
    >
      <p className={s.lead}>
        Enter the new value. Every instance it is shared with receives the new revision, and their old
        value is deleted as soon as each one confirms. Change it at the service that issued it too, or
        the old value keeps working there.
      </p>
      <label className={s.field}>
        <span>New value</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
        />
      </label>
      {error && <p className={vstyles.error} role="alert">{error}</p>}
    </ConfirmDialog>
  );
}

/** The owner's panel for ONE secret: every grant's state, Revoke, the activity log, Rotate now
 *  and Share with another. Shown in the secret's editor. */
export function SecretSharing({ variable, grants, peers, disabled, onChanged, onRotated }: {
  variable: SharedVariable;
  grants: readonly VariableGrant[];
  peers: readonly FederationPeer[];
  disabled: boolean;
  onChanged: () => void;
  onRotated: () => void;
}) {
  const mine = grants.filter((g) => g.variable_id === variable.id);
  const [dialog, setDialog] = useState<null | { kind: "share" | "rotate"; from: HTMLElement }>(null);
  const [revoking, setRevoking] = useState<null | { grant: VariableGrant; from: HTMLElement }>(null);
  const [activity, setActivity] = useState<null | { grant: VariableGrant; events: VariableGrantEvent[] }>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const live = mine.filter((g) => g.state === "live").length;
  const showActivity = async (g: VariableGrant) => {
    setError("");
    try {
      const r = await api.variableGrantEvents(g.grant_id);
      setActivity({ grant: g, events: r.events });
    } catch (e) {
      setError(message(e));
    }
  };
  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    setError("");
    try {
      await api.revokeVariableGrant(revoking.grant.grant_id);
      setRevoking(null);
      onChanged();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={s.panel} aria-label="Shared with paired instances" data-testid="secret-sharing">
      <h3 className={s.title}>Shared with paired instances{live ? ` · ${live}` : ""}</h3>
      {mine.length === 0 ? (
        <p className={s.empty}>Not shared. Share it to let a paired instance's agents use it there.</p>
      ) : (
        <ul className={s.list}>
          {mine.map((g) => {
            const peer = peers.find((p) => p.peer_id === g.peer_id) ?? null;
            const row = grantRow(g, peer);
            return (
              <li key={g.grant_id} className={s.row} data-tone={row.tone} data-testid="grant-row" data-status={g.status}>
                <span className={s.who}>
                  {peerName(peers, g.peer_id)} <Chips chips={row.chips} />
                </span>
                <span className={s.actions}>
                  <button type="button" className={buttons.ghost} disabled={disabled} onClick={() => void showActivity(g)}>
                    Activity
                  </button>
                  {row.revocable && (
                    <button
                      type="button"
                      className={buttons.ghost}
                      disabled={disabled || busy}
                      onClick={(e) => setRevoking({ grant: g, from: e.currentTarget })}
                    >
                      Revoke
                    </button>
                  )}
                </span>
                <p className={s.line}>{row.line}</p>
              </li>
            );
          })}
        </ul>
      )}
      {activity && (
        <div data-testid="grant-activity">
          <p className={s.title}>Activity · {peerName(peers, activity.grant.peer_id)}</p>
          <ul className={s.audit}>
            {[...activity.events].reverse().map((e, i) => (
              <li key={i}>
                <span>{when(e.at)}</span>
                <span>{eventWords(e)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && <p className={vstyles.error} role="alert">{error}</p>}
      <div className={s.actions}>
        {live > 0 && variable.kind === "secret" && (
          <button type="button" className={buttons.ghost} disabled={disabled} onClick={(e) => setDialog({ kind: "rotate", from: e.currentTarget })}>
            Rotate now…
          </button>
        )}
        {live > 0 && variable.kind === "secret_file" && (
          <p className={s.hint}>To rotate it, replace the file above and save: every instance it is shared with gets the new file.</p>
        )}
        <button
          type="button"
          className={buttons.ghost}
          disabled={disabled || !variable.set || variable.needs_reentry}
          onClick={(e) => setDialog({ kind: "share", from: e.currentTarget })}
        >
          {mine.length ? "Share with another…" : "Share…"}
        </button>
      </div>
      {dialog?.kind === "share" && (
        <ShareSecretDialog
          variables={[variable]}
          peers={peers}
          returnFocusTo={dialog.from}
          onClose={() => setDialog(null)}
          onShared={() => {
            setDialog(null);
            onChanged();
          }}
        />
      )}
      {dialog?.kind === "rotate" && (
        <RotateDialog
          variable={variable}
          returnFocusTo={dialog.from}
          onClose={() => setDialog(null)}
          onRotated={() => {
            setDialog(null);
            onRotated();
          }}
        />
      )}
      {revoking && (
        <ConfirmDialog
          tag="REVOKE SHARE"
          title={`Revoke “${variable.name}” for ${peerName(peers, revoking.grant.peer_id)}?`}
          confirmLabel={busy ? "Revoking…" : "Revoke"}
          danger
          busy={busy}
          onCancel={() => setRevoking(null)}
          onConfirm={() => void revoke()}
          returnFocusTo={revoking.from}
        >
          <p className={s.lead}>
            Their copy is deleted when they confirm, or at the latest when its lease ends plus 2.5 minutes.
            If that host's administrator may have copied it, rotate the secret too.
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}

/** One delivered copy's bindings and the bind form. */
function CopyBindings({ copy, projects, peers, onChanged }: {
  copy: SharedCopy;
  projects: readonly { id: string; name: string }[];
  peers: readonly FederationPeer[];
  onChanged: () => void;
}) {
  const [project, setProject] = useState("");
  const [name, setName] = useState("");
  const [access, setAccess] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Turning agent access on ALWAYS asks first, for an existing binding and for a new one alike:
  // the enabling write is sent only from the confirmation (Hermes 9476).
  const [confirm, setConfirm] = useState<null | { project: string; name: string; from: HTMLElement; isNew: boolean }>(null);
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const bound = new Set(copy.bindings.map((b) => b.project_id));
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      onChanged();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const clearForm = () => {
    setProject("");
    setName("");
    setAccess(false);
  };
  const bindNew = async (from: HTMLElement | null) => {
    if (access) {
      // A new binding with agent access: the confirmation sends it, never this submit.
      setConfirm({ project, name, from: from ?? document.body, isNew: true });
      return;
    }
    if (await run(() => api.bindSharedCopy(copy.mirror_id, project, { name, agent_access: false }))) clearForm();
  };
  const ids = useId();
  return (
    <div className={s.panel} data-testid="copy-bindings">
      <p className={s.title}>Used in</p>
      {copy.bindings.length === 0 && <p className={s.empty}>Not used in any project yet. Nothing uses it until you bind it.</p>}
      {copy.bindings.map((b) => {
        const pname = names.get(b.project_id) ?? b.project_id;
        return (
          <div key={b.project_id} className={s.binding} data-testid="copy-binding" data-project={b.project_id}>
            <span>
              <b>{pname}</b> <span className={s.as}>as {b.name}</span>
            </span>
            <span className={s.toggle}>
              <button
                type="button"
                role="switch"
                aria-checked={b.agent_access}
                aria-label={`Agents in ${pname} may ask for it`}
                className={vstyles.switch}
                disabled={busy}
                onClick={(e) =>
                  b.agent_access
                    ? void run(() => api.bindSharedCopy(copy.mirror_id, b.project_id, { name: b.name, agent_access: false }))
                    : setConfirm({ project: b.project_id, name: b.name, from: e.currentTarget, isNew: false })
                }
              />
              Agents may ask for it
            </span>
            <button
              type="button"
              className={buttons.ghost}
              disabled={busy}
              onClick={() => void run(() => api.unbindSharedCopy(copy.mirror_id, b.project_id))}
            >
              Unbind
            </button>
            <p className={s.hint}>{bindingHint(pname, b.agent_access, copy.kind)}</p>
          </div>
        );
      })}
      <form
        className={s.bind}
        onSubmit={(e) => {
          e.preventDefault();
          const submitter = (e.nativeEvent as SubmitEvent).submitter;
          void bindNew(submitter instanceof HTMLElement ? submitter : null);
        }}
      >
        <label className={s.field}>
          <span>Project</span>
          <select value={project} disabled={busy} onChange={(e) => setProject(e.target.value)}>
            <option value="">Choose a project</option>
            {projects
              .filter((p) => !bound.has(p.id))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
        </label>
        <label className={s.field}>
          <span>Name in that project</span>
          <input value={name} disabled={busy} placeholder="e.g. deploy_token" autoComplete="off" spellCheck={false} onChange={(e) => setName(e.target.value)} />
        </label>
        <span className={`${s.toggle} ${s.full}`}>
          <button
            type="button"
            role="switch"
            aria-checked={access}
            aria-labelledby={`${ids}-access`}
            className={vstyles.switch}
            disabled={busy}
            onClick={() => setAccess(!access)}
          />
          <span id={`${ids}-access`}>Agents may ask for it</span>
        </span>
        <p className={`${s.hint} ${s.full}`}>
          {access || copy.kind === "secret_file" ? bindingHint("that project", access, copy.kind) : "Off: that project's MCP servers can use it as a credential, nothing else."} The name must be free in that project; a project's own variable of the same name always wins.
        </p>
        <div className={`${s.actions} ${s.full}`}>
          <button type="submit" className={buttons.primary} disabled={busy || !project || !name}>
            Use in project
          </button>
        </div>
      </form>
      {error && <p className={vstyles.error} role="alert">{error}</p>}
      {confirm && (
        <ConfirmDialog
          tag={`SHARED SECRET // ${names.get(confirm.project) ?? confirm.project}`}
          title={`Let agents in ${names.get(confirm.project) ?? confirm.project} ask for “${confirm.name}”?`}
          confirmLabel="Allow agents"
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const c = confirm;
            if (await run(() => api.bindSharedCopy(copy.mirror_id, c.project, { name: c.name, agent_access: true }))) {
              setConfirm(null);
              if (c.isNew) clearForm();
            }
          }}
          returnFocusTo={confirm.from}
        >
          <p className={s.lead}>
            Agents in {names.get(confirm.project) ?? confirm.project} can then ask for this secret, which came
            from {peerName(peers, copy.peer_id)}, through the secrets tool. They get the value on this machine,
            and every use is logged. Template sends there can type it. Turn it off at any time.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** The receiver's list of what paired instances shared with this BattleLab. */
export function SharedWithYou({ copies, peers, projects, onChanged }: {
  copies: SharedCopies | null;
  peers: readonly FederationPeer[];
  projects: readonly { id: string; name: string }[];
  onChanged: () => void;
}) {
  // `undefined` until the operator opens or closes one: a single copy then starts open.
  const [chosen, setOpen] = useState<string | null | undefined>(undefined);
  const rows = copies?.variables ?? [];
  // A refusal of a FIRST delivery leaves no copy: it is shown per instance on its own (Hermes
  // 9476), never as an invented copy. An instance with copies shows it on its copies' rows.
  const withCopies = new Set(rows.map((c) => c.peer_id));
  const peerRefusals = Object.entries(copies?.refusals ?? {}).filter(([pid]) => !withCopies.has(pid));
  const open = chosen === undefined ? (rows.length === 1 ? rows[0].mirror_id : null) : chosen;
  return (
    <section aria-label="Shared with you" data-testid="shared-with-you">
      <p className={s.lead}>
        Secrets paired instances shared with this BattleLab. You never see a value, and the owner's name for
        it does not travel: you name it in each project you bind it to. Nothing uses it until you bind it.
      </p>
      {rows.length === 0 && peerRefusals.length === 0 && <p className={s.empty}>Nothing is shared with you.</p>}
      {peerRefusals.length > 0 && (
        <ul className={s.list}>
          {peerRefusals.map(([pid, r]) => {
            const row = refusalRow(peers.find((p) => p.peer_id === pid) ?? null, pid, r);
            return (
              <li key={pid} className={s.row} data-tone={row.tone} data-testid="refusal-row" data-peer={pid}>
                <span className={s.who}>
                  From {peerName(peers, pid)} <Chips chips={row.chips} />
                </span>
                <p className={s.line}>{row.line}</p>
              </li>
            );
          })}
        </ul>
      )}
      <ul className={s.list}>
        {rows.map((c) => {
          const peer = peers.find((p) => p.peer_id === c.peer_id) ?? null;
          const row = copyRow(c, peer, copies?.refusals?.[c.peer_id]);
          return (
            <li key={c.mirror_id} className={s.row} data-tone={row.tone} data-testid="copy-row" data-state={c.state}>
              <span className={s.who}>
                From {peerName(peers, c.peer_id)} <Chips chips={row.chips} />
              </span>
              <span className={s.actions}>
                <span className={s.id}>
                  {c.kind === "secret_file" && c.file ? `file ${c.file.name} · ${formatSize(c.file.size)} · ` : "secret "}
                  {c.variable_uid.slice(0, 8)}
                </span>
                <button
                  type="button"
                  className={buttons.ghost}
                  aria-expanded={open === c.mirror_id}
                  onClick={() => setOpen(open === c.mirror_id ? null : c.mirror_id)}
                >
                  {open === c.mirror_id ? "Hide projects" : `Projects · ${c.bindings.length}`}
                </button>
              </span>
              <p className={s.line}>{row.line}</p>
              {open === c.mirror_id && (
                <div className={s.full}>
                  <CopyBindings copy={c} projects={projects} peers={peers} onChanged={onChanged} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className={s.hint}>
        A revoked secret disappears from this list with its bindings; transcripts from before keep it masked.
        Unpairing an instance in Settings → Peers deletes every secret it shared, at once.
      </p>
    </section>
  );
}
