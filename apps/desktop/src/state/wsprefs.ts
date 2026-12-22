import { useEffect, useState } from "react";
import { useSettings } from "./settings";
import type { AgentMode } from "./settings";

/** Per-workspace agent choice, kept in localStorage and shared live between views. */
export interface WsPrefs { agent?: string; mode?: AgentMode; yolo?: boolean }

const EVENT = "ade-ws-prefs";
const key = (wid: string) => `ade.ws.${wid}`;

export function readWsPrefs(wid: string): WsPrefs {
  try { return JSON.parse(localStorage.getItem(key(wid)) ?? "{}"); } catch { return {}; }
}

export function writeWsPrefs(wid: string, patch: WsPrefs) {
  const n = { ...readWsPrefs(wid), ...patch };
  localStorage.setItem(key(wid), JSON.stringify(n));
  window.dispatchEvent(new CustomEvent(EVENT, { detail: wid }));
}

/** Re-renders when any workspace's prefs change (in this window or another). */
export function useWsPrefsVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const f = () => setV((x) => x + 1);
    window.addEventListener(EVENT, f);
    window.addEventListener("storage", f);
    return () => { window.removeEventListener(EVENT, f); window.removeEventListener("storage", f); };
  }, []);
  return v;
}

export function useWorkspacePrefs(wid: string) {
  const st = useSettings();
  useWsPrefsVersion();
  const p = readWsPrefs(wid);
  return {
    agent: p.agent ?? st.agent,
    mode: p.mode ?? st.mode,
    yolo: p.yolo ?? st.yolo,
    update: (patch: WsPrefs) => writeWsPrefs(wid, patch),
  };
}

/** The agent a workspace uses: the running one, else its saved choice, else the last one that ran, else the default. */
export function useAgentFor() {
  const st = useSettings();
  useWsPrefsVersion();
  return (wid: string, running?: string | null, last?: string | null) => running ?? readWsPrefs(wid).agent ?? last ?? st.agent;
}

/** Small label and color per agent CLI, for badges. */
export const AGENT_BADGE: Record<string, { short: string; color: string }> = {
  claude: { short: "Claude", color: "#d97757" },
  codex: { short: "Codex", color: "#10a37f" },
  cursor: { short: "Cursor", color: "#9aa4b2" },
  opencode: { short: "OpenCode", color: "#5b8def" },
  gemini: { short: "Gemini", color: "#4f8df5" },
  qwen: { short: "Qwen", color: "#7c5cff" },
  copilot: { short: "Copilot", color: "#8b949e" },
  aider: { short: "Aider", color: "#2fb67c" },
  goose: { short: "Goose", color: "#e0b341" },
  amp: { short: "Amp", color: "#f2555a" },
};
