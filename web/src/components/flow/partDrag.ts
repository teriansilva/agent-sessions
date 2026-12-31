/** What a dragged part carries: its catalog type, and nothing else (#3013). */
import type { DragEvent } from "react";

export const PART_MIME = "application/x-battlelab-part";
export const isPartDrag = (e: DragEvent) => e.dataTransfer.types.includes(PART_MIME);
