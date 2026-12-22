//! CLI agents (Bring Your Own Agent) and the status engine.
//!
//! * **Detection**: finds the coding agents installed on this computer
//!   (Claude Code, Codex, Cursor Agent, OpenCode, Gemini CLI, …).
//! * **Chat mode**: runs the agent headless with structured output and turns
//!   its stream into ADE run events, so it shows in the chat view; follow-ups
//!   continue the agent's own session.
//! * **Terminal mode**: runs the agent's own TUI in a persistent PTY. The
//!   status engine watches the PTY (output activity, permission prompts,
//!   exit) and keeps the workspace's run status current.
//! * **Checkpoints**: before and after every chat turn, and whenever a
//!   terminal agent stops working, the worktree is snapshotted if it changed,
//!   so every turn can be undone.

use crate::db::Db;
use crate::pty::{Key, Launch, PtyManager};
use crate::runs::RunManager;
use crate::worktree::WorktreeManager;
use ade_agent::{checkpoint, RunState};
use ade_protocol::{AgentInfo, AgentTerminal, EventKind, RunStatus};
use anyhow::{anyhow, bail, Context};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

struct Spec {
    id: &'static str,
    name: &'static str,
    bins: &'static [&'static str],
    chat: bool,
    install: &'static str,
}

const KNOWN: &[Spec] = &[
    Spec { id: "claude", name: "Claude Code", bins: &["claude"], chat: true, install: "npm i -g @anthropic-ai/claude-code" },
    Spec { id: "codex", name: "Codex", bins: &["codex"], chat: true, install: "npm i -g @openai/codex" },
    Spec { id: "cursor", name: "Cursor Agent", bins: &["cursor-agent"], chat: true, install: "curl https://cursor.com/install -fsS | bash" },
    Spec { id: "opencode", name: "OpenCode", bins: &["opencode"], chat: true, install: "curl -fsSL https://opencode.ai/install | bash" },
    Spec { id: "gemini", name: "Gemini CLI", bins: &["gemini"], chat: true, install: "npm i -g @google/gemini-cli" },
    Spec { id: "qwen", name: "Qwen Code", bins: &["qwen"], chat: false, install: "npm i -g @qwen-code/qwen-code" },
    Spec { id: "copilot", name: "GitHub Copilot CLI", bins: &["copilot"], chat: false, install: "npm i -g @github/copilot" },
    Spec { id: "aider", name: "Aider", bins: &["aider"], chat: false, install: "pipx install aider-chat" },
    Spec { id: "goose", name: "Goose", bins: &["goose"], chat: false, install: "brew install block-goose-cli" },
    Spec { id: "amp", name: "Amp", bins: &["amp"], chat: false, install: "npm i -g @sourcegraph/amp" },
];

/// Turns "not signed in" failures into what the user should do.
fn explain(agent: &str, msg: &str) -> String {
    let m = msg.to_lowercase();
    let signed_out = ["not logged in", "/login", "please log in", "agent login", "authentication required", "unauthorized", "invalid api key", "not authenticated", "login required"]
        .iter()
        .any(|p| m.contains(p));
    if !signed_out {
        return msg.to_string();
    }
    let (name, how) = match agent {
        "claude" => ("Claude Code", "bir terminalde `claude` yazıp açılan ekranda /login komutunu çalıştırın"),
        "cursor" => ("Cursor Agent", "bir terminalde `cursor-agent login` çalıştırın"),
        "codex" => ("Codex", "bir terminalde `codex login` çalıştırın"),
        "gemini" => ("Gemini CLI", "bir terminalde `gemini` yazıp oturum açın"),
        "opencode" => ("OpenCode", "bir terminalde `opencode auth login` çalıştırın"),
        _ => ("Ajan", "ajanın kendi giriş komutunu bir terminalde çalıştırın"),
    };
    format!("{name} bu bilgisayarda oturum açmamış. Giriş yapmak için {how}, sonra mesajı tekrar gönderin. (Ajanın mesajı: {})", msg.trim())
}

pub fn is_known(id: &str) -> bool {
    spec(id).is_some()
}

/// A bot's identity in front of the first instruction of a conversation.
fn with_identity(bot: Option<&ade_protocol::Bot>, prompt: Option<&str>) -> Option<String> {
    let Some(b) = bot.filter(|b| !b.identity.trim().is_empty()) else { return prompt.map(str::to_string) };
    let head = format!("Sen \"{}\" adlı botsun. Kimliğin ve görevin:\n{}\n", b.name, b.identity.trim());
    Some(match prompt {
        Some(p) => format!("{head}\n---\n\n{p}"),
        None => format!("{head}\nKendini kısaca tanıt ve talimat bekle."),
    })
}

fn spec(id: &str) -> Option<&'static Spec> {
    KNOWN.iter().find(|s| s.id == id)
}

/// Folders agent installers commonly use but that a desktop launcher's PATH may lack.
fn extra_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let mut v: Vec<PathBuf> = [".local/bin", ".opencode/bin", ".npm-global/bin", ".bun/bin", ".cargo/bin", "bin", ".volta/bin", ".deno/bin"]
        .iter()
        .map(|d| home.join(d))
        .collect();
    v.extend(["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"].iter().map(PathBuf::from));
    v
}

