//! Where tool side effects happen.
//!
//! `LocalRuntime` runs commands on the server host inside the worktree
//! directory with a scrubbed environment. It is NOT a security boundary;
//! phase 2 swaps it for a container runtime with the same interface.

use anyhow::{bail, Context};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

pub const MAX_OUTPUT: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub struct ExecResult {
    pub exit_code: Option<i32>,
    pub output: String,
    pub timed_out: bool,
}

#[derive(Debug, Clone)]
pub struct LocalRuntime {
    root: PathBuf,
    home: PathBuf,
}

impl LocalRuntime {
    pub fn new(root: PathBuf, home: PathBuf) -> anyhow::Result<Self> {
        std::fs::create_dir_all(&home)?;
        let root = root.canonicalize().with_context(|| format!("worktree {} missing", root.display()))?;
        Ok(Self { root, home })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolve a model-supplied relative path inside the worktree, refusing
    /// absolute paths, `..` escapes, symlink escapes and the `.git` directory.
    pub fn resolve(&self, rel: &str) -> anyhow::Result<PathBuf> {
        let rel = rel.trim();
        let p = Path::new(if rel.is_empty() { "." } else { rel });
        if p.is_absolute() {
            bail!("absolute paths are not allowed; use a path relative to the workspace root");
        }
        let mut out = self.root.clone();
        for c in p.components() {
            match c {
                Component::Normal(s) => {
                    if s == ".git" {
                        bail!("access to .git is not allowed");
                    }
                    out.push(s)
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    if !out.pop() || !out.starts_with(&self.root) {
                        bail!("path escapes the workspace");
                    }
                }
                _ => bail!("invalid path"),
            }
        }
        if !out.starts_with(&self.root) {
            bail!("path escapes the workspace");
        }
        // Symlink check on the deepest existing ancestor.
        let mut probe = out.clone();
        while !probe.exists() {
            if !probe.pop() {
                break;
            }
        }
        if probe.exists() && !probe.canonicalize()?.starts_with(&self.root) {
            bail!("path resolves outside the workspace (symlink)");
        }
        Ok(out)
    }

    pub async fn exec(&self, command: &str, timeout: Duration, cancel: &CancellationToken) -> anyhow::Result<ExecResult> {
        let mut cmd = tokio::process::Command::new("bash");
        cmd.arg("-c")
            .arg(command)
            .current_dir(&self.root)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()))
            .env("HOME", &self.home)
            .env("LANG", "C.UTF-8")
            .env("TERM", "dumb")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("CI", "1")
            // Keep interpreter caches out of the workspace diff.
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd.spawn().context("failed to spawn bash")?;
        let pid = child.id();
        let mut so = child.stdout.take().unwrap();
        let mut se = child.stderr.take().unwrap();
        let read_out = async {
            let (mut a, mut b) = (Vec::new(), Vec::new());
            let _ = tokio::join!(so.read_to_end(&mut a), se.read_to_end(&mut b));
            (a, b)
        };
        let waited = async {
            let (o, e) = read_out.await;
            let status = child.wait().await;
            (o, e, status)
        };
        tokio::select! {
            (o, e, status) = waited => {
                let mut text = String::from_utf8_lossy(&o).into_owned();
                if !e.is_empty() {
                    if !text.is_empty() { text.push('\n'); }
                    text.push_str(&String::from_utf8_lossy(&e));
                }
                Ok(ExecResult { exit_code: status.ok().and_then(|s| s.code()), output: truncate(text), timed_out: false })
            }
            _ = tokio::time::sleep(timeout) => {
                kill_group(pid);
                Ok(ExecResult { exit_code: None, output: format!("command timed out after {}s", timeout.as_secs()), timed_out: true })
            }
            _ = cancel.cancelled() => {
                kill_group(pid);
                bail!("cancelled")
            }
        }
    }
}

fn kill_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill").args(["-9", &format!("-{pid}")]).status();
    }
    #[cfg(not(unix))]
    let _ = pid;
}

pub fn truncate(mut s: String) -> String {
    if s.len() > MAX_OUTPUT {
        let mut cut = MAX_OUTPUT;
        while !s.is_char_boundary(cut) {
            cut -= 1;
        }
        let total = s.len();
        s.truncate(cut);
        s.push_str(&format!("\n… [truncated, {total} bytes total]"));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_blocks_escapes() {
        let d = tempfile::tempdir().unwrap();
        let rt = LocalRuntime::new(d.path().into(), d.path().join(".home")).unwrap();
        assert!(rt.resolve("src/main.rs").is_ok());
        assert!(rt.resolve("a/../b").is_ok());
        assert!(rt.resolve("../etc/passwd").is_err());
        assert!(rt.resolve("/etc/passwd").is_err());
        assert!(rt.resolve(".git/config").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/etc", d.path().join("evil")).unwrap();
            assert!(rt.resolve("evil/passwd").is_err());
        }
    }

    #[tokio::test]
    async fn exec_runs_in_root_with_timeout() {
        let d = tempfile::tempdir().unwrap();
        let rt = LocalRuntime::new(d.path().into(), d.path().join(".home")).unwrap();
        let c = CancellationToken::new();
        let r = rt.exec("pwd; echo err >&2", Duration::from_secs(5), &c).await.unwrap();
        assert!(r.output.contains(d.path().canonicalize().unwrap().to_str().unwrap()));
        assert!(r.output.contains("err"));
        let r = rt.exec("sleep 5", Duration::from_millis(200), &c).await.unwrap();
        assert!(r.timed_out);
    }
}
