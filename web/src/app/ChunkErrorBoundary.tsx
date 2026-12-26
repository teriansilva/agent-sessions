import { Component, type ReactNode } from "react";

import { t } from "../lib/i18n/runtime";
import s from "./ShellStates.module.css";

/** Catches the second-failure case from `lazyWithReload` (and any non-chunk render error from
 *  the lazy subtree) so the user sees a recoverable message instead of a blank route. Scoped
 *  per Suspense block — wrap each one independently. (#160) */
export class ChunkErrorBoundary extends Component<
  { children: ReactNode; fallback?: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        this.props.fallback ?? (
          <div className={s.state}>
            <div className={s.failed} role="alert">
              {t("app.chunkError.message")}
              <button type="button" className={s.reload} onClick={() => window.location.reload()}>
                {t("app.chunkError.reload")}
              </button>
            </div>
          </div>
        )
      );
    }
    return this.props.children;
  }
}