/// PATH plus the extra agent folders, for every process ADE starts locally.
pub fn augmented_path() -> String {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    for d in extra_dirs() {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    std::env::join_paths(dirs).map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

fn which(bin: &str) -> Option<PathBuf> {
    let path = augmented_path();
    for d in std::env::split_paths(&path) {
        let f = d.join(bin);
        if let Ok(m) = std::fs::metadata(&f) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if m.is_file() && m.permissions().mode() & 0o111 != 0 {
                    return Some(f);
                }
            }
            #[cfg(not(unix))]
            if m.is_file() {
                return Some(f);
            }
        }
    }
    None
}

async fn version(path: &Path) -> Option<String> {
    let out = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::process::Command::new(path).arg("--version").env("PATH", augmented_path()).stdin(Stdio::null()).output(),
    )
    .await
    .ok()?
    .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let line = s.lines().find(|l| !l.trim().is_empty())?.trim().to_string();
    Some(line.chars().take(60).collect())
}

/// Arguments for the interactive TUI.
fn terminal_args(agent: &str, yolo: bool) -> Vec<String> {
    let v: &[&str] = match (agent, yolo) {
        ("claude", true) => &["--dangerously-skip-permissions"],
        ("codex", true) => &["--dangerously-bypass-approvals-and-sandbox"],
        ("cursor", true) => &["--force"],
        ("gemini", true) | ("qwen", true) => &["--yolo"],
        ("copilot", true) => &["--allow-all-tools"],
        ("aider", true) => &["--yes-always"],
        _ => &[],
    };
    v.iter().map(|s| s.to_string()).collect()
}

/// Arguments that hand an initial instruction to the interactive TUI.
fn prompt_args(agent: &str, prompt: &str) -> Vec<String> {
    match agent {
        "opencode" => vec!["--prompt".into(), prompt.into()],
        "gemini" | "qwen" => vec!["--prompt-interactive".into(), prompt.into()],
        "copilot" => vec!["-i".into(), prompt.into()],
        "aider" => vec!["--message".into(), prompt.into()],
        "goose" => vec![],
        _ => vec![prompt.into()],
    }
}

/// Arguments that continue the agent's last conversation in its folder.
fn resume_args(agent: &str) -> &'static [&'static str] {
    match agent {
        "claude" | "cursor" | "opencode" => &["--continue"],
        "codex" => &["resume", "--last"],
        _ => &[],
    }
}

fn has_yolo(agent: &str) -> bool {
    !terminal_args(agent, true).is_empty() || agent == "opencode"
}

/// Arguments for one headless turn with structured (JSON lines) output.
fn chat_args(agent: &str, prompt: &str, session: Option<&str>, yolo: bool) -> anyhow::Result<Vec<String>> {
    let mut a: Vec<String> = vec![];
    let p = prompt.to_string();
    match agent {
        "claude" => {
            a.extend(["-p".into(), p, "--output-format".into(), "stream-json".into(), "--verbose".into()]);
            if let Some(s) = session {
                a.extend(["--resume".into(), s.into()]);
            }
            if yolo {
                a.push("--dangerously-skip-permissions".into());
            } else {
                a.extend(["--permission-mode".into(), "acceptEdits".into()]);
            }
        }
        "cursor" => {
            a.extend(["-p".into(), p, "--output-format".into(), "stream-json".into(), "--trust".into()]);
            if let Some(s) = session {
                a.extend(["--resume".into(), s.into()]);
            }
            if yolo {
                a.push("--force".into());
            }
        }
        "opencode" => {
            a.extend(["run".into(), "--format".into(), "json".into()]);
            if let Some(s) = session {
                a.extend(["--session".into(), s.into()]);
            }
            if yolo {
                a.push("--auto".into());
            }
            a.push(p);
        }
        "codex" => {
            a.push("exec".into());
            if let Some(s) = session {
                a.extend(["resume".into(), s.into()]);
            }
            a.extend(["--json".into(), "--skip-git-repo-check".into()]);
            a.push(if yolo { "--dangerously-bypass-approvals-and-sandbox".into() } else { "--full-auto".into() });
            a.push(p);
        }
        "gemini" => {
            a.extend(["-p".into(), p, "--output-format".into(), "stream-json".into()]);
            if let Some(s) = session {
                a.extend(["--resume".into(), s.into()]);
            }
            if yolo {
                a.push("--yolo".into());
            }
        }
        _ => bail!("{agent} can only run in a terminal"),
    }
    Ok(a)
}

// ───────────────────────────── stream parsing ─────────────────────────────

#[derive(Debug, PartialEq)]
pub enum Parsed {
    Event(EventKind),
    Session(String),
    /// The agent reported a failure for the turn.
    Failed(String),
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| x.get("text").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| text_of(x))).collect::<Vec<_>>().join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn clip(s: String, n: usize) -> String {
    if s.len() <= n {
        return s;
    }
    let mut end = n;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… ({} bayt daha)", &s[..end], s.len() - end)
}

/// Turns one line of an agent's JSON stream into ADE events.
pub struct StreamParser {
    agent: String,
    model: String,
    gemini_text: String,
    pub raw: String,
}

impl StreamParser {
    pub fn new(agent: &str) -> Self {
        Self { agent: agent.into(), model: format!("cli:{agent}"), gemini_text: String::new(), raw: String::new() }
    }

