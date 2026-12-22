import { useEffect, useMemo, useState } from "react";
import { runTitle, useStore } from "../state/store";
import type { Tab } from "../state/store";
import { api } from "../api/client";
import { GROUPS, LOCAL_ONLY } from "./SettingsDialog";
import { Icon } from "./icons";
import type { IconName } from "./icons";

interface Cmd { icon: IconName; label: string; hint?: string; tab?: Tab; run?: () => void }

export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);

  const cmds = useMemo<Cmd[]>(() => {
    const out: Cmd[] = [
      { icon: "plus", label: "New task…", hint: "Ctrl N · can also start from an issue", run: () => s.setDialog({ kind: "newTask" }) },
      { icon: "tasks", label: "Tasks", ...(s.local ? { run: () => s.setView("tasks") } : { tab: { kind: "tasks" } }) },
    ];
    if (s.local) {
      for (const b of s.bots) out.push({ icon: "bot", label: b.name, hint: "Bot", tab: { kind: "workspace", workspaceId: b.workspace_id } });
      for (const p of s.projects) {
        if (s.botProjectIds.has(p.id)) continue;
        for (const w of s.workspaces[p.id] ?? []) if (!w.archived && !s.bots.some((b) => b.workspace_id === w.id)) out.push({ icon: "layers", label: w.name, hint: `Workspace · ${p.name} · ${w.branch}`, tab: { kind: "workspace", workspaceId: w.id } });
      }
      out.push(
        { icon: "plus", label: "New bot…", hint: "Ctrl B", run: () => s.setDialog({ kind: "newBot" }) },
        { icon: "folder", label: "Add project…", run: () => s.setDialog({ kind: "addProject" }) },
        { icon: "activity", label: "Activity", run: () => s.setView("activity") },
      );
    }
    for (const g of GROUPS) for (const i of g.items) if (s.local || !LOCAL_ONLY.includes(i.id)) out.push({ icon: i.icon, label: i.label, hint: "Settings", run: () => s.openSettings(i.id) });
    if (!s.local && s.user.is_admin) out.push({ icon: "folder", label: "Add repository…", run: () => s.setDialog({ kind: "addRepo" }) });
    if (!s.local && s.user.is_admin) out.push({ icon: "settings", label: "Administration", tab: { kind: "admin" } });
    for (const p of s.projects)
      for (const w of s.workspaces[p.id] ?? [])
        out.push(
          ...(s.local ? [] : [{ icon: "plus", label: `New task: ${w.name}`, hint: `${p.name} · ${w.branch}`, tab: { kind: "new", workspaceId: w.id } } satisfies Cmd]),
          { icon: "diff", label: `Review changes: ${w.name}`, hint: `${p.name} · ${w.branch}`, tab: { kind: "diff", workspaceId: w.id } },
        );
    for (const r of s.races) out.push({ icon: "race", label: `Race: ${runTitle(r.prompt)}`, hint: `${r.entries.length} models`, tab: { kind: "race", raceId: r.id } });
    for (const r of s.runs)
      out.push({ icon: "zap", label: runTitle(r.prompt), hint: `${r.project_name} · ${r.workspace_name}`, tab: { kind: "run", runId: r.id } });
    return out;
  }, [s.projects, s.workspaces, s.runs, s.races, s.bots, s.botProjectIds, s.user.is_admin]); // eslint-disable-line react-hooks/exhaustive-deps

  // Files of the workspace on screen.
  const ws = s.local ? s.currentWorkspace : null;
  const [files, setFiles] = useState<string[]>([]);
  useEffect(() => { if (ws) api.files(ws.id).then(setFiles).catch(() => {}); }, [ws?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useMemo(() => {
    const low = (x: string) => x.toLowerCase();
    const words = low(q).split(/\s+/).filter(Boolean);
    const hit = (x: string) => { const l = low(x); return words.every((w) => l.includes(w)); };
    // Matches in the name itself come before matches in the hint.
    const found = cmds.filter((c) => hit(`${c.label} ${c.hint ?? ""}`)).sort((a, b) => Number(hit(b.label)) - Number(hit(a.label)));
    if (!words.length || !ws) return found.slice(0, 14);
    const name = (p: string) => p.slice(p.lastIndexOf("/") + 1);
    const fs = files.filter(hit)
      .sort((a, b) => Number(hit(name(b))) - Number(hit(name(a))) || a.length - b.length)
      .slice(0, 12)
      .map((p): Cmd => ({ icon: "file", label: name(p), hint: p, run: () => { s.setPendingFile({ workspaceId: ws.id, path: p }); s.open({ kind: "workspace", workspaceId: ws.id }); } }));
    return [...found.slice(0, 8), ...fs];
  }, [cmds, files, q, ws?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setI(0), [q]);

  const pick = (c?: Cmd) => { if (c) { if (c.run) c.run(); else if (c.tab) s.open(c.tab); onClose(); } };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <div className="pal-input">
          <Icon name="search" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={s.local ? "Search files, workspaces, bots, settings or commands…" : "Search tasks, workspaces or commands…"}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") { e.preventDefault(); setI((x) => Math.min(x + 1, list.length - 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); }
              if (e.key === "Enter") pick(list[i]);
            }}
          />
        </div>
        <div className="pal-list">
          {list.length === 0 && <div className="muted pad">No results</div>}
          {list.map((c, k) => (
            <button key={k} className={`pal-item ${k === i ? "on" : ""}`} onMouseEnter={() => setI(k)} onClick={() => pick(c)}>
              <Icon name={c.icon} size={14} />
              <span className="grow ellipsis">{c.label}</span>
              {c.hint && <span className="muted tiny">{c.hint}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
