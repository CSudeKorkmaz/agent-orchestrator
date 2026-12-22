use crate::auth::{self, AuthUser, Tickets};
use crate::db::Db;
use crate::gateway::Gateway;
use crate::runs::RunManager;
use crate::worktree::WorktreeManager;
use ade_agent::RunState;
use ade_protocol::*;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, Utc};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct AppState {
    pub db: Db,
    pub gateway: Arc<Gateway>,
    pub runs: Arc<RunManager>,
    pub worktrees: Arc<WorktreeManager>,
    pub tickets: Arc<Tickets>,
    pub ptys: Arc<crate::pty::PtyManager>,
    pub previews: Arc<crate::preview::Previews>,
    /// The port ADE itself listens on (never proxied as a preview).
    pub own_port: u16,
    pub session_ttl_hours: i64,
    pub agents: Arc<crate::agents::Agents>,
    /// Embedded in the desktop app (see `config::ServerConfig::local`).
    pub local: bool,
    /// Local mode: `~/ade` (projects, bots, worktrees).
    pub ade_home: Option<std::path::PathBuf>,
}

// ───────────────────────────── errors ─────────────────────────────

pub struct AppError(StatusCode, String);

impl AppError {
    pub fn unauthorized(m: &str) -> Self {
        Self(StatusCode::UNAUTHORIZED, m.into())
    }
    pub(crate) fn not_found(m: &str) -> Self {
        Self(StatusCode::NOT_FOUND, m.into())
    }
    pub(crate) fn bad(m: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, m.into())
    }
    pub(crate) fn conflict(m: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, m.into())
    }
    pub(crate) fn forbidden(m: &str) -> Self {
        Self(StatusCode::FORBIDDEN, m.into())
    }
}

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(e: E) -> Self {
        let e = e.into();
        tracing::error!("internal error: {e:#}");
        Self(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}"))
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.0, Json(ApiError { error: self.1 })).into_response()
    }
}

type R<T> = Result<Json<T>, AppError>;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/auth/token", post(login))
        .route("/v1/auth/logout", post(logout))
        .route("/v1/me", get(me))
        .route("/v1/ws-tickets", post(ws_ticket))
        .route("/v1/models", get(models))
        .route("/v1/projects", get(list_projects).post(create_project))
        .route("/v1/projects/{id}", axum::routing::patch(update_project))
        .route("/v1/runs", get(all_runs))
        .route("/v1/stats", get(stats))
        .route("/v1/admin/users", get(admin_users).post(admin_create_user))
        .route("/v1/admin/users/{id}/keys", post(admin_issue_key))
        .route("/v1/admin/users/{id}/revoke", post(admin_revoke))
        .route("/v1/workspaces/{id}/commit", post(workspace_commit))
        .route("/v1/workspaces/{id}/push", post(workspace_push))
        .route("/v1/workspaces/{id}/ai-text", post(workspace_ai_text))
        .route("/v1/workspaces/{id}/files", get(workspace_files))
        .route("/v1/admin/usage", get(admin_usage))
        .route("/v1/projects/{id}/issues", get(project_issues))
        .route("/v1/workspaces/{id}/merge", post(workspace_merge))
        .route("/v1/workspaces/{id}/archive", post(workspace_archive))
        .route("/v1/workspaces/{id}/unarchive", post(workspace_unarchive))
        .route("/v1/workspaces/{id}/preview", post(workspace_preview))
        .route("/v1/workspaces/{id}/ports", get(workspace_ports))
        .route("/v1/workspaces/{id}/design-picks", get(design_picks))
        .route("/__ade/open", get(crate::preview::open))
        .route("/__ade/design.js", get(crate::preview::design_js))
        .route("/__ade/pick", post(crate::preview::pick))
        .fallback(crate::preview::proxy)
        .route("/v1/projects/{id}/workspaces", get(list_workspaces).post(create_workspace))
        .route("/v1/workspaces/{id}", axum::routing::delete(delete_workspace).patch(rename_workspace))
        .route("/v1/workspaces/{id}/loss", get(delete_loss))
        .merge(crate::repo::routes())
        .route("/v1/workspaces/{id}/diff", get(workspace_diff))
        .route("/v1/workspaces/{id}/runs", get(list_runs).post(create_run))
        .route("/v1/workspaces/{id}/pty", get(pty_ws).delete(close_pty))
        .route("/v1/info", get(info))
        .route("/v1/bots", get(list_bots).post(create_bot))
        .route("/v1/bots/{id}", axum::routing::delete(delete_bot).patch(update_bot))
        .route("/v1/reveal", post(reveal))
        .route("/v1/workspaces/{id}/tree", get(ws_tree))
        .route("/v1/workspaces/{id}/file", get(ws_file))
        .route("/v1/workspaces/{id}/scm", get(ws_scm))
        .route("/v1/workspaces/{id}/checks", get(ws_checks))
        .route("/v1/workspaces/{id}/checks/test", post(ws_run_tests))
        .route("/v1/fs/list", get(fs_list))
        .route("/v1/projects/clone", post(clone_project))
        .route("/v1/projects/create", post(create_local_project))
        .route("/v1/projects/{id}/remove", post(remove_project))
        .route("/v1/agents", get(list_agents))
        .route("/v1/agents/{id}/settings", get(get_agent_settings).put(put_agent_settings))
        .route("/v1/editors", get(list_editors))
        .route("/v1/open-in", post(open_in))
        .route("/v1/agent-terminals", get(agent_terminals))
        .route("/v1/workspaces/{id}/agent-terminal", get(get_agent_terminal).post(start_agent_terminal).delete(stop_agent_terminal))
        .route("/v1/runs/{id}", get(get_run))
        .route("/v1/runs/{id}/cancel", post(cancel_run))
        .route("/v1/runs/{id}/messages", post(follow_up))
        .route("/v1/runs/{id}/events", get(list_events))
        .route("/v1/runs/{id}/ws", get(events_ws))
        .route("/v1/runs/{id}/checkpoints", get(list_checkpoints))
        .route("/v1/checkpoints/{id}/restore", post(restore_checkpoint))
        .route("/v1/checkpoints/{id}/diff", get(checkpoint_diff))
        .route("/v1/approvals/{id}", post(decide))
        .route("/v1/audit", get(audit))
        .with_state(state)
}

// ───────────────────────────── auth ─────────────────────────────

async fn login(State(s): State<AppState>, Json(req): Json<TokenRequest>) -> R<TokenResponse> {
    let Some(user) = s.db.user_by_key_hash(&auth::hash(req.api_key.trim()))? else {
        s.db.audit(None, None, None, "login_failed", &json!({"key_prefix": req.api_key.chars().take(10).collect::<String>()}));
        return Err(AppError::unauthorized("invalid API key"));
    };
    let token = auth::random_secret("ade_s_");
    let exp = Utc::now() + Duration::hours(s.session_ttl_hours);
    s.db.create_session(&auth::hash(&token), user.id, exp)?;
    s.db.audit(Some(user.id), None, None, "login", &json!({}));
    Ok(Json(TokenResponse { session_token: token, expires_at: exp, user }))
}

async fn logout(State(s): State<AppState>, a: AuthUser) -> Result<StatusCode, AppError> {
    s.db.delete_session(&a.token_hash)?;
    s.db.audit(Some(a.user.id), None, None, "logout", &json!({}));
    Ok(StatusCode::NO_CONTENT)
}

async fn me(a: AuthUser) -> R<User> {
    Ok(Json(a.user))
}

async fn ws_ticket(State(s): State<AppState>, a: AuthUser) -> R<WsTicket> {
    let (ticket, expires_at) = s.tickets.issue(a.user.id);
    Ok(Json(WsTicket { ticket, expires_at }))
}

#[derive(Deserialize)]
struct TicketQ {
    ticket: String,
    /// Terminal kind: "shell" (default), "shell-2"…, or "agent".
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    after_seq: i64,
}

// ─────────────────────────── projects ───────────────────────────

async fn models(State(s): State<AppState>, _a: AuthUser) -> R<Vec<ModelInfo>> {
    Ok(Json(s.gateway.list()))
}

async fn list_projects(State(s): State<AppState>, _a: AuthUser) -> R<Vec<Project>> {
    Ok(Json(s.db.projects()?))
}

#[derive(Deserialize)]
struct NewProject {
    #[serde(default)]
    name: String,
    repo_url: String,
    default_branch: Option<String>,
    test_command: Option<String>,
    #[serde(default)]
    allow_external_llm: bool,
    #[serde(default)]
    approval_mode: ApprovalMode,
    #[serde(default)]
    allow_direct_merge: bool,
    #[serde(default)]
    issue_tracker: String,
}

