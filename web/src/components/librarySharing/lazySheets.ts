import { lazy } from "react";

// The Library sharing sheets, and Settings → Peers' per-peer Library section, load on first
// open, not with the app: the main chunk stays under the service worker's 2 MiB precache limit
// (a chunk over it fails the build). Render them inside a <Suspense>.
export const LibraryShareDialog = lazy(() =>
  import("./LibraryShareDialog").then((m) => ({ default: m.LibraryShareDialog })),
);
export const UpdateReview = lazy(() =>
  import("./UpdateReview").then((m) => ({ default: m.UpdateReview })),
);
export const ProposalReview = lazy(() =>
  import("./ProposalReview").then((m) => ({ default: m.ProposalReview })),
);
export const ProposeChange = lazy(() =>
  import("./ProposeChange").then((m) => ({ default: m.ProposeChange })),
);
export const PeerLibraryShares = lazy(() =>
  import("./PeerLibraryShares").then((m) => ({ default: m.PeerLibraryShares })),
);
