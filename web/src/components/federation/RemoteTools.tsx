import { FileText, History, Paperclip, X, Zap } from "lucide-react";
import { useRef } from "react";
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
  error?: string;
  ctl?: AbortController;
}

export const PEER_EXPIRED_HINT =
  "An attachment expired. Re-attach it or remove it, then send.";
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
  const fileRef = useRef<HTMLInputElement | null>(null);
  const replace = useRef<string | null>(null);
  const attachLabel = takesFiles ? "Attach files" : "Attach images";
  return (
    <div className={styles.composerTray} data-testid="remote-tools">
      {history && (
        <section
          className={viewer.sent}
          data-testid="remote-sent"
          aria-label="Sent messages on this device"
        >
          <p className={viewer.sentHead}>Sent messages · this device</p>
          {history.length === 0 && (
            <p className={viewer.sentEmpty}>
              Nothing sent to this session from this device yet.
            </p>
          )}
          {history.length > 0 && (
            <ul className={viewer.sentList}>
              {history.map((entry) => (
                <li key={entry.id} className={viewer.sentRow}>
                  <span className={viewer.sentText}>
                    {entry.text.trim() || "(no text)"}
                    {entry.attachments.length > 0 && (
                      <span className={viewer.sentMeta}>
                        {" "}
                        · {entry.attachments.length} file
                        {entry.attachments.length === 1 ? "" : "s"}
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
                    Restore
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
          aria-label="Attachments"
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
                <span className={viewer.pillTag} role="alert" title={f.error}>
                  failed
                </span>
              )}
              {f.status === "expired" && (
                <>
                  <span className={viewer.pillTag}>expired</span>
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
                      re-attach
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className={viewer.iconBtn}
                aria-label={`Remove ${f.name}`}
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
              title={`${attachLabel} (up to 5 MiB each)`}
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
          aria-label="Sent messages"
          title="Sent messages"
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
                ? "Your queued messages go past the running turn as soon as they can"
                : "Send your queued messages past the running turn as soon as they can"
            }
            onClick={() => onAlways(!always)}
          >
            <Zap size={16} aria-hidden="true" />
            <span className={viewer.alwaysLabel}>Always send now</span>
          </button>
        )}
      </div>
    </div>
  );
}
