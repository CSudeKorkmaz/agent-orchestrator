//! ADE control plane as a library: the `ade-server` binary serves it on a
//! network address; the desktop app embeds it on 127.0.0.1 (local mode).

pub mod agents;
pub mod api;
pub mod auth;
pub mod config;
pub mod db;
pub mod gateway;
pub mod issues;
pub mod localfs;
pub mod preview;
pub mod pty;
pub mod repo;
pub mod runs;
pub mod worktree;

use std::path::PathBuf;
use std::sync::Arc;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

/// Wires the managers together and returns the HTTP app.
pub fn build_app(cfg: config::ServerConfig, db: db::Db) -> anyhow::Result<axum::Router> {
    let gateway = Arc::new(gateway::Gateway::new(db.clone(), &cfg.models));
    let worktrees = Arc::new(worktree::WorktreeManager::new(&cfg.data_dir, cfg.local, cfg.worktree_root.clone()));
    let runs = runs::RunManager::new(
        db.clone(),
        gateway.clone(),
        worktrees.clone(),
        cfg.mcp_servers.clone(),
        cfg.max_steps,
        cfg.max_tokens,
    );
    runs.recover();
    let ptys = Arc::new(pty::PtyManager::new(cfg.local, cfg.data_dir.join("terminals")));
    let agents = agents::Agents::new(db.clone(), runs.clone(), ptys.clone(), worktrees.clone(), cfg.local);
    let state = api::AppState {
        db,
        gateway,
        runs,
        worktrees,
        tickets: Arc::default(),
        ptys,
        agents,
        previews: Arc::default(),
        own_port: cfg.bind.rsplit(':').next().and_then(|p| p.parse().ok()).unwrap_or(8787),
        session_ttl_hours: cfg.session_ttl_hours,
        local: cfg.local,
        ade_home: if cfg.local { cfg.worktree_root.clone() } else { None },
    };
    // Desktop clients call the API from Rust (no CORS needed); permissive CORS
    // is only for the browser dev build.
    Ok(api::router(state).layer(CorsLayer::permissive()).layer(TraceLayer::new_for_http()))
}

/// A running embedded server.
pub struct LocalServer {
    pub url: String,
    pub token: String,
    pub user: ade_protocol::User,
}

/// Local mode: one implicit user, no API keys, bound to a random loopback port.
/// Data lives in `data_dir`; the Home project and worktrees under `~/ade` (or `$ADE_HOME`).
pub async fn start_local(data_dir: PathBuf) -> anyhow::Result<LocalServer> {
    std::fs::create_dir_all(&data_dir)?;
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| data_dir.clone());
    // ~/ade holds the Home project and the worktrees; ADE_HOME moves it.
    let ade_home = std::env::var_os("ADE_HOME").map(PathBuf::from).unwrap_or_else(|| home.join("ade"));
    let cfg = config::ServerConfig::local(data_dir.clone(), ade_home.clone());
    let db = db::Db::open(&cfg.data_dir.join("ade.db"))?;
    let user = match db.user_by_name("local")? {
        Some(u) => u,
        None => db.create_user("local", true)?,
    };
    if let Err(e) = ensure_home(&db, &ade_home.join("projects").join("Home"), user.id).await {
        tracing::warn!("could not prepare the Home project: {e:#}");
    }
    let token = auth::random_secret("ade_s_");
    db.create_session(&auth::hash(&token), user.id, chrono::Utc::now() + chrono::Duration::days(3650))?;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let mut cfg = cfg;
    cfg.bind = format!("127.0.0.1:{port}");
    let app = build_app(cfg, db)?;
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            tracing::error!("local server stopped: {e:#}");
        }
    });
    Ok(LocalServer { url: format!("http://127.0.0.1:{port}"), token, user })
}

/// First run: a "Home" project (a plain git folder for quick work) with a
/// "My workspace" that works directly in that folder.
async fn ensure_home(db: &db::Db, dir: &std::path::Path, user: uuid::Uuid) -> anyhow::Result<()> {
    use ade_agent::checkpoint::git;
    let canon = |p: &std::path::Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    if db.projects()?.iter().any(|p| canon(std::path::Path::new(&p.repo_url)) == canon(dir)) {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    if !dir.join(".git").exists() {
        git(dir, &["init", "-q", "-b", "main"], None).await?;
        if !dir.join("README.md").exists() {
            std::fs::write(dir.join("README.md"), "# Home\n\nADE working folder for quick experiments and work not tied to a repository.\n")?;
        }
        git(dir, &["add", "-A"], None).await?;
        git(dir, &["commit", "-q", "-m", "Home"], None).await?;
    }
    register_folder(db, dir, "Home", user, Some("My workspace"))?;
    Ok(())
}

/// Registers a git folder on this computer as a project; with `in_place`, also
/// a workspace that works directly in that folder.
pub fn register_folder(
    db: &db::Db,
    dir: &std::path::Path,
    name: &str,
    user: uuid::Uuid,
    in_place: Option<&str>,
) -> anyhow::Result<(ade_protocol::Project, Option<ade_protocol::Workspace>)> {
    let dir = &dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    let path = dir.to_string_lossy().into_owned();
    let branch = std::fs::read_to_string(dir.join(".git").join("HEAD"))
        .ok()
        .and_then(|h| h.trim().strip_prefix("ref: refs/heads/").map(str::to_string))
        .unwrap_or_else(|| "main".into());
    let p = ade_protocol::Project {
        id: uuid::Uuid::new_v4(),
        name: name.into(),
        repo_url: path.clone(),
        default_branch: branch.clone(),
        test_command: None,
        allow_external_llm: true,
        approval_mode: ade_protocol::ApprovalMode::Risky,
        allow_direct_merge: true,
        issue_tracker: "none".into(),
    };
    db.create_project(&p)?;
    let ws = match in_place {
        Some(n) => {
            let ws = ade_protocol::Workspace {
                id: uuid::Uuid::new_v4(),
                project_id: p.id,
                name: n.into(),
                branch: branch.clone(),
                base_branch: branch,
                created_by: user,
                created_at: chrono::Utc::now(),
                archived: false,
                path: path.clone(),
            };
            db.create_workspace(&ws, &path)?;
            Some(ws)
        }
        None => None,
    };
    Ok((p, ws))
}