async fn create_project(State(s): State<AppState>, a: AuthUser, Json(n): Json<NewProject>) -> R<Project> {
    if !a.user.is_admin {
        return Err(AppError::forbidden("admin only"));
    }
    let mut n = n;
    let mut default_branch = n.default_branch.filter(|b| !b.trim().is_empty());
    if s.local {
        // A folder on this computer: must be a git repository; name and branch come from it.
        let raw = n.repo_url.trim();
        let expanded = match raw.strip_prefix("~/") {
            Some(rest) => std::env::var("HOME").map(|h| format!("{h}/{rest}")).unwrap_or_else(|_| raw.to_string()),
            None => raw.to_string(),
        };
        let dir = std::path::PathBuf::from(&expanded);
        if dir.is_absolute() {
            let dir = dir.canonicalize().map_err(|_| AppError::bad(format!("folder not found: {expanded}")))?;
            if !dir.join(".git").exists() {
                return Err(AppError::bad("This folder is not a git repository (run `git init` in it first)."));
            }
            if !crate::worktree::has_commits(&dir).await {
                return Err(AppError::bad(
                    "This repository has no commits yet. Agents work in separate worktrees, so at least one commit is needed: \
                     run `git add -A && git commit -m \"Initial commit\"` in the folder and add it again.",
                ));
            }
            if default_branch.is_none() {
                let b = ade_agent::checkpoint::git(&dir, &["symbolic-ref", "--short", "HEAD"], None).await.unwrap_or_default();
                default_branch = Some(b.trim().to_string()).filter(|b| !b.is_empty());
            }
            if n.name.trim().is_empty() {
                n.name = dir.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_default();
            }
            n.repo_url = dir.to_string_lossy().into_owned();
            n.allow_direct_merge = true;
            if s.db.projects()?.iter().any(|p| p.repo_url == n.repo_url) {
                return Err(AppError::conflict("This folder is already added as a project."));
            }
        }
    }
    if n.name.trim().is_empty() {
        return Err(AppError::bad("project name is empty"));
    }
    let p = Project {
        id: Uuid::new_v4(),
        name: n.name,
        repo_url: n.repo_url,
        default_branch: default_branch.unwrap_or_else(|| "main".into()),
        test_command: n.test_command,
        allow_external_llm: n.allow_external_llm,
        approval_mode: n.approval_mode,
        allow_direct_merge: n.allow_direct_merge,
        issue_tracker: crate::issues::normalize_tracker(&n.issue_tracker).map_err(AppError::bad)?,
    };
    s.db.create_project(&p)?;
    s.db.audit(Some(a.user.id), Some(p.id), None, "project_created", &json!({"name": p.name, "repo_url": p.repo_url}));
    Ok(Json(p))
}

async fn update_project(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(mut u): Json<UpdateProject>) -> R<Project> {
    if !a.user.is_admin {
        return Err(AppError::forbidden("admin only"));
    }
    if let Some(t) = &u.issue_tracker {
        u.issue_tracker = Some(crate::issues::normalize_tracker(t).map_err(AppError::bad)?);
    }
    s.db.project(id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    if let Some(n) = u.name.as_ref().map(|n| n.trim()).filter(|n| !n.is_empty()) {
        if n.chars().count() > 80 {
            return Err(AppError::bad("name is too long"));
        }
        if s.db.projects()?.iter().any(|p| p.id != id && p.name.eq_ignore_ascii_case(n)) {
            return Err(AppError::conflict("another project already has this name"));
        }
    }
    s.db.update_project(id, &u)?;
    s.db.audit(Some(a.user.id), Some(id), None, "project_updated", &serde_json::to_value(&u)?);
    Ok(Json(s.db.project(id)?.unwrap()))
}

async fn all_runs(State(s): State<AppState>, _a: AuthUser) -> R<Vec<RunListItem>> {
    Ok(Json(s.db.run_list(500)?))
}

async fn stats(State(s): State<AppState>, _a: AuthUser) -> R<Stats> {
    Ok(Json(s.db.stats()?))
}

// ───────────────────────────── admin ────────────────────────────

fn admin(a: &AuthUser) -> Result<(), AppError> {
    if a.user.is_admin { Ok(()) } else { Err(AppError::forbidden("admin only")) }
}

async fn admin_users(State(s): State<AppState>, a: AuthUser) -> R<Vec<AdminUser>> {
    admin(&a)?;
    Ok(Json(s.db.users()?))
}

fn issue(s: &AppState, user: User) -> Result<IssuedKey, AppError> {
    let key = auth::random_secret("ade_k_");
    s.db.add_api_key(user.id, &auth::hash(&key), &key[..10])?;
    Ok(IssuedKey { user, api_key: key })
}

async fn admin_create_user(State(s): State<AppState>, a: AuthUser, Json(c): Json<CreateUser>) -> R<IssuedKey> {
    admin(&a)?;
    let name = c.name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err(AppError::bad("invalid user name"));
    }
    if s.db.user_by_name(name)?.is_some() {
        return Err(AppError::conflict("a user with this name already exists"));
    }
    let u = s.db.create_user(name, c.is_admin)?;
    s.db.audit(Some(a.user.id), None, None, "user_created", &json!({"user": name, "admin": c.is_admin}));
    Ok(Json(issue(&s, u)?))
}

async fn admin_issue_key(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<IssuedKey> {
    admin(&a)?;
    let u = s.db.user(id)?.ok_or_else(|| AppError::not_found("user not found"))?;
    s.db.audit(Some(a.user.id), None, None, "key_issued", &json!({"user": u.name}));
    Ok(Json(issue(&s, u)?))
}

async fn admin_revoke(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> Result<StatusCode, AppError> {
    admin(&a)?;
    let u = s.db.user(id)?.ok_or_else(|| AppError::not_found("user not found"))?;
    if u.id == a.user.id {
        return Err(AppError::bad("you cannot revoke your own access"));
    }
    let n = s.db.revoke_all(id)?;
    s.db.audit(Some(a.user.id), None, None, "keys_revoked", &json!({"user": u.name, "count": n}));
    Ok(StatusCode::NO_CONTENT)
}

// ────────────────────────── workspaces ──────────────────────────

#[derive(Deserialize)]
struct ListWsQ {
    #[serde(default = "yes")]
    scan: bool,
}
fn yes() -> bool {
    true
}

async fn list_workspaces(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<ListWsQ>) -> R<Vec<Workspace>> {
    let Some(p) = s.db.project(id)? else { return Ok(Json(vec![])) };
    if let Err(e) = sync_worktrees(&s, &p, a.user.id, q.scan).await {
        tracing::warn!("worktree scan of {} failed: {e:#}", p.name);
    }
    let mut list = s.db.workspaces(id)?;
    if !q.scan && s.worktrees.is_local_repo(&p) {
        // Worktrees made outside ADE stay registered but are not shown.
        let own = canon(&s.worktrees.own_root());
        let primary = canon(std::path::Path::new(&p.repo_url));
        list.retain(|w| {
            let c = canon(std::path::Path::new(&w.path));
            c == primary || c.starts_with(&own)
        });
    }
    Ok(Json(list))
}

/// Keeps a local project's workspaces in step with its git worktrees: the
/// repository folder itself (primary) and worktrees made outside ADE appear,
/// branch switches are picked up, and worktrees removed outside ADE go away.
/// `external`: also add worktrees made outside ADE.
async fn sync_worktrees(s: &AppState, p: &Project, user: Uuid, external: bool) -> anyhow::Result<()> {
    // A worktree being created right now is registered by its creator; look again next time.
    let _scan = s.worktrees.scanning.lock().await;
    let Ok(_reg) = s.worktrees.registry.try_lock() else { return Ok(()) };
    let Some(found) = s.worktrees.scan(p).await else { return Ok(()) };
    let own_root = canon(&s.worktrees.own_root());
    let known = s.db.workspace_paths(p.id)?;
    let primary = canon(std::path::Path::new(&p.repo_url));
    for (path, branch) in &found {
        let cp = canon(path);
        let branch_name = branch.clone().unwrap_or_else(|| "(detached)".into());
        if let Some((w, _)) = known.iter().find(|(w, kp)| !w.archived && canon(std::path::Path::new(kp)) == cp) {
            if branch.is_some() && w.branch != branch_name {
                s.db.set_workspace_branch(w.id, &branch_name)?;
            }
            continue;
        }
        // One of ADE's own that it no longer knows: the project was removed and added again.
        let own = cp != primary && cp.starts_with(&own_root);
        if cp != primary && !own && !external {
            continue;
        }
        let before = if own { s.db.last_workspace_at(&path.to_string_lossy())? } else { None };
        let name = if cp == primary {
            branch_name.clone()
        } else if let Some((n, _)) = &before {
            n.clone()
        } else {
            cp.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_else(|| branch_name.clone())
        };
        let ws = Workspace {
            id: Uuid::new_v4(),
            project_id: p.id,
            name,
            branch: branch_name.clone(),
            base_branch: before.map(|b| b.1).unwrap_or_else(|| p.default_branch.clone()),
            created_by: user,
            created_at: Utc::now(),
            archived: false,
            path: cp.to_string_lossy().into_owned(),
        };
        s.db.create_workspace(&ws, &ws.path)?;
    }
    let found_paths: Vec<_> = found.iter().map(|(p, _)| canon(p)).collect();
    for (w, path) in &known {
        let pb = std::path::Path::new(path);
        if w.archived || pb.exists() || found_paths.contains(&canon(pb)) {
            continue;
        }
        if s.db.bot_for_workspace(w.id)?.is_some() || s.runs.workspace_busy(w.id) || s.agents.is_working(w.id) {
            continue;
        }
        // The folder is gone and git no longer lists it: removed outside ADE.
        s.agents.close(w.id);
        s.ptys.close(w.id);
        s.db.delete_workspace(w.id)?;
    }
    Ok(())
}

async fn create_workspace(
    State(s): State<AppState>,
    a: AuthUser,
    Path(pid): Path<Uuid>,
    Json(req): Json<CreateWorkspace>,
) -> R<Workspace> {
    let p = s.db.project(pid)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let base = req.base_branch.filter(|b| !b.is_empty()).unwrap_or_else(|| p.default_branch.clone());
    let id = Uuid::new_v4();
    let _reg = s.worktrees.registry.lock().await;
    let (path, branch) = s.worktrees.create_prefixed(&p, id, &base, req.name.as_deref(), req.branch_prefix.as_deref()).await.map_err(|e| AppError::bad(format!("{e:#}")))?;
    let ws = Workspace {
        id,
        project_id: pid,
        name: req.name.filter(|n| !n.trim().is_empty()).unwrap_or_else(|| branch.clone()),
        branch,
        base_branch: base,
        created_by: a.user.id,
        created_at: Utc::now(),
        archived: false,
        path: path.to_string_lossy().into_owned(),
    };
    s.db.create_workspace(&ws, path.to_str().unwrap())?;
    s.db.audit(Some(a.user.id), Some(pid), None, "workspace_created", &json!({"workspace_id": id, "branch": ws.branch}));
    Ok(Json(ws))
}

#[derive(serde::Serialize)]
struct DeleteLoss {
    /// Files changed or added but never committed.
    uncommitted: usize,
    /// Commits only this branch has.
    commits: usize,
}

async fn delete_loss(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<DeleteLoss> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let (uncommitted, commits) = s.worktrees.loss(&p, std::path::Path::new(&w.path), &w.ws.branch).await?;
    Ok(Json(DeleteLoss { uncommitted, commits }))
}

#[derive(Deserialize)]
struct DiscardQ {
    /// The user saw what would be lost and agreed.
    #[serde(default)]
    discard: bool,
}

/// Refuses to delete a worktree holding work that exists nowhere else, unless `discard`.
async fn guard_loss(s: &AppState, p: &Project, path: &str, branch: &str, discard: bool) -> Result<(), AppError> {
    if discard {
        return Ok(());
    }
    let (files, commits) = s.worktrees.loss(p, std::path::Path::new(path), branch).await?;
    if files + commits > 0 {
        return Err(AppError::conflict(format!("this would destroy {files} uncommitted file(s) and {commits} unmerged commit(s); confirm with discard=true")));
    }
    Ok(())
}

async fn delete_workspace(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<DiscardQ>) -> Result<StatusCode, AppError> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    if s.runs.workspace_busy(id) || s.agents.is_working(id) {
        return Err(AppError::conflict("a run is active in this workspace"));
    }
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    guard_loss(&s, &p, &w.path, &w.ws.branch, q.discard).await?;
    let _reg = s.worktrees.registry.lock().await;
    s.ptys.close(id);
    s.previews.close_workspace(id);
    s.agents.close(id);
    s.worktrees.remove(&p, id, std::path::Path::new(&w.path), &w.ws.branch).await?;
    s.db.delete_workspace(id)?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), None, "workspace_deleted", &json!({"workspace_id": id}));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct DiffQ {
    /// "uncommitted" (default: working tree vs HEAD) or "branch" (everything since the fork point).
    scope: Option<String>,
}

