//! Git-based snapshots of a worktree that never touch the user's index or branch.
//!
//! A snapshot is built in a throwaway index (`GIT_INDEX_FILE`), committed with
//! `commit-tree` and pinned under `refs/ade/checkpoints/<run>/<step>`.

use anyhow::{bail, Context};
use std::path::Path;
use uuid::Uuid;

pub async fn git(root: &Path, args: &[&str], index: Option<&Path>) -> anyhow::Result<String> {
    let mut cmd = tokio::process::Command::new("git");
    // Paths as they are, not escaped ("café.txt", not "caf\303\251.txt").
    cmd.args(["-c", "core.quotepath=off"])
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "ADE Agent")
        .env("GIT_AUTHOR_EMAIL", "ade-agent@localhost")
        .env("GIT_COMMITTER_NAME", "ADE Agent")
        .env("GIT_COMMITTER_EMAIL", "ade-agent@localhost");
    if let Some(i) = index {
        cmd.env("GIT_INDEX_FILE", i);
    }
    let out = cmd.output().await.with_context(|| format!("git {args:?}"))?;
    if !out.status.success() {
        bail!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Temporary index containing HEAD + every change in the working tree.
struct SnapshotIndex(std::path::PathBuf);
impl Drop for SnapshotIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn snapshot_index(root: &Path) -> anyhow::Result<SnapshotIndex> {
    let idx = SnapshotIndex(std::env::temp_dir().join(format!("ade-index-{}", Uuid::new_v4())));
    git(root, &["read-tree", "HEAD"], Some(&idx.0)).await?;
    git(root, &["add", "-A"], Some(&idx.0)).await?;
    Ok(idx)
}

/// Tree id of the working tree as it is now (HEAD + every change), without touching anything.
pub async fn worktree_tree(root: &Path) -> anyhow::Result<String> {
    let idx = snapshot_index(root).await?;
    Ok(git(root, &["write-tree"], Some(&idx.0)).await?.trim().to_string())
}

pub async fn create(root: &Path, run_id: Uuid, step: u32) -> anyhow::Result<String> {
    let idx = snapshot_index(root).await?;
    let tree = git(root, &["write-tree"], Some(&idx.0)).await?;
    let msg = format!("ade checkpoint run={run_id} step={step}");
    let commit = git(root, &["commit-tree", tree.trim(), "-p", "HEAD", "-m", &msg], None).await?;
    let commit = commit.trim().to_string();
    git(root, &["update-ref", &format!("refs/ade/checkpoints/{run_id}/{step}"), &commit], None).await?;
    Ok(commit)
}

/// Make the working tree equal to the checkpoint. HEAD and branch are untouched.
pub async fn restore(root: &Path, commit: &str) -> anyhow::Result<()> {
    if commit.len() < 7 || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
        bail!("invalid commit id");
    }
    git(root, &["read-tree", "-u", "--reset", commit], None).await?;
    git(root, &["clean", "-fdq"], None).await?;
    git(root, &["reset", "-q"], None).await?;
    Ok(())
}

pub struct FileChange {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

/// Diff of the working tree (including untracked files) against HEAD.
pub async fn diff(root: &Path) -> anyhow::Result<(String, String, Vec<FileChange>)> {
    diff_against(root, "HEAD").await
}

/// Diff of the working tree (committed + uncommitted + untracked) against `base`,
/// e.g. the fork point of the workspace branch.
pub async fn diff_against(root: &Path, base: &str) -> anyhow::Result<(String, String, Vec<FileChange>)> {
    let idx = snapshot_index(root).await?;
    let stat = git(root, &["diff", "--cached", "--stat", base], Some(&idx.0)).await?;
    let diff = git(root, &["diff", "--cached", "--no-color", base], Some(&idx.0)).await?;
    let numstat = git(root, &["diff", "--cached", "--numstat", "--no-renames", base], Some(&idx.0)).await?;
    let names = git(root, &["diff", "--cached", "--name-status", "--no-renames", base], Some(&idx.0)).await?;
    let status: std::collections::HashMap<&str, &str> =
        names.lines().filter_map(|l| l.split_once('\t')).map(|(s, p)| (p, s)).collect();
    let files = numstat
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            let (a, d, p) = (it.next()?, it.next()?, it.next()?);
            Some(FileChange {
                path: p.to_string(),
                status: status.get(p).unwrap_or(&"M").to_string(),
                additions: a.parse().unwrap_or(0),
                deletions: d.parse().unwrap_or(0),
            })
        })
        .collect();
    Ok((stat, crate::runtime::truncate(diff), files))
}

