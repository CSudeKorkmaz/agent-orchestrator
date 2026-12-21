//! Minimal Model Context Protocol client (stdio transport, newline-delimited JSON-RPC).
//! Supports `initialize`, `tools/list` and `tools/call`.

use ade_llm::ToolSpec;
use anyhow::{anyhow, bail, Context};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{oneshot, Mutex};

const PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerConfig {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

type Pending = Arc<Mutex<HashMap<i64, oneshot::Sender<Value>>>>;

pub struct McpClient {
    pub name: String,
    pub tools: Vec<ToolSpec>,
    stdin: Mutex<ChildStdin>,
    pending: Pending,
    next_id: AtomicI64,
    _child: Child,
}

impl McpClient {
    pub async fn connect(cfg: &McpServerConfig, cwd: &Path) -> anyhow::Result<Self> {
        let mut child = tokio::process::Command::new(&cfg.command)
            .args(&cfg.args)
            .envs(&cfg.env)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .with_context(|| format!("spawn MCP server {}", cfg.name))?;
        let stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take().unwrap();
        let pending: Pending = Arc::default();
        let p2 = pending.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(id) = v.get("id").and_then(Value::as_i64) {
                    if v.get("result").is_some() || v.get("error").is_some() {
                        if let Some(tx) = p2.lock().await.remove(&id) {
                            let _ = tx.send(v);
                        }
                    }
                }
            }
        });
        let mut c = Self {
            name: cfg.name.clone(),
            tools: vec![],
            stdin: Mutex::new(stdin),
            pending,
            next_id: AtomicI64::new(1),
            _child: child,
        };
        c.request(
            "initialize",
            json!({"protocolVersion": PROTOCOL_VERSION, "capabilities": {},
                   "clientInfo": {"name": "ade", "version": env!("CARGO_PKG_VERSION")}}),
        )
        .await?;
        c.notify("notifications/initialized", json!({})).await?;
        let list = c.request("tools/list", json!({})).await?;
        c.tools = list["tools"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|t| ToolSpec {
                name: format!("mcp__{}__{}", cfg.name, t["name"].as_str().unwrap_or_default()),
                description: t["description"].as_str().unwrap_or_default().to_string(),
                input_schema: t.get("inputSchema").cloned().unwrap_or(json!({"type": "object"})),
            })
            .collect();
        Ok(c)
    }

    async fn send(&self, msg: Value) -> anyhow::Result<()> {
        let mut s = self.stdin.lock().await;
        s.write_all(format!("{msg}\n").as_bytes()).await?;
        s.flush().await?;
        Ok(())
    }

    async fn notify(&self, method: &str, params: Value) -> anyhow::Result<()> {
        self.send(json!({"jsonrpc": "2.0", "method": method, "params": params})).await
    }

    async fn request(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await?;
        let v = tokio::time::timeout(Duration::from_secs(120), rx)
            .await
            .map_err(|_| anyhow!("MCP {method} timed out"))?
            .map_err(|_| anyhow!("MCP server {} exited", self.name))?;
        if let Some(e) = v.get("error") {
            bail!("MCP error: {}", e["message"].as_str().unwrap_or("unknown"));
        }
        Ok(v["result"].clone())
    }

    /// `tool` is the server-local name (without the `mcp__<server>__` prefix).
    pub async fn call(&self, tool: &str, args: Value) -> anyhow::Result<(String, bool)> {
        let r = self.request("tools/call", json!({"name": tool, "arguments": args})).await?;
        let text = r["content"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|c| match c["type"].as_str() {
                Some("text") => c["text"].as_str().unwrap_or_default().to_string(),
                _ => c.to_string(),
            })
            .collect::<Vec<_>>()
            .join("\n");
        Ok((text, r["isError"].as_bool().unwrap_or(false)))
    }
}
