import { lazy } from "react";

// Federation's sheets and panes load on first use, not with the app, so the main chunk keeps
// real headroom under the service worker's 2 MiB precache limit (a chunk over it fails the
// build). Render them inside a <Suspense>.
export const SharePeerModal = lazy(() =>
  import("./SharePeerModal").then((m) => ({ default: m.SharePeerModal })),
);
export const RemotePane = lazy(() =>
  import("./RemotePane").then((m) => ({ default: m.RemotePane })),
);
export const NotesDrawer = lazy(() =>
  import("./NotesDrawer").then((m) => ({ default: m.NotesDrawer })),
);
export const SharePubliclyModal = lazy(() =>
  import("../shares/SharePubliclyModal").then((m) => ({ default: m.SharePubliclyModal })),
);
