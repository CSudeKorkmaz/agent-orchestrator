//! Working in a workspace by hand (local mode): staging, discarding, pulling,
//! commit history, editing files and searching the project.

use crate::api::{local_only, ws_join, AppError, AppState};
use crate::auth::AuthUser;
use ade_agent::checkpoint::git;
use ade_protocol::{DiffFile, DiffResponse};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Component, Path as FsPath, PathBuf};
use uuid::Uuid;

type R<T> = Result<Json<T>, AppError>;

/// Largest file the editor opens and saves.
pub const MAX_EDIT: usize = 512 * 1024;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/workspaces/{id}/git", post(git_action))
        .route("/v1/workspaces/{id}/log", get(log))
        .route("/v1/workspaces/{id}/commits/{sha}", get(commit_diff))
        .route("/v1/workspaces/{id}/file-diff", get(file_diff))
        .route("/v1/workspaces/{id}/save", post(save_file))
        .route("/v1/workspaces/{id}/fs", post(fs_op))
        .route("/v1/workspaces/{id}/search", get(search))
}

/// The workspace's folder and project, for local mode only.
fn root_of(s: &AppState, id: Uuid) -> Result<(PathBuf, Uuid), AppError> {
    local_only(s)?;
    let w = s.db.workspace(id)?.ok_or_else(|| AppError::not_found("workspace not found"))?;
    if w.ws.archived {
        return Err(AppError::conflict("workspace is archived"));
    }
    let root = PathBuf::from(&w.path);
    if !root.is_dir() {
        return Err(AppError::not_found("the workspace folder no longer exists"));
    }
    Ok((root, w.ws.project_id))
}

fn git_err(e: anyhow::Error) -> AppError {
    AppError::bad(format!("{e:#}"))
}

