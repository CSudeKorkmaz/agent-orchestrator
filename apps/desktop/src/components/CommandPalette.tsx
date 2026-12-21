import { useEffect, useMemo, useState } from "react";
import { runTitle, useStore } from "../state/store";
import type { Tab } from "../state/store";
import { Icon } from "./icons";
import type { IconName } from "./icons";

interface Cmd { icon: IconName; label: string; hint?: string; tab?: Tab; run?: () => void }

export default function CommandPalette({ onClose }: { onClose: () => void }) {
  const s = useStore();
  const [q, setQ] = useState("");
  const [i, setI] = useState(0);

  const cmds = useMemo<Cmd[]>(() => {
    const out: Cmd[] = [
      { icon: "plus", label: "Yeni görev…", hint: "Ctrl N · issue'dan da başlatılabilir", run: () => s.setDialog({ kind: "newTask" }) },
      { icon: "tasks", label: "Görevler", tab: { kind: "tasks" } },
    ];
    if (s.user.is_admin) out.push({ icon: "folder", label: "Depo ekle…", run: () => s.setDialog({ kind: "addRepo" }) });
    if (s.user.is_admin) out.push({ icon: "settings", label: "Yönetim", tab: { kind: "admin" } });
    for (const p of s.projects)
      for (const w of s.workspaces[p.id] ?? [])
        out.push(
          { icon: "plus", label: `Yeni görev: ${w.name}`, hint: `${p.name} · ${w.branch}`, tab: { kind: "new", workspaceId: w.id } },
          { icon: "diff", label: `Farkları incele: ${w.name}`, hint: `${p.name} · ${w.branch}`, tab: { kind: "diff", workspaceId: w.id } },
        );
    for (const r of s.races) out.push({ icon: "race", label: `Yarış: ${runTitle(r.prompt)}`, hint: `${r.entries.length} model`, tab: { kind: "race", raceId: r.id } });
    for (const r of s.runs)
      out.push({ icon: "zap", label: runTitle(r.prompt), hint: `${r.project_name} · ${r.workspace_name}`, tab: { kind: "run", runId: r.id } });
    return out;
  }, [s.projects, s.workspaces, s.runs, s.races, s.user.is_admin]);

  const list = cmds.filter((c) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(q.toLowerCase())).slice(0, 12);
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
            placeholder="Görev, workspace veya komut ara…"
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") { e.preventDefault(); setI((x) => Math.min(x + 1, list.length - 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setI((x) => Math.max(x - 1, 0)); }
              if (e.key === "Enter") pick(list[i]);
            }}
          />
        </div>
        <div className="pal-list">
          {list.length === 0 && <div className="muted pad">Sonuç yok</div>}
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
