/** Saves where steps lie (#3013). One write in flight per workflow, then only the newest state, so
 *  a slow write can't overwrite a later undo. */
import type { Positions } from "../../types/flowNodes";

export const SETTLE_MS = 200;

interface Slot {
  want: string;
  /** What the server holds, as far as known; null after a failure (it may or may not have it). */
  held: string | null;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export class LayoutWriter {
  private slots = new Map<string, Slot>();
  private failed = new Set<string>();
  private send: (flow: string, positions: Positions) => Promise<unknown>;
  private onFailed: (failed: boolean) => void;

  constructor(
    send: (flow: string, positions: Positions) => Promise<unknown>,
    onFailed: (failed: boolean) => void,
  ) {
    this.send = send;
    this.onFailed = onFailed;
  }

  /** What was read from the server; a change made meanwhile is newer. */
  loaded(flow: string, positions: Positions) {
    if (this.slots.has(flow)) return;
    const text = JSON.stringify(positions);
    this.slots.set(flow, { want: text, held: text, busy: false });
  }

  want(flow: string, positions: Positions) {
    const text = JSON.stringify(positions);
    const slot = this.slots.get(flow) ?? { want: "", held: null, busy: false };
    this.slots.set(flow, slot);
    if (slot.want === text) return;
    slot.want = text;
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => void this.pump(flow), SETTLE_MS);
  }

  /** Send what is waiting now: on Try again, and when the page is left. */
  flush() {
    for (const [flow, slot] of this.slots) {
      clearTimeout(slot.timer);
      void this.pump(flow);
    }
  }

  private async pump(flow: string) {
    const slot = this.slots.get(flow)!;
    if (slot.busy || slot.want === slot.held) return;
    const text = slot.want;
    slot.busy = true;
    try {
      await this.send(flow, JSON.parse(text) as Positions);
      slot.held = text;
      this.failed.delete(flow);
    } catch {
      slot.held = null;
      this.failed.add(flow);
    }
    slot.busy = false;
    this.onFailed(this.failed.size > 0);
    if (slot.want !== text) await this.pump(flow);
  }
}
