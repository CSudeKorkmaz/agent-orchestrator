import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AgentInfo } from "../api/protocol";
import { THEME_LABEL, updateSettings, useSettings } from "../state/settings";
import type { AgentMode, Theme } from "../state/settings";
import { Icon } from "./icons";

/** First run: how to work with agents, which agent by default, and the theme. */
export default function Onboarding({ onDone }: { onDone: () => void }) {
  const st = useSettings();
  const [step, setStep] = useState(0);
  const steps = ["How you work", "Default agent", "Theme"];
  return (
    <div className="onb">
      <div className="onb-card">
        <div className="onb-top">
          <span className="logo">◆</span> <b>ADE</b>
          <span className="grow" />
          <div className="onb-steps">
            {steps.map((t, i) => <span key={t} className={i === step ? "on" : i < step ? "done" : ""}>{i + 1}. {t}</span>)}
          </div>
        </div>
        {step === 0 && <ModeStep value={st.mode} onChange={(mode) => updateSettings({ mode })} />}
        {step === 1 && <AgentStep agent={st.agent} yolo={st.yolo} onAgent={(agent) => updateSettings({ agent })} onYolo={(yolo) => updateSettings({ yolo })} />}
        {step === 2 && <ThemeStep value={st.theme} onChange={(theme) => updateSettings({ theme })} />}
        <div className="onb-foot">
          <span className="muted tiny">You can change these later in Settings.</span>
          <span className="grow" />
          {step > 0 && <button className="btn ghost" onClick={() => setStep(step - 1)}>Back</button>}
          {step < steps.length - 1
            ? <button className="btn primary" onClick={() => setStep(step + 1)}>Continue</button>
            : <button className="btn primary" onClick={() => { updateSettings({ onboarded: true }); onDone(); }}>Get started</button>}
        </div>
      </div>
    </div>
  );
}

export function ModeStep({ value, onChange }: { value: AgentMode; onChange: (m: AgentMode) => void }) {
  return (
    <div className="onb-body">
      <h1>How do you want to work with agents?</h1>
      <p className="muted">Every workspace has a terminal and an agent pane. Choose how the agent pane looks.</p>
      <div className="choice-grid two">
        <button className={`choice ${value === "chat" ? "on" : ""}`} onClick={() => onChange("chat")}>
          <div className="choice-art chat-art">
            <span className="b u">Fix the login page</span>
            <span className="b a">I read auth.ts, adding the error message…</span>
            <span className="b t">✎ Edited: src/auth.ts</span>
          </div>
          <div className="choice-title"><Icon name="chat" size={15} /> Chat</div>
          <div className="muted tiny">The agent's steps, tool calls and changes appear as a tidy chat. A restore point after every turn.</div>
        </button>
        <button className={`choice ${value === "terminal" ? "on" : ""}`} onClick={() => onChange("terminal")}>
          <div className="choice-art term-art mono">
            <span>$ claude</span>
            <span className="g">✻ Welcome to Claude Code</span>
            <span>&gt; Fix the login page<i className="cur" /></span>
          </div>
          <div className="choice-title"><Icon name="terminal" size={15} /> Terminal</div>
          <div className="muted tiny">The agent runs in its own terminal interface (Claude Code, Codex…). ADE tracks its status and takes a restore point when it finishes.</div>
        </button>
      </div>
    </div>
  );
}

export function AgentStep({ agent, yolo, onAgent, onYolo }: { agent: string; yolo: boolean; onAgent: (a: string) => void; onYolo: (v: boolean) => void }) {
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const scan = (refresh: boolean) => {
    setAgents(null);
    api.agents(refresh).then((a) => {
      setAgents(a);
      // Keep the choice if installed, else pick the first installed agent.
      if (!a.find((x) => x.id === agent && x.installed)) {
        const first = a.find((x) => x.installed);
        if (first) onAgent(first.id);
      }
    }).catch((e) => setErr(String(e)));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => scan(false), []);
  const installed = agents?.filter((a) => a.installed) ?? [];
  const missing = agents?.filter((a) => !a.installed) ?? [];
  return (
    <div className="onb-body">
      <h1>Choose the default agent</h1>
      <p className="muted">We scanned your computer for coding agents. They run on your own subscription; ADE only starts and monitors them.</p>
      {err && <div className="err">{err}</div>}
      {!agents && <div className="muted"><span className="spin" /> Scanning…</div>}
      {agents && installed.length === 0 && (
        <div className="note-box"><Icon name="alert" size={14} /> No known agent was found on this computer. Install one of the following and scan again.</div>
      )}
      <div className="agent-grid">
        {installed.map((a) => (
          <button key={a.id} className={`agent-card ${agent === a.id ? "on" : ""}`} onClick={() => onAgent(a.id)}>
            <span className="agent-mark">{a.name.slice(0, 1)}</span>
            <span className="grow">
              <b>{a.name}</b>
              <span className="muted tiny ellipsis">{a.version ?? a.path}</span>
              {!a.chat && <span className="muted tiny">Terminal mode only</span>}
            </span>
            {agent === a.id && <Icon name="check" size={16} />}
          </button>
        ))}
      </div>
      {missing.length > 0 && (
        <details className="missing">
          <summary className="muted tiny">Not installed ({missing.length})</summary>
          {missing.map((a) => (
            <div key={a.id} className="row tiny"><span className="grow">{a.name}</span><code>{a.install_hint}</code></div>
          ))}
        </details>
      )}
      <div className="row">
        <button className="btn ghost sm" onClick={() => scan(true)}><Icon name="refresh" size={12} /> Scan again</button>
      </div>
      <label className={`yolo ${yolo ? "on" : ""}`}>
        <input type="checkbox" checked={yolo} onChange={(e) => onYolo(e.target.checked)} />
        <span className="grow">
          <b>YOLO mode: run without asking</b>
          <span className="muted tiny">The agent does not ask before running commands or changing files. Changes can be undone because each workspace is a separate git worktree and every turn gets a restore point, but commands really run on your computer.</span>
        </span>
      </label>
    </div>
  );
}

export function ThemeStep({ value, onChange }: { value: Theme; onChange: (t: Theme) => void }) {
  const themes: Theme[] = ["dark", "light", "contrast"];
  return (
    <div className="onb-body">
      <h1>Theme</h1>
      <div className="choice-grid three">
        {themes.map((t) => (
          <button key={t} className={`choice ${value === t ? "on" : ""}`} onClick={() => onChange(t)}>
            <div className={`theme-swatch sw-${t}`}><span /><span /><span /></div>
            <div className="choice-title">{THEME_LABEL[t]}</div>
          </button>
        ))}
      </div>
    </div>
  );
}
