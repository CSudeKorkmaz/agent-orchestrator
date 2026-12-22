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

  // General
  /** Ask before deleting workspaces and bots. */
  confirmDelete: boolean;
  /** Editor id for "Open in" (vscode, cursor, zed…); "" = ask each time. */
  editor: string;
  // Chat
  /** "enter": Enter sends, Shift+Enter new line. "mod": Ctrl/Cmd+Enter sends. */
  sendKey: "enter" | "mod";
  // Workspaces
  /** Prefix for new worktree branches ("feature" → feature/<name>). */
  branchPrefix: string;
  /** List git worktrees created outside ADE. */
  scanExternal: boolean;
  /** Opening a project or workspace shows the right sidebar. */
  autoSidebar: boolean;
  // Terminal
  termFontSize: number;
  termFontFamily: string;
  termCursor: "block" | "bar" | "underline";
  termBlink: boolean;
  termScrollback: number;
  termLineHeight: number;
  // Git & review
  /** Diffs side by side instead of inline. */
  diffSplit: boolean;
  showIgnored: boolean;
  // Appearance
  uiZoom: number;
  railActivity: boolean;
  railTasks: boolean;
  railAutomations: boolean;
  // Notifications
  notifyDone: boolean;
  notifyApproval: boolean;
  notifySound: boolean;
  /** Also notify about the workspace you are looking at. */
  notifyVisible: boolean;
}

const KEY = "ade.settings";
export const DEFAULTS: Settings = {
  onboarded: false, mode: "chat", agent: "claude", yolo: false, theme: "dark",
  confirmDelete: true, editor: "", sendKey: "enter",
  branchPrefix: "", scanExternal: true, autoSidebar: true,
  termFontSize: 13, termFontFamily: "JetBrains Mono, Menlo, Consolas, monospace", termCursor: "block", termBlink: true, termScrollback: 5000, termLineHeight: 1,
  diffSplit: false, showIgnored: true,
  uiZoom: 100, railActivity: true, railTasks: true, railAutomations: true,
  notifyDone: true, notifyApproval: true, notifySound: true, notifyVisible: false,
};

let current: Settings = (() => {
  try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Settings>) }; } catch { return DEFAULTS; }
})();
const listeners = new Set<() => void>();

export function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
}
export function applyZoom(z: number) {
  (document.documentElement.style as CSSStyleDeclaration & { zoom: string }).zoom = z === 100 ? "" : `${z}%`;
}
applyTheme(current.theme);
applyZoom(current.uiZoom);

export function getSettings(): Settings {
  return current;
}

/** Interface scale, one step up or down; 0 = back to 100%. */
export function stepZoom(d: -1 | 0 | 1) {
  updateSettings({ uiZoom: d === 0 ? 100 : Math.min(150, Math.max(70, current.uiZoom + d * 10)) });
}

/** Back to defaults, keeping onboarding done. */
export function resetSettings() {
  updateSettings({ ...DEFAULTS, onboarded: true });
}

export function updateSettings(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  localStorage.setItem(KEY, JSON.stringify(current));
  if (patch.theme) applyTheme(patch.theme);
  if (patch.uiZoom !== undefined) applyZoom(patch.uiZoom);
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