    fn usage(&self, i: u64, o: u64) -> Parsed {
        Parsed::Event(EventKind::Usage { model: self.model.clone(), input_tokens: i, output_tokens: o })
    }

    pub fn line(&mut self, line: &str) -> Vec<Parsed> {
        let line = line.trim();
        if line.is_empty() {
            return vec![];
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            self.raw.push_str(line);
            self.raw.push('\n');
            return vec![];
        };
        let t = v.get("type").and_then(Value::as_str).unwrap_or("");
        let mut out = vec![];
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        match self.agent.as_str() {
            "claude" | "cursor" => {
                if let Some(id) = s("session_id") {
                    if t == "system" || t == "result" {
                        out.push(Parsed::Session(id));
                    }
                }
                match t {
                    "assistant" => {
                        for b in v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
                            match b.get("type").and_then(Value::as_str) {
                                Some("text") => {
                                    let text = b.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                                    if !text.is_empty() {
                                        out.push(Parsed::Event(EventKind::AssistantText { text }));
                                    }
                                }
                                Some("tool_use") => out.push(Parsed::Event(EventKind::ToolCall {
                                    call_id: b.get("id").and_then(Value::as_str).unwrap_or("").into(),
                                    name: b.get("name").and_then(Value::as_str).unwrap_or("tool").into(),
                                    input: b.get("input").cloned().unwrap_or(Value::Null),
                                })),
                                _ => {}
                            }
                        }
                    }
                    "user" => {
                        for b in v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
                            if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                                out.push(Parsed::Event(EventKind::ToolResult {
                                    call_id: b.get("tool_use_id").and_then(Value::as_str).unwrap_or("").into(),
                                    output: clip(text_of(b.get("content").unwrap_or(&Value::Null)), 8000),
                                    is_error: b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                                }));
                            }
                        }
                    }
                    // Cursor: {"type":"tool_call","subtype":"started|completed","call_id":…,"tool_call":{"readToolCall":{"args":…,"result":…}}}
                    "tool_call" => {
                        let call_id = s("call_id").unwrap_or_default();
                        if let Some((k, body)) = v.get("tool_call").and_then(Value::as_object).and_then(|o| o.iter().next()) {
                            let name = k.trim_end_matches("ToolCall").to_string();
                            if v.get("subtype").and_then(Value::as_str) == Some("started") {
                                out.push(Parsed::Event(EventKind::ToolCall { call_id, name, input: body.get("args").cloned().unwrap_or(Value::Null) }));
                            } else {
                                let r = body.get("result").cloned().unwrap_or(Value::Null);
                                let is_error = r.get("error").is_some() || r.get("failure").is_some();
                                let inner = r.get("success").or_else(|| r.get("error")).or_else(|| r.get("failure")).cloned().unwrap_or(r);
                                let output = ["content", "stdout", "output", "message"]
                                    .iter()
                                    .find_map(|k| inner.get(*k).map(text_of))
                                    .unwrap_or_else(|| inner.to_string());
                                out.push(Parsed::Event(EventKind::ToolResult { call_id, output: clip(output, 8000), is_error }));
                            }
                        }
                    }
                    "result" => {
                        if let Some(u) = v.get("usage") {
                            let g = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
                            let i = g("input_tokens") + g("cache_read_input_tokens") + g("cache_creation_input_tokens");
                            out.push(self.usage(i, g("output_tokens")));
                        }
                        if v.get("is_error").and_then(Value::as_bool).unwrap_or(false) || v.get("subtype").and_then(Value::as_str).is_some_and(|s| s.starts_with("error")) {
                            out.push(Parsed::Failed(s("result").or_else(|| s("error")).unwrap_or_else(|| "agent reported an error".into())));
                        }
                    }
                    _ => {}
                }
            }
            "opencode" => {
                if let Some(id) = s("sessionID") {
                    out.push(Parsed::Session(id));
                }
                let part = v.get("part").cloned().unwrap_or(Value::Null);
                match t {
                    "text" => {
                        let text = part.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                        if !text.is_empty() {
                            out.push(Parsed::Event(EventKind::AssistantText { text }));
                        }
                    }
                    "tool_use" => {
                        let call_id = part.get("id").or_else(|| part.get("callID")).and_then(Value::as_str).unwrap_or("").to_string();
                        let st = part.get("state").cloned().unwrap_or(Value::Null);
                        out.push(Parsed::Event(EventKind::ToolCall {
                            call_id: call_id.clone(),
                            name: part.get("tool").and_then(Value::as_str).unwrap_or("tool").into(),
                            input: st.get("input").cloned().unwrap_or(Value::Null),
                        }));
                        let is_error = st.get("status").and_then(Value::as_str) == Some("error");
                        let output = st.get("output").or_else(|| st.get("error")).map(text_of).unwrap_or_default();
                        out.push(Parsed::Event(EventKind::ToolResult { call_id, output: clip(output, 8000), is_error }));
                    }
                    "step_finish" => {
                        if let Some(tk) = part.get("tokens") {
                            let g = |p: &str| tk.pointer(p).and_then(Value::as_u64).unwrap_or(0);
                            out.push(self.usage(g("/input") + g("/cache/read"), g("/output") + g("/reasoning")));
                        }
                    }
                    "error" => out.push(Parsed::Failed(
                        v.pointer("/error/data/message").or_else(|| v.pointer("/error/message")).map(text_of).unwrap_or_else(|| v.to_string()),
                    )),
                    _ => {}
                }
            }
            "codex" => match t {
                "thread.started" => {
                    if let Some(id) = s("thread_id") {
                        out.push(Parsed::Session(id));
                    }
                }
                "item.started" | "item.completed" => {
                    let item = v.get("item").cloned().unwrap_or(Value::Null);
                    let id = item.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    let done = t == "item.completed";
                    match item.get("type").and_then(Value::as_str).unwrap_or("") {
                        "agent_message" if done => {
                            let text = item.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string();
                            if !text.is_empty() {
                                out.push(Parsed::Event(EventKind::AssistantText { text }));
                            }
                        }
                        "command_execution" => {
                            if done {
                                out.push(Parsed::Event(EventKind::ToolResult {
                                    call_id: id,
                                    output: clip(item.get("aggregated_output").map(text_of).unwrap_or_default(), 8000),
                                    is_error: item.get("exit_code").and_then(Value::as_i64).is_some_and(|c| c != 0),
                                }));
                            } else {
                                out.push(Parsed::Event(EventKind::ToolCall { call_id: id, name: "bash".into(), input: json!({"command": item.get("command")}) }));
                            }
                        }
                        "file_change" if done => {
                            out.push(Parsed::Event(EventKind::ToolCall { call_id: id.clone(), name: "edit".into(), input: json!({"changes": item.get("changes")}) }));
                            out.push(Parsed::Event(EventKind::ToolResult { call_id: id, output: "ok".into(), is_error: false }));
                        }
                        "error" if done => out.push(Parsed::Failed(item.get("message").map(text_of).unwrap_or_default())),
                        _ => {}
                    }
                }
                "turn.completed" => {
                    let g = |p: &str| v.pointer(p).and_then(Value::as_u64).unwrap_or(0);
                    out.push(self.usage(g("/usage/input_tokens"), g("/usage/output_tokens")));
                }
                "turn.failed" | "error" => out.push(Parsed::Failed(
                    v.pointer("/error/message").or_else(|| v.get("message")).map(text_of).unwrap_or_else(|| v.to_string()),
                )),
                _ => {}
            },
            "gemini" => {
                let flush = |me: &mut Self, out: &mut Vec<Parsed>| {
                    let text = std::mem::take(&mut me.gemini_text).trim().to_string();
                    if !text.is_empty() {
                        out.push(Parsed::Event(EventKind::AssistantText { text }));
                    }
                };
                match t {
                    "init" => {
                        if let Some(id) = s("session_id") {
                            out.push(Parsed::Session(id));
                        }
                    }
                    "message" if v.get("role").and_then(Value::as_str) == Some("assistant") => {
                        self.gemini_text.push_str(&v.get("content").map(text_of).unwrap_or_default());
                    }
                    "tool_use" => {
                        flush(self, &mut out);
                        out.push(Parsed::Event(EventKind::ToolCall {
                            call_id: s("tool_id").unwrap_or_default(),
                            name: s("tool_name").unwrap_or_else(|| "tool".into()),
                            input: v.get("parameters").cloned().unwrap_or(Value::Null),
                        }));
                    }
                    "tool_result" => out.push(Parsed::Event(EventKind::ToolResult {
                        call_id: s("tool_id").unwrap_or_default(),
                        output: clip(v.get("output").map(text_of).unwrap_or_default(), 8000),
                        is_error: s("status").is_some_and(|x| x != "success"),
                    })),
                    "result" => {
                        flush(self, &mut out);
                        let g = |p: &str| v.pointer(p).and_then(Value::as_u64).unwrap_or(0);
                        out.push(self.usage(g("/stats/input_tokens"), g("/stats/output_tokens")));
                        if s("status").is_some_and(|x| x != "success") {
                            out.push(Parsed::Failed(v.pointer("/error/message").map(text_of).unwrap_or_else(|| "agent reported an error".into())));
                        }
                    }
                    "error" => out.push(Parsed::Failed(s("message").unwrap_or_else(|| v.to_string()))),
                    _ => {}
                }
            }
            _ => {}
        }
        out
    }

    /// Text the agent printed outside its JSON stream (shown when nothing else was).
    pub fn finish(&mut self) -> Vec<Parsed> {
        let mut out = vec![];
        let text = std::mem::take(&mut self.gemini_text).trim().to_string();
        if !text.is_empty() {
            out.push(Parsed::Event(EventKind::AssistantText { text }));
        }
        out
    }
}