// ───────────────────────────── git actions ─────────────────────────────

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum GitAction {
    /// Empty `paths`: everything.
    Stage { #[serde(default)] paths: Vec<String> },
    Unstage { #[serde(default)] paths: Vec<String> },
    /// Throws away unstaged changes; new files are deleted.
    Discard { paths: Vec<String> },
    Fetch,
    Pull { #[serde(default)] mode: PullMode },
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum PullMode {
    #[default]
    Ff,
    Merge,
    Rebase,
}

#[derive(Serialize)]
struct GitResult {
    message: String,
}

/// `git <args> -- <paths>`, with paths taken literally (no globs).
async fn git_paths(root: &FsPath, args: &[&str], paths: &[String]) -> Result<String, AppError> {
    let mut v = vec!["--literal-pathspecs"];
    v.extend_from_slice(args);
    v.push("--");
    v.extend(paths.iter().map(String::as_str));
    git(root, &v, None).await.map_err(git_err)
}

async fn in_progress(root: &FsPath) -> Option<&'static str> {
    for (r, what) in [("MERGE_HEAD", "merge"), ("REBASE_HEAD", "rebase"), ("CHERRY_PICK_HEAD", "cherry-pick")] {
        if git(root, &["rev-parse", "--verify", "--quiet", r], None).await.is_ok() {
            return Some(what);
        }
    }
    None
}

async fn git_action(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(act): Json<GitAction>) -> R<GitResult> {
    let (root, pid) = root_of(&s, id)?;
    if matches!(act, GitAction::Discard { .. } | GitAction::Pull { .. }) && (s.runs.workspace_busy(id) || s.agents.is_working(id)) {
        return Err(AppError::conflict("an agent is running in this workspace"));
    }
    let all = vec![".".to_string()];
    let (name, message) = match act {
        GitAction::Stage { paths } => {
            git_paths(&root, &["add", "-A"], if paths.is_empty() { &all } else { &paths }).await?;
            ("stage", String::new())
        }
        GitAction::Unstage { paths } => {
            git_paths(&root, &["reset", "-q"], if paths.is_empty() { &all } else { &paths }).await?;
            ("unstage", String::new())
        }
        GitAction::Discard { paths } => {
            if paths.is_empty() {
                return Err(AppError::bad("no files given"));
            }
            let (mut new, mut tracked) = (vec![], vec![]);
            for p in paths {
                let known = git_paths(&root, &["ls-files", "--error-unmatch"], std::slice::from_ref(&p)).await.is_ok();
                if known { tracked.push(p) } else { new.push(p) }
            }
            if !tracked.is_empty() {
                git_paths(&root, &["restore", "--worktree"], &tracked).await?;
            }
            if !new.is_empty() {
                git_paths(&root, &["clean", "-fdq"], &new).await?;
            }
            ("discard", String::new())
        }
        GitAction::Fetch => {
            git(&root, &["fetch", "--prune"], None).await.map_err(git_err)?;
            ("fetch", String::new())
        }
        GitAction::Pull { mode } => {
            // Aborting below must never end a merge the user started.
            if let Some(what) = in_progress(&root).await {
                return Err(AppError::conflict(format!("a {what} is in progress; finish or abort it first")));
            }
            if git(&root, &["rev-parse", "--abbrev-ref", "@{u}"], None).await.is_err() {
                return Err(AppError::bad("no-upstream"));
            }
            let before = git(&root, &["rev-parse", "HEAD"], None).await.map_err(git_err)?;
            let args: &[&str] = match mode {
                PullMode::Ff => &["pull", "--ff-only"],
                PullMode::Merge => &["pull", "--no-rebase", "--no-edit"],
                PullMode::Rebase => &["pull", "--rebase"],
            };
            if let Err(e) = git(&root, args, None).await {
                match in_progress(&root).await {
                    Some("merge") => drop(git(&root, &["merge", "--abort"], None).await),
                    Some("rebase") => drop(git(&root, &["rebase", "--abort"], None).await),
                    _ => {
                        let counts = git(&root, &["rev-list", "--left-right", "--count", "HEAD...@{u}"], None).await.unwrap_or_default();
                        let mut n = counts.split_whitespace().map(|x| x.parse::<u32>().unwrap_or(0));
                        if mode == PullMode::Ff && n.next().unwrap_or(0) > 0 && n.next().unwrap_or(0) > 0 {
                            return Err(AppError::conflict("diverged"));
                        }
                        return Err(git_err(e));
                    }
                }
                return Err(AppError::conflict("pull-conflict"));
            }
            let n = git(&root, &["rev-list", "--count", &format!("{}..HEAD", before.trim())], None).await.unwrap_or_default();
            ("pull", n.trim().to_string())
        }
    };
    if name != "stage" && name != "unstage" {
        s.db.audit(Some(a.user.id), Some(pid), None, &format!("git_{name}"), &json!({"workspace_id": id}));
    }
    Ok(Json(GitResult { message }))
}

// ───────────────────────────── history and diffs ─────────────────────────────

#[derive(Serialize)]
struct Commit {
    sha: String,
    short: String,
    subject: String,
    author: String,
    when: String,
    /// Not on any remote yet.
    local: bool,
}

#[derive(Deserialize)]
struct LogQ {
    #[serde(default)]
    skip: usize,
}

async fn log(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<LogQ>) -> R<Vec<Commit>> {
    let (root, _) = root_of(&s, id)?;
    let skip = format!("--skip={}", q.skip);
    // A repository without commits has no log.
    let out = git(&root, &["log", "-n", "50", &skip, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI"], None).await.unwrap_or_default();
    let unpushed = git(&root, &["rev-list", "-n", "2000", "HEAD", "--not", "--remotes"], None).await.unwrap_or_default();
    let unpushed: std::collections::HashSet<&str> = unpushed.lines().collect();
    Ok(Json(
        out.lines()
            .filter_map(|l| {
                let mut f = l.split('\x1f').map(str::to_string);
                let sha = f.next()?;
                Some(Commit { local: unpushed.contains(sha.as_str()), sha, short: f.next()?, subject: f.next()?, author: f.next()?, when: f.next()? })
            })
            .collect(),
    ))
}

fn cap(mut d: String) -> String {
    const MAX: usize = 1_000_000;
    if d.len() > MAX {
        let cut = (0..=MAX).rev().find(|i| d.is_char_boundary(*i)).unwrap_or(0);
        d.truncate(cut);
    }
    d
}

/// Turns `--numstat -z` output (no renames) into files.
fn numstat(out: &str) -> Vec<DiffFile> {
    out.split('\0')
        .filter_map(|l| {
            let mut it = l.trim_start_matches('\n').splitn(3, '\t');
            let (a, d, p) = (it.next()?, it.next()?, it.next()?);
            Some(DiffFile { path: p.into(), status: "M".into(), additions: a.parse().unwrap_or(0), deletions: d.parse().unwrap_or(0) })
        })
        .collect()
}

async fn commit_diff(State(s): State<AppState>, _a: AuthUser, Path((id, sha)): Path<(Uuid, String)>) -> R<DiffResponse> {
    let (root, _) = root_of(&s, id)?;
    if sha.len() < 7 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(AppError::bad("invalid commit"));
    }
    let show = |x: &'static str| {
        let (root, sha) = (root.clone(), sha.clone());
        async move { git(&root, &["show", "--format=", "--no-color", "--no-renames", "--first-parent", "-m", x, &sha], None).await.map_err(git_err) }
    };
    let files = numstat(&git(&root, &["show", "--format=", "--no-renames", "--first-parent", "-m", "--numstat", "-z", &sha], None).await.map_err(git_err)?);
    Ok(Json(DiffResponse { stat: show("--stat").await?, diff: cap(show("--patch").await?), files, base: format!("{sha}^"), ai_lines: Default::default() }))
}

#[derive(Deserialize)]
struct FileDiffQ {
    path: String,
    /// Index vs HEAD instead of working tree vs index.
    #[serde(default)]
    staged: bool,
}

async fn file_diff(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<FileDiffQ>) -> R<DiffResponse> {
    let (root, _) = root_of(&s, id)?;
    let p = std::slice::from_ref(&q.path);
    let known = git_paths(&root, &["ls-files", "--error-unmatch"], p).await.is_ok();
    let diff = if q.staged {
        git_paths(&root, &["diff", "--no-color", "--no-renames", "--cached"], p).await?
    } else if known {
        git_paths(&root, &["diff", "--no-color", "--no-renames"], p).await?
    } else {
        // A new file: everything is added. `--no-index` exits 1 when there are differences.
        ws_join(&root, &q.path)?;
        let out = tokio::process::Command::new("git")
            .args(["diff", "--no-color", "--no-index", "--", "/dev/null", &q.path])
            .current_dir(&root)
            .output()
            .await
            .map_err(|e| AppError::bad(e.to_string()))?;
        String::from_utf8_lossy(&out.stdout).into_owned()
    };
    Ok(Json(DiffResponse { stat: String::new(), diff: cap(diff), files: vec![], base: String::new(), ai_lines: Default::default() }))
}

// ───────────────────────────── files ─────────────────────────────

/// Changes whenever the file does (size and modification time).
pub fn version(m: &std::fs::Metadata) -> String {
    let t = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{}-{t}", m.len())
}

/// A path for something that may not exist yet: its parent must be inside the
/// workspace, and git's own folder is off limits.
fn new_path(root: &FsPath, rel: &str) -> Result<PathBuf, AppError> {
    let rel = rel.trim_matches('/');
    let p = FsPath::new(rel);
    if rel.is_empty() || p.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(AppError::bad("invalid path"));
    }
    if p.components().any(|c| c.as_os_str().eq_ignore_ascii_case(".git")) {
        return Err(AppError::bad("git's own files cannot be changed here"));
    }
    let parent = p.parent().map(|x| x.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(ws_join(root, &parent)?.join(p.file_name().unwrap()))
}

#[derive(Deserialize)]
struct SaveFile {
    path: String,
    content: String,
    /// Version the edit started from; a different one on disk is refused. None: overwrite.
    version: Option<String>,
}

#[derive(Serialize)]
struct Saved {
    version: String,
}

async fn save_file(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(r): Json<SaveFile>) -> R<Saved> {
    let (root, pid) = root_of(&s, id)?;
    new_path(&root, &r.path)?;
    let f = ws_join(&root, &r.path)?;
    if f.strip_prefix(root.canonicalize().unwrap_or_else(|_| root.clone())).is_ok_and(|x| x.starts_with(".git")) {
        return Err(AppError::bad("git's own files cannot be changed here"));
    }
    let io = |e: std::io::Error| AppError::bad(e.to_string());
    let m = f.metadata().map_err(io)?;
    if !m.is_file() {
        return Err(AppError::bad("not a file"));
    }
    if r.version.is_some_and(|v| v != version(&m)) {
        return Err(AppError::conflict("changed-on-disk"));
    }
    std::fs::write(&f, r.content).map_err(io)?;
    s.db.audit(Some(a.user.id), Some(pid), None, "file_saved", &json!({"workspace_id": id, "path": r.path}));
    Ok(Json(Saved { version: version(&f.metadata().map_err(io)?) }))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum FsOp {
    NewFile { path: String },
    NewFolder { path: String },
    Rename { path: String, to: String },
    /// Moves to the system trash; `permanent` deletes.
    Delete { path: String, #[serde(default)] permanent: bool },
}

async fn fs_op(State(s): State<AppState>, a: AuthUser, Path(id): Path<Uuid>, Json(op): Json<FsOp>) -> Result<StatusCode, AppError> {
    let (root, pid) = root_of(&s, id)?;
    let io = |e: std::io::Error| AppError::bad(e.to_string());
    let exists = |p: &FsPath| p.symlink_metadata().is_ok();
    let (what, path) = match op {
        FsOp::NewFile { path } => {
            let p = new_path(&root, &path)?;
            std::fs::OpenOptions::new().write(true).create_new(true).open(&p).map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists { AppError::conflict("already-exists") } else { io(e) }
            })?;
            ("created", path)
        }
        FsOp::NewFolder { path } => {
            let p = new_path(&root, &path)?;
            if exists(&p) {
                return Err(AppError::conflict("already-exists"));
            }
            std::fs::create_dir(&p).map_err(io)?;
            ("created", path)
        }
        FsOp::Rename { path, to } => {
            let (from, dest) = (new_path(&root, &path)?, new_path(&root, &to)?);
            if !exists(&from) {
                return Err(AppError::not_found("no such file or folder"));
            }
            if exists(&dest) {
                return Err(AppError::conflict("already-exists"));
            }
            std::fs::rename(&from, &dest).map_err(io)?;
            ("renamed", path)
        }
        FsOp::Delete { path, permanent } => {
            let p = new_path(&root, &path)?;
            let m = p.symlink_metadata().map_err(|_| AppError::not_found("no such file or folder"))?;
            if permanent {
                if m.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) }.map_err(io)?;
            } else {
                let q = p.clone();
                tokio::task::spawn_blocking(move || trash::delete(q))
                    .await
                    .map_err(|e| AppError::bad(e.to_string()))?
                    .map_err(|e| AppError::bad(format!("trash-failed: {e}")))?;
            }
            ("deleted", path)
        }
    };
    s.db.audit(Some(a.user.id), Some(pid), None, &format!("file_{what}"), &json!({"workspace_id": id, "path": path}));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SearchQ {
    q: String,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    case: bool,
}

#[derive(Serialize)]
struct Hit {
    path: String,
    line: u32,
    text: String,
}

#[derive(Serialize)]
struct SearchResult {
    hits: Vec<Hit>,
    truncated: bool,
}

const MAX_HITS: usize = 500;

/// Parses `git grep -z -n`: `path \0 line \0 text \n`.
fn parse_hits(out: &str) -> SearchResult {
    let mut hits = Vec::new();
    for l in out.split('\n') {
        let mut it = l.splitn(3, '\0');
        let (Some(p), Some(n), Some(t)) = (it.next(), it.next(), it.next()) else { continue };
        if hits.len() == MAX_HITS {
            return SearchResult { hits, truncated: true };
        }
        hits.push(Hit { path: p.into(), line: n.parse().unwrap_or(1), text: t.trim().chars().take(240).collect() });
    }
    SearchResult { hits, truncated: false }
}

async fn search(State(s): State<AppState>, _a: AuthUser, Path(id): Path<Uuid>, Query(q): Query<SearchQ>) -> R<SearchResult> {
    let (root, _) = root_of(&s, id)?;
    if q.q.is_empty() || q.q.contains('\n') {
        return Ok(Json(SearchResult { hits: vec![], truncated: false }));
    }
    let mut c = tokio::process::Command::new("git");
    c.args(["grep", "-z", "-n", "-I", "--no-color", "--untracked", "--max-count=50", if q.regex { "-E" } else { "-F" }]);
    if !q.case {
        c.arg("-i");
    }
    c.args(["-e", &q.q]).current_dir(&root).kill_on_drop(true);
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), c.output())
        .await
        .map_err(|_| AppError::bad("search took too long"))?
        .map_err(|e| AppError::bad(e.to_string()))?;
    // 1: nothing found; anything else is an error (such as a bad pattern).
    if !out.status.success() && out.status.code() != Some(1) {
        return Err(AppError::bad(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(Json(parse_hits(&String::from_utf8_lossy(&out.stdout))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hits_and_numstat() {
        let r = parse_hits("a/b.txt\x002\x00  foo: bar\nc:d.rs\x0010\x00x\n");
        assert_eq!(r.hits.len(), 2);
        assert_eq!((r.hits[0].path.as_str(), r.hits[0].line, r.hits[0].text.as_str()), ("a/b.txt", 2, "foo: bar"));
        assert_eq!(r.hits[1].path, "c:d.rs");
        let f = numstat("3\t1\ta.txt\0-\t-\tb.png\0");
        assert_eq!((f.len(), f[0].additions, f[0].deletions, f[1].additions), (2, 3, 1, 0));
    }

    #[test]
    fn new_paths_stay_inside() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join("src")).unwrap();
        assert!(new_path(d.path(), "src/new.rs").is_ok());
        for bad in ["", "../x", "src/../../x", ".git/config", "src/.GIT/x", "missing/x"] {
            assert!(new_path(d.path(), bad).is_err(), "{bad}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/tmp", d.path().join("out")).unwrap();
            assert!(new_path(d.path(), "out/x").is_err());
        }
    }
}
