import { useSyncExternalStore } from "react";

/** How agents are shown: ADE's chat view, or the agent's own terminal UI. */
export type AgentMode = "chat" | "terminal";
export type Theme = "dark" | "light" | "contrast";

export interface Settings {
  onboarded: boolean;
  mode: AgentMode;
  /** Default CLI agent id ("claude", "codex", "cursor", "opencode", …). */
  agent: string;
  /** Run agents without asking for permission. */
  yolo: boolean;
  theme: Theme;
}

const KEY = "ade.settings";
const DEFAULTS: Settings = { onboarded: false, mode: "chat", agent: "claude", yolo: false, theme: "dark" };

let current: Settings = (() => {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>) }; } catch { return DEFAULTS; }
})();
const listeners = new Set<() => void>();

export function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
}
applyTheme(current.theme);

export function getSettings(): Settings {
  return current;
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  localStorage.setItem(KEY, JSON.stringify(current));
  if (patch.theme) applyTheme(patch.theme);
  listeners.forEach((l) => l());
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => listeners.delete(l); },
    () => current,
  );
}

export const MODE_LABEL: Record<AgentMode, string> = { chat: "Sohbet", terminal: "Terminal" };
export const THEME_LABEL: Record<Theme, string> = { dark: "Koyu", light: "Açık", contrast: "Yüksek kontrast" };

/** Terminal colors that follow the app theme. */
export function terminalTheme(): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string, d: string) => css.getPropertyValue(n).trim() || d;
  return {
    background: v("--term-bg", "#0b0c0e"),
    foreground: v("--term-fg", "#d6deeb"),
    cursor: v("--accent", "#7c8cff"),
    selectionBackground: v("--term-sel", "#33406b"),
  };
}
