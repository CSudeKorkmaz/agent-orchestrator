use ade_server::{auth, config, db, gateway};

use ade_protocol::{ApprovalMode, Project};
use clap::{Parser, Subcommand};
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Parser)]
#[command(name = "ade-server", about = "ADE control plane")]
struct Cli {
    #[arg(long, short, env = "ADE_CONFIG", default_value = "ade-server.toml", global = true)]
    config: PathBuf,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the HTTP/WebSocket server.
    Serve,
    /// Create a user and print a new API key (shown once).
    UserAdd {
        #[arg(long)]
        name: String,
        #[arg(long)]
        admin: bool,
    },
    /// Issue an additional API key for an existing user.
    KeyAdd {
        #[arg(long)]
        name: String,
    },
    /// Revoke all API keys of a user.
    KeyRevoke {
        #[arg(long)]
        name: String,
    },
    /// Register a project (git URL or local path).
    ProjectAdd {
        #[arg(long)]
        name: String,
        #[arg(long)]
        repo: String,
        #[arg(long, default_value = "main")]
        branch: String,
        #[arg(long)]
        test_command: Option<String>,
        /// Allow models marked `external` (commercial APIs) for this project.
        #[arg(long)]
        allow_external_llm: bool,
        #[arg(long, value_parser = ["always", "risky", "never"], default_value = "risky")]
        approval_mode: String,
    },
    /// List the models enabled by the current config/env.
    Models,
    /// Run in local mode (as the desktop app does): one user, CLI agents, local repositories.
    /// The session token is written to <data-dir>/local-token (mode 0600), not printed.
    Local {
        #[arg(long, default_value = ".ade-local")]
        data_dir: PathBuf,
    },
}

fn issue_key(db: &db::Db, user: Uuid) -> anyhow::Result<String> {
    let key = auth::random_secret("ade_k_");
    db.add_api_key(user, &auth::hash(&key), &key[..10])?;
    Ok(key)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info,tower_http=info".into()))
        .init();
    let cli = Cli::parse();
    if let Cmd::Local { data_dir } = &cli.cmd {
        let s = ade_server::start_local(data_dir.clone()).await?;
        let f = data_dir.join("local-token");
        std::fs::write(&f, &s.token)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600))?;
        }
        println!("ADE (local) on {} — token in {}", s.url, f.display());
        let _ = tokio::signal::ctrl_c().await;
        return Ok(());
    }
    let cfg = config::ServerConfig::load(&cli.config)?;
    let db = db::Db::open(&cfg.data_dir.join("ade.db"))?;

    match cli.cmd {
        Cmd::UserAdd { name, admin } => {
            let u = db.create_user(&name, admin)?;
            let key = issue_key(&db, u.id)?;
            db.audit(None, None, None, "user_created", &serde_json::json!({"user": name, "admin": admin}));
            println!("user: {} ({})\napi key (shown once): {key}", u.name, u.id);
        }
        Cmd::KeyAdd { name } => {
            let u = db.user_by_name(&name)?.ok_or_else(|| anyhow::anyhow!("no such user"))?;
            println!("{}", issue_key(&db, u.id)?);
        }
        Cmd::KeyRevoke { name } => {
            let u = db.user_by_name(&name)?.ok_or_else(|| anyhow::anyhow!("no such user"))?;
            println!("revoked {} key(s)", db.revoke_keys(u.id)?);
        }
        Cmd::ProjectAdd { name, repo, branch, test_command, allow_external_llm, approval_mode } => {
            let p = Project {
                id: Uuid::new_v4(),
                name,
                repo_url: repo,
                default_branch: branch,
                test_command,
                allow_external_llm,
                approval_mode: serde_json::from_value::<ApprovalMode>(serde_json::Value::String(approval_mode))?,
                allow_direct_merge: false,
                issue_tracker: String::new(),
            };
            db.create_project(&p)?;
            println!("project: {} ({})", p.name, p.id);
        }
        Cmd::Models => {
            for m in gateway::Gateway::new(db, &cfg.models).list() {
                println!("{:<20} {:<14} external={} {}", m.id, m.provider, m.external, m.display_name);
            }
        }
        Cmd::Local { .. } => unreachable!(),
        Cmd::Serve => {
            let bind = cfg.bind.clone();
            let app = ade_server::build_app(cfg, db)?;
            let listener = tokio::net::TcpListener::bind(&bind).await?;
            tracing::info!("ADE server listening on http://{bind}");
            axum::serve(listener, app).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await?;
        }
    }
    Ok(())
}
