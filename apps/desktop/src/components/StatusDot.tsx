import type { RunStatus } from "../api/protocol";
import { STATUS_TR } from "../state/store";

/** Small status glyph: spinning ring while working, amber when waiting for a human. */
export default function StatusDot({ status, size = 10 }: { status: RunStatus | "none"; size?: number }) {
  const cls =
    status === "awaiting_approval" ? "wait"
    : status === "completed" ? "done"
    : status === "failed" ? "fail"
    : status === "cancelled" ? "stopped"
    : status === "idle" ? "yours"
    : status === "none" ? "idle"
    : "busy";
  return (
    <span
      className={`sdot ${cls}`}
      style={{ width: size, height: size }}
      title={status === "none" ? "Boşta" : STATUS_TR[status]}
    />
  );
}
