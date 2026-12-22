//! Bare-repo cache per project + one git worktree per workspace.
//!
//! `git worktree add/remove` writes shared metadata in the bare repo, so those
//! operations are serialized per project. Work inside a worktree needs no lock.

use ade_agent::checkpoint::git;
use ade_protocol::Project;
use anyhow::{bail, Context};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

pub struct WorktreeManager {
    data_dir: PathBuf,
    /// Local mode: worktrees of a local repository are added to that repository
    /// itself (its branches, its remotes) and live under `<root>/worktrees`.
    local: bool,
    root: Option<PathBuf>,
    locks: Mutex<HashMap<Uuid, Arc<tokio::sync::Mutex<()>>>>,
    /// Held while a worktree and its database row are added or removed together,
    /// so the worktree scan never sees one without the other.
    pub registry: tokio::sync::Mutex<()>,
    /// One scan at a time: two would both add the same worktree.
    pub scanning: tokio::sync::Mutex<()>,
}

/// Lowercase ASCII slug for folder and branch names.
/// False for a freshly `git init`-ed repository (no commit on any branch).
pub async fn has_commits(repo: &std::path::Path) -> bool {
    git(repo, &["rev-list", "-n", "1", "--all"], None).await.map(|o| !o.trim().is_empty()).unwrap_or(false)
}

pub fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars().flat_map(|c| c.to_lowercase()) {
        let c = match c {
            'ı' => 'i', 'ğ' => 'g', 'ü' => 'u', 'ş' => 's', 'ö' => 'o', 'ç' => 'c',
            c if c.is_ascii_alphanumeric() => c,
            _ => '-',
        };
        if c == '-' && (out.is_empty() || out.ends_with('-')) {
            continue;
        }
        out.push(c);
    }
    let out: String = out.trim_end_matches('-').chars().take(40).collect();
    if out.is_empty() { "workspace".into() } else { out }
}

impl WorktreeManager {
    pub fn new(data_dir: &Path, local: bool, root: Option<PathBuf>) -> Self {
        Self { data_dir: data_dir.into(), local, root, locks: Mutex::default(), registry: Default::default(), scanning: Default::default() }
    }

    /// The repository worktrees are added to: the user's own clone (local mode,
    /// local path) or ADE's bare cache.
    pub fn repo_dir(&self, p: &Project) -> PathBuf {
        if let Some(dir) = self.local_repo(p) {
            return dir;
        }
        self.cache_path(p.id)
    }

    /// The workspace is the repository's main folder itself (not a worktree).
    pub fn is_main_folder(&self, p: &Project, path: &Path) -> bool {
        self.local_repo(p).is_some_and(|r| r == path)
    }

    pub fn is_local_repo(&self, p: &Project) -> bool {
        self.local_repo(p).is_some()
    }

    /// The `origin` URL of a local repository (for push and PR links).
    pub async fn origin_url(&self, p: &Project) -> Option<String> {
        let repo = self.local_repo(p)?;
        git(&repo, &["remote", "get-url", "origin"], None).await.ok().map(|u| u.trim().to_string()).filter(|u| !u.is_empty())
    }

    /// Merges the workspace branch into `base` of a local repository. `base`
    /// must be checked out (and clean) in the main folder, or not checked out
    /// anywhere (then only a fast-forward is done).
    pub async fn merge_local(&self, p: &Project, wt: &Path, branch: &str, base: &str) -> anyhow::Result<(String, &'static str)> {
        let repo = self.local_repo(p).context("not a local repository")?;
        if !git(wt, &["status", "--porcelain"], None).await?.trim().is_empty() {
            bail!("commit the workspace's changes first");
        }
        let lock = self.lock(p.id);
        let _g = lock.lock().await;
        let base_ref = format!("refs/heads/{base}");
        let base_commit = git(&repo, &["rev-parse", &base_ref], None).await?.trim().to_string();
        let head = git(wt, &["rev-parse", "HEAD"], None).await?.trim().to_string();
        if git(&repo, &["merge-base", "--is-ancestor", &head, &base_commit], None).await.is_ok() {
            bail!("nothing to merge: '{base}' already contains this branch");
        }
        let current = git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"], None).await?.trim().to_string();
        if current == base {
            if !git(&repo, &["status", "--porcelain", "--untracked-files=no"], None).await?.trim().is_empty() {
                bail!("'{base}' has uncommitted changes in {}; commit or stash them first", repo.display());
            }
            let ff = git(&repo, &["merge-base", "--is-ancestor", &base_commit, &head], None).await.is_ok();
            if let Err(e) = git(&repo, &["merge", "--no-edit", branch], None).await {
                let _ = git(&repo, &["merge", "--abort"], None).await;
                bail!("conflicting changes; nothing was merged ({e:#})");
            }
            let c = git(&repo, &["rev-parse", "HEAD"], None).await?.trim().to_string();
            return Ok((c, if ff { "fast-forward" } else { "merge-commit" }));
        }
        let wts = git(&repo, &["worktree", "list", "--porcelain"], None).await?;
        if wts.lines().any(|l| l == format!("branch {base_ref}")) {
            bail!("'{base}' is checked out in another folder; merge there");
        }
        if git(&repo, &["merge-base", "--is-ancestor", &base_commit, &head], None).await.is_err() {
            bail!("'{base}' has moved on; check out '{base}' in {} to merge with a merge commit", repo.display());
        }
        git(&repo, &["update-ref", &base_ref, &head, &base_commit], None).await?;
        Ok((head, "fast-forward"))
    }

