import { getSettings } from "./settings";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { api } from "../api/client";
import type { AgentInfo, AgentTerminal, Bot, ModelInfo, Project, RunListItem, Stats, User, Workspace } from "../api/protocol";

export type Tab =
  | { kind: "workspace"; workspaceId: string }
  | { kind: "tasks" }
  | { kind: "admin" }
  | { kind: "new"; workspaceId: string }
  | { kind: "run"; runId: string }
  | { kind: "diff"; workspaceId: string }
  | { kind: "race"; raceId: string };

export const tabKey = (t: Tab) =>
  t.kind === "run" ? `run:${t.runId}`
  : t.kind === "workspace" ? `ws:${t.workspaceId}`
  : t.kind === "new" ? `new:${t.workspaceId}`
  : t.kind === "diff" ? `diff:${t.workspaceId}`
  : t.kind === "race" ? `race:${t.raceId}`
  : t.kind;

/** A line-anchored review comment on a workspace diff (kept on this device). */
export interface ReviewNote {
  id: string;
  workspaceId: string;
  file: string;
  /** New-side line numbers (inclusive); for deleted lines the old-side number with side "old". */
  line: number;
  endLine: number;
  side: "new" | "old";
  quote: string;
  text: string;
  resolved: boolean;
  sentAt?: string;
}

/** The same task given to several models, each in its own workspace. */
export interface Race {
  id: string;
  prompt: string;
  projectId: string;
  createdAt: string;
  entries: { workspaceId: string; runId: string; model: string }[];
  winner?: string;
}

function usePersisted<T>(key: string, initial: T): [T, (f: (v: T) => T) => void] {
  const [v, setV] = useState<T>(() => {
    try { const raw = localStorage.getItem(key); return raw ? (JSON.parse(raw) as T) : initial; } catch { return initial; }
  });
  const update = useCallback((f: (v: T) => T) => {
    setV((old) => { const next = f(old); localStorage.setItem(key, JSON.stringify(next)); return next; });
  }, [key]);
  return [v, update];
}

/** A file to show in a workspace, asked for from outside it (command palette). */
export interface PendingFile { workspaceId: string; path: string; line?: number }

/** Left rail destinations. */
export type View = "workspaces" | "activity" | "tasks" | "automations";

export interface Store {
  /** Embedded local engine (desktop app) rather than a team server. */
  local: boolean;
  /** CLI agents found on this computer (local mode). */
  agents: AgentInfo[];
  reloadAgents: (refresh?: boolean) => Promise<void>;
  bots: Bot[];
  /** Default parent folder for new projects (local mode). */
  projectsDir: string;
  /** Ids of the hidden projects that hold standalone bots' folders. */
  botProjectIds: Set<string>;
  /** Interactive agent terminals by workspace id. */
  agentTerms: Record<string, AgentTerminal>;
  view: View;
  setView: (v: View) => void;
  settingsPage: string;
  pendingFile: PendingFile | null;
  setPendingFile: (f: PendingFile | null) => void;
  openSettings: (page: string) => void;
  settingsOpen: boolean;
  setSettingsOpen: (v: boolean) => void;
  user: User;
  server: string;
  projects: Project[];
  workspaces: Record<string, Workspace[]>; // by project
  runs: RunListItem[];
  models: ModelInfo[];
  stats: Stats | null;
  online: boolean;
  tabs: Tab[];
  active: string;
  rightPanel: boolean;
  /** Workspace the active tab belongs to (drives the right panel). */
  currentWorkspace: Workspace | null;
  currentProject: Project | null;
  open: (t: Tab) => void;
  close: (key: string) => void;
  setRightPanel: (v: boolean) => void;
  refresh: () => Promise<void>;
  reloadProjects: () => Promise<void>;
  workspaceById: (id: string) => Workspace | undefined;
  projectById: (id: string) => Project | undefined;
  /** Models usable in a project, in-house first, test model last. */
  modelsFor: (p: Project | undefined) => ModelInfo[];
  notes: ReviewNote[];
  setNotes: (f: (n: ReviewNote[]) => ReviewNote[]) => void;
  races: Race[];
  setRaces: (f: (r: Race[]) => Race[]) => void;
  dialog: Dialog | null;
  setDialog: (d: Dialog | null) => void;
  /** Workspaces whose preview was opened in this session (design-mode picks are polled for these). */
  previewed: string[];
  markPreviewed: (wid: string) => void;
  /** Terminal shown beside the chat (the right panel steps aside meanwhile). */
  chatSplit: boolean;
  setChatSplit: (v: boolean) => void;
}

export type Dialog =
  | { kind: "newTask"; projectId?: string }
  | { kind: "addRepo" }
  | { kind: "newBot" }
  /** Local mode: add a project from this computer (browse / clone / create). */
  | { kind: "addProject"; step?: "browse" | "clone" | "create"; then?: "newBot" }
  | { kind: "manageProjects" }
  | { kind: "projectSettings"; projectId: string }
  | { kind: "renameWorkspace"; workspaceId: string }
  | { kind: "editBot"; botId: string };

