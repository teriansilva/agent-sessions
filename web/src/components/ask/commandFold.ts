/** When a command card of HQ's is drawn as a closed row above its turn's answer. */
import type { AskCommandCard } from "../../types/api";

/** Whether a command is over. `unknown` is a status that could not be read, not an ending. */
export const commandOver = (p: AskCommandCard) =>
  p.state !== "pending" && p.state !== "deciding" && p.state !== "unknown";

/** Over, or HQ runs it itself. What waits for the operator is a full card under the answer. */
export const commandFolds = (p: AskCommandCard) =>
  commandOver(p) || (p.state === "deciding" && p.decided_by === "hq");