async fn workspace_diff(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<DiffQ>) -> R<DiffResponse> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let root = std::path::Path::new(&w.path);
    let base = match q.scope.as_deref() {
        Some("branch") => ade_agent::checkpoint::merge_base(root, &w.ws.base_branch).await?,
        _ => "HEAD".to_string(),
    };
    let (stat, diff, files) = ade_agent::checkpoint::diff_against(root, &base).await?;
    let files = files
        .into_iter()
        .map(|f| DiffFile { path: f.path, status: f.status, additions: f.additions, deletions: f.deletions })
        .collect();
    let ai_lines = attribute(&s, id, root, &diff).await?;
    Ok(Json(DiffResponse { stat, diff, files, base, ai_lines }))
}

/// Marks added lines as agent-written when the agent wrote that exact text in
/// this workspace and nobody changed the line after the agent's last snapshot.
async fn attribute(
    s: &AppState,
    ws: Uuid,
    root: &std::path::Path,
    diff: &str,
) -> anyhow::Result<std::collections::BTreeMap<String, Vec<u32>>> {
    let mut out = std::collections::BTreeMap::new();
    let Some(cp) = s.db.latest_checkpoint(ws)? else { return Ok(out) };
    let written: std::collections::HashSet<String> = s
        .db
        .agent_written_text(ws)?
        .iter()
        .flat_map(|t| t.lines().map(|l| l.trim().to_string()).collect::<Vec<_>>())
        .filter(|l| !l.is_empty())
        .collect();
    let human = ade_agent::checkpoint::changed_since(root, &cp).await.unwrap_or_default();
    let (mut file, mut n, mut in_hunk) = (String::new(), 0u32, false);
    for l in diff.lines() {
        if l.starts_with("diff --git ") {
            in_hunk = false;
        } else if !in_hunk && l.starts_with("+++ ") {
            file = l[4..].strip_prefix("b/").unwrap_or(&l[4..]).to_string();
        } else if let Some(h) = l.strip_prefix("@@ ") {
            in_hunk = true;
            n = ade_agent::checkpoint::hunk_new_range(h).map(|r| r.0).unwrap_or(0);
        } else if in_hunk {
            if let Some(t) = l.strip_prefix('+') {
                let edited = human.get(&file).is_some_and(|v| v.contains(&n));
                if !edited && !t.trim().is_empty() && written.contains(t.trim()) {
                    out.entry(file.clone()).or_insert_with(Vec::new).push(n);
                }
                n += 1;
            } else if l.starts_with(' ') {
                n += 1;
            }
        }
    }
    Ok(out)
}

async fn workspace_files(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Vec<String>> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    Ok(Json(ade_agent::checkpoint::list_files(std::path::Path::new(&w.path)).await?))
}

async fn workspace_push(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<PushResponse> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    if s.runs.workspace_busy(id) {
        return Err(AppError::conflict("an agent is running in this workspace"));
    }
    if w.ws.branch == p.default_branch {
        return Err(AppError::bad("refusing to push to the default branch"));
    }
    let (remote, remote_url) = match s.worktrees.origin_url(&p).await {
        Some(u) => ("origin".to_string(), u),
        None if s.worktrees.is_local_repo(&p) => return Err(AppError::bad("this repository has no 'origin' remote to push to")),
        None => (p.repo_url.clone(), p.repo_url.clone()),
    };
    let output = ade_agent::checkpoint::push(std::path::Path::new(&w.path), &remote, &w.ws.branch)
        .await
        .map_err(|e| AppError::bad(format!("{e:#}")))?;
    s.db.audit(Some(a.user.id), Some(p.id), None, "push", &json!({"workspace_id": id, "branch": w.ws.branch}));
    let compare_url = compare_url(&remote_url, &w.ws.base_branch, &w.ws.branch);
    Ok(Json(PushResponse { branch: w.ws.branch, compare_url, output }))
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Web URL for opening a PR/MR from `branch` into `base`, for well-known hosts.
pub fn compare_url(repo: &str, base: &str, branch: &str) -> Option<String> {
    let r = repo.trim().trim_end_matches('/').trim_end_matches(".git");
    let (host, path) = if let Some(rest) = r.strip_prefix("git@") {
        rest.split_once(':')?
    } else {
        let rest = r.split_once("://")?.1;
        let rest = rest.rsplit_once('@').map(|x| x.1).unwrap_or(rest);
        let (h, p) = rest.split_once('/')?;
        (h.split(':').next()?, p)
    };
    let web = format!("https://{host}/{path}");
    if host.contains("github") {
        Some(format!("{web}/compare/{base}...{branch}?expand=1"))
    } else if host.contains("gitlab") {
        Some(format!(
            "{web}/-/merge_requests/new?merge_request%5Bsource_branch%5D={}&merge_request%5Btarget_branch%5D={}",
            pct(branch),
            pct(base)
        ))
    } else if host.contains("bitbucket") {
        Some(format!("{web}/pull-requests/new?source={}&dest={}", pct(branch), pct(base)))
    } else {
        None
    }
}

async fn workspace_ai_text(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(req): Json<AiTextRequest>) -> R<AiTextResponse> {
    use ade_agent::ModelClient;
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    s.gateway.check(&req.model, p.allow_external_llm).map_err(|e| AppError::forbidden(&e.to_string()))?;
    let root = std::path::Path::new(&w.path);
    let (base, what) = if req.kind == "pr" {
        (ade_agent::checkpoint::merge_base(root, &w.ws.base_branch).await?, "pull request")
    } else {
        ("HEAD".to_string(), "commit")
    };
    let (stat, diff, _) = ade_agent::checkpoint::diff_against(root, &base).await?;
    if stat.trim().is_empty() {
        return Err(AppError::bad("no changes"));
    }
    let mut diff = diff;
    if diff.len() > 24_000 {
        let mut cut = 24_000;
        while !diff.is_char_boundary(cut) {
            cut -= 1;
        }
        diff.truncate(cut);
        diff.push_str("\n… [diff truncated]");
    }
    let recent = ade_agent::checkpoint::git(root, &["log", "-8", "--format=%s"], None).await.unwrap_or_default();
    let system = format!(
        "You write {what} descriptions for code changes. Reply with a short imperative title line \
         (max 72 chars), a blank line, then a concise body{}. Use the same language as the recent \
         commit subjects below. Output only the text, no preamble, no code fences.",
        if what == "commit" { " (a few lines, may be empty for trivial changes)" } else { " in markdown: what changed, why, and how it was tested" }
    );
    let user = format!("Recent commit subjects:\n{recent}\nDiffstat:\n{stat}\nDiff:\n{diff}");
    let ctx = ade_agent::RunContext { run_id: Uuid::nil(), project_id: p.id, user_id: a.user.id, model: req.model.clone() };
    let resp = s
        .gateway
        .complete(&ctx, ade_llm::LlmRequest {
            model: req.model.clone(),
            system,
            messages: vec![ade_llm::Message::user_text(user)],
            tools: vec![],
            max_tokens: 2048,
        })
        .await
        .map_err(|e| AppError::bad(format!("{e:#}")))?;
    let mut text = resp.message.text();
    while let (Some(a), Some(b)) = (text.find("<think>"), text.find("</think>")) {
        if b < a { break; }
        text.replace_range(a..b + "</think>".len(), "");
    }
    let text = text.trim().trim_matches('`').trim();
    let (title, body) = text.split_once('\n').unwrap_or((text, ""));
    Ok(Json(AiTextResponse { title: title.trim().trim_start_matches('#').trim().to_string(), body: body.trim().to_string() }))
}

#[derive(Deserialize)]
struct UsageQ {
    days: Option<i64>,
}

async fn admin_usage(State(s): State<AppState>, a: AuthUser, Query(q): Query<UsageQ>) -> R<Vec<UsageRow>> {
    admin(&a)?;
    Ok(Json(s.db.usage(q.days.unwrap_or(7).clamp(1, 365))?))
}

async fn workspace_commit(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(c): Json<CommitRequest>) -> R<CommitResponse> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    if c.message.trim().is_empty() {
        return Err(AppError::bad("commit message is empty"));
    }
    if s.runs.workspace_busy(id) {
        return Err(AppError::conflict("an agent is running in this workspace"));
    }
    let root = std::path::Path::new(&w.path);
    let commit = if c.staged_only {
        ade_agent::checkpoint::commit_staged(root, c.message.trim(), &a.user.name).await
    } else {
        ade_agent::checkpoint::commit_all(root, c.message.trim(), &a.user.name).await
    };
    let commit = commit
        .map_err(|e| AppError::bad(format!("{e:#}")))?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), None, "commit", &json!({"workspace_id": id, "commit": commit}));
    Ok(Json(CommitResponse { commit }))
}