const Ctx = createContext<Store | null>(null);
export const useStore = () => {
  const s = useContext(Ctx);
  if (!s) throw new Error("store missing");
  return s;
};

export function StoreProvider({ user, server, local, children }: { user: User; server: string; local: boolean; children: ReactNode }) {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [agentTerms, setAgentTerms] = useState<Record<string, AgentTerminal>>({});
  const [view, setView] = useState<View>("workspaces");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState("general");
  const openSettings = useCallback((page: string) => { setSettingsPage(page); setSettingsOpen(true); }, []);
  const reloadAgents = useCallback(async (refresh = false) => { if (local) setAgents(await api.agents(refresh)); }, [local]);
  const [bots, setBots] = useState<Bot[]>([]);
  const [projectsDir, setProjectsDir] = useState("~/ade/projects");
  const [projects, setProjects] = useState<Project[]>([]);
  const [workspaces, setWorkspaces] = useState<Record<string, Workspace[]>>({});
  const [runs, setRuns] = useState<RunListItem[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [online, setOnline] = useState(true);
  const tabsKey = `ade.tabs.${local ? "local" : server}`;
  const [savedTabs] = useState<{ tabs: Tab[]; active: string }>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(tabsKey) ?? "null");
      if (Array.isArray(v?.tabs)) return v;
    } catch { /* start fresh */ }
    return local ? { tabs: [], active: "" } : { tabs: [{ kind: "tasks" }], active: "tasks" };
  });
  const [tabs, setTabs] = useState<Tab[]>(savedTabs.tabs);
  const [active, setActive] = useState(savedTabs.active);
  useEffect(() => { localStorage.setItem(tabsKey, JSON.stringify({ tabs, active })); }, [tabsKey, tabs, active]);
  const [rightPanel, setRightPanel] = useState(true);
  const [notes, setNotes] = usePersisted<ReviewNote[]>(`ade.notes.${server}`, []);
  const [races, setRaces] = usePersisted<Race[]>(`ade.races.${server}`, []);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [previewed, setPreviewed] = useState<string[]>(() => JSON.parse(sessionStorage.getItem("ade.previewed") ?? "[]"));
  const [chatSplit, setSplitState] = useState(() => localStorage.getItem("ade.chat.split") === "1");
  const setChatSplit = useCallback((v: boolean) => { localStorage.setItem("ade.chat.split", v ? "1" : "0"); setSplitState(v); }, []);
  const markPreviewed = useCallback((wid: string) => setPreviewed((p) => {
    const next = p.includes(wid) ? p : [...p, wid];
    sessionStorage.setItem("ade.previewed", JSON.stringify(next)); // before the preview may replace this page
    return next;
  }), []);
  const loaded = useRef(false);
  const missingWs = useRef(new Set<string>());
  const [pendingFile, setPendingFile] = useState<PendingFile | null>(null);

  const reloadProjects = useCallback(async () => {
    const [ps, bs] = await Promise.all([api.projects(), local ? api.bots() : Promise.resolve([])]);
    setProjects(ps);
    setBots(bs);
    const entries = await Promise.all(ps.map(async (p) => [p.id, await api.workspaces(p.id, getSettings().scanExternal)] as const));
    setWorkspaces(Object.fromEntries(entries));
    // Tabs of workspaces that no longer exist (deleted here or outside ADE).
    const ids = new Set(entries.flatMap(([, ws]) => ws.map((w) => w.id)));
    const missing = missingWs.current;
    missingWs.current = new Set();
    setTabs((ts) => {
      // Gone twice in a row: a list fetched just before a workspace was created must not close its tab.
      const next = ts.filter((t) => {
        if (!("workspaceId" in t) || ids.has(t.workspaceId)) return true;
        missingWs.current.add(t.workspaceId);
        return !missing.has(t.workspaceId);
      });
      if (next.length === ts.length) return ts;
      setActive((a) => (next.some((t) => tabKey(t) === a) ? a : next.length ? tabKey(next[next.length - 1]) : ""));
      return next;
    });
  }, [local]);
  useEffect(() => { if (local) api.info().then((i) => i.projects_dir && setProjectsDir(i.projects_dir)).catch(() => {}); }, [local]);
  const botProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of bots) {
      if (b.project_id) continue;
      for (const [pid, ws] of Object.entries(workspaces)) if (ws.some((w) => w.id === b.workspace_id)) ids.add(pid);
    }
    return ids;
  }, [bots, workspaces]);

  const refresh = useCallback(async () => {
    try {
      const [r, s, t] = await Promise.all([api.allRuns(), api.stats(), local ? api.agentTerminals() : Promise.resolve([])]);
      setRuns(r);
      setStats(s);
      setAgentTerms(Object.fromEntries(t.map((x) => [x.workspace_id, x])));
      setOnline(true);
    } catch {
      setOnline(false);
    }
  }, [local]);

  useEffect(() => {
    if (loaded.current) return;
    reloadAgents().catch(() => {});
    loaded.current = true;
    reloadProjects().catch(() => setOnline(false));
    api.models().then(setModels).catch(() => {});
    refresh();
  }, [reloadProjects, refresh, reloadAgents]);

  // Light polling keeps the sidebar and task list live; run tabs use WebSockets.
  useEffect(() => {
    const t = setInterval(refresh, 2500);
    // Local mode: pick up worktrees made or removed outside ADE (and branch switches).
    const w = local ? setInterval(() => { if (document.visibilityState === "visible") reloadProjects().catch(() => {}); }, 10000) : undefined;
    const f = () => { if (local) reloadProjects().catch(() => {}); };
    window.addEventListener("focus", f);
    return () => { clearInterval(t); if (w) clearInterval(w); window.removeEventListener("focus", f); };
  }, [refresh, reloadProjects, local]);

  const open = useCallback((t: Tab) => {
    const k = tabKey(t);
    setTabs((ts) => (ts.some((x) => tabKey(x) === k) ? ts : [...ts, t]));
    setActive(k);
    // Tabs live in the workspaces view; opening one from elsewhere goes there.
    setView("workspaces");
    setSettingsOpen(false);
  }, []);

  const close = useCallback((k: string) => {
    setTabs((ts) => {
      const i = ts.findIndex((x) => tabKey(x) === k);
      const next = ts.filter((x) => tabKey(x) !== k);
      setActive((a) => (a === k ? (next[Math.max(0, i - 1)] ? tabKey(next[Math.max(0, i - 1)]) : "") : a));
      return next;
    });
  }, []);

  const workspaceById = useCallback(
    (id: string) => Object.values(workspaces).flat().find((w) => w.id === id),
    [workspaces],
  );
  const projectById = useCallback((id: string) => projects.find((p) => p.id === id), [projects]);

  const { currentWorkspace, currentProject } = useMemo(() => {
    const t = tabs.find((x) => tabKey(x) === active);
    let wid: string | undefined;
    if (t?.kind === "new" || t?.kind === "diff" || t?.kind === "workspace") wid = t.workspaceId;
    if (t?.kind === "run") wid = runs.find((r) => r.id === t.runId)?.workspace_id;
    const w = wid ? workspaceById(wid) : undefined;
    return { currentWorkspace: w ?? null, currentProject: w ? projectById(w.project_id) ?? null : null };
  }, [tabs, active, runs, workspaceById, projectById]);

  const modelsFor = useCallback(
    (p: Project | undefined) => [
      // Installed CLI agents come first (local mode); ids are "cli:<agent>".
      ...agents.filter((a) => a.installed).map((a) => ({ id: `cli:${a.id}`, display_name: a.name, provider: "cli", external: false })),
      ...models
        .filter((m) => p?.allow_external_llm || !m.external)
        .sort((a, b) => Number(a.provider === "mock") - Number(b.provider === "mock") || Number(a.external) - Number(b.external)),
    ],
    [models, agents],
  );

  const value: Store = {
    local, agents, reloadAgents, bots, projectsDir, botProjectIds, agentTerms, view, setView, settingsOpen, setSettingsOpen, settingsPage, openSettings, pendingFile, setPendingFile,
    user, server, projects, workspaces, runs, models, stats, online, tabs, active, rightPanel,
    currentWorkspace, currentProject, open, close, setRightPanel, refresh, reloadProjects, workspaceById, projectById,
    modelsFor, notes, setNotes, races, setRaces, dialog, setDialog, previewed, markPreviewed, chatSplit, setChatSplit,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Ctrl+W: closes the open file or terminal inside the workspace first, then the workspace's own tab. */
export function closeCurrentTab(s: Store) {
  if (s.view !== "workspaces") return;
  const ev = new CustomEvent("ade-close-inner", { cancelable: true, detail: s.active });
  if (window.dispatchEvent(ev) && s.active) s.close(s.active);
}

// ── shared helpers ──

export const STATUS_TR: Record<string, string> = {
  queued: "Sırada", planning: "Düşünüyor", executing: "Çalışıyor", awaiting_approval: "Onay bekliyor", idle: "Sizi bekliyor",
  checkpointing: "Kaydediyor", completed: "Tamamlandı", failed: "Hata", cancelled: "Durduruldu",
};

export const runTitle = (prompt: string) => {
  const line = prompt.split("\n")[0].trim();
  return line.length > 60 ? line.slice(0, 57) + "…" : line || "Görev";
};

export function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 45) return "şimdi";
  if (s < 3600) return `${Math.round(s / 60)} dk`;
  if (s < 86400) return `${Math.round(s / 3600)} sa`;
  return `${Math.round(s / 86400)} g`;
}

export const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** Display name of a run's model or CLI agent. */
export function modelName(s: Pick<Store, "agents" | "models">, id: string): string {
  if (id.startsWith("cli:")) return s.agents.find((a) => a.id === id.slice(4))?.name ?? id.slice(4);
  return s.models.find((m) => m.id === id)?.display_name ?? id;
}