    /// Local repositories: every git worktree of the repo (`git worktree list`),
    /// as (path, branch); branch is None when detached. None for other projects.
    pub async fn scan(&self, p: &Project) -> Option<Vec<(PathBuf, Option<String>)>> {
        let repo = self.local_repo(p)?;
        let out = git(&repo, &["worktree", "list", "--porcelain"], None).await.ok()?;
        let mut v = Vec::new();
        for block in out.split("\n\n") {
            let mut path = None;
            let mut branch = None;
            let mut skip = false;
            for line in block.lines() {
                if let Some(x) = line.strip_prefix("worktree ") {
                    path = Some(PathBuf::from(x));
                } else if let Some(x) = line.strip_prefix("branch ") {
                    branch = Some(x.trim_start_matches("refs/heads/").to_string());
                } else if line == "bare" || line.starts_with("prunable") {
                    skip = true;
                }
            }
            if let (Some(p), false) = (path, skip) {
                v.push((p, branch));
            }
        }
        Some(v)
    }

    /// Where ADE puts the worktrees it creates (those are registered by ADE itself).
    pub fn own_root(&self) -> PathBuf {
        self.root.clone().unwrap_or_else(|| self.data_dir.clone()).join("worktrees")
    }

    fn local_repo(&self, p: &Project) -> Option<PathBuf> {
        if !self.local {
            return None;
        }
        let dir = PathBuf::from(&p.repo_url);
        (dir.is_absolute() && dir.join(".git").exists()).then_some(dir)
    }

    fn lock(&self, project: Uuid) -> Arc<tokio::sync::Mutex<()>> {
        self.locks.lock().unwrap().entry(project).or_default().clone()
    }

    pub fn cache_path(&self, project: Uuid) -> PathBuf {
        self.data_dir.join("repos").join(format!("{project}.git"))
    }

    pub fn home_path(&self, ws: Uuid) -> PathBuf {
        self.data_dir.join("homes").join(ws.to_string())
    }