fn shell_kind(kind: &str) -> bool {
    kind == "shell" || kind.strip_prefix("shell-").is_some_and(|n| !n.is_empty() && n.len() <= 2 && n.chars().all(|c| c.is_ascii_digit()))
}

#[derive(Deserialize)]
struct KindQ {
    kind: String,
    /// Close even while a program is running in it.
    #[serde(default)]
    force: bool,
}

/// Ends a shell and forgets its saved output (its tab was closed).
async fn close_pty(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<KindQ>) -> Result<StatusCode, AppError> {
    if !shell_kind(&q.kind) {
        return Err(AppError::bad("unknown terminal kind"));
    }
    let key = (id, q.kind);
    if !q.force && s.ptys.get(&key).is_some_and(|t| t.busy()) {
        return Err(AppError::conflict("program-running"));
    }
    s.ptys.close_one(&key);
    Ok(StatusCode::NO_CONTENT)
}

async fn pty_ws(
    State(s): State<AppState>,
    Path(id): Path<Uuid>,
    Query(q): Query<TicketQ>,
    ws: WebSocketUpgrade,
) -> Result<Response, AppError> {
    let user = s.tickets.redeem(&q.ticket).ok_or_else(|| AppError::unauthorized("invalid ticket"))?;
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let kind = q.kind.unwrap_or_else(|| "shell".into());
    if kind != "agent" && !shell_kind(&kind) {
        return Err(AppError::bad("unknown terminal kind"));
    }
    s.db.audit(Some(user), Some(w.ws.project_id), None, "pty_opened", &json!({"workspace_id": id, "kind": kind}));
    let home = s.worktrees.home_path(id);
    let path = std::path::PathBuf::from(w.path);
    let launch = if kind == "agent" {
        s.agents.launch_for(id).ok_or_else(|| AppError::conflict("no agent is running in this workspace; start one first"))?
    } else {
        s.ptys.shell_launch(&path, &home)
    };
    let ptys = s.ptys.clone();
    Ok(ws.on_upgrade(move |sock| ptys.attach(sock, (id, kind), launch)))
}

// ───────────────────────────── issues / merge / archive ─────────────────────────────

#[derive(Deserialize)]
struct IssuesQ {
    #[serde(default)]
    q: String,
}

async fn project_issues(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<IssuesQ>) -> R<IssueList> {
    let mut p = s.db.project(id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    if let Some(u) = s.worktrees.origin_url(&p).await {
        p.repo_url = u;
    }
    Ok(Json(crate::issues::list(&p, &q.q).await))
}

async fn workspace_merge(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<MergeResponse> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    if !p.allow_direct_merge {
        return Err(AppError::forbidden("direct merge is off for this project; open a pull request instead"));
    }
    if w.ws.archived {
        return Err(AppError::conflict("workspace is archived"));
    }
    if s.runs.workspace_busy(id) {
        return Err(AppError::conflict("an agent is running in this workspace"));
    }
    let base = w.ws.base_branch.clone();
    let merged = if s.worktrees.is_local_repo(&p) {
        s.worktrees.merge_local(&p, std::path::Path::new(&w.path), &w.ws.branch, &base).await
    } else {
        ade_agent::checkpoint::merge_into(std::path::Path::new(&w.path), &p.repo_url, &base).await
    };
    let (commit, kind) = merged.map_err(|e| AppError::conflict(format!("{e:#}")))?;
    s.db.audit(Some(a.user.id), Some(p.id), None, "merged", &json!({"workspace_id": id, "branch": w.ws.branch, "into": base, "commit": commit, "kind": kind}));
    Ok(Json(MergeResponse { base, commit, kind: kind.into() }))
}

async fn workspace_archive(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<Workspace> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    if s.runs.workspace_busy(id) {
        return Err(AppError::conflict("an agent is running in this workspace"));
    }
    s.ptys.close(id);
    s.previews.close_workspace(id);
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    s.agents.close(id);
    s.worktrees.archive(&p, std::path::Path::new(&w.path)).await.map_err(|e| AppError::conflict(format!("{e:#}")))?;
    s.db.set_archived(id, true)?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), None, "workspace_archived", &json!({"workspace_id": id}));
    Ok(Json(s.db.workspace(id)?.unwrap().ws))
}

async fn workspace_unarchive(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<Workspace> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let _reg = s.worktrees.registry.lock().await;
    s.worktrees.unarchive(&p, std::path::Path::new(&w.path), &w.ws.branch).await?;
    s.db.set_archived(id, false)?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), None, "workspace_restored", &json!({"workspace_id": id}));
    Ok(Json(s.db.workspace(id)?.unwrap().ws))
}

// ───────────────────────────── preview / design mode ─────────────────────────────

async fn workspace_preview(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(r): Json<PreviewRequest>) -> R<PreviewResponse> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    if w.ws.archived {
        return Err(AppError::conflict("workspace is archived"));
    }
    if !crate::preview::valid_port(r.port, s.own_port) {
        return Err(AppError::bad("port must be 1024–65535 and not ADE's own port"));
    }
    Ok(Json(PreviewResponse { open_path: s.previews.issue(a.user.id, id, r.port) }))
}

async fn workspace_ports(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Vec<u16>> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    Ok(Json(crate::preview::listening_ports(s.own_port, std::path::Path::new(&w.path))))
}

#[derive(Deserialize)]
struct PicksQ {
    #[serde(default)]
    after: u64,
}

async fn design_picks(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<PicksQ>) -> R<Vec<DesignPick>> {
    Ok(Json(s.previews.picks_after(id, q.after)))
}

// ───────────────────────────── runs ─────────────────────────────

