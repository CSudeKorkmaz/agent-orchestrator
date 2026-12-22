//! Local mode only: browse folders on this computer, clone a repository,
//! create a new project folder, and give a bot its own folder.

use ade_agent::checkpoint::git;
use ade_protocol::*;
use anyhow::{bail, Context};
use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// `~/x` → `$HOME/x`; must end up absolute.
pub fn expand(raw: &str) -> anyhow::Result<PathBuf> {
    let raw = raw.trim();
    let p = if raw == "~" {
        home()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home().join(rest)
    } else {
        PathBuf::from(raw)
    };
    if !p.is_absolute() {
        bail!("give a full path (for example ~/projects/app)");
    }
    Ok(p)
}

pub fn list_dir(raw: Option<&str>) -> anyhow::Result<DirListing> {
    let dir = match raw.filter(|r| !r.trim().is_empty()) {
        Some(r) => expand(r)?,
        None => home(),
    };
    let dir = dir.canonicalize().with_context(|| format!("folder not found: {}", dir.display()))?;
    let mut entries = Vec::new();
    for e in std::fs::read_dir(&dir).with_context(|| format!("cannot read {}", dir.display()))?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = e.path();
        if !path.is_dir() {
            continue;
        }
        entries.push(DirEntry { is_git: path.join(".git").exists(), name, path: path.to_string_lossy().into_owned() });
    }
    entries.sort_by_key(|e| e.name.to_lowercase());
    Ok(DirListing {
        parent: dir.parent().map(|p| p.to_string_lossy().into_owned()),
        is_git: dir.join(".git").exists(),
        path: dir.to_string_lossy().into_owned(),
        home: home().to_string_lossy().into_owned(),
        entries,
    })
}

/// A folder name from free text: letters, digits, `-`, `_`, `.`.
pub fn folder_name(s: &str) -> String {
    let n: String = s
        .trim()
        .chars()
        .map(|c| if c.is_alphanumeric() || "-_.".contains(c) { c } else { '-' })
        .collect();
    n.trim_matches(|c| c == '-' || c == '.').to_string()
}

/// Repo name from a clone URL: `https://x/y/app.git` → `app`.
pub fn repo_name(url: &str) -> String {
    let last = url.trim().trim_end_matches('/').rsplit(['/', ':']).next().unwrap_or("");
    folder_name(last.trim_end_matches(".git"))
}

pub async fn clone(req: &CloneProject) -> anyhow::Result<PathBuf> {
    let url = req.url.trim();
    let ok = url.starts_with("https://") || url.starts_with("http://") || url.starts_with("ssh://") || url.starts_with("git@") || url.starts_with("file://");
    if !ok || url.starts_with('-') {
        bail!("enter a git URL (https://…, ssh://… or git@host:owner/repo.git)");
    }
    let parent = expand(&req.parent)?;
    std::fs::create_dir_all(&parent).with_context(|| format!("cannot create {}", parent.display()))?;
    let name = req.folder.as_deref().map(folder_name).filter(|n| !n.is_empty()).unwrap_or_else(|| repo_name(url));
    if name.is_empty() {
        bail!("could not pick a folder name from the URL; enter one");
    }
    let dest = parent.join(&name);
    if dest.exists() && std::fs::read_dir(&dest).map(|mut d| d.next().is_some()).unwrap_or(true) {
        bail!("{} already exists and is not empty", dest.display());
    }
    let out = tokio::process::Command::new("git")
        .args(["clone", "--", url])
        .arg(&dest)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await
        .context("git clone")?;
    if !out.status.success() {
        bail!("git clone failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(dest)
}

/// A new folder with `git init`, a README and a first commit (in the user's
/// own git name when set).
pub async fn create_repo(dir: &Path, title: &str, readme: &str) -> anyhow::Result<()> {
    if dir.exists() && std::fs::read_dir(dir).map(|mut d| d.next().is_some()).unwrap_or(true) {
        bail!("{} already exists and is not empty", dir.display());
    }
    std::fs::create_dir_all(dir).with_context(|| format!("cannot create {}", dir.display()))?;
    let run = |args: Vec<&str>| {
        let mut c = tokio::process::Command::new("git");
        c.args(args).current_dir(dir).env("GIT_TERMINAL_PROMPT", "0");
        c
    };
    let out = run(vec!["init", "-q", "-b", "main"]).output().await.context("git init")?;
    if !out.status.success() {
        bail!("git init failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    std::fs::write(dir.join("README.md"), format!("# {title}\n\n{readme}"))?;
    run(vec!["add", "-A"]).output().await?;
    let out = run(vec!["commit", "-q", "-m", "Initial commit"]).output().await?;
    if !out.status.success() {
        // No git identity configured: commit as ADE.
        git(dir, &["commit", "-q", "-m", "Initial commit"], None).await?;
    }
    Ok(())
}
