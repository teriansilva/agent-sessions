import { FileText, History, Paperclip, X, Zap } from "lucide-react";
import { useRef } from "react";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { SentMessage } from "../../lib/sentHistory";
import { SessionCallButton } from "../call/SessionCallButton";
import viewer from "../../share/ShareViewer.module.css";
import styles from "./Remote.module.css";

/** One file for the next message to a shared session (#2518). The name is this device's: the
 *  owner never learns it. */
export interface RemoteFile {
  id: string;
  name: string;
  status: "uploading" | "ready" | "failed" | "expired";
  /** 0..1 while uploading. */
  progress: number;
  /** The owner's handle once it holds the file. */
  handle: string | null;
  /** Why it failed: a message kept to show later, or the server's words. */
  error?: Said;
  ctl?: AbortController;
}

const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp";

/** The tray above a shared session's composer: sent messages · this device with Restore, the
 *  files for the next message, and the tools (attach, sent messages, Always send now, Call). Each
 *  tool is drawn only when the pane offers it. */
export function RemoteTools({
  files,
  canUpload,
  takesFiles,
  room,
  disabled,
  history,
  onPick,
  onRemove,
  onToggleHistory,
  onRestore,
  always,
  onAlways,
  call,
}: {
  files: RemoteFile[];
  canUpload: boolean;
  takesFiles: boolean;
  room: number;
  disabled: boolean;
  history: SentMessage[] | null;
  onPick: (files: FileList | null, replace: string | null) => void;
  onRemove: (file: RemoteFile) => void;
  onToggleHistory: () => void;
  onRestore: (entry: SentMessage) => void;
  /** `null`: the owner does not offer Send now. */
  always: boolean | null;
  onAlways: (on: boolean) => void;
  /** The share as a call's party (#2518 P4): the call runs on THIS instance, on its own voice.
   *  `null`: the owner does not offer calls. */
  call?: { key: string; title: string } | null;
}) {
  const t = useT();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const replace = useRef<string | null>(null);
  const attachLabel = takesFiles ? t("peers.tools.attachFiles") : t("peers.tools.attachImages");
  return (
    <div className={styles.composerTray} data-testid="remote-tools">
      {history && (
        <section
          className={viewer.sent}
          data-testid="remote-sent"
          aria-label={t("peers.tools.sentAria")}
        >
          <p className={viewer.sentHead}>{t("peers.tools.sentHead")}</p>
          {history.length === 0 && (
            <p className={viewer.sentEmpty}>{t("peers.tools.sentEmpty")}</p>
          )}
          {history.length > 0 && (
            <ul className={viewer.sentList}>
              {history.map((entry) => (
                <li key={entry.id} className={viewer.sentRow}>
                  <span className={viewer.sentText}>
                    {entry.text.trim() || t("peers.tools.noText")}
                    {entry.attachments.length > 0 && (
                      <span className={viewer.sentMeta}>
                        {" "}
                        {t("peers.tools.fileCount", {
                          count: entry.attachments.length,
                          n: String(entry.attachments.length),
                        })}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className={viewer.ghost}
                    disabled={disabled}
                    data-testid="remote-restore"
                    onClick={() => onRestore(entry)}
                  >
                    {t("peers.tools.restore")}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {files.length > 0 && (
        <ul
          className={viewer.pending}
          aria-label={t("peers.tools.attachments")}
          data-testid="remote-files"
        >
          {files.map((f) => (
            <li
              key={f.id}
              className={viewer.pill}
              data-expired={f.status === "expired" ? "" : undefined}
              data-status={f.status}
              data-testid="remote-file"
            >
              <FileText size={16} aria-hidden="true" />
              <span className={viewer.pillName} title={f.name}>
                {f.name}
              </span>
              {f.status === "uploading" && (
                <span className={viewer.pillTag} role="status">
                  {Math.round(f.progress * 100)}%
                </span>
              )}
              {f.status === "failed" && (
                <span
                  className={viewer.pillTag}
                  role="alert"
                  title={f.error === undefined ? undefined : said(t, f.error)}
                >
                  {t("peers.tools.failed")}
                </span>
              )}
              {f.status === "expired" && (
                <>
                  <span className={viewer.pillTag}>{t("peers.tools.expired")}</span>
                  {canUpload && (
                    <button
                      type="button"
                      className={viewer.linkBtn}
                      disabled={disabled}
                      onClick={() => {
                        replace.current = f.id;
                        fileRef.current?.click();
                      }}
                    >
                      {t("peers.tools.reattach")}
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className={viewer.iconBtn}
                aria-label={t("peers.tools.removeAria", { name: f.name })}
                onClick={() => onRemove(f)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={viewer.composeTools}>
        {canUpload && (
          <>
            <button
              type="button"
              className={viewer.iconBtn}
              aria-label={attachLabel}
              title={takesFiles ? t("peers.tools.attachFilesTitle") : t("peers.tools.attachImagesTitle")}
              disabled={disabled || room <= 0}
              data-testid="remote-attach"
              onClick={() => {
                replace.current = null;
                fileRef.current?.click();
              }}
            >
              <Paperclip size={16} aria-hidden="true" />
            </button>
            <input
              ref={fileRef}
              type="file"
              accept={takesFiles ? undefined : IMAGE_TYPES}
              multiple
              hidden
              data-testid="remote-file-input"
              onChange={(e) => {
                onPick(e.target.files, replace.current);
                replace.current = null;
                e.target.value = "";
              }}
            />
          </>
        )}
        {call && (
          <SessionCallButton
            sessionKey={call.key}
            title={call.title}
            className={viewer.alwaysChip}
            onClassName={viewer.callOn}
            labelClassName={viewer.alwaysLabel}
          />
        )}
        <button
          type="button"
          className={viewer.iconBtn}
          aria-label={t("peers.tools.sent")}
          title={t("peers.tools.sent")}
          aria-expanded={history !== null}
          data-testid="remote-history"
          onClick={onToggleHistory}
        >
          <History size={16} aria-hidden="true" />
        </button>
        {always !== null && (
          <button
            type="button"
            className={viewer.alwaysChip}
            aria-pressed={always}
            data-testid="remote-always-send-now"
            title={
              always
                ? t("peers.tools.alwaysOn")
                : t("peers.tools.alwaysOff")
            }
            onClick={() => onAlways(!always)}
          >
            <Zap size={16} aria-hidden="true" />
            <span className={viewer.alwaysLabel}>{t("peers.tools.always")}</span>
          </button>
        )}
      </div>
    </div>
  );
}
