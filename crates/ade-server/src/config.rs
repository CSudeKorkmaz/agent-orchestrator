use ade_agent::mcp::McpServerConfig;
use serde::Deserialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
pub struct ServerConfig {
    #[serde(default = "d_bind")]
    pub bind: String,
    #[serde(default = "d_data")]
    pub data_dir: PathBuf,
    #[serde(default = "d_ttl")]
    pub session_ttl_hours: i64,
    #[serde(default = "d_steps")]
    pub max_steps: u32,
    #[serde(default = "d_tokens")]
    pub max_tokens: u32,
    #[serde(default = "d_models")]
    pub models: Vec<ModelConfig>,
    #[serde(default)]
    pub mcp_servers: Vec<McpServerConfig>,
    /// Local mode (embedded in the desktop app): one user, the user's own
    /// environment and CLI agents, worktrees straight from local repositories.
    #[serde(default)]
    pub local: bool,
    /// Where worktrees of local repositories go (local mode): `<root>/worktrees/<project>/<name>`.
    #[serde(default)]
    pub worktree_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Anthropic,
    OpenaiCompat,
    Mock,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ModelConfig {
    /// ADE-level id shown to users, e.g. "claude-opus" or "inhouse-qwen".
    pub id: String,
    pub display_name: Option<String>,
    pub provider: ProviderKind,
    /// Provider's own model name, e.g. "claude-opus-5-5".
    #[serde(default)]
    pub model: String,
    pub base_url: Option<String>,
    /// Name of the environment variable holding the key (keys never live in the config file).
    pub api_key_env: Option<String>,
    /// Leaves the company network → blocked for projects with allow_external_llm = false.
    #[serde(default)]
    pub external: bool,
    pub effort: Option<String>,
    #[serde(default = "d_true")]
    pub fallbacks: bool,
}

fn d_bind() -> String {
    "127.0.0.1:8787".into()
}
fn d_data() -> PathBuf {
    PathBuf::from(".ade-data")
}
fn d_ttl() -> i64 {
    12
}
fn d_steps() -> u32 {
    60
}
fn d_tokens() -> u32 {
    16000
}
fn d_true() -> bool {
    true
}
fn d_models() -> Vec<ModelConfig> {
    vec![
        ModelConfig {
            id: "mock".into(),
            display_name: Some("Mock (test, anahtarsız)".into()),
            provider: ProviderKind::Mock,
            model: "mock".into(),
            base_url: None,
            api_key_env: None,
            external: false,
            effort: None,
            fallbacks: false,
        },
        ModelConfig {
            id: "claude-opus".into(),
            display_name: Some("Claude Opus 5.5".into()),
            provider: ProviderKind::Anthropic,
            model: "claude-opus-5-5".into(),
            base_url: None,
            api_key_env: Some("ADE_ANTHROPIC_API_KEY".into()),
            external: true,
            effort: Some("high".into()),
            fallbacks: true,
        },
    ]
}

impl ServerConfig {
    pub fn local(data_dir: PathBuf, ade_home: PathBuf) -> Self {
        Self {
            bind: "127.0.0.1:0".into(),
            data_dir,
            session_ttl_hours: 24 * 3650,
            max_steps: d_steps(),
            max_tokens: d_tokens(),
            // CLI agents (Claude Code, Codex, …) bring their own models; the
            // built-in engine only gets models configured through the env.
            models: d_models().into_iter().filter(|m| m.api_key_env.is_some()).collect(),
            mcp_servers: vec![],
            local: true,
            worktree_root: Some(ade_home),
        }
    }

    pub fn load(path: &Path) -> anyhow::Result<Self> {
        let text = if path.exists() { std::fs::read_to_string(path)? } else { String::new() };
        let mut c: ServerConfig = toml::from_str(&text)?;
        std::fs::create_dir_all(&c.data_dir)?;
        c.data_dir = c.data_dir.canonicalize()?;
        Ok(c)
    }
}
