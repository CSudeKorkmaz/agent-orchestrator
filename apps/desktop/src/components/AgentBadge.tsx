import { AGENT_BADGE } from "../state/wsprefs";

/** A small colored chip naming the agent CLI (Claude, Cursor, Codex…). */
export default function AgentBadge({ agent, title }: { agent: string; title?: string }) {
  const b = AGENT_BADGE[agent] ?? { short: agent, color: "#8b949e" };
  return (
    <span className="agent-badge" style={{ ["--ab" as string]: b.color }} title={title ?? b.short}>
      <i />{b.short}
    </span>
  );
}