/// Fork point of the workspace branch with its base (`origin/<base>` in the shared cache).
pub async fn merge_base(root: &Path, base_branch: &str) -> anyhow::Result<String> {
    for r in [format!("refs/remotes/origin/{base_branch}"), format!("refs/heads/{base_branch}")] {
        if let Ok(c) = git(root, &["merge-base", "HEAD", &r], None).await {
            return Ok(c.trim().to_string());
        }
    }
    bail!("base branch '{base_branch}' not found")
}

/// New-side line numbers per file that differ between `commit` and the working
/// tree, i.e. lines a human changed after that snapshot.
pub async fn changed_since(root: &Path, commit: &str) -> anyhow::Result<std::collections::HashMap<String, Vec<u32>>> {
    let idx = snapshot_index(root).await?;
    let d = git(root, &["diff", "--cached", "--no-color", "-U0", "--no-renames", commit], Some(&idx.0)).await?;
    let mut out: std::collections::HashMap<String, Vec<u32>> = Default::default();
    let mut file = None::<String>;
    for l in d.lines() {
        if let Some(p) = l.strip_prefix("+++ ") {
            file = p.strip_prefix("b/").map(str::to_string);
        } else if let (Some(f), Some(h)) = (&file, l.strip_prefix("@@ ")) {
            if let Some((start, count)) = hunk_new_range(h) {
                out.entry(f.clone()).or_default().extend(start..start + count);
            }
        }
    }
    Ok(out)
}

/// Parses the `+c,d` part of a hunk header (`-a,b +c,d @@ ...`).
pub fn hunk_new_range(h: &str) -> Option<(u32, u32)> {
    let plus = h.split_whitespace().find(|t| t.starts_with('+'))?;
    let mut it = plus[1..].splitn(2, ',');
    let start = it.next()?.parse().ok()?;
    let count = it.next().map(|c| c.parse().unwrap_or(1)).unwrap_or(1);
    Some((start, count))
}

/// Push the workspace branch to `remote` (a URL or path) under the same name.
/// Never forces.
pub async fn push(root: &Path, remote: &str, branch: &str) -> anyhow::Result<String> {
    let refspec = format!("HEAD:refs/heads/{branch}");
    let out = tokio::process::Command::new("git")
        // A named remote becomes the branch's upstream, so pull and ahead/behind work afterwards.
        .args(if remote == "origin" { &["push", "--porcelain", "-u"][..] } else { &["push", "--porcelain"][..] })
        .args([remote, &refspec])
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if !out.status.success() {
        bail!("git push failed: {}", text.trim());
    }
    Ok(text)
}

/// Brings the worktree's branch into `base` on `remote` and pushes `base`.
///
/// Fast-forward when `base` has not moved, otherwise a merge commit on the
/// workspace branch first. Never force-pushes: if `base` moves meanwhile the
/// push is rejected. On a conflict the merge is aborted and nothing is pushed.
/// Returns (new base commit, "fast-forward" | "merge-commit").
pub async fn merge_into(root: &Path, remote: &str, base: &str) -> anyhow::Result<(String, &'static str)> {
    if !git(root, &["status", "--porcelain"], None).await?.trim().is_empty() {
        bail!("there are uncommitted changes; commit them first");
    }
    git(root, &["fetch", "--quiet", remote, &format!("refs/heads/{base}")], None)
        .await
        .with_context(|| format!("could not fetch '{base}' from the project repository"))?;
    let head = git(root, &["rev-parse", "HEAD"], None).await?.trim().to_string();
    let target = git(root, &["rev-parse", "FETCH_HEAD"], None).await?.trim().to_string();
    if git(root, &["merge-base", "--is-ancestor", &head, &target], None).await.is_ok() {
        bail!("nothing to merge: '{base}' already contains this branch");
    }
    let kind = if git(root, &["merge-base", "--is-ancestor", &target, &head], None).await.is_ok() {
        "fast-forward"
    } else {
        let msg = format!("Merge '{base}' into workspace branch");
        if let Err(e) = git(root, &["merge", "--no-edit", "-q", "-m", &msg, &target], None).await {
            let _ = git(root, &["merge", "--abort"], None).await;
            bail!("'{base}' has conflicting changes; open a pull request or let the agent resolve them ({e})");
        }
        "merge-commit"
    };
    push(root, remote, base).await?;
    // Keep the cached remote-tracking refs current so "changes since base" is empty now.
    let _ = git(root, &["fetch", "--quiet", "origin"], None).await;
    Ok((git(root, &["rev-parse", "HEAD"], None).await?.trim().to_string(), kind))
}

