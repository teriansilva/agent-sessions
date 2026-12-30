/** A messenger connector's recipients and its send switch (#1832, #1746 P2a).
 *
 *  **The allowlist is built only from what the server lists.** The candidates come from the
 *  adapter (the chats or rooms the bot can see now) and the server keeps that list as a snapshot;
 *  the save sends ids only, and the server takes every label from its own reading. There is no
 *  field to type an id into, and nothing the client says about a chat is believed.
 *
 *  **Consent is bound to the bot.** Recipients chosen for one bot (or homeserver) are no consent
 *  for another: after such a change the server switches sending off once and keeps the reason, the
 *  saved entries are shown as chosen for the old bot, and only a fresh save re-binds them.
 *
 *  **A room invitation is answered here.** Refresh also lists the rooms a Matrix bot is invited to;
 *  Accept joins one and Decline refuses it, named by the inviter this page showed.
 *
 *  **One switch lets HQ write** (#2494), to every chat or room the bot can use, once the connector
 *  is tested. The saved recipients are the ones automations and notifications may name. */
import { useCallback, useState } from "react";

import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  sendOffLine,
  type ConnectorInstance,
  type RecipientCandidate,
  type RoomInvite,
} from "../lib/connectors";

import { ConnectorAddresses } from "./ConnectorAddresses";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}