async fn list_runs(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Vec<Run>> {
    Ok(Json(s.db.runs(id)?))
}

async fn create_run(State(s): State<AppState>, a: AuthUser, Path(wid): Path<Uuid>, Json(req): Json<CreateRun>) -> R<Run> {
    let w = s.db.workspace(wid)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    if req.prompt.trim().is_empty() {
        return Err(AppError::bad("prompt is empty"));
    }
    if w.ws.archived {
        return Err(AppError::conflict("workspace is archived; restore it first"));
    }
    if let Some(agent) = req.model.strip_prefix("cli:") {
        s.agents.chat_capable(agent).map_err(|e| AppError::bad(format!("{e:#}")))?;
    } else {
        s.gateway.check(&req.model, p.allow_external_llm).map_err(|e| AppError::forbidden(&e.to_string()))?;
    }
    if s.runs.workspace_busy(wid) {
        return Err(AppError::conflict(
            "another agent is running in this workspace; create a new workspace to run agents in parallel",
        ));
    }
    let mut st = RunState::new(Uuid::new_v4(), wid, p.id, a.user.id, req.model.clone(), req.prompt.clone());
    let cli = req.model.starts_with("cli:");
    if cli {
        st.mode = "chat".into();
        st.yolo = req.yolo;
        st.turn_prompt = Some(req.prompt.clone());
    }
    s.db.insert_run(&st)?;
    s.runs.emit(st.id, EventKind::UserMessage { text: req.prompt.clone() })?;
    s.db.audit(Some(a.user.id), Some(p.id), Some(st.id), "run_started", &json!({"model": req.model, "workspace_id": wid, "yolo": req.yolo}));
    let id = st.id;
    if cli {
        s.agents.start_chat(id)?;
    } else {
        s.runs.start(st)?;
    }
    Ok(Json(s.db.run(id)?.unwrap()))
}

#[derive(Deserialize)]
struct FollowUp {
    text: String,
}

/// Continue a finished run's conversation with a new instruction.
async fn follow_up(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(f): Json<FollowUp>) -> R<Run> {
    let mut st = s.db.run_state(id)?.ok_or_else(|| AppError::not_found("run not found"))?;
    if !st.status.is_terminal() {
        return Err(AppError::conflict("run is still active"));
    }
    if s.runs.workspace_busy(st.workspace_id) {
        return Err(AppError::conflict("another agent is running in this workspace"));
    }
    if st.mode == "terminal" {
        return Err(AppError::bad("this agent runs in a terminal; type in its terminal"));
    }
    let cli = st.model.starts_with("cli:");
    if cli {
        st.turn_prompt = Some(f.text.clone());
    } else {
        st.messages.push(ade_llm::Message::user_text(f.text.clone()));
    }
    st.status = RunStatus::Queued;
    st.error = None;
    st.pending.clear();
    s.db.save_run(&st)?;
    s.runs.emit(id, EventKind::UserMessage { text: f.text })?;
    s.runs.emit(id, EventKind::StatusChanged { status: RunStatus::Queued })?;
    s.db.audit(Some(a.user.id), Some(st.project_id), Some(id), "run_follow_up", &json!({}));
    if cli {
        s.agents.start_chat(id)?;
    } else {
        s.runs.start(st)?;
    }
    Ok(Json(s.db.run(id)?.unwrap()))
}

async fn get_run(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Run> {
    Ok(Json(s.db.run(id)?.ok_or_else(|| AppError::not_found("run not found"))?))
}

async fn cancel_run(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> Result<StatusCode, AppError> {
    if !s.runs.cancel(id) {
        return Err(AppError::conflict("run is not active"));
    }
    s.db.audit(Some(a.user.id), None, Some(id), "run_cancelled", &json!({}));
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
struct AfterQ {
    #[serde(default)]
    after_seq: i64,
}

async fn list_events(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<AfterQ>) -> R<Vec<RunEvent>> {
    Ok(Json(s.db.events(id, q.after_seq)?))
}

async fn events_ws(
    State(s): State<AppState>,
    Path(id): Path<Uuid>,
    Query(q): Query<TicketQ>,
    ws: WebSocketUpgrade,
) -> Result<Response, AppError> {
    s.tickets.redeem(&q.ticket).ok_or_else(|| AppError::unauthorized("invalid ticket"))?;
    s.db.run(id)?.ok_or_else(|| AppError::not_found("run not found"))?;
    Ok(ws.on_upgrade(move |sock| stream_events(sock, s, id, q.after_seq)))
}

/// Replay from the DB after `after_seq`, then follow live events. Subscribing
/// before the replay and de-duplicating by `seq` means no gap and no duplicates.
async fn stream_events(mut sock: WebSocket, s: AppState, run: Uuid, after: i64) {
    let mut rx = s.runs.subscribe(run);
    let mut last = after;
    let Ok(backlog) = s.db.events(run, after) else { return };
    for ev in backlog {
        last = ev.seq;
        if sock.send(Message::Text(serde_json::to_string(&ev).unwrap().into())).await.is_err() {
            return;
        }
    }
    loop {
        tokio::select! {
            ev = rx.recv() => match ev {
                Ok(ev) if ev.seq > last => {
                    last = ev.seq;
                    if sock.send(Message::Text(serde_json::to_string(&ev).unwrap().into())).await.is_err() { return; }
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // Slow client: catch up from the DB.
                    let Ok(evs) = s.db.events(run, last) else { return };
                    for ev in evs {
                        last = ev.seq;
                        if sock.send(Message::Text(serde_json::to_string(&ev).unwrap().into())).await.is_err() { return; }
                    }
                }
                Err(_) => return,
            },
            msg = sock.recv() => match msg {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                _ => {}
            },
        }
    }
}

async fn list_checkpoints(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Vec<Checkpoint>> {
    Ok(Json(s.db.checkpoints(id)?))
}

async fn restore_checkpoint(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> Result<StatusCode, AppError> {
    let cp = s.db.checkpoint(id)?.ok_or_else(|| AppError::not_found("checkpoint not found"))?;
    let run = s.db.run(cp.run_id)?.ok_or_else(|| AppError::not_found("run not found"))?;
    if s.runs.workspace_busy(run.workspace_id) || s.agents.is_working(run.workspace_id) {
        return Err(AppError::conflict("stop the active run before restoring a checkpoint"));
    }
    let w = s.db.workspace(run.workspace_id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    ade_agent::checkpoint::restore(std::path::Path::new(&w.path), &cp.commit).await?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), Some(run.id), "checkpoint_restored",
        &json!({"checkpoint_id": id, "commit": cp.commit}));
    Ok(StatusCode::NO_CONTENT)
}

async fn decide(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(d): Json<ApprovalDecision>) -> Result<StatusCode, AppError> {
    let row = s.db.approval(id)?.ok_or_else(|| AppError::not_found("approval not found"))?;
    if !s.db.decide_approval(id, d.approved, a.user.id, d.note.as_deref())? {
        return Err(AppError::conflict("already decided"));
    }
    s.runs.emit(row.run_id, EventKind::ApprovalResolved { approval_id: id, approved: d.approved, by: Some(a.user.id), note: d.note.clone() })?;
    s.db.audit(Some(a.user.id), None, Some(row.run_id), if d.approved { "approval_granted" } else { "approval_rejected" },
        &json!({"approval_id": id, "note": d.note}));
    s.runs.notify_approval(id);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct AuditQ {
    limit: Option<i64>,
}

async fn audit(State(s): State<AppState>, a: AuthUser, Query(q): Query<AuditQ>) -> R<Vec<AuditEntry>> {
    if !a.user.is_admin {
        return Err(AppError::forbidden("admin only"));
    }
    Ok(Json(s.db.audit_entries(q.limit.unwrap_or(200).clamp(1, 5000))?))
}

#[cfg(test)]
mod tests {
    use super::compare_url;

    #[test]
    fn pr_links() {
        assert_eq!(
            compare_url("git@github.com:acme/web.git", "main", "ade/abc").unwrap(),
            "https://github.com/acme/web/compare/main...ade/abc?expand=1"
        );
        assert_eq!(
            compare_url("https://tok@gitlab.company.local/team/payments.git", "main", "ade/abc").unwrap(),
            "https://gitlab.company.local/team/payments/-/merge_requests/new?merge_request%5Bsource_branch%5D=ade%2Fabc&merge_request%5Btarget_branch%5D=main"
        );
        assert!(compare_url("ssh://git@gitlab.local:2222/a/b.git", "main", "x").unwrap().starts_with("https://gitlab.local/a/b/"));
        assert_eq!(compare_url("/srv/repos/demo", "main", "x"), None);
    }
}

// ───────────────────────────── CLI agents ─────────────────────────────

#[derive(serde::Serialize)]
struct Info {
    local: bool,
    version: &'static str,
    /// Local mode: where new projects go by default (`~/ade/projects`).
    projects_dir: Option<String>,
}

async fn info(State(s): State<AppState>, _a: AuthUser) -> R<Info> {
    Ok(Json(Info {
        local: s.local,
        version: env!("CARGO_PKG_VERSION"),
        projects_dir: s.ade_home.as_ref().map(|h| h.join("projects").to_string_lossy().into_owned()),
    }))
}

// ───────────────────────────── local: bots & projects ─────────────────────────────

#[derive(Deserialize)]
struct Rename {
    name: String,
}

async fn rename_workspace(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(r): Json<Rename>) -> R<Workspace> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let name = r.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(AppError::bad("give a name of 1–80 characters"));
    }
    if s.db.bot_for_workspace(id)?.is_some() {
        return Err(AppError::bad("rename the bot instead"));
    }
    s.db.rename_workspace(id, name)?;
    s.db.audit(Some(a.user.id), Some(w.ws.project_id), None, "workspace_renamed", &json!({"workspace_id": id, "name": name}));
    Ok(Json(Workspace { name: name.to_string(), ..w.ws }))
}

async fn update_bot(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(u): Json<UpdateBot>) -> R<Bot> {
    local_only(&s)?;
    let (bot, _) = s.db.bot(id)?.ok_or_else(|| AppError::not_found("bot not found"))?;
    let name = u.name.as_deref().map(str::trim).unwrap_or(&bot.name).to_string();
    let identity = u.identity.as_deref().map(str::trim).unwrap_or(&bot.identity).to_string();
    let agent = u.agent.clone().unwrap_or_else(|| bot.agent.clone());
    if name.is_empty() || name.chars().count() > 60 || identity.chars().count() > 4000 {
        return Err(AppError::bad("name or identity is too long or empty"));
    }
    if !crate::agents::is_known(&agent) {
        return Err(AppError::bad("unknown agent"));
    }
    if s.db.bots()?.iter().any(|b| b.0.id != id && b.0.name.eq_ignore_ascii_case(&name)) {
        return Err(AppError::conflict("a bot with this name already exists"));
    }
    s.db.update_bot(id, &name, &identity, &agent)?;
    s.db.rename_workspace(bot.workspace_id, &name)?;
    s.db.audit(Some(a.user.id), bot.project_id, None, "bot_updated", &json!({"bot_id": id, "name": name, "agent": agent}));
    Ok(Json(Bot { name, identity, agent, ..bot }))
}

#[derive(Deserialize)]
struct RevealReq {
    workspace_id: Option<Uuid>,
    project_id: Option<Uuid>,
}

/// Opens a workspace's or project's folder in the system file manager.
async fn reveal(State(s): State<AppState>, _a: AuthUser, Json(r): Json<RevealReq>) -> Result<StatusCode, AppError> {
    local_only(&s)?;
    let path = match (r.workspace_id, r.project_id) {
        (Some(w), _) => s.db.workspace(w)?.ok_or_else(|| AppError::not_found("workspace not found"))?.path,
        (None, Some(p)) => s.db.project(p)?.ok_or_else(|| AppError::not_found("project not found"))?.repo_url,
        _ => return Err(AppError::bad("workspace_id or project_id is required")),
    };
    let dir = std::path::PathBuf::from(&path);
    if !dir.is_dir() {
        return Err(AppError::not_found("the folder no longer exists"));
    }
    let opener = if cfg!(target_os = "macos") { "open" } else if cfg!(windows) { "explorer" } else { "xdg-open" };
    // tokio reaps the child in the background, so no zombie is left behind.
    tokio::process::Command::new(opener)
        .arg(&dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| AppError::bad(format!("could not open the folder: {e}")))?;
    Ok(StatusCode::NO_CONTENT)
}

pub(crate) fn local_only(s: &AppState) -> Result<std::path::PathBuf, AppError> {
    s.ade_home.clone().ok_or_else(|| AppError::bad("only available in the desktop app's local mode"))
}

async fn list_bots(State(s): State<AppState>, _a: AuthUser) -> R<Vec<Bot>> {
    Ok(Json(s.db.bots()?.into_iter().map(|b| b.0).collect()))
}

async fn create_bot(State(s): State<AppState>, a: AuthUser, Json(n): Json<NewBot>) -> R<Bot> {
    let ade_home = local_only(&s)?;
    let name = n.name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::bad("give the bot a name"));
    }
    if name.chars().count() > 60 || n.identity.chars().count() > 4000 {
        return Err(AppError::bad("name or identity is too long"));
    }
    if s.db.bots()?.iter().any(|b| b.0.name.eq_ignore_ascii_case(&name)) {
        return Err(AppError::conflict("a bot with this name already exists"));
    }
    if !crate::agents::is_known(&n.agent) {
        return Err(AppError::bad("unknown agent"));
    }
    let host = n.host.unwrap_or_else(|| "local".into());
    if host != "local" {
        return Err(AppError::bad("only this computer can run bots for now"));
    }
    let slug = crate::worktree::slug(&name);
    let (workspace_id, own_project) = match n.project_id {
        Some(pid) => {
            let p = s.db.project(pid)?.ok_or_else(|| AppError::not_found("project not found"))?;
            let id = Uuid::new_v4();
            let wname = format!("bot-{slug}");
            let _reg = s.worktrees.registry.lock().await;
            let (path, branch) = s.worktrees.create(&p, id, &p.default_branch, Some(&wname)).await.map_err(|e| AppError::bad(format!("{e:#}")))?;
            let ws = Workspace {
                id,
                project_id: pid,
                name: name.clone(),
                branch,
                base_branch: p.default_branch.clone(),
                created_by: a.user.id,
                created_at: Utc::now(),
                archived: false,
                path: path.to_string_lossy().into_owned(),
            };
            s.db.create_workspace(&ws, &ws.path)?;
            (id, None)
        }
        None => {
            // Standalone: the bot gets its own folder, ~/ade/bots/<name>.
            let mut dir = ade_home.join("bots").join(&slug);
            let mut i = 2;
            while dir.exists() {
                dir = ade_home.join("bots").join(format!("{slug}-{i}"));
                i += 1;
            }
            let readme = if n.identity.trim().is_empty() { String::new() } else { format!("{}\n", n.identity.trim()) };
            crate::localfs::create_repo(&dir, &name, &readme).await.map_err(|e| AppError::bad(format!("{e:#}")))?;
            let (p, ws) = crate::register_folder(&s.db, &dir, &format!("bot · {name}"), a.user.id, Some(&name))?;
            (ws.unwrap().id, Some(p.id))
        }
    };
    let bot = Bot {
        id: Uuid::new_v4(),
        name,
        identity: n.identity.trim().to_string(),
        agent: n.agent,
        host,
        project_id: n.project_id,
        workspace_id,
        created_at: Utc::now(),
    };
    s.db.create_bot(&bot, own_project)?;
    s.db.audit(Some(a.user.id), n.project_id, None, "bot_created", &json!({"bot_id": bot.id, "name": bot.name, "agent": bot.agent}));
    Ok(Json(bot))
}

async fn delete_bot(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<DiscardQ>) -> Result<StatusCode, AppError> {
    let (bot, own) = s.db.bot(id)?.ok_or_else(|| AppError::not_found("bot not found"))?;
    if s.runs.workspace_busy(bot.workspace_id) || s.agents.is_working(bot.workspace_id) {
        return Err(AppError::conflict("the bot is working; stop it first"));
    }
    if own.is_none() {
        if let (Some(w), Some(p)) = (s.db.workspace(bot.workspace_id)?, bot.project_id.and_then(|p| s.db.project(p).ok().flatten())) {
            guard_loss(&s, &p, &w.path, &w.ws.branch, q.discard).await?;
        }
    }
    let _reg = s.worktrees.registry.lock().await;
    s.agents.close(bot.workspace_id);
    s.ptys.close(bot.workspace_id);
    match own {
        // Standalone: its folder stays on disk; ADE forgets it.
        Some(pid) => s.db.remove_project(pid)?,
        None => {
            if let (Some(w), Some(p)) = (s.db.workspace(bot.workspace_id)?, bot.project_id.and_then(|p| s.db.project(p).ok().flatten())) {
                s.worktrees.remove(&p, w.ws.id, std::path::Path::new(&w.path), &w.ws.branch).await?;
                s.db.delete_workspace(w.ws.id)?;
            }
        }
    }
    s.db.delete_bot(id)?;
    s.db.audit(Some(a.user.id), bot.project_id, None, "bot_deleted", &json!({"bot_id": id}));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct FsQ {
    path: Option<String>,
}

async fn fs_list(State(s): State<AppState>, _a: AuthUser, Query(q): Query<FsQ>) -> R<DirListing> {
    local_only(&s)?;
    Ok(Json(crate::localfs::list_dir(q.path.as_deref()).map_err(|e| AppError::bad(format!("{e:#}")))?))
}

fn add_folder_project(s: &AppState, dir: &std::path::Path, user: Uuid) -> Result<Project, AppError> {
    let dir = &dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
    let path = dir.to_string_lossy().into_owned();
    if s.db.projects()?.iter().any(|p| p.repo_url == path) {
        return Err(AppError::conflict("this folder is already a project"));
    }
    let base = dir.file_name().map(|f| f.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into());
    let names: Vec<String> = s.db.projects()?.into_iter().map(|p| p.name).collect();
    let mut name = base.clone();
    let mut i = 2;
    while names.contains(&name) {
        name = format!("{base}-{i}");
        i += 1;
    }
    let (p, _) = crate::register_folder(&s.db, dir, &name, user, None)?;
    s.db.audit(Some(user), Some(p.id), None, "project_created", &json!({"name": p.name, "repo_url": p.repo_url}));
    Ok(p)
}

async fn clone_project(State(s): State<AppState>, a: AuthUser, Json(req): Json<CloneProject>) -> R<Project> {
    local_only(&s)?;
    let dir = crate::localfs::clone(&req).await.map_err(|e| AppError::bad(format!("{e:#}")))?;
    Ok(Json(add_folder_project(&s, &dir, a.user.id)?))
}

async fn create_local_project(State(s): State<AppState>, a: AuthUser, Json(req): Json<CreateLocalProject>) -> R<Project> {
    local_only(&s)?;
    let name = crate::localfs::folder_name(&req.name);
    if name.is_empty() {
        return Err(AppError::bad("give the project a name"));
    }
    let dir = crate::localfs::expand(&req.parent).map_err(|e| AppError::bad(format!("{e:#}")))?.join(&name);
    crate::localfs::create_repo(&dir, req.name.trim(), "").await.map_err(|e| AppError::bad(format!("{e:#}")))?;
    Ok(Json(add_folder_project(&s, &dir, a.user.id)?))
}

async fn remove_project(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> Result<StatusCode, AppError> {
    local_only(&s)?;
    let p = s.db.project(id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let bots = s.db.bots()?;
    if bots.iter().any(|b| b.0.project_id == Some(id) || b.1 == Some(id)) {
        return Err(AppError::conflict("bots work in this project; delete them first"));
    }
    // Worktree folders and branches stay on disk; ADE only forgets them.
    let wss = s.db.workspaces(id)?;
    for w in &wss {
        if s.runs.workspace_busy(w.id) || s.agents.is_working(w.id) {
            return Err(AppError::conflict("an agent is working in this project"));
        }
        s.agents.close(w.id);
        s.ptys.close(w.id);
    }
    s.db.remove_project(id)?;
    s.db.audit(Some(a.user.id), Some(id), None, "project_removed", &json!({"name": p.name}));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct RefreshQ {
    #[serde(default)]
    refresh: bool,
}

async fn list_agents(State(s): State<AppState>, _a: AuthUser, Query(q): Query<RefreshQ>) -> R<Vec<AgentInfo>> {
    if !s.local {
        return Ok(Json(vec![]));
    }
    Ok(Json(s.agents.detect(q.refresh).await))
}

async fn agent_terminals(State(s): State<AppState>, _a: AuthUser) -> R<Vec<AgentTerminal>> {
    Ok(Json(s.agents.terminals()))
}

async fn get_agent_terminal(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Option<AgentTerminal>> {
    Ok(Json(s.agents.terminal(id)))
}

async fn start_agent_terminal(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(r): Json<StartAgentTerminal>) -> R<AgentTerminal> {
    if s.runs.workspace_busy(id) {
        return Err(AppError::conflict("a chat agent is running in this workspace"));
    }
    let t = s.agents.start_terminal(id, &r.agent, r.yolo, r.fresh, r.resume, r.prompt.as_deref(), a.user.id).await.map_err(|e| AppError::bad(format!("{e:#}")))?;
    Ok(Json(t))
}

async fn stop_agent_terminal(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> Result<StatusCode, AppError> {
    s.agents.close(id);
    Ok(StatusCode::NO_CONTENT)
}

/// What one checkpoint changed compared with the previous checkpoint of its run
/// (or the branch HEAD for the first one): the per-turn log of the review screen.
async fn checkpoint_diff(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<DiffResponse> {
    use ade_agent::checkpoint::git;
    let cp = s.db.checkpoint(id)?.ok_or_else(|| AppError::not_found("checkpoint not found"))?;
    let run = s.db.run(cp.run_id)?.ok_or_else(|| AppError::not_found("run not found"))?;
    let w = s.db.workspace(run.workspace_id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let root = std::path::Path::new(&w.path);
    let cps = s.db.checkpoints(cp.run_id)?;
    let prev = cps.iter().take_while(|c| c.id != cp.id).last().map(|c| c.commit.clone()).unwrap_or_else(|| format!("{}^", cp.commit));
    let stat = git(root, &["diff", "--stat", &prev, &cp.commit], None).await?;
    let diff = git(root, &["diff", "--no-color", &prev, &cp.commit], None).await?;
    let mut files = vec![];
    for l in git(root, &["diff", "--numstat", &prev, &cp.commit], None).await?.lines() {
        let mut it = l.split('\t');
        let (a, d, p) = (it.next().unwrap_or("0"), it.next().unwrap_or("0"), it.next().unwrap_or(""));
        files.push(DiffFile { path: p.into(), status: "M".into(), additions: a.parse().unwrap_or(0), deletions: d.parse().unwrap_or(0) });
    }
    let diff = if diff.len() > 400_000 { format!("{}\n… (diff too large, truncated)", &diff[..diff.char_indices().take_while(|(i, _)| *i < 400_000).last().map(|(i, _)| i).unwrap_or(0)]) } else { diff };
    Ok(Json(DiffResponse { stat, diff, files, base: prev, ai_lines: Default::default() }))
}


// ───────────────────────────── local: explorer / source control / checks ─────────────────────────────

use ade_agent::checkpoint::git as git_in;

#[derive(Deserialize)]
struct RelPath {
    #[serde(default)]
    path: String,
}

/// Resolves a path relative to the workspace folder, refusing anything outside it.
pub(crate) fn canon(x: &std::path::Path) -> std::path::PathBuf {
    x.canonicalize().unwrap_or_else(|_| x.to_path_buf())
}

pub(crate) fn ws_join(root: &std::path::Path, rel: &str) -> Result<std::path::PathBuf, AppError> {
    let rel = rel.trim_matches('/');
    let rp = std::path::Path::new(rel);
    if rp.components().any(|c| !matches!(c, std::path::Component::Normal(_))) && !rel.is_empty() {
        return Err(AppError::bad("invalid path"));
    }
    let full = if rel.is_empty() { root.to_path_buf() } else { root.join(rp) };
    let canon_root = root.canonicalize().map_err(|_| AppError::not_found("the workspace folder no longer exists"))?;
    let canon = full.canonicalize().map_err(|_| AppError::not_found("no such file or folder"))?;
    if !canon.starts_with(&canon_root) {
        return Err(AppError::bad("path is outside the workspace"));
    }
    Ok(canon)
}

/// `git status` as (path, XY code) pairs; rename sources are skipped.
pub(crate) async fn status_codes(root: &std::path::Path) -> Vec<(String, String)> {
    let Ok(out) = git_in(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"], None).await else { return vec![] };
    let mut v = Vec::new();
    let mut it = out.split('\0').filter(|x| !x.is_empty());
    while let Some(e) = it.next() {
        if e.len() < 4 {
            continue;
        }
        let code = e[..2].to_string();
        let path = e[3..].to_string();
        if code.starts_with('R') || code.starts_with('C') {
            it.next();
        }
        v.push((path, code));
    }
    v
}

fn short_status(code: &str) -> &'static str {
    let c = code.as_bytes();
    match (c[0], c[1]) {
        (b'?', _) => "U",
        (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => "C",
        (b'A', _) => "A",
        (b'D', _) | (_, b'D') => "D",
        (b'R', _) => "R",
        _ => "M",
    }
}

#[derive(serde::Serialize)]
struct TreeEntry {
    name: String,
    path: String,
    dir: bool,
    status: Option<&'static str>,
    ignored: bool,
}

async fn ws_tree(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<RelPath>) -> R<Vec<TreeEntry>> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let root = std::path::PathBuf::from(&w.path);
    let dir = ws_join(&root, &q.path)?;
    if !dir.is_dir() {
        return Err(AppError::bad("not a folder"));
    }
    let prefix = q.path.trim_matches('/').to_string();
    let rel = |name: &str| if prefix.is_empty() { name.to_string() } else { format!("{prefix}/{name}") };
    let mut entries: Vec<TreeEntry> = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| AppError::bad(e.to_string()))?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        entries.push(TreeEntry { path: rel(&name), name, dir, status: None, ignored: false });
    }
    // git status: a folder shows the strongest status of anything inside it.
    let codes = status_codes(&root).await;
    for en in entries.iter_mut() {
        let mut st: Option<&'static str> = None;
        for (p, c) in &codes {
            let hit = if en.dir { p.starts_with(&format!("{}/", en.path)) } else { *p == en.path };
            if hit {
                let x = short_status(c);
                st = Some(match (st, x) {
                    (Some("C"), _) | (_, "C") => "C",
                    (None, x) => x,
                    (Some(a), x) if a == x => a,
                    _ => "M",
                });
            }
        }
        en.status = st;
    }
    // Ignored entries (node_modules, target…) are listed but dimmed.
    if !entries.is_empty() {
        use tokio::io::AsyncWriteExt;
        if let Ok(mut child) = tokio::process::Command::new("git")
            .args(["check-ignore", "--stdin"])
            .current_dir(&root)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            let input: String = entries.iter().map(|e| format!("{}\n", e.path)).collect();
            if let Some(mut si) = child.stdin.take() {
                let _ = si.write_all(input.as_bytes()).await;
            }
            if let Ok(out) = child.wait_with_output().await {
                let ign: std::collections::HashSet<String> = String::from_utf8_lossy(&out.stdout).lines().map(|l| l.trim_end_matches('/').to_string()).collect();
                for e in entries.iter_mut() {
                    e.ignored = ign.contains(&e.path);
                }
            }
        }
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(Json(entries))
}

#[derive(serde::Serialize)]
struct FileContent {
    path: String,
    content: String,
    binary: bool,
    truncated: bool,
    size: u64,
    /// Whole UTF-8 text file: can be edited without changing anything else in it.
    editable: bool,
    version: String,
}

async fn ws_file(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<RelPath>) -> R<FileContent> {
    const MAX: usize = crate::repo::MAX_EDIT;
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let f = ws_join(std::path::Path::new(&w.path), &q.path)?;
    if !f.is_file() {
        return Err(AppError::bad("not a file"));
    }
    let meta = f.metadata().map_err(|e| AppError::bad(e.to_string()))?;
    let (size, version) = (meta.len(), crate::repo::version(&meta));
    let mut bytes = std::fs::read(&f).map_err(|e| AppError::bad(e.to_string()))?;
    let binary = bytes.iter().take(8192).any(|b| *b == 0);
    let truncated = bytes.len() > MAX;
    bytes.truncate(MAX);
    let editable = s.local && !binary && !truncated && std::str::from_utf8(&bytes).is_ok();
    let content = if binary { String::new() } else { String::from_utf8_lossy(&bytes).into_owned() };
    Ok(Json(FileContent { path: q.path, content, binary, truncated, size, editable, version }))
}

#[derive(serde::Serialize)]
struct ScmChange {
    path: String,
    status: &'static str,
    staged: bool,
    unstaged: bool,
}

#[derive(serde::Serialize)]
struct ScmState {
    branch: String,
    base: String,
    ahead: u32,
    behind: u32,
    upstream: Option<String>,
    changes: Vec<ScmChange>,
    last_commit: Option<String>,
    /// Commits to push to / pull from the upstream branch.
    to_push: u32,
    to_pull: u32,
}

async fn ahead_behind(root: &std::path::Path, base: &str) -> (u32, u32) {
    let Ok(out) = git_in(root, &["rev-list", "--left-right", "--count", &format!("{base}...HEAD")], None).await else { return (0, 0) };
    let mut it = out.split_whitespace().map(|x| x.parse::<u32>().unwrap_or(0));
    let behind = it.next().unwrap_or(0);
    let ahead = it.next().unwrap_or(0);
    (ahead, behind)
}

async fn ws_scm(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<ScmState> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let root = std::path::PathBuf::from(&w.path);
    if !root.is_dir() {
        return Err(AppError::not_found("the workspace folder no longer exists"));
    }
    let branch = git_in(&root, &["rev-parse", "--abbrev-ref", "HEAD"], None).await.map(|b| b.trim().to_string()).unwrap_or_else(|_| w.ws.branch.clone());
    let upstream = git_in(&root, &["rev-parse", "--abbrev-ref", "@{u}"], None).await.ok().map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
    let base = w.ws.base_branch.clone();
    let (ahead, behind) = if branch == base { (0, 0) } else { ahead_behind(&root, &base).await };
    let changes = status_codes(&root)
        .await
        .into_iter()
        .map(|(path, c)| {
            let (status, b) = (short_status(&c), c.as_bytes());
            // A conflicted file counts as unstaged until it is staged as resolved.
            let staged = status != "C" && !matches!(b[0], b' ' | b'?');
            ScmChange { status, staged, unstaged: status == "C" || b[1] != b' ', path }
        })
        .collect();
    let (to_push, to_pull) = if upstream.is_some() { ahead_behind(&root, "@{u}").await } else { (0, 0) };
    let last_commit = git_in(&root, &["log", "-1", "--format=%h %s (%cr)"], None).await.ok().map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
    Ok(Json(ScmState { branch, base, ahead, behind, upstream, changes, last_commit, to_push, to_pull }))
}

#[derive(serde::Serialize)]
struct Check {
    id: &'static str,
    label: &'static str,
    /// ok | warn | fail | none
    state: &'static str,
    detail: String,
}

async fn ws_checks(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>) -> R<Vec<Check>> {
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let root = std::path::PathBuf::from(&w.path);
    if !root.is_dir() {
        return Err(AppError::not_found("the workspace folder no longer exists"));
    }
    let codes = status_codes(&root).await;
    let conflicts = codes.iter().filter(|(_, c)| short_status(c) == "C").count();
    let mut v = vec![
        Check {
            id: "conflicts",
            label: "Merge conflicts",
            state: if conflicts > 0 { "fail" } else { "ok" },
            detail: if conflicts > 0 { format!("{conflicts} file(s) with unresolved conflicts") } else { "No conflicts".into() },
        },
        Check {
            id: "clean",
            label: "Uncommitted changes",
            state: if codes.is_empty() { "ok" } else { "warn" },
            detail: if codes.is_empty() { "Working tree clean".into() } else { format!("{} file(s) changed", codes.len()) },
        },
    ];
    let ws_check = git_in(&root, &["diff", "--check", "HEAD"], None).await;
    let ws_lines = match &ws_check {
        Ok(o) => o.lines().filter(|l| !l.starts_with('+') && !l.starts_with('-')).count(),
        Err(e) => e.to_string().lines().filter(|l| l.contains(':')).count(),
    };
    v.push(Check {
        id: "whitespace",
        label: "Whitespace / conflict markers",
        state: if ws_lines > 0 { "warn" } else { "ok" },
        detail: if ws_lines > 0 { format!("Problems on {ws_lines} line(s) (git diff --check)") } else { "No problems".into() },
    });
    if w.ws.branch != w.ws.base_branch {
        let (ahead, behind) = ahead_behind(&root, &w.ws.base_branch).await;
        v.push(Check {
            id: "base",
            label: "Up to date with main branch",
            state: if behind > 0 { "warn" } else { "ok" },
            detail: format!("{behind} commit(s) behind and {ahead} ahead of {}", w.ws.base_branch),
        });
    }
    v.push(match &p.test_command {
        Some(c) => Check { id: "tests", label: "Tests", state: "none", detail: c.clone() },
        None => Check { id: "tests", label: "Tests", state: "none", detail: String::new() },
    });
    Ok(Json(v))
}

#[derive(serde::Serialize)]
struct TestRun {
    command: String,
    ok: bool,
    exit_code: Option<i32>,
    output: String,
    duration_ms: u64,
    timed_out: bool,
}

async fn ws_run_tests(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>) -> R<TestRun> {
    local_only(&s)?;
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    let p = s.db.project(w.ws.project_id)?.ok_or_else(|| AppError::not_found("project not found"))?;
    let command = p.test_command.clone().ok_or_else(|| AppError::bad("This project has no test command. Add one in the project settings."))?;
    let start = std::time::Instant::now();
    let child = tokio::process::Command::new("sh")
        .arg("-c")
        .arg(format!("{command} 2>&1"))
        .current_dir(&w.path)
        .env("PWD", &w.path)
        .env("CI", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| AppError::bad(format!("could not start the test command: {e}")))?;
    let res = tokio::time::timeout(std::time::Duration::from_secs(600), child.wait_with_output()).await;
    let (ok, exit_code, out, timed_out) = match res {
        Ok(Ok(o)) => (o.status.success(), o.status.code(), String::from_utf8_lossy(&o.stdout).into_owned(), false),
        Ok(Err(e)) => (false, None, e.to_string(), false),
        Err(_) => (false, None, "Did not finish in 10 minutes; stopped.".into(), true),
    };
    const KEEP: usize = 40_000;
    let output = if out.len() > KEEP {
        let mut cut = out.len() - KEEP;
        while !out.is_char_boundary(cut) {
            cut += 1;
        }
        format!("…\n{}", &out[cut..])
    } else {
        out
    };
    s.db.audit(Some(a.user.id), Some(p.id), None, "tests_run", &json!({"workspace_id": id, "ok": ok}));
    Ok(Json(TestRun { command, ok, exit_code, output, duration_ms: start.elapsed().as_millis() as u64, timed_out }))
}


// ───────────────────────────── local: agent overrides / editors ─────────────────────────────

async fn get_agent_settings(State(s): State<AppState>, _a: AuthUser, Path(id): Path<String>) -> R<AgentOverride> {
    local_only(&s)?;
    if !crate::agents::is_known(&id) {
        return Err(AppError::not_found("unknown agent"));
    }
    Ok(Json(s.agents.agent_override(&id)))
}

async fn put_agent_settings(State(s): State<AppState>, a: AuthUser, Path(id): Path<String>, Json(mut o): Json<AgentOverride>) -> R<AgentOverride> {
    local_only(&s)?;
    if !crate::agents::is_known(&id) {
        return Err(AppError::not_found("unknown agent"));
    }
    o.command = o.command.trim().to_string();
    o.args.retain(|x| !x.trim().is_empty());
    o.env.retain(|k, _| !k.trim().is_empty());
    if o.command.starts_with('-') || o.args.len() > 40 || o.env.len() > 40 {
        return Err(AppError::bad("invalid command, arguments or environment"));
    }
    for k in o.env.keys() {
        if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || k.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return Err(AppError::bad(format!("invalid variable name: {k}")));
        }
    }
    s.agents.set_agent_override(&id, &o)?;
    s.db.audit(Some(a.user.id), None, None, "agent_settings_changed", &json!({"agent": id, "command": o.command, "args": o.args.len(), "env": o.env.keys().collect::<Vec<_>>()}));
    Ok(Json(o))
}

/// Editors and IDEs ADE can open a folder in ("Open in").
const EDITORS: &[(&str, &str, &[&str])] = &[
    ("vscode", "VS Code", &["code"]),
    ("cursor", "Cursor", &["cursor"]),
    ("windsurf", "Windsurf", &["windsurf"]),
    ("zed", "Zed", &["zed", "zeditor"]),
    ("sublime", "Sublime Text", &["subl"]),
    ("idea", "IntelliJ IDEA", &["idea", "intellij-idea-ultimate", "intellij-idea-community"]),
    ("pycharm", "PyCharm", &["pycharm", "pycharm-professional", "pycharm-community"]),
    ("webstorm", "WebStorm", &["webstorm"]),
    ("fleet", "Fleet", &["fleet"]),
];

fn editor_bin(bins: &[&str]) -> Option<std::path::PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    let mut dirs: Vec<std::path::PathBuf> = std::env::split_paths(&path).collect();
    if let Some(h) = home {
        dirs.push(h.join(".local/bin"));
    }
    dirs.extend(["/usr/local/bin", "/usr/bin", "/snap/bin", "/opt/homebrew/bin"].map(std::path::PathBuf::from));
    bins.iter().find_map(|b| dirs.iter().map(|d| d.join(b)).find(|p| p.is_file()))
}

#[derive(serde::Serialize)]
struct EditorInfo {
    id: &'static str,
    name: &'static str,
    installed: bool,
}

async fn list_editors(State(s): State<AppState>, _a: AuthUser) -> R<Vec<EditorInfo>> {
    local_only(&s)?;
    Ok(Json(EDITORS.iter().map(|(id, name, bins)| EditorInfo { id, name, installed: editor_bin(bins).is_some() }).collect()))
}

#[derive(Deserialize)]
struct OpenInReq {
    editor: String,
    workspace_id: Option<Uuid>,
    project_id: Option<Uuid>,
    /// A file inside the workspace (relative), opened in the editor.
    file: Option<String>,
}

async fn open_in(State(s): State<AppState>, _a: AuthUser, Json(r): Json<OpenInReq>) -> Result<StatusCode, AppError> {
    local_only(&s)?;
    let dir = match (r.workspace_id, r.project_id) {
        (Some(w), _) => s.db.workspace(w)?.ok_or_else(|| AppError::not_found("workspace not found"))?.path,
        (None, Some(p)) => s.db.project(p)?.ok_or_else(|| AppError::not_found("project not found"))?.repo_url,
        _ => return Err(AppError::bad("workspace_id or project_id is required")),
    };
    let dir = std::path::PathBuf::from(dir);
    if !dir.is_dir() {
        return Err(AppError::not_found("the folder no longer exists"));
    }
    let (_, name, bins) = EDITORS.iter().find(|e| e.0 == r.editor).ok_or_else(|| AppError::bad("unknown editor"))?;
    let bin = editor_bin(bins).ok_or_else(|| AppError::bad(format!("{name} was not found on this computer")))?;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg(&dir);
    if let Some(f) = r.file.as_deref().filter(|f| !f.is_empty()) {
        cmd.arg(ws_join(&dir, f)?);
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| AppError::bad(format!("could not start {name}: {e}")))?;
    Ok(StatusCode::NO_CONTENT)
}