// ───────────────────────────── status engine ─────────────────────────────

/// Text CLI agents show while waiting for a permission decision.
const WAITING: &[&str] = &[
    "Do you want to", "Would you like to", "Allow this", "Allow once", "Yes, allow", "Approve", "(y/n)", "[y/N]", "[Y/n]",
    "Run this command?", "Permission required", "requires approval", "Waiting for approval", "❯ 1. Yes",
];
/// Text CLI agents show while they work.
const WORKING: &[&str] = &["esc to interrupt", "Esc to interrupt", "ctrl+c to interrupt", "esc to cancel", "Working…", "Thinking…"];

fn classify(a: &crate::pty::Activity, now: Instant, prev: RunStatus) -> RunStatus {
    if !a.alive {
        return if a.exit_code.unwrap_or(0) == 0 { RunStatus::Completed } else { RunStatus::Failed };
    }
    let tail: String = {
        let t = a.tail.trim_end();
        let start = t.len().saturating_sub(700);
        let start = (start..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
        t[start..].to_string()
    };
    let quiet = now.duration_since(a.last_output);
    let typing = now.duration_since(a.last_input) < Duration::from_millis(1500);
    let marker = WORKING.iter().any(|p| tail.contains(p));
    let waiting = WAITING.iter().any(|p| tail.contains(p));
    if waiting && quiet > Duration::from_millis(600) && !marker {
        return RunStatus::AwaitingApproval;
    }
    if marker && quiet < Duration::from_secs(5) {
        return RunStatus::Executing;
    }
    if quiet < Duration::from_millis(1500) && !typing {
        return RunStatus::Executing;
    }
    // Keep "working" through short pauses (a tool running, a slow token).
    if prev == RunStatus::Executing && quiet < Duration::from_secs(3) {
        return RunStatus::Executing;
    }
    RunStatus::Idle
}

struct Term {
    run_id: Uuid,
    agent: String,
    yolo: bool,
    status: RunStatus,
    /// Still drawing its first screen, with no instruction given: that is not work.
    booting: bool,
}

pub struct Agents {
    db: Db,
    runs: Arc<RunManager>,
    ptys: Arc<PtyManager>,
    worktrees: Arc<WorktreeManager>,
    local: bool,
    terms: Mutex<HashMap<Uuid, Term>>,
    trees: tokio::sync::Mutex<HashMap<Uuid, String>>,
    cache: Mutex<Option<(Instant, Vec<AgentInfo>)>>,
}

impl Agents {
    pub fn new(db: Db, runs: Arc<RunManager>, ptys: Arc<PtyManager>, worktrees: Arc<WorktreeManager>, local: bool) -> Arc<Self> {
        let me = Arc::new(Self {
            db,
            runs,
            ptys,
            worktrees,
            local,
            terms: Mutex::default(),
            trees: tokio::sync::Mutex::default(),
            cache: Mutex::default(),
        });
        let weak = Arc::downgrade(&me);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(700)).await;
                let Some(me) = weak.upgrade() else { break };
                me.tick().await;
            }
        });
        me
    }

    /// Installed and known agents (cached for 30 s).
    pub async fn detect(&self, refresh: bool) -> Vec<AgentInfo> {
        if !refresh {
            if let Some((at, v)) = self.cache.lock().unwrap().as_ref() {
                if at.elapsed() < Duration::from_secs(30) {
                    return v.clone();
                }
            }
        }
        let mut v = vec![];
        for s in KNOWN {
            let path = self.resolve(s);
            let ver = match &path {
                Some(p) => version(p).await,
                None => None,
            };
            v.push(AgentInfo {
                id: s.id.into(),
                name: s.name.into(),
                installed: path.is_some(),
                path: path.map(|p| p.to_string_lossy().into_owned()),
                version: ver,
                chat: s.chat,
                yolo: has_yolo(s.id),
                resume: !resume_args(s.id).is_empty(),
                install_hint: s.install.into(),
            });
        }
        *self.cache.lock().unwrap() = Some((Instant::now(), v.clone()));
        v
    }

    fn binary(&self, agent: &str) -> anyhow::Result<PathBuf> {
        if !self.local {
            bail!("CLI agents run only in the desktop app (local mode)");
        }
        let s = spec(agent).ok_or_else(|| anyhow!("unknown agent '{agent}'"))?;
        let o = self.agent_override(agent);
        if !o.command.trim().is_empty() {
            return self.resolve(s).ok_or_else(|| anyhow!("{}: '{}' bulunamadı (Ayarlar → Ajanlar'daki komutu kontrol edin)", s.name, o.command.trim()));
        }
        self.resolve(s).ok_or_else(|| anyhow!("{} is not installed ({})", s.name, s.install))
    }

    /// The executable: the user's command override when set, else the first known binary on PATH.
    fn resolve(&self, s: &Spec) -> Option<PathBuf> {
        let o = self.agent_override(s.id);
        let c = o.command.trim();
        if !c.is_empty() {
            let p = PathBuf::from(shellexpand_home(c));
            return if p.is_absolute() { p.is_file().then_some(p) } else { which(c) };
        }
        s.bins.iter().find_map(|b| which(b))
    }

    pub fn agent_override(&self, agent: &str) -> ade_protocol::AgentOverride {
        self.db
            .setting(&format!("agent.{agent}"))
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default()
    }

    pub fn set_agent_override(&self, agent: &str, o: &ade_protocol::AgentOverride) -> anyhow::Result<()> {
        let key = format!("agent.{agent}");
        if *o == ade_protocol::AgentOverride::default() {
            self.db.set_setting(&key, None)?;
        } else {
            self.db.set_setting(&key, Some(&serde_json::to_string(o)?))?;
        }
        *self.cache.lock().unwrap() = None;
        Ok(())
    }

    pub fn chat_capable(&self, agent: &str) -> anyhow::Result<()> {
        self.binary(agent)?;
        if !spec(agent).is_some_and(|s| s.chat) {
            bail!("{agent} works only in terminal mode");
        }
        Ok(())
    }

    fn env(&self, agent: &str) -> Vec<(String, String)> {
        let mut v = vec![("PATH".into(), augmented_path())];
        v.extend(self.agent_override(agent).env.into_iter());
        v
    }

    /// Snapshot the worktree as a checkpoint of `run` when it changed since the last one.
    async fn checkpoint_if_changed(&self, run: Uuid, root: &Path) -> anyhow::Result<()> {
        let mut trees = self.trees.lock().await;
        let tree = checkpoint::worktree_tree(root).await?;
        let last = match trees.get(&run) {
            Some(t) => Some(t.clone()),
            None => match self.db.checkpoints(run)?.last() {
                Some(cp) => checkpoint::git(root, &["rev-parse", &format!("{}^{{tree}}", cp.commit)], None).await.ok().map(|t| t.trim().to_string()),
                None => None,
            },
        };
        if last.as_deref() == Some(tree.as_str()) {
            trees.insert(run, tree);
            return Ok(());
        }
        let mut st = self.db.run_state(run)?.context("run vanished")?;
        st.step += 1;
        let commit = checkpoint::create(root, run, st.step).await?;
        let id = self.db.add_checkpoint(run, st.step, &commit)?;
        self.db.save_run(&st)?;
        self.runs.emit(run, EventKind::Checkpoint { checkpoint_id: id, step: st.step, commit })?;
        trees.insert(run, tree);
        Ok(())
    }

    // ─────────────── chat mode ───────────────

    /// Runs the current turn of a chat-mode CLI run in the background.
    pub fn start_chat(self: &Arc<Self>, run: Uuid) -> anyhow::Result<()> {
        let st = self.db.run_state(run)?.context("run not found")?;
        let ws = self.db.workspace(st.workspace_id)?.context("workspace not found")?;
        let agent = st.model.trim_start_matches("cli:").to_string();
        let bin = self.binary(&agent)?;
        let mut prompt = st.turn_prompt.clone().unwrap_or_else(|| st.prompt.clone());
        if st.agent_session.is_none() {
            let bot = self.db.bot_for_workspace(st.workspace_id)?;
            prompt = with_identity(bot.as_ref(), Some(&prompt)).unwrap_or(prompt);
        }
        let mut args = self.agent_override(&agent).args;
        args.extend(chat_args(&agent, &prompt, st.agent_session.as_deref(), st.yolo)?);
        let token = CancellationToken::new();
        if !self.runs.mark_active(run, st.workspace_id, token.clone()) {
            bail!("run is already active");
        }
        let me = self.clone();
        let root = PathBuf::from(&ws.path);
        tokio::spawn(async move {
            let outcome = me.drive_chat(run, &agent, &bin, &args, &root, token).await;
            let (status, err) = match outcome {
                Ok(None) => (RunStatus::Completed, None),
                Ok(Some(e)) if e == "__cancelled__" => (RunStatus::Cancelled, None),
                other => {
                    let e = match other {
                        Ok(Some(m)) => m,
                        Err(e) => format!("{e:#}"),
                        Ok(None) => unreachable!(),
                    };
                    let _ = me.runs.emit(run, EventKind::Error { message: e.clone() });
                    (RunStatus::Failed, Some(e))
                }
            };
            if let Err(e) = me.checkpoint_if_changed(run, &root).await {
                tracing::warn!("checkpoint after turn failed: {e:#}");
            }
            let _ = me.runs.set_status(run, status, err);
            me.runs.unmark_active(run);
        });
        Ok(())
    }

    /// Returns `Ok(None)` on success, `Ok(Some(message))` when the agent failed.
    async fn drive_chat(&self, run: Uuid, agent: &str, bin: &Path, args: &[String], root: &Path, token: CancellationToken) -> anyhow::Result<Option<String>> {
        self.runs.set_status(run, RunStatus::Executing, None)?;
        if let Err(e) = self.checkpoint_if_changed(run, root).await {
            tracing::warn!("checkpoint before turn failed: {e:#}");
        }
        let mut cmd = tokio::process::Command::new(bin);
        cmd.args(args).current_dir(root).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        for (k, v) in self.env(agent) {
            cmd.env(k, v);
        }
        // Some CLIs (OpenCode) take their project folder from $PWD, not the real cwd.
        cmd.env("PWD", root);
        let mut child = cmd.spawn().with_context(|| format!("could not start {}", bin.display()))?;
        let stdout = child.stdout.take().unwrap();
        let mut stderr = child.stderr.take().unwrap();
        let err_task = tokio::spawn(async move {
            let mut s = String::new();
            let _ = stderr.read_to_string(&mut s).await;
            s
        });
        let mut lines = BufReader::new(stdout).lines();
        let mut parser = StreamParser::new(agent);
        let mut failed: Option<String> = None;
        let mut said = false;
        loop {
            tokio::select! {
                l = lines.next_line() => match l? {
                    Some(l) => {
                        for p in parser.line(&l) {
                            match p {
                                Parsed::Event(ev) => {
                                    said |= matches!(ev, EventKind::AssistantText { .. });
                                    self.runs.emit(run, ev)?;
                                }
                                Parsed::Session(id) => self.save_session(run, id)?,
                                Parsed::Failed(m) => failed = Some(m),
                            }
                        }
                    }
                    None => break,
                },
                _ = token.cancelled() => {
                    let _ = child.kill().await;
                    return Ok(Some("__cancelled__".into()));
                }
            }
        }
        for p in parser.finish() {
            if let Parsed::Event(ev) = p {
                said = true;
                self.runs.emit(run, ev)?;
            }
        }
        let status = child.wait().await?;
        let stderr = err_task.await.unwrap_or_default();
        if !said && !parser.raw.trim().is_empty() {
            self.runs.emit(run, EventKind::AssistantText { text: clip(parser.raw.trim().to_string(), 8000) })?;
        }
        if let Some(f) = failed {
            return Ok(Some(explain(agent, &f)));
        }
        if !status.success() {
            let tail: String = stderr.trim().lines().rev().take(12).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
            return Ok(Some(explain(agent, &if tail.is_empty() { format!("agent exited with {status}") } else { tail })));
        }
        Ok(None)
    }

    fn save_session(&self, run: Uuid, id: String) -> anyhow::Result<()> {
        let mut st = self.db.run_state(run)?.context("run vanished")?;
        if st.agent_session.as_deref() != Some(id.as_str()) {
            st.agent_session = Some(id);
            self.db.save_run(&st)?;
        }
        Ok(())
    }

    // ─────────────── terminal mode ───────────────

    fn key(ws: Uuid) -> Key {
        (ws, "agent".to_string())
    }

    /// The launch spec of a workspace's agent terminal (for reattaching).
    pub fn launch_for(&self, ws: Uuid) -> Option<Launch> {
        self.ptys.get(&Self::key(ws)).map(|s| s.launch.clone())
    }

    /// Starts the agent's TUI in the workspace's agent terminal (or returns the running one).
    pub async fn start_terminal(&self, ws: Uuid, agent: &str, yolo: bool, fresh: bool, resume: bool, prompt: Option<&str>, user: Uuid) -> anyhow::Result<AgentTerminal> {
        let prompt = prompt.map(str::trim).filter(|p| !p.is_empty());
        let bin = self.binary(agent)?;
        let w = self.db.workspace(ws)?.context("workspace not found")?;
        if w.ws.archived {
            bail!("workspace is archived");
        }
        let alive = self.ptys.get(&Self::key(ws)).is_some_and(|s| s.activity().alive);
        let same = self.terms.lock().unwrap().get(&ws).is_some_and(|t| t.agent == agent && t.yolo == yolo);
        if alive && same && !fresh {
            if let (Some(p), Some(sess)) = (prompt, self.ptys.get(&Self::key(ws))) {
                // Running already: type the instruction into it.
                sess.write(p.as_bytes())?;
                tokio::time::sleep(Duration::from_millis(80)).await;
                sess.write(b"\r")?;
            }
            return Ok(self.terminal(ws).unwrap());
        }
        let root = PathBuf::from(&w.path);
        let bot = self.db.bot_for_workspace(ws)?;
        // A continued conversation already knows who the bot is.
        let first = if resume { prompt.map(str::to_string) } else { with_identity(bot.as_ref(), prompt) };
        let s = spec(agent).unwrap();
        let title = prompt.map(str::to_string).unwrap_or_else(|| format!("{} (terminal)", s.name));
        let mut st = RunState::new(Uuid::new_v4(), ws, w.ws.project_id, user, format!("cli:{agent}"), title);
        st.mode = "terminal".into();
        st.yolo = yolo;
        st.status = RunStatus::Idle;
        self.db.insert_run(&st)?;
        self.db.audit(Some(user), Some(w.ws.project_id), Some(st.id), "agent_terminal_started", &json!({"agent": agent, "yolo": yolo, "workspace_id": ws}));
        self.checkpoint_if_changed(st.id, &root).await.ok();
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| root.clone());
        let launch = Launch {
            program: bin.to_string_lossy().into_owned(),
            args: {
                let mut a = self.agent_override(agent).args;
                if resume {
                    a.extend(resume_args(agent).iter().map(|x| x.to_string()));
                }
                a.extend(terminal_args(agent, yolo));
                if let Some(p) = first.as_deref() {
                    a.extend(prompt_args(agent, p));
                }
                a
            },
            cwd: root,
            home,
            inherit_env: true,
            extra_env: self.env(agent),
        };
        // The previous agent terminal's run ends with it.
        if let Some(old) = self.terms.lock().unwrap().remove(&ws) {
            let _ = self.runs.set_status(old.run_id, RunStatus::Completed, None);
        }
        self.ptys.ensure(Self::key(ws), &launch, true)?;
        if let Some(p) = prompt {
            self.runs.emit(st.id, EventKind::UserMessage { text: p.to_string() })?;
        }
        self.terms.lock().unwrap().insert(ws, Term { run_id: st.id, agent: agent.into(), yolo, status: RunStatus::Idle, booting: prompt.is_none() });
        Ok(self.terminal(ws).unwrap())
    }

    pub fn terminal(&self, ws: Uuid) -> Option<AgentTerminal> {
        let t = self.terms.lock().unwrap();
        let t = t.get(&ws)?;
        let alive = self.ptys.get(&Self::key(ws)).is_some_and(|s| s.activity().alive);
        Some(AgentTerminal { workspace_id: ws, run_id: t.run_id, agent: t.agent.clone(), yolo: t.yolo, status: t.status, alive })
    }

    pub fn terminals(&self) -> Vec<AgentTerminal> {
        let ids: Vec<Uuid> = self.terms.lock().unwrap().keys().copied().collect();
        ids.into_iter().filter_map(|w| self.terminal(w)).collect()
    }

    /// True while a terminal agent is producing changes (restoring then would race it).
    pub fn is_working(&self, ws: Uuid) -> bool {
        self.terms.lock().unwrap().get(&ws).is_some_and(|t| t.status == RunStatus::Executing)
    }

    /// Stops the workspace's agent terminal.
    pub fn close(&self, ws: Uuid) {
        self.ptys.close_one(&Self::key(ws));
        if let Some(t) = self.terms.lock().unwrap().remove(&ws) {
            let _ = self.runs.set_status(t.run_id, RunStatus::Completed, None);
        }
    }

    async fn tick(&self) {
        let now = Instant::now();
        let terms: Vec<(Uuid, Uuid, RunStatus)> = self.terms.lock().unwrap().iter().map(|(w, t)| (*w, t.run_id, t.status)).collect();
        for (ws, run, prev) in terms {
            let Some(sess) = self.ptys.get(&Self::key(ws)) else { continue };
            let act = sess.activity();
            let mut next = classify(&act, now, prev);
            if let Some(t) = self.terms.lock().unwrap().get_mut(&ws).filter(|t| t.booting) {
                match next {
                    RunStatus::Executing => next = prev,
                    _ if act.bytes > 0 && now.duration_since(act.last_output) > Duration::from_secs(2) => t.booting = false,
                    _ => {}
                }
            }
            if next == prev {
                continue;
            }
            if let Some(t) = self.terms.lock().unwrap().get_mut(&ws) {
                t.status = next;
            }
            if prev == RunStatus::Executing || next.is_terminal() {
                if let Ok(Some(w)) = self.db.workspace(ws) {
                    if let Err(e) = self.checkpoint_if_changed(run, Path::new(&w.path)).await {
                        tracing::warn!("terminal checkpoint failed: {e:#}");
                    }
                }
            }
            let _ = self.runs.set_status(run, next, None);
        }
    }

    pub fn worktrees(&self) -> &WorktreeManager {
        &self.worktrees
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_stream() {
        let mut p = StreamParser::new("claude");
        let v = p.line(r#"{"type":"system","subtype":"init","session_id":"s1"}"#);
        assert_eq!(v, vec![Parsed::Session("s1".into())]);
        let v = p.line(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Bakıyorum"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.txt"}}]}}"#);
        assert_eq!(v.len(), 2);
        let v = p.line(r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":[{"type":"text","text":"hi"}]}]}}"#);
        assert!(matches!(&v[0], Parsed::Event(EventKind::ToolResult { output, .. }) if output == "hi"));
        let v = p.line(r#"{"type":"result","subtype":"success","is_error":true,"result":"Not logged in","session_id":"s1","usage":{"input_tokens":3,"output_tokens":4}}"#);
        assert!(v.contains(&Parsed::Failed("Not logged in".into())));
    }

    #[test]
    fn parses_opencode_and_cursor() {
        let mut p = StreamParser::new("opencode");
        let v = p.line(r#"{"type":"tool_use","sessionID":"ses_1","part":{"id":"x","tool":"read","state":{"status":"completed","input":{"path":"a.txt"},"output":"1: hi"}}}"#);
        assert_eq!(v.len(), 3);
        let v = p.line(r#"{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"Selam."}}"#);
        assert!(v.contains(&Parsed::Event(EventKind::AssistantText { text: "Selam.".into() })));
        let mut c = StreamParser::new("cursor");
        let v = c.line(r#"{"type":"tool_call","subtype":"started","call_id":"c1","tool_call":{"readToolCall":{"args":{"path":"a.txt"}}}}"#);
        assert!(matches!(&v[0], Parsed::Event(EventKind::ToolCall { name, .. }) if name == "read"));
        let v = c.line(r#"{"type":"tool_call","subtype":"completed","call_id":"c1","tool_call":{"readToolCall":{"args":{},"result":{"success":{"content":"hi"}}}}}"#);
        assert!(matches!(&v[0], Parsed::Event(EventKind::ToolResult { output, is_error: false, .. }) if output == "hi"));
    }

    #[test]
    fn classifies_terminal_activity() {
        let now = Instant::now();
        let act = |quiet_ms: u64, tail: &str| crate::pty::Activity {
            last_output: now - Duration::from_millis(quiet_ms),
            bytes: 10,
            tail: tail.into(),
            alive: true,
            exit_code: None,
            last_input: now - Duration::from_secs(60),
        };
        assert_eq!(classify(&act(100, "…"), now, RunStatus::Idle), RunStatus::Executing);
        assert_eq!(classify(&act(10_000, "> "), now, RunStatus::Executing), RunStatus::Idle);
        assert_eq!(classify(&act(2_000, "Do you want to proceed?\n❯ 1. Yes"), now, RunStatus::Executing), RunStatus::AwaitingApproval);
        assert_eq!(classify(&act(2_000, "Reading… (esc to interrupt)"), now, RunStatus::Idle), RunStatus::Executing);
    }
}

fn shellexpand_home(p: &str) -> String {
    match (p.strip_prefix("~/"), std::env::var("HOME")) {
        (Some(rest), Ok(h)) => format!("{h}/{rest}"),
        _ => p.to_string(),
    }
}
