import { useEffect } from "react";
import { updateSettings, useSettings } from "../state/settings";
import { useStore } from "../state/store";
import { Icon } from "./icons";
import { AgentStep, ModeStep, ThemeStep } from "./Onboarding";

export default function SettingsDialog() {
  const s = useStore();
  const st = useSettings();
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") s.setSettingsOpen(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [s]);
  if (!s.settingsOpen) return null;
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) s.setSettingsOpen(false); }}>
      <div className="modal wide settings">
        <div className="modal-head">
          <h2>Ayarlar</h2>
          <span className="grow" />
          <button className="ibtn" onClick={() => s.setSettingsOpen(false)}><Icon name="x" size={15} /></button>
        </div>
        <ModeStep value={st.mode} onChange={(mode) => updateSettings({ mode })} />
        {s.local && (
          <AgentStep agent={st.agent} yolo={st.yolo}
            onAgent={(agent) => { updateSettings({ agent }); s.reloadAgents(); }}
            onYolo={(yolo) => updateSettings({ yolo })} />
        )}
        <ThemeStep value={st.theme} onChange={(theme) => updateSettings({ theme })} />
        <p className="muted tiny">Varsayılanlar yeni workspace'lere uygulanır; her workspace'in üst çubuğundan ajanı, modu ve YOLO'yu ayrıca değiştirebilirsiniz.</p>
      </div>
    </div>
  );
}
