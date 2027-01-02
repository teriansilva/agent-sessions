/** The open canvas goes with the next message (#3047), and how to leave it out. */
import { useT } from "../../lib/i18n/useT";
import buttons from "../ui/actionButton.module.css";
import a from "./AskConsole.module.css";
import { leaveCanvasOut, useHqCanvas } from "./hqCanvas";

export function CanvasBar() {
  const t = useT();
  const canvas = useHqCanvas();
  if (!canvas) return null;
  const { state } = canvas;
  return (
    <div className={a.canvasBar} data-testid="ask-canvas" data-state={state}>
      <span role="status">
        {state === "sent"
          ? t("hqConsole.canvas.sees")
          : state === "large"
            ? t("hqConsole.canvas.large")
            : t("hqConsole.canvas.leftOut")}
      </span>
      {state !== "large" && (
        <button type="button" className={buttons.ghost} onClick={() => leaveCanvasOut(state === "sent")}>
          {state === "sent" ? t("hqConsole.canvas.leaveOut") : t("hqConsole.canvas.include")}
        </button>
      )}
    </div>
  );
}