export function ConnectorRecipients(props: {
  inst: ConnectorInstance;
  /** Rooms (Matrix) or chats (Telegram): the words and the hint differ. */
  matrix: boolean;
  /** Mail (#1836): nothing to discover, so the Commander types each address. */
  email?: boolean;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  return props.email ? (
    <ConnectorAddresses {...props} />
  ) : (
    <ListedRecipients {...props} />
  );
}

function ListedRecipients({
  inst,
  matrix,
  busy,
  onChanged,
}: {
  inst: ConnectorInstance;
  matrix: boolean;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const saved = inst.recipients ?? [];
  const bound = inst.recipients_bound ?? false;
  const [candidates, setCandidates] = useState<RecipientCandidate[] | null>(
    null,
  );
  // Null: the server couldn't read them. Undefined: not asked yet, or this kind has none.
  const [invites, setInvites] = useState<RoomInvite[] | null | undefined>();
  const [answering, setAnswering] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set(saved.map((r) => r.id)),
  );
  const [working, setWorking] = useState<null | "refresh" | "save" | "send" | "answer">(
    null,
  );
  const [error, setError] = useState<Said | null>(null);
  const [pendingSend, setPendingSend] = useState<boolean | null>(null);
  const ready = inst.status === "ready";

  const show = useCallback(
    (r: { candidates: RecipientCandidate[]; invites?: RoomInvite[] | null }) => {
      setCandidates(r.candidates);
      setInvites(r.invites);
      // A saved recipient the server now lists as unusable can't stay chosen: it is shown,
      // greyed with its reason, and the next save leaves it out. After a change of bot or
      // origin the same goes for one the new bot doesn't list at all: the server re-binds only
      // what this bot can see (#1832, Hermes 7603), so it is never kept out of sight.
      const listed = new Set(r.candidates.map((c) => c.id));
      setChosen((prev) => {
        const next = new Set(prev);
        for (const c of r.candidates) if (c.unavailable) next.delete(c.id);
        if (!bound) for (const id of prev) if (!listed.has(id)) next.delete(id);
        return next;
      });
    },
    [bound],
  );

  const refresh = useCallback(async () => {
    setWorking("refresh");
    setError(null);
    try {
      show(await api.connectorCandidates(inst.id));
    } catch (e) {
      setError(
        message(
          e,
          matrix
            ? keep("connectors.recipients.listFailedRooms")
            : keep("connectors.recipients.listFailedChats"),
        ),
      );
    } finally {
      setWorking(null);
    }
  }, [inst.id, matrix, show]);

  const answer = async (invite: RoomInvite, accept: boolean) => {
    setWorking("answer");
    setAnswering(invite.id);
    setError(null);
    try {
      show(await api.answerConnectorInvite(inst.id, invite.id, invite.inviter, accept));
    } catch (e) {
      setError(message(e, keep("connectors.invites.answerFailed")));
    } finally {
      setWorking(null);
      setAnswering(null);
    }
  };

  const save = async () => {
    setWorking("save");
    setError(null);
    try {
      await api.setConnectorRecipients(inst.id, [...chosen]);
      await onChanged();
    } catch (e) {
      setError(message(e, keep("connectors.recipients.saveFailed")));
    } finally {
      setWorking(null);
    }
  };

  const toggleSend = (on: boolean) => {
    setPendingSend(on);
    setWorking("send");
    setError(null);
    void api
      .setConnectorSend(inst.id, on)
      .catch((err: unknown) => setError(message(err, keep("connectors.common.failed"))))
      .then(onChanged)
      .finally(() => {
        setWorking(null);
        setPendingSend(null);
      });
  };

  // What the list shows: the server's candidates once listed, else the saved recipients. A saved
  // recipient missing from a fresh list stays visible: the same bot may keep it (a quiet chat);
  // another bot can't, so it is greyed with the reason and the next save leaves it out.
  const unlisted: RecipientCandidate[] = candidates
    ? saved
        .filter((r) => !candidates.some((c) => c.id === r.id))
        .map((r) => ({
          ...r,
          allowed: true,
          unavailable: bound ? undefined : t("connectors.recipients.unseen"),
        }))
    : [];
  const shown: RecipientCandidate[] = candidates
    ? [...candidates, ...unlisted]
    : saved.map((r) => ({ ...r, allowed: true }));
  const savedIds = saved
    .map((r) => r.id)
    .sort()
    .join("\n");
  const dirty = [...chosen].sort().join("\n") !== savedIds;
  // After a change of bot or origin, saving the same list again is what re-binds it.
  const canSave =
    working === null &&
    !busy &&
    ready &&
    candidates !== null &&
    (dirty || !bound);
  const canSend = ready;
  const offLine = sendOffLine(inst);

  return (
    <div className={styles.read} data-testid="connector-recipients">
      {offLine && (
        <p
          className={`${settings.callout} ${settings.calloutWarn}`}
          role="note"
          data-testid="connector-send-off"
        >
          {offLine}
        </p>
      )}
      <label className={settings.aiToggle}>
        <input
          type="checkbox"
          checked={pendingSend ?? !!inst.send}
          disabled={working !== null || busy || (!canSend && !inst.send)}
          onChange={(e) => toggleSend(e.target.checked)}
        />
        <span>{t("connectors.recipients.toggle")}</span>
      </label>
      <p className={canSend ? settings.callout : settings.hint}>
        {canSend ? t("connectors.recipients.on") : t("connectors.recipients.off")}
      </p>
      <h4 className={settings.subhead}>{t("connectors.recipients.title")}</h4>
      <p className={settings.hint}>
        {matrix ? t("connectors.recipients.hintRooms") : t("connectors.recipients.hintChats")}
      </p>
      {error && (
        <p
          className={settings.err}
          role="alert"
          data-testid="connector-recipients-error"
        >
          {said(t, error)}
        </p>
      )}
      {invites === null && (
        <p className={settings.hint} role="note" data-testid="connector-invites-failed">
          {t("connectors.invites.listFailed")}
        </p>
      )}
      {!!invites?.length && (
        <section aria-label={t("connectors.invites.title")} data-testid="connector-invites">
          <h5 className={settings.subhead}>{t("connectors.invites.title")}</h5>
          <ul className={styles.recipients}>
            {invites.map((i) => {
              const name = i.name || t("connectors.invites.unnamed");
              return (
                <li key={i.id} className={styles.invite} data-testid="connector-invite">
                  <span className={styles.inviteText}>
                    <b>{name}</b>
                    <span className={styles.meta}>
                      {t("connectors.invites.from", { who: i.inviter })}
                    </span>
                    {i.encrypted && (
                      <span className={styles.meta}>{t("connectors.invites.encrypted")}</span>
                    )}
                  </span>
                  <span className={styles.actions}>
                    <button
                      type="button"
                      className={settings.secBtn}
                      aria-label={t("connectors.invites.acceptNamed", { room: name, who: i.inviter })}
                      disabled={!ready || working !== null || busy}
                      onClick={() => void answer(i, true)}
                    >
                      {answering === i.id
                        ? t("connectors.invites.answering")
                        : t("connectors.invites.accept")}
                    </button>
                    <button
                      type="button"
                      className={settings.secBtnGhost}
                      aria-label={t("connectors.invites.declineNamed", { room: name, who: i.inviter })}
                      disabled={!ready || working !== null || busy}
                      onClick={() => void answer(i, false)}
                    >
                      {t("connectors.invites.decline")}
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
          <p className={settings.hint}>{t("connectors.invites.hint")}</p>
        </section>
      )}
      {shown.length === 0 ? (
        <p className={settings.hint} data-testid="connector-recipients-empty">
          {candidates
            ? matrix
              ? t("connectors.recipients.emptyRooms")
              : t("connectors.recipients.emptyChats")
            : matrix
              ? t("connectors.recipients.unlistedRooms")
              : t("connectors.recipients.unlistedChats")}
        </p>
      ) : (
        <ul className={styles.recipients}>
          {shown.map((c) => (
            <li
              key={c.id}
              className={styles.recipient}
              data-testid="connector-recipient"
              data-unavailable={c.unavailable ? "true" : undefined}
            >
              <label className={settings.aiToggle}>
                <input
                  type="checkbox"
                  checked={chosen.has(c.id)}
                  disabled={
                    !!c.unavailable || working !== null || busy || !candidates
                  }
                  onChange={(e) => {
                    const next = new Set(chosen);
                    if (e.target.checked) next.add(c.id);
                    else next.delete(c.id);
                    setChosen(next);
                  }}
                />
                <span>
                  <b>{c.label}</b>
                  <span className={styles.meta}>
                    {" "}
                    · {c.kind}
                    {c.members ? ` · ${t("connectors.recipients.members", { n: c.members })}` : ""}
                    {c.unavailable
                      ? ` · ${t("connectors.recipients.cantUse", { why: c.unavailable })}`
                      : ""}
                    {!bound && c.allowed && inst.recipients_chosen_for
                      ? ` · ${t("connectors.common.chosenFor", { who: inst.recipients_chosen_for })}`
                      : ""}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={settings.secBtnGhost}
          disabled={!ready || working !== null || busy}
          onClick={() => void refresh()}
        >
          {working === "refresh"
            ? t("connectors.recipients.looking")
            : t("connectors.recipients.refresh")}
        </button>
        <button
          type="button"
          className={settings.secBtn}
          disabled={!canSave}
          onClick={() => void save()}
        >
          {working === "save" ? t("connectors.common.saving") : t("connectors.recipients.saveAll")}
        </button>
      </div>
    </div>
  );
}