/// Tracked + untracked (not ignored) files, for @-mentions.
pub async fn list_files(root: &Path) -> anyhow::Result<Vec<String>> {
    let out = git(root, &["ls-files", "-co", "--exclude-standard"], None).await?;
    Ok(out.lines().take(20_000).map(str::to_string).collect())
}

/// Commit every change in the worktree on its own branch.
pub async fn commit_all(root: &Path, message: &str, author: &str) -> anyhow::Result<String> {
    git(root, &["add", "-A"], None).await?;
    commit_staged(root, message, author).await
}

/// Commit what is staged, leaving other changes in the working tree.
pub async fn commit_staged(root: &Path, message: &str, author: &str) -> anyhow::Result<String> {
    if git(root, &["diff", "--cached", "--quiet"], None).await.is_ok() {
        bail!("nothing to commit");
    }
    let author = format!("{author} <{author}@ade.local>");
    git(root, &["commit", "-q", "--author", &author, "-m", message], None).await?;
    Ok(git(root, &["rev-parse", "HEAD"], None).await?.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn checkpoint_and_restore() {
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        git(r, &["init", "-q"], None).await.unwrap();
        std::fs::write(r.join("a.txt"), "one").unwrap();
        git(r, &["add", "."], None).await.unwrap();
        git(r, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], None).await.unwrap();

        std::fs::write(r.join("a.txt"), "two").unwrap();
        std::fs::write(r.join("new.txt"), "new").unwrap();
        let run = Uuid::new_v4();
        let c1 = create(r, run, 1).await.unwrap();

        std::fs::write(r.join("a.txt"), "three").unwrap();
        std::fs::write(r.join("later.txt"), "x").unwrap();
        std::fs::remove_file(r.join("new.txt")).unwrap();

        restore(r, &c1).await.unwrap();
        assert_eq!(std::fs::read_to_string(r.join("a.txt")).unwrap(), "two");
        assert_eq!(std::fs::read_to_string(r.join("new.txt")).unwrap(), "new");
        assert!(!r.join("later.txt").exists());
        // user's index is back to HEAD; branch did not move
        let status = git(r, &["status", "--porcelain"], None).await.unwrap();
        assert!(status.contains(" M a.txt") && status.contains("?? new.txt"), "{status}");
        let (stat, diff, files) = diff(r).await.unwrap();
        assert!(stat.contains("new.txt") && diff.contains("+two"));
        let f = files.iter().find(|f| f.path == "new.txt").unwrap();
        assert_eq!((f.status.as_str(), f.additions), ("A", 1));
        // A human edits the snapshot: only that line is reported as changed since it.
        let snap = create(r, run, 2).await.unwrap();
        std::fs::write(r.join("a.txt"), "two\nhuman\n").unwrap();
        let changed = changed_since(r, &snap).await.unwrap();
        assert_eq!(changed.get("a.txt"), Some(&vec![1, 2]));
        assert_eq!(hunk_new_range("-3,0 +4,2 @@ fn x"), Some((4, 2)));
        assert_eq!(hunk_new_range("-3 +7 @@"), Some((7, 1)));
        let c = commit_all(r, "msg", "alice").await.unwrap();
        let (_, d2, f2) = diff_against(r, &format!("{c}~1")).await.unwrap();
        assert!(d2.contains("+human") && f2.iter().any(|f| f.path == "a.txt"));
        let rd = tempfile::tempdir().unwrap();
        let bare = rd.path().join("remote.git");
        git(r, &["init", "-q", "--bare", bare.to_str().unwrap()], None).await.unwrap();
        push(r, bare.to_str().unwrap(), "ade/test").await.unwrap();
        let pushed = git(&bare, &["rev-parse", "refs/heads/ade/test"], None).await.unwrap();
        assert_eq!(pushed.trim(), c);
        assert!(list_files(r).await.unwrap().contains(&"a.txt".to_string()));
        assert_eq!(c.len(), 40);
        assert!(commit_all(r, "again", "alice").await.is_err());
    }

    #[tokio::test]
    async fn merge_into_base() {
        let rd = tempfile::tempdir().unwrap();
        let bare = rd.path().join("remote.git");
        let remote = bare.to_str().unwrap();
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        let commit = |msg: &'static str| async move {
            git(r, &["add", "-A"], None).await.unwrap();
            git(r, &["commit", "-qm", msg], None).await.unwrap();
        };
        git(rd.path(), &["init", "-q", "--bare", "-b", "main", remote], None).await.unwrap();
        git(r, &["init", "-q", "-b", "main"], None).await.unwrap();
        std::fs::write(r.join("a.txt"), "1\n2\n3\n").unwrap();
        commit("init").await;
        push(r, remote, "main").await.unwrap();
        git(r, &["checkout", "-qb", "ade/x"], None).await.unwrap();

        assert!(merge_into(r, remote, "main").await.unwrap_err().to_string().contains("nothing to merge"));
        std::fs::write(r.join("b.txt"), "b").unwrap();
        assert!(merge_into(r, remote, "main").await.unwrap_err().to_string().contains("uncommitted"));
        commit("b").await;
        let (c, kind) = merge_into(r, remote, "main").await.unwrap();
        assert_eq!(kind, "fast-forward");
        assert_eq!(git(&bare, &["rev-parse", "main"], None).await.unwrap().trim(), c);

        // Someone else moves main: a merge commit, then a fast push.
        let other = tempfile::tempdir().unwrap();
        let o = other.path().join("o");
        git(other.path(), &["clone", "-q", remote, o.to_str().unwrap()], None).await.unwrap();
        std::fs::write(o.join("c.txt"), "c").unwrap();
        git(&o, &["add", "-A"], None).await.unwrap();
        git(&o, &["commit", "-qm", "c"], None).await.unwrap();
        git(&o, &["push", "-q", "origin", "main"], None).await.unwrap();
        std::fs::write(r.join("d.txt"), "d").unwrap();
        commit("d").await;
        let (c2, kind) = merge_into(r, remote, "main").await.unwrap();
        assert_eq!(kind, "merge-commit");
        assert_eq!(git(&bare, &["rev-parse", "main"], None).await.unwrap().trim(), c2);
        assert!(r.join("c.txt").exists());

        // Conflict: aborted, nothing pushed, worktree clean.
        std::fs::write(o.join("a.txt"), "1\nTHEIRS\n3\n").unwrap();
        git(&o, &["pull", "-q", "--no-rebase", "origin", "main"], None).await.unwrap();
        git(&o, &["commit", "-qam", "theirs"], None).await.unwrap();
        git(&o, &["push", "-q", "origin", "main"], None).await.unwrap();
        std::fs::write(r.join("a.txt"), "1\nOURS\n3\n").unwrap();
        commit("ours").await;
        let before = git(&bare, &["rev-parse", "main"], None).await.unwrap();
        assert!(merge_into(r, remote, "main").await.unwrap_err().to_string().contains("conflicting"));
        assert_eq!(git(&bare, &["rev-parse", "main"], None).await.unwrap(), before);
        assert!(git(r, &["status", "--porcelain"], None).await.unwrap().trim().is_empty());
    }
}
