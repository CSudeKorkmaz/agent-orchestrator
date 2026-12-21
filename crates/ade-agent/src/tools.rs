//! Built-in tools plus MCP-provided tools.

use crate::mcp::McpClient;
use crate::runtime::{truncate, LocalRuntime};
use ade_llm::ToolSpec;
use anyhow::{anyhow, bail, Context};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio_util::sync::CancellationToken;

pub struct ToolOutput {
    pub content: String,
    pub is_error: bool,
    /// The call may have changed files (→ checkpoint after the batch).
    pub mutated: bool,
}

impl ToolOutput {
    fn ok(content: impl Into<String>, mutated: bool) -> Self {
        Self { content: content.into(), is_error: false, mutated }
    }
}

pub struct ToolBox {
    pub runtime: LocalRuntime,
    pub mcp: Vec<Arc<McpClient>>,
    pub test_command: Option<String>,
}

fn schema(props: Value, required: &[&str]) -> Value {
    json!({"type": "object", "additionalProperties": false, "properties": props, "required": required})
}

impl ToolBox {
    pub fn specs(&self) -> Vec<ToolSpec> {
        let mut v = vec![
            ToolSpec {
                name: "list_dir".into(),
                description: "List entries of a directory relative to the workspace root. Directories end with '/'.".into(),
                input_schema: schema(json!({"path": {"type": "string", "description": "Relative path, default '.'"}}), &[]),
            },
            ToolSpec {
                name: "read_file".into(),
                description: "Read a UTF-8 text file. Output lines are prefixed with line numbers.".into(),
                input_schema: schema(
                    json!({
                        "path": {"type": "string"},
                        "offset": {"type": "integer", "minimum": 1, "description": "First line (1-based)"},
                        "limit": {"type": "integer", "minimum": 1, "description": "Max lines, default 2000"}
                    }),
                    &["path"],
                ),
            },
            ToolSpec {
                name: "search_code".into(),
                description: "Search file contents with an extended regular expression (git grep -E). Returns path:line:text.".into(),
                input_schema: schema(
                    json!({"pattern": {"type": "string"}, "path": {"type": "string", "description": "Limit to this subdirectory"}}),
                    &["pattern"],
                ),
            },
            ToolSpec {
                name: "write_file".into(),
                description: "Create or overwrite a file with the given content. Parent directories are created.".into(),
                input_schema: schema(json!({"path": {"type": "string"}, "content": {"type": "string"}}), &["path", "content"]),
            },
            ToolSpec {
                name: "edit_file".into(),
                description: "Replace exactly one occurrence of old_text with new_text in a file. Fails if old_text is missing or ambiguous.".into(),
                input_schema: schema(
                    json!({"path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}}),
                    &["path", "old_text", "new_text"],
                ),
            },
            ToolSpec {
                name: "run_command".into(),
                description: "Run a bash command in the workspace root and return combined stdout/stderr. Non-read-only commands require user approval.".into(),
                input_schema: schema(
                    json!({"command": {"type": "string"}, "timeout_secs": {"type": "integer", "minimum": 1, "maximum": 1800}}),
                    &["command"],
                ),
            },
        ];
        if self.test_command.is_some() {
            v.push(ToolSpec {
                name: "run_tests".into(),
                description: "Run the project's configured test suite.".into(),
                input_schema: schema(json!({}), &[]),
            });
        }
        for c in &self.mcp {
            v.extend(c.tools.iter().cloned());
        }
        v
    }

    pub async fn execute(&self, name: &str, input: &Value, cancel: &CancellationToken) -> ToolOutput {
        match self.dispatch(name, input, cancel).await {
            Ok(o) => o,
            Err(e) => ToolOutput { content: format!("Error: {e:#}"), is_error: true, mutated: false },
        }
    }

    async fn dispatch(&self, name: &str, input: &Value, cancel: &CancellationToken) -> anyhow::Result<ToolOutput> {
        let s = |k: &str| input.get(k).and_then(Value::as_str);
        let req = |k: &str| s(k).ok_or_else(|| anyhow!("missing string argument '{k}'"));
        let rt = &self.runtime;
        match name {
            "list_dir" => {
                let dir = rt.resolve(s("path").unwrap_or("."))?;
                let mut entries: Vec<String> = std::fs::read_dir(&dir)
                    .with_context(|| format!("cannot read {}", dir.display()))?
                    .filter_map(Result::ok)
                    .filter(|e| e.file_name() != ".git")
                    .map(|e| {
                        let n = e.file_name().to_string_lossy().into_owned();
                        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { format!("{n}/") } else { n }
                    })
                    .collect();
                entries.sort();
                let total = entries.len();
                entries.truncate(500);
                let mut out = entries.join("\n");
                if total > 500 {
                    out.push_str(&format!("\n… {} more", total - 500));
                }
                Ok(ToolOutput::ok(if out.is_empty() { "(empty)".into() } else { out }, false))
            }
            "read_file" => {
                let p = rt.resolve(req("path")?)?;
                let meta = std::fs::metadata(&p).with_context(|| format!("{} not found", req("path").unwrap()))?;
                if meta.len() > 4 * 1024 * 1024 {
                    bail!("file is larger than 4 MiB; use search_code or run_command with head/tail");
                }
                let text = String::from_utf8(std::fs::read(&p)?).map_err(|_| anyhow!("file is not UTF-8 text"))?;
                let offset = input.get("offset").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
                let limit = input.get("limit").and_then(Value::as_u64).unwrap_or(2000) as usize;
                let out: Vec<String> = text
                    .lines()
                    .enumerate()
                    .skip(offset - 1)
                    .take(limit)
                    .map(|(i, l)| format!("{:>6}\t{l}", i + 1))
                    .collect();
                Ok(ToolOutput::ok(truncate(out.join("\n")), false))
            }
            "search_code" => {
                let pattern = req("pattern")?;
                let mut args = vec!["grep", "-n", "-I", "-E", "--untracked", "-e", pattern];
                let sub;
                if let Some(p) = s("path") {
                    rt.resolve(p)?;
                    sub = p.to_string();
                    args.extend(["--", sub.as_str()]);
                }
                let out = tokio::process::Command::new("git").args(&args).current_dir(rt.root()).output().await?;
                match out.status.code() {
                    Some(0) => {
                        let text = String::from_utf8_lossy(&out.stdout);
                        let lines: Vec<&str> = text.lines().take(300).collect();
                        let more = text.lines().count().saturating_sub(300);
                        let mut r = lines.join("\n");
                        if more > 0 {
                            r.push_str(&format!("\n… {more} more matches"));
                        }
                        Ok(ToolOutput::ok(truncate(r), false))
                    }
                    Some(1) => Ok(ToolOutput::ok("No matches.", false)),
                    _ => bail!("{}", String::from_utf8_lossy(&out.stderr).trim()),
                }
            }
            "write_file" => {
                let p = rt.resolve(req("path")?)?;
                let content = req("content")?;
                if let Some(parent) = p.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::write(&p, content)?;
                Ok(ToolOutput::ok(format!("Wrote {} bytes to {}", content.len(), req("path")?), true))
            }
            "edit_file" => {
                let p = rt.resolve(req("path")?)?;
                let (old, new) = (req("old_text")?, req("new_text")?);
                let text = std::fs::read_to_string(&p).with_context(|| format!("{} not found", req("path").unwrap()))?;
                match text.matches(old).count() {
                    0 => bail!("old_text not found in file"),
                    1 => {
                        std::fs::write(&p, text.replacen(old, new, 1))?;
                        Ok(ToolOutput::ok(format!("Edited {}", req("path")?), true))
                    }
                    n => bail!("old_text occurs {n} times; include more context to make it unique"),
                }
            }
            "run_command" => {
                let cmd = req("command")?;
                let t = input.get("timeout_secs").and_then(Value::as_u64).unwrap_or(300).clamp(1, 1800);
                let r = rt.exec(cmd, Duration::from_secs(t), cancel).await?;
                Ok(ToolOutput {
                    content: format!("exit_code: {}\n{}", r.exit_code.map(|c| c.to_string()).unwrap_or("none".into()), r.output),
                    is_error: r.timed_out || r.exit_code != Some(0),
                    mutated: true,
                })
            }
            "run_tests" => {
                let cmd = self.test_command.as_deref().ok_or_else(|| anyhow!("no test command configured"))?;
                let r = rt.exec(cmd, Duration::from_secs(1800), cancel).await?;
                Ok(ToolOutput {
                    content: format!("$ {cmd}\nexit_code: {}\n{}", r.exit_code.map(|c| c.to_string()).unwrap_or("none".into()), r.output),
                    is_error: r.exit_code != Some(0),
                    mutated: true,
                })
            }
            n if n.starts_with("mcp__") => {
                let rest = &n["mcp__".len()..];
                let (server, tool) = rest.split_once("__").ok_or_else(|| anyhow!("bad MCP tool name"))?;
                let c = self.mcp.iter().find(|c| c.name == server).ok_or_else(|| anyhow!("MCP server {server} not connected"))?;
                let (text, is_error) = c.call(tool, input.clone()).await?;
                Ok(ToolOutput { content: truncate(text), is_error, mutated: true })
            }
            other => bail!("unknown tool '{other}'"),
        }
    }
}
