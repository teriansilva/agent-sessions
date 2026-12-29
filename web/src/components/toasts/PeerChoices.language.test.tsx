/** Working together's kept outcomes read in the language active when they are SHOWN (#2614,
 *  review on #2882): an owner's refusal a toast keeps, one a peer's decision card keeps, and a
 *  Continue here stage the dialog keeps follow a language switch while they stay mounted. A
 *  peer's name stays as it came. */
import { I18nProvider } from "@lingui/react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import {
  answerSignature,
  cleanRequest,
  continueInit,
  continueReduce,
  decisionAnswered,
  decisionFailed,
} from "../../lib/federationTogether";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import { PeerDecisionCard } from "../federation/PeerDecisions";
import { PeerChoices } from "./PeerChoices";

vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: {
    notifications: vi.fn(() => Promise.resolve({ notifications: [], unread: 0 })),
    federationRemoteSnapshot: vi.fn(),
    federationRemoteDecide: vi.fn(),
  },
}));
const PEER = "a".repeat(32);
const GRANT = "g".repeat(20);
const OFFER = "Zm9vYmFy-_Zm9vYmFy-_Zm9vYmFy-_07";
vi.mock("../../app/remoteShares", () => ({
  useRemoteShares: () => [{ peer_id: "a".repeat(32), grant_id: "g".repeat(20), peer_name: "Ada", level: "send", title: "shop" }],
  refreshRemoteShares: vi.fn(),
}));

const wrap = ({ children }: { children: ReactNode }) => <I18nProvider i18n={i18n}>{children}</I18nProvider>;
const pending = { request_id: "req-7", turn_id: "t-7", kind: "command", summary: "npm test", choices: ["approve", "reject"], offer: OFFER };

afterEach(() => {
  vi.clearAllMocks();
  resetI18nForTests();
});

async function refusedToast(error: ApiError) {
  vi.mocked(api.federationRemoteSnapshot).mockResolvedValue({ pending_requests: [pending] } as never);
  vi.mocked(api.federationRemoteDecide).mockRejectedValue(error);
  render(<PeerChoices peerId={PEER} grantId={GRANT} onOutcome={() => undefined} />, { wrapper: wrap });
  fireEvent.click(await screen.findByTestId("toast-choice-approve"));
  return screen.findByTestId("toast-outcome");
}

test("an owner's refusal a toast keeps follows a language switch", async () => {
  const outcome = await refusedToast(new ApiError(409, "held", { code: "held" }));
  expect(outcome).toHaveTextContent("Not taken: This session is run by a mission right now.");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("toast-outcome")).toHaveTextContent(
    "Nicht übernommen: Diese Sitzung wird gerade von einer Mission gesteuert.",
  );
});

test("a share that no longer lets the toast answer says so in the language shown", async () => {
  const outcome = await refusedToast(new ApiError(404, "gone", { code: "no_grant" }));
  expect(outcome).toHaveTextContent("Not taken: this share no longer lets you answer");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("toast-outcome")).toHaveTextContent(
    "Nicht übernommen: diese Freigabe lässt dich nicht mehr antworten",
  );
});

test("a decision card's kept outcome follows a language switch; a peer's name stays", async () => {
  const request = cleanRequest(pending)!;
  const attempt = { requestKey: request.key, answer: answerSignature("approve", null), offer: OFFER, client_key: "k1" };
  const card = (outcome: ReturnType<typeof decisionFailed>) => (
    <PeerDecisionCard
      request={request}
      level="send"
      owner="studio"
      state={{ attempt, phase: "done", outcome }}
      onAnswer={vi.fn()}
    />
  );
  // The outcome is made once, in English, and kept: what a pane holds in its state.
  const refused = decisionFailed(403, "owner_only", "studio");
  const { rerender } = render(card(refused), { wrapper: wrap });
  expect(screen.getByTestId("peer-decision-outcome")).toHaveTextContent("Only studio's operator can allow this.");
  await act(() => activateLanguage("de"));
  expect(screen.getByTestId("peer-decision-outcome")).toHaveTextContent("Nur der Operator von studio kann das erlauben.");
  rerender(card(decisionAnswered({ outcome: "settled", author: { via: "peer", name: "lab" } }, "studio")));
  expect(screen.getByTestId("peer-decision-outcome")).toHaveTextContent("Bereits beantwortet von lab.");
});

test("a Continue here stage reads in the language active when it is read", async () => {
  const preparing = continueReduce(continueInit, { type: "prepare", mode: "quick" });
  const failed = (status: number, code: string) =>
    continueReduce(preparing, { type: "failed", token: preparing.token, status, code, message: "", owner: "studio" });
  const offline = failed(503, "peer_offline");
  const expired = failed(410, "expired");
  expect(offline.view).toEqual({ stage: "offline", text: "studio is not connected. Nothing was created." });
  await act(() => activateLanguage("de"));
  expect(offline.view).toEqual({ stage: "offline", text: "studio ist nicht verbunden. Nichts wurde erstellt." });
  expect(expired.view).toEqual({
    stage: "choose",
    error: "Diese Vorschau ist abgelaufen. Nichts wurde erstellt. Bereite sie erneut vor.",
  });
});
