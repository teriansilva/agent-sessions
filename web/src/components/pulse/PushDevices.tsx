import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { PushSubscriptionInfo } from "../../types/api";
import styles from "../../routes/Settings.module.css";

/** Registering THIS browser for Web Push (#726 Phase 3).
 *
 *  Without this the push half of the feature is unreachable: the server can encrypt and send,
 *  but no device has ever handed it an endpoint to send to. The in-app bell works regardless
 *  (it polls) — push is what reaches the operator when the tab is closed, which is the case
 *  that matters at 2am.
 *
 *  Three constraints shape this component:
 *
 *  - **`Notification.requestPermission()` must be called from a user gesture.** Browsers reject
 *    it otherwise, and Safari silently. So this is a button, never an effect.
 *  - **Permission is not revocable from script.** Once a user picks "Block" the app cannot
 *    re-prompt; only browser settings can undo it. Saying so plainly beats a button that
 *    silently does nothing.
 *  - **The endpoint is a capability.** Anyone holding the full URL can push to that device, so
 *    the server only ever returns an id + origin, and that's all we render.
 */
/** This browser's device id, derived exactly as the server derives it: the first 16 hex chars
 *  of SHA-256 over the endpoint. The server never returns the endpoint (it is a capability
 *  anyone holding it could push with), so matching the id is the only way the client can tell
 *  which row in the list is itself. Returns "" where WebCrypto is unavailable, which makes the
 *  caller fail SAFE — it skips the local unsubscribe rather than guessing. */
async function localDeviceId(endpoint: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return "";
  const digest = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoint),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

export function PushDevices() {
  const t = useT();
  const [devices, setDevices] = useState<PushSubscriptionInfo[]>([]);
  const [supported] = useState(
    () =>
      // Truthiness, not `in`: `"PushManager" in window` is true for a key present but set to
      // undefined, which is exactly the shape a polyfill-shimmed or partially-supported
      // browser presents — and it would send us down the happy path into a TypeError.
      typeof window !== "undefined" &&
      typeof window.PushManager !== "undefined" &&
      typeof window.Notification !== "undefined",
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Said>("");
  const [permission, setPermission] = useState<string>(() =>
    typeof Notification === "undefined" ? "default" : Notification.permission,
  );

  const refresh = useCallback(() => {
    Promise.resolve()
      .then(() => api.pushKey())
      .then((r) => setDevices(r.subscriptions ?? []))
      .catch(() => setDevices([]));
  }, []);

  useEffect(() => {
    if (supported) refresh();
  }, [supported, refresh]);

  const enable = async () => {
    setBusy(true);
    setErr("");
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") {
        setErr(
          perm === "denied" ? keep("settings.push.denied") : keep("settings.push.notGranted"),
        );
        return;
      }
      const reg = await navigator.serviceWorker.ready;
      const { public_key: key } = await api.pushKey();
      if (!key) {
        setErr(keep("settings.push.noKey"));
        return;
      }
      // An existing subscription is reused rather than replaced: re-subscribing would mint a
      // new endpoint and orphan the old row server-side.
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        }));
      await api.pushSubscribe(sub.toJSON());
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : keep("settings.push.enableFailed"));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setErr("");
    try {
      await api.pushUnsubscribe(id);
      // Only tear down the LOCAL subscription when the row being removed IS this browser.
      // This used to unsubscribe unconditionally, so removing a phone from the desktop killed
      // desktop push too — and left the desktop's server row behind, pushing to an endpoint
      // the browser had already dropped. The device list is opaque ids, so the only way to
      // know is to derive this browser's own id the same way the server does.
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub && (await localDeviceId(sub.endpoint)) === id) {
        await sub.unsubscribe();
      }
      refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : keep("settings.push.removeFailed"));
    } finally {
      setBusy(false);
    }
  };

  if (!supported) {
    return (
      <div className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("settings.push.label")}</span>
        <p className={styles.hint}>{t("settings.push.unsupported")}</p>
      </div>
    );
  }

  return (
    <div className={styles.aiField}>
      <span className={styles.aiFieldLabel}>{t("settings.push.label")}</span>
      <p className={styles.hint}>{t("settings.push.hint")}</p>
      <div className={styles.aiActions}>
        <button
          type="button"
          className={styles.secBtn}
          onClick={() => void enable()}
          disabled={busy || permission === "denied"}
        >
          {busy ? t("settings.push.working") : t("settings.push.enable")}
        </button>
      </div>
      {err && <p className={styles.err}>{said(t, err)}</p>}
      {devices.length > 0 && (
        <ul className={styles.hint}>
          {devices.map((d) => (
            <li key={d.id}>
              {d.origin || t("settings.push.unknownDevice")}{" "}
              <button
                type="button"
                className={styles.secBtn}
                onClick={() => void remove(d.id)}
                disabled={busy}
                aria-label={
                  d.origin
                    ? t("settings.push.removeAria", { origin: d.origin })
                    : t("settings.push.removeDeviceAria")
                }
              >
                {t("settings.push.remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