    async fn ensure_cache(&self, p: &Project) -> anyhow::Result<PathBuf> {
        let cache = self.cache_path(p.id);
        if !cache.join("HEAD").exists() {
            std::fs::create_dir_all(cache.parent().unwrap())?;
            let parent = cache.parent().unwrap();
            git(parent, &["clone", "--bare", "--quiet", &p.repo_url, cache.to_str().unwrap()], None)
                .await
                .context("initial clone of project repository failed")?;
            git(&cache, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], None).await?;
            git(&cache, &["config", "user.name", "ADE Agent"], None).await?;
            git(&cache, &["config", "user.email", "ade-agent@localhost"], None).await?;
        }
        git(&cache, &["fetch", "--prune", "--quiet", "origin"], None).await.context("git fetch failed")?;
        Ok(cache)
    }

    /// Create `worktrees/<ws>` on a fresh branch `ade/<short-id>` from `origin/<base>`.
    pub async fn create(&self, p: &Project, ws: Uuid, base: &str, name: Option<&str>) -> anyhow::Result<(PathBuf, String)> {
        self.create_prefixed(p, ws, base, name, None).await
    }

    /// Like `create`; `prefix` ("feature", "ali") puts the branch under `prefix/`.
    pub async fn create_prefixed(&self, p: &Project, ws: Uuid, base: &str, name: Option<&str>, prefix: Option<&str>) -> anyhow::Result<(PathBuf, String)> {
        if base.is_empty() || base.starts_with('-') || base.contains("..") || base.contains(char::is_whitespace) {
            bail!("invalid base branch");
        }
        let lock = self.lock(p.id);
        let _g = lock.lock().await;
        if let Some(repo) = self.local_repo(p) {
            // Fresh remote state when there is a remote; offline is fine.
            let _ = git(&repo, &["fetch", "--quiet", "origin"], None).await;
            let start = if git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{base}^{{commit}}")], None).await.is_ok() {
                base.to_string()
            } else {
                let r = format!("origin/{base}");
                if git(&repo, &["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")], None).await.is_err() {
                    if !has_commits(&repo).await {
                        bail!(
                            "The {} repository has no commits yet. A worktree is created from a commit: make the first commit in the folder \
                             (git add -A && git commit -m \"Initial commit\") and try again.",
                            p.name
                        );
                    }
                    bail!("branch '{base}' was not found in the {} repository. Check the project's main branch in Manage projects.", p.name);
                }
                r
            };
            let pre = prefix.map(|x| x.split('/').map(slug).filter(|x| !x.is_empty()).collect::<Vec<_>>().join("/")).filter(|x| !x.is_empty());
            let s = match pre {
                Some(pre) => format!("{pre}/{}", slug(name.unwrap_or("workspace"))),
                None => slug(name.unwrap_or("workspace")),
            };
            let mut branch = s.clone();
            let mut n = 2;
            while git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")], None).await.is_ok() {
                branch = format!("{s}-{n}");
                n += 1;
            }
            let root = self.root.clone().unwrap_or_else(|| self.data_dir.clone());
            let dir = branch.replace('/', "-");
            let mut path = root.join("worktrees").join(slug(&p.name)).join(&dir);
            while path.exists() {
                path = root.join("worktrees").join(slug(&p.name)).join(format!("{dir}-{}", &ws.simple().to_string()[..4]));
            }
            std::fs::create_dir_all(path.parent().unwrap())?;
            git(&repo, &["worktree", "add", "--quiet", "-b", &branch, path.to_str().unwrap(), &start], None).await?;
            std::fs::create_dir_all(self.home_path(ws))?;
            return Ok((path, branch));
        }
        let cache = self.ensure_cache(p).await?;
        let start = format!("origin/{base}");
        git(&cache, &["rev-parse", "--verify", "--quiet", &format!("{start}^{{commit}}")], None)
            .await
            .with_context(|| format!("base branch '{base}' not found in remote"))?;
        let path = self.data_dir.join("worktrees").join(ws.to_string());
        std::fs::create_dir_all(path.parent().unwrap())?;
        let branch = format!("ade/{}", &ws.simple().to_string()[..12]);
        git(&cache, &["worktree", "add", "--quiet", "-b", &branch, path.to_str().unwrap(), &start], None).await?;
        std::fs::create_dir_all(self.home_path(ws))?;
        Ok((path, branch))
    }

    /// Removes the worktree folder but keeps its branch (and the history in the DB).
    pub async fn archive(&self, p: &Project, path: &Path) -> anyhow::Result<()> {
        let project = p.id;
        if self.is_main_folder(p, path) {
            bail!("the project's own folder cannot be archived");
        }
        if path.exists() && !git(path, &["status", "--porcelain"], None).await?.trim().is_empty() {
            bail!("there are uncommitted changes; commit them first or delete the workspace");
        }
        let lock = self.lock(project);
        let _g = lock.lock().await;
        let cache = self.repo_dir(p);
        if path.exists() {
            git(&cache, &["worktree", "remove", path.to_str().unwrap()], None).await?;
        }
        let _ = git(&cache, &["worktree", "prune"], None).await;
        Ok(())
    }

    /// Recreates the worktree folder from the kept branch.
    pub async fn unarchive(&self, p: &Project, path: &Path, branch: &str) -> anyhow::Result<()> {
        let project = p.id;
        let lock = self.lock(project);
        let _g = lock.lock().await;
        let cache = self.repo_dir(p);
        let _ = git(&cache, &["worktree", "prune"], None).await;
        if !path.exists() {
            git(&cache, &["worktree", "add", "--quiet", path.to_str().unwrap(), branch], None).await?;
        }
        Ok(())
    }

    /// What deleting this worktree would destroy: (uncommitted files, commits
    /// that no other branch or remote has).
    pub async fn loss(&self, p: &Project, path: &Path, branch: &str) -> anyhow::Result<(usize, usize)> {
        if self.is_main_folder(p, path) {
            return Ok((0, 0)); // never touched on disk
        }
        let here = path.exists();
        let dirty = if here {
            git(path, &["status", "--porcelain", "--untracked-files=all"], None).await?.lines().count()
        } else {
            0
        };
        let repo = self.repo_dir(p);
        let dir = if here { path } else { repo.as_path() };
        let tip = if here { "HEAD".to_string() } else { format!("refs/heads/{branch}") };
        if !here && git(dir, &["rev-parse", "--verify", "--quiet", &tip], None).await.is_err() {
            return Ok((dirty, 0));
        }
        let ex = format!("--exclude={branch}");
        let n = git(dir, &["rev-list", "--count", &tip, "--not", &ex, "--branches", "--remotes"], None).await?;
        Ok((dirty, n.trim().parse().unwrap_or(0)))
    }

    pub async fn remove(&self, p: &Project, ws: Uuid, path: &Path, branch: &str) -> anyhow::Result<()> {
        let project = p.id;
        if self.is_main_folder(p, path) {
            // A workspace on the repository's own folder: forget it, touch nothing.
            let _ = std::fs::remove_dir_all(self.home_path(ws));
            return Ok(());
        }
        let lock = self.lock(project);
        let _g = lock.lock().await;
        let cache = self.repo_dir(p);
        if path.exists() {
            git(&cache, &["worktree", "remove", "--force", path.to_str().unwrap()], None).await?;
        }
        let _ = git(&cache, &["worktree", "prune"], None).await;
        let _ = git(&cache, &["branch", "-D", branch], None).await;
        let _ = std::fs::remove_dir_all(self.home_path(ws));
        Ok(())
    }
}
