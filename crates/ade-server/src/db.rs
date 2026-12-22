//! SQLite persistence (MVP). All access goes through this module so the move
//! to PostgreSQL in phase 2 touches one file.

use ade_protocol::*;
use anyhow::Context;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;
use std::path::Path;
use std::sync::{Arc, Mutex};
use uuid::Uuid;

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, repo_url TEXT NOT NULL, default_branch TEXT NOT NULL,
  test_command TEXT, allow_external_llm INTEGER NOT NULL, approval_mode TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, branch TEXT NOT NULL,
  base_branch TEXT NOT NULL, path TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), project_id TEXT NOT NULL,
  model TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, step INTEGER NOT NULL, error TEXT,
  state_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS run_events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, kind_json TEXT NOT NULL, PRIMARY KEY (run_id, seq));
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, call_id TEXT NOT NULL, tool TEXT NOT NULL, input_json TEXT NOT NULL,
  reason TEXT NOT NULL, status TEXT NOT NULL, decided_by TEXT, note TEXT, created_at TEXT NOT NULL, decided_at TEXT);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step INTEGER NOT NULL, commit_sha TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, user_id TEXT, project_id TEXT, run_id TEXT,
  action TEXT NOT NULL, detail_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, identity TEXT NOT NULL, agent TEXT NOT NULL, host TEXT NOT NULL,
  project_id TEXT, workspace_id TEXT NOT NULL, own_project_id TEXT, created_at TEXT NOT NULL, deleted_at TEXT);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_runs_ws ON runs(workspace_id);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts);
-- Audit log is append-only.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
"#;

/// Columns added after the first release; ALTER TABLE only when missing.
fn migrate(c: &Connection) -> anyhow::Result<()> {
    let add = |table: &str, col: &str, def: &str| -> anyhow::Result<()> {
        let has: bool = c
            .prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?1"))?
            .exists([col])?;
        if !has {
            c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}"))?;
        }
        Ok(())
    };
    add("projects", "allow_direct_merge", "INTEGER NOT NULL DEFAULT 0")?;
    add("projects", "issue_tracker", "TEXT NOT NULL DEFAULT ''")?;
    add("workspaces", "archived_at", "TEXT")?;
    add("projects", "removed_at", "TEXT")?;
    Ok(())
}

#[derive(Clone)]
pub struct Db(Arc<Mutex<Connection>>);

fn now() -> String {
    Utc::now().to_rfc3339()
}
fn ts(s: String) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(&s).map(|d| d.with_timezone(&Utc)).unwrap_or_default()
}
fn uid(s: String) -> Uuid {
    Uuid::parse_str(&s).unwrap_or_default()
}

pub struct WorkspaceRow {
    pub ws: Workspace,
    pub path: String,
}

pub struct ApprovalRow {
    pub run_id: Uuid,
    pub status: String,
    pub note: Option<String>,
}

impl Db {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        let c = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        c.execute_batch(SCHEMA)?;
        migrate(&c)?;
        Ok(Self(Arc::new(Mutex::new(c))))
    }

    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().expect("db mutex poisoned")
    }

    // ── users / auth ──

    pub fn create_user(&self, name: &str, is_admin: bool) -> anyhow::Result<User> {
        let u = User { id: Uuid::new_v4(), name: name.into(), is_admin };
        self.c().execute(
            "INSERT INTO users (id,name,is_admin,created_at) VALUES (?1,?2,?3,?4)",
            params![u.id.to_string(), u.name, u.is_admin, now()],
        )?;
        Ok(u)
    }

    pub fn user_by_name(&self, name: &str) -> anyhow::Result<Option<User>> {
        Ok(self
            .c()
            .query_row("SELECT id,name,is_admin FROM users WHERE name=?1", [name], user_row)
            .optional()?)
    }

    pub fn add_api_key(&self, user_id: Uuid, key_hash: &str, prefix: &str) -> anyhow::Result<()> {
        self.c().execute(
            "INSERT INTO api_keys (id,user_id,key_hash,prefix,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![Uuid::new_v4().to_string(), user_id.to_string(), key_hash, prefix, now()],
        )?;
        Ok(())
    }

    pub fn revoke_keys(&self, user_id: Uuid) -> anyhow::Result<usize> {
        Ok(self.c().execute(
            "UPDATE api_keys SET revoked_at=?2 WHERE user_id=?1 AND revoked_at IS NULL",
            params![user_id.to_string(), now()],
        )?)
    }

    pub fn user_by_key_hash(&self, h: &str) -> anyhow::Result<Option<User>> {
        Ok(self
            .c()
            .query_row(
                "SELECT u.id,u.name,u.is_admin FROM api_keys k JOIN users u ON u.id=k.user_id
                 WHERE k.key_hash=?1 AND k.revoked_at IS NULL",
                [h],
                user_row,
            )
            .optional()?)
    }

    pub fn create_session(&self, token_hash: &str, user_id: Uuid, exp: DateTime<Utc>) -> anyhow::Result<()> {
        let c = self.c();
        c.execute("DELETE FROM sessions WHERE expires_at < ?1", [now()])?;
        c.execute(
            "INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?1,?2,?3)",
            params![token_hash, user_id.to_string(), exp.to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn user_by_session(&self, token_hash: &str) -> anyhow::Result<Option<User>> {
        Ok(self
            .c()
            .query_row(
                "SELECT u.id,u.name,u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id
                 WHERE s.token_hash=?1 AND s.expires_at > ?2",
                params![token_hash, now()],
                user_row,
            )
            .optional()?)
    }

    pub fn delete_session(&self, token_hash: &str) -> anyhow::Result<()> {
        self.c().execute("DELETE FROM sessions WHERE token_hash=?1", [token_hash])?;
        Ok(())
    }

    pub fn users(&self) -> anyhow::Result<Vec<AdminUser>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT u.id,u.name,u.is_admin,u.created_at,
               (SELECT COUNT(*) FROM api_keys k WHERE k.user_id=u.id AND k.revoked_at IS NULL),
               (SELECT MAX(ts) FROM audit_log a WHERE a.user_id=u.id AND a.action='login')
             FROM users u ORDER BY u.name",
        )?;
        let v = s
            .query_map([], |r| {
                Ok(AdminUser {
                    user: user_row(r)?,
                    created_at: ts(r.get(3)?),
                    active_keys: r.get(4)?,
                    last_login: r.get::<_, Option<String>>(5)?.map(ts),
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn user(&self, id: Uuid) -> anyhow::Result<Option<User>> {
        Ok(self.c().query_row("SELECT id,name,is_admin FROM users WHERE id=?1", [id.to_string()], user_row).optional()?)
    }

    /// Revoking keys also ends the user's sessions.
    pub fn revoke_all(&self, user_id: Uuid) -> anyhow::Result<usize> {
        let n = self.revoke_keys(user_id)?;
        self.c().execute("DELETE FROM sessions WHERE user_id=?1", [user_id.to_string()])?;
        Ok(n)
    }

    // ── projects ──

    pub fn update_project(&self, id: Uuid, u: &UpdateProject) -> anyhow::Result<()> {
        let c = self.c();
        if let Some(n) = u.name.as_ref().map(|n| n.trim()).filter(|n| !n.is_empty()) {
            c.execute("UPDATE projects SET name=?2 WHERE id=?1", params![id.to_string(), n])?;
        }
        if let Some(t) = &u.test_command {
            let t = if t.trim().is_empty() { None } else { Some(t.trim().to_string()) };
            c.execute("UPDATE projects SET test_command=?2 WHERE id=?1", params![id.to_string(), t])?;
        }
        if let Some(b) = u.allow_external_llm {
            c.execute("UPDATE projects SET allow_external_llm=?2 WHERE id=?1", params![id.to_string(), b])?;
        }
        if let Some(m) = &u.approval_mode {
            c.execute("UPDATE projects SET approval_mode=?2 WHERE id=?1", params![id.to_string(), enum_str(m)])?;
        }
        if let Some(b) = u.allow_direct_merge {
            c.execute("UPDATE projects SET allow_direct_merge=?2 WHERE id=?1", params![id.to_string(), b])?;
        }
        if let Some(t) = &u.issue_tracker {
            c.execute("UPDATE projects SET issue_tracker=?2 WHERE id=?1", params![id.to_string(), t])?;
        }
        if let Some(b) = u.default_branch.as_ref().filter(|b| !b.trim().is_empty()) {
            c.execute("UPDATE projects SET default_branch=?2 WHERE id=?1", params![id.to_string(), b.trim()])?;
        }
        Ok(())
    }

    pub fn create_project(&self, p: &Project) -> anyhow::Result<()> {
        self.c().execute(
            "INSERT INTO projects (id,name,repo_url,default_branch,test_command,allow_external_llm,approval_mode,created_at,
                                   allow_direct_merge,issue_tracker)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                p.id.to_string(), p.name, p.repo_url, p.default_branch, p.test_command,
                p.allow_external_llm, enum_str(&p.approval_mode), now(), p.allow_direct_merge, p.issue_tracker
            ],
        )?;
        Ok(())
    }

    pub fn projects(&self) -> anyhow::Result<Vec<Project>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT id,name,repo_url,default_branch,test_command,allow_external_llm,approval_mode,allow_direct_merge,issue_tracker FROM projects WHERE removed_at IS NULL ORDER BY name",
        )?;
        let v = s.query_map([], project_row)?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn project(&self, id: Uuid) -> anyhow::Result<Option<Project>> {
        Ok(self
            .c()
            .query_row(
                "SELECT id,name,repo_url,default_branch,test_command,allow_external_llm,approval_mode,allow_direct_merge,issue_tracker FROM projects WHERE id=?1",
                [id.to_string()],
                project_row,
            )
            .optional()?)
    }

    /// Takes a project out of ADE (its folder and branches stay on disk).
    pub fn remove_project(&self, id: Uuid) -> anyhow::Result<()> {
        let c = self.c();
        c.execute("UPDATE projects SET removed_at=?2, name=name||' #'||id WHERE id=?1", params![id.to_string(), now()])?;
        c.execute("UPDATE workspaces SET deleted_at=?2 WHERE project_id=?1 AND deleted_at IS NULL", params![id.to_string(), now()])?;
        Ok(())
    }

    // ── workspaces ──

    pub fn create_bot(&self, b: &Bot, own_project: Option<Uuid>) -> anyhow::Result<()> {
        self.c().execute(
            "INSERT INTO bots (id,name,identity,agent,host,project_id,workspace_id,own_project_id,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                b.id.to_string(), b.name, b.identity, b.agent, b.host, b.project_id.map(|p| p.to_string()),
                b.workspace_id.to_string(), own_project.map(|p| p.to_string()), b.created_at.to_rfc3339()
            ],
        )?;
        Ok(())
    }

    const BOT_COLS: &'static str = "id,name,identity,agent,host,project_id,workspace_id,created_at,own_project_id";

    fn bot_row(r: &Row) -> rusqlite::Result<(Bot, Option<Uuid>)> {
        Ok((
            Bot {
                id: uid(r.get(0)?),
                name: r.get(1)?,
                identity: r.get(2)?,
                agent: r.get(3)?,
                host: r.get(4)?,
                project_id: r.get::<_, Option<String>>(5)?.map(uid),
                workspace_id: uid(r.get(6)?),
                created_at: ts(r.get(7)?),
            },
            r.get::<_, Option<String>>(8)?.map(uid),
        ))
    }

    /// Bots with the id of their own (standalone) project, if any.
    pub fn bots(&self) -> anyhow::Result<Vec<(Bot, Option<Uuid>)>> {
        let c = self.c();
        let mut s = c.prepare(&format!("SELECT {} FROM bots WHERE deleted_at IS NULL ORDER BY created_at", Self::BOT_COLS))?;
        let v = s.query_map([], Self::bot_row)?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn bot(&self, id: Uuid) -> anyhow::Result<Option<(Bot, Option<Uuid>)>> {
        let c = self.c();
        Ok(c.query_row(&format!("SELECT {} FROM bots WHERE id=?1 AND deleted_at IS NULL", Self::BOT_COLS), [id.to_string()], Self::bot_row)
            .optional()?)
    }

    pub fn setting(&self, key: &str) -> anyhow::Result<Option<String>> {
        Ok(self.c().query_row("SELECT value FROM app_settings WHERE key=?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_setting(&self, key: &str, value: Option<&str>) -> anyhow::Result<()> {
        match value {
            Some(v) => self.c().execute("INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key, v])?,
            None => self.c().execute("DELETE FROM app_settings WHERE key=?1", [key])?,
        };
        Ok(())
    }

    pub fn bot_for_workspace(&self, ws: Uuid) -> anyhow::Result<Option<Bot>> {
        let c = self.c();
        Ok(c.query_row(
            &format!("SELECT {} FROM bots WHERE workspace_id=?1 AND deleted_at IS NULL", Self::BOT_COLS),
            [ws.to_string()],
            Self::bot_row,
        )
        .optional()?
        .map(|b| b.0))
    }

    pub fn delete_bot(&self, id: Uuid) -> anyhow::Result<()> {
        self.c().execute("UPDATE bots SET deleted_at=?2, name=name||' #'||id WHERE id=?1", params![id.to_string(), now()])?;
        Ok(())
    }

    pub fn create_workspace(&self, w: &Workspace, path: &str) -> anyhow::Result<()> {
        self.c().execute(
            "INSERT INTO workspaces (id,project_id,name,branch,base_branch,path,created_by,created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                w.id.to_string(), w.project_id.to_string(), w.name, w.branch, w.base_branch, path,
                w.created_by.to_string(), w.created_at.to_rfc3339()
            ],
        )?;
        Ok(())
    }

    pub fn workspaces(&self, project_id: Uuid) -> anyhow::Result<Vec<Workspace>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT id,project_id,name,branch,base_branch,created_by,created_at,path,archived_at FROM workspaces
             WHERE project_id=?1 AND deleted_at IS NULL ORDER BY archived_at IS NOT NULL, created_at DESC",
        )?;
        let v = s.query_map([project_id.to_string()], |r| Ok(ws_row(r)?.ws))?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn workspace(&self, id: Uuid) -> anyhow::Result<Option<WorkspaceRow>> {
        Ok(self
            .c()
            .query_row(
                "SELECT id,project_id,name,branch,base_branch,created_by,created_at,path,archived_at FROM workspaces
                 WHERE id=?1 AND deleted_at IS NULL",
                [id.to_string()],
                ws_row,
            )
            .optional()?)
    }

    pub fn set_archived(&self, id: Uuid, archived: bool) -> anyhow::Result<()> {
        let v = archived.then(now);
        self.c().execute("UPDATE workspaces SET archived_at=?2 WHERE id=?1", params![id.to_string(), v])?;
        Ok(())
    }

    pub fn set_workspace_branch(&self, id: Uuid, branch: &str) -> anyhow::Result<()> {
        self.c().execute("UPDATE workspaces SET branch=?2 WHERE id=?1", params![id.to_string(), branch])?;
        Ok(())
    }

    /// Non-deleted workspaces of a project with their folder.
    /// Name and base branch of the last workspace that lived at `path` (now forgotten).
    pub fn last_workspace_at(&self, path: &str) -> anyhow::Result<Option<(String, String)>> {
        Ok(self
            .c()
            .query_row(
                "SELECT name, base_branch FROM workspaces WHERE path=?1 AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1",
                [path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    pub fn workspace_paths(&self, project_id: Uuid) -> anyhow::Result<Vec<(Workspace, String)>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT id,project_id,name,branch,base_branch,created_by,created_at,path,archived_at FROM workspaces
             WHERE project_id=?1 AND deleted_at IS NULL",
        )?;
        let v = s.query_map([project_id.to_string()], |r| { let w = ws_row(r)?; Ok((w.ws, w.path)) })?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn rename_workspace(&self, id: Uuid, name: &str) -> anyhow::Result<()> {
        self.c().execute("UPDATE workspaces SET name=?2 WHERE id=?1", params![id.to_string(), name])?;
        Ok(())
    }

    pub fn update_bot(&self, id: Uuid, name: &str, identity: &str, agent: &str) -> anyhow::Result<()> {
        self.c().execute(
            "UPDATE bots SET name=?2, identity=?3, agent=?4 WHERE id=?1",
            params![id.to_string(), name, identity, agent],
        )?;
        Ok(())
    }

    pub fn delete_workspace(&self, id: Uuid) -> anyhow::Result<()> {
        self.c().execute("UPDATE workspaces SET deleted_at=?2 WHERE id=?1", params![id.to_string(), now()])?;
        Ok(())
    }

    // ── runs ──

    pub fn insert_run(&self, st: &ade_agent::RunState) -> anyhow::Result<()> {
        let n = now();
        self.c().execute(
            "INSERT INTO runs (id,workspace_id,project_id,model,prompt,status,step,error,state_json,created_by,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?11)",
            params![
                st.id.to_string(), st.workspace_id.to_string(), st.project_id.to_string(), st.model, st.prompt,
                st.status.as_str(), st.step, st.error, serde_json::to_string(st)?, st.user_id.to_string(), n
            ],
        )?;
        Ok(())
    }

    pub fn save_run(&self, st: &ade_agent::RunState) -> anyhow::Result<()> {
        self.c().execute(
            "UPDATE runs SET status=?2, step=?3, error=?4, state_json=?5, updated_at=?6 WHERE id=?1",
            params![st.id.to_string(), st.status.as_str(), st.step, st.error, serde_json::to_string(st)?, now()],
        )?;
        Ok(())
    }

    pub fn run(&self, id: Uuid) -> anyhow::Result<Option<Run>> {
        Ok(self.c().query_row(&format!("{RUN_SELECT} WHERE id=?1"), [id.to_string()], run_row).optional()?)
    }

    pub fn runs(&self, workspace_id: Uuid) -> anyhow::Result<Vec<Run>> {
        let c = self.c();
        let mut s = c.prepare(&format!("{RUN_SELECT} WHERE workspace_id=?1 ORDER BY created_at DESC"))?;
        let v = s.query_map([workspace_id.to_string()], run_row)?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    /// All runs (newest first) with workspace/project names, for the task list and sidebar.
    pub fn run_list(&self, limit: i64) -> anyhow::Result<Vec<RunListItem>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT r.id,r.workspace_id,r.model,r.prompt,r.status,r.step,r.error,r.created_by,r.created_at,r.updated_at,
                    w.name, p.id, p.name, COALESCE(u.name,''),
                    (SELECT COUNT(*) FROM approvals a WHERE a.run_id=r.id AND a.status='pending'),
                    COALESCE(json_extract(r.state_json,'$.mode'),'') AS mode
             FROM runs r JOIN workspaces w ON w.id=r.workspace_id JOIN projects p ON p.id=r.project_id
             LEFT JOIN users u ON u.id=r.created_by
             WHERE w.deleted_at IS NULL ORDER BY r.updated_at DESC LIMIT ?1",
        )?;
        let v = s
            .query_map([limit], |r| {
                Ok(RunListItem {
                    run: run_row(r)?,
                    workspace_name: r.get(10)?,
                    project_id: uid(r.get(11)?),
                    project_name: r.get(12)?,
                    created_by_name: r.get(13)?,
                    pending_approvals: r.get(14)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn stats(&self) -> anyhow::Result<Stats> {
        let c = self.c();
        let (active, waiting): (u32, u32) = c.query_row(
            "SELECT COUNT(*) FILTER (WHERE status NOT IN ('completed','failed','cancelled','idle')),
                    COUNT(*) FILTER (WHERE status='awaiting_approval') FROM runs",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let today = Utc::now().format("%Y-%m-%d").to_string();
        let (tin, tout): (i64, i64) = c.query_row(
            "SELECT COALESCE(SUM(json_extract(detail_json,'$.input_tokens')),0),
                    COALESCE(SUM(json_extract(detail_json,'$.output_tokens')),0)
             FROM audit_log WHERE action='llm_call' AND ts >= ?1",
            [today],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let mut q = c.prepare(
            "SELECT json_extract(detail_json,'$.model') m, COUNT(*),
                    COALESCE(SUM(json_extract(detail_json,'$.input_tokens')),0),
                    COALESCE(SUM(json_extract(detail_json,'$.output_tokens')),0)
             FROM audit_log WHERE action='llm_call' AND ts >= ?1 GROUP BY m ORDER BY 3 DESC",
        )?;
        let by_model_today = q
            .query_map([Utc::now().format("%Y-%m-%d").to_string()], |r| {
                Ok(ModelUsage {
                    model: r.get::<_, Option<String>>(0)?.unwrap_or_default(),
                    calls: r.get::<_, i64>(1)? as u64,
                    input_tokens: r.get::<_, i64>(2)? as u64,
                    output_tokens: r.get::<_, i64>(3)? as u64,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(Stats {
            active_runs: active,
            awaiting_approval: waiting,
            tokens_in_today: tin as u64,
            tokens_out_today: tout as u64,
            by_model_today,
        })
    }

    /// Token usage per user and model over the last `days` days.
    pub fn usage(&self, days: i64) -> anyhow::Result<Vec<UsageRow>> {
        let since = (Utc::now() - chrono::Duration::days(days)).to_rfc3339();
        let c = self.c();
        let mut q = c.prepare(
            "SELECT COALESCE(u.name,'—'), json_extract(a.detail_json,'$.model') m,
                    MAX(COALESCE(json_extract(a.detail_json,'$.external'),0)), COUNT(*),
                    COALESCE(SUM(json_extract(a.detail_json,'$.input_tokens')),0),
                    COALESCE(SUM(json_extract(a.detail_json,'$.output_tokens')),0)
             FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
             WHERE a.action='llm_call' AND a.ts >= ?1
             GROUP BY 1, 2 ORDER BY 5 DESC",
        )?;
        let v = q
            .query_map([since], |r| {
                Ok(UsageRow {
                    user_name: r.get(0)?,
                    model: r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    external: r.get::<_, i64>(2)? != 0,
                    calls: r.get::<_, i64>(3)? as u64,
                    input_tokens: r.get::<_, i64>(4)? as u64,
                    output_tokens: r.get::<_, i64>(5)? as u64,
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(v)
    }

    /// Text the agent wrote into files in this workspace (write_file content, edit_file new_text).
    pub fn agent_written_text(&self, workspace_id: Uuid) -> anyhow::Result<Vec<String>> {
        let c = self.c();
        let mut q = c.prepare(
            "SELECT e.kind_json FROM run_events e JOIN runs r ON r.id=e.run_id
             WHERE r.workspace_id=?1 AND e.kind_json LIKE '%\"type\":\"tool_call\"%'",
        )?;
        let mut out = Vec::new();
        for k in q.query_map([workspace_id.to_string()], |r| r.get::<_, String>(0))? {
            let v: Value = serde_json::from_str(&k?)?;
            let input = &v["input"];
            match v["name"].as_str() {
                Some("write_file") => out.extend(input["content"].as_str().map(str::to_string)),
                Some("edit_file") => out.extend(input["new_text"].as_str().map(str::to_string)),
                _ => {}
            }
        }
        Ok(out)
    }

    /// Most recent agent snapshot in this workspace.
    pub fn latest_checkpoint(&self, workspace_id: Uuid) -> anyhow::Result<Option<String>> {
        Ok(self
            .c()
            .query_row(
                "SELECT c.commit_sha FROM checkpoints c JOIN runs r ON r.id=c.run_id
                 WHERE r.workspace_id=?1 ORDER BY c.created_at DESC LIMIT 1",
                [workspace_id.to_string()],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn run_state(&self, id: Uuid) -> anyhow::Result<Option<ade_agent::RunState>> {
        let s: Option<String> = self
            .c()
            .query_row("SELECT state_json FROM runs WHERE id=?1", [id.to_string()], |r| r.get(0))
            .optional()?;
        Ok(match s {
            Some(s) => Some(serde_json::from_str(&s)?),
            None => None,
        })
    }

    pub fn unfinished_runs(&self) -> anyhow::Result<Vec<Uuid>> {
        let c = self.c();
        let mut s = c.prepare("SELECT id FROM runs WHERE status NOT IN ('completed','failed','cancelled')")?;
        let v = s.query_map([], |r| r.get::<_, String>(0))?.map(|r| r.map(uid)).collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn append_event(&self, run_id: Uuid, kind: &EventKind) -> anyhow::Result<RunEvent> {
        let c = self.c();
        let seq: i64 = c.query_row(
            "SELECT COALESCE(MAX(seq),0)+1 FROM run_events WHERE run_id=?1",
            [run_id.to_string()],
            |r| r.get(0),
        )?;
        let t = Utc::now();
        c.execute(
            "INSERT INTO run_events (run_id,seq,ts,kind_json) VALUES (?1,?2,?3,?4)",
            params![run_id.to_string(), seq, t.to_rfc3339(), serde_json::to_string(kind)?],
        )?;
        Ok(RunEvent { seq, run_id, ts: t, kind: kind.clone() })
    }

    pub fn events(&self, run_id: Uuid, after: i64) -> anyhow::Result<Vec<RunEvent>> {
        let c = self.c();
        let mut s = c.prepare("SELECT seq,ts,kind_json FROM run_events WHERE run_id=?1 AND seq>?2 ORDER BY seq")?;
        let rows = s.query_map(params![run_id.to_string(), after], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        let mut v = Vec::new();
        for row in rows {
            let (seq, t, k) = row?;
            v.push(RunEvent { seq, run_id, ts: ts(t), kind: serde_json::from_str(&k)? });
        }
        Ok(v)
    }

    // ── approvals ──

    pub fn create_approval(&self, run_id: Uuid, call_id: &str, tool: &str, input: &Value, reason: &str) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        self.c().execute(
            "INSERT INTO approvals (id,run_id,call_id,tool,input_json,reason,status,created_at) VALUES (?1,?2,?3,?4,?5,?6,'pending',?7)",
            params![id.to_string(), run_id.to_string(), call_id, tool, input.to_string(), reason, now()],
        )?;
        Ok(id)
    }

    pub fn approval(&self, id: Uuid) -> anyhow::Result<Option<ApprovalRow>> {
        Ok(self
            .c()
            .query_row("SELECT run_id,status,note FROM approvals WHERE id=?1", [id.to_string()], |r| {
                Ok(ApprovalRow { run_id: uid(r.get(0)?), status: r.get(1)?, note: r.get(2)? })
            })
            .optional()?)
    }

    /// Returns false if the approval was already decided (first decision wins).
    pub fn decide_approval(&self, id: Uuid, approved: bool, by: Uuid, note: Option<&str>) -> anyhow::Result<bool> {
        let n = self.c().execute(
            "UPDATE approvals SET status=?2, decided_by=?3, note=?4, decided_at=?5 WHERE id=?1 AND status='pending'",
            params![id.to_string(), if approved { "approved" } else { "rejected" }, by.to_string(), note, now()],
        )?;
        Ok(n == 1)
    }

    // ── checkpoints ──

    pub fn add_checkpoint(&self, run_id: Uuid, step: u32, commit: &str) -> anyhow::Result<Uuid> {
        let id = Uuid::new_v4();
        self.c().execute(
            "INSERT INTO checkpoints (id,run_id,step,commit_sha,created_at) VALUES (?1,?2,?3,?4,?5)",
            params![id.to_string(), run_id.to_string(), step, commit, now()],
        )?;
        Ok(id)
    }

    pub fn checkpoints(&self, run_id: Uuid) -> anyhow::Result<Vec<Checkpoint>> {
        let c = self.c();
        let mut s = c.prepare("SELECT id,run_id,step,commit_sha,created_at FROM checkpoints WHERE run_id=?1 ORDER BY created_at")?;
        let v = s.query_map([run_id.to_string()], checkpoint_row)?.collect::<Result<_, _>>()?;
        Ok(v)
    }

    pub fn checkpoint(&self, id: Uuid) -> anyhow::Result<Option<Checkpoint>> {
        Ok(self
            .c()
            .query_row("SELECT id,run_id,step,commit_sha,created_at FROM checkpoints WHERE id=?1", [id.to_string()], checkpoint_row)
            .optional()?)
    }

    // ── audit ──

    pub fn audit(&self, user: Option<Uuid>, project: Option<Uuid>, run: Option<Uuid>, action: &str, detail: &Value) {
        let r = self.c().execute(
            "INSERT INTO audit_log (ts,user_id,project_id,run_id,action,detail_json) VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                now(), user.map(|u| u.to_string()), project.map(|u| u.to_string()), run.map(|u| u.to_string()),
                action, detail.to_string()
            ],
        );
        if let Err(e) = r {
            tracing::error!("audit write failed: {e}");
        }
    }

    pub fn audit_entries(&self, limit: i64) -> anyhow::Result<Vec<AuditEntry>> {
        let c = self.c();
        let mut s = c.prepare(
            "SELECT id,ts,user_id,project_id,run_id,action,detail_json FROM audit_log ORDER BY id DESC LIMIT ?1",
        )?;
        let v = s
            .query_map([limit], |r| {
                let o = |i| r.get::<_, Option<String>>(i).map(|s| s.map(uid));
                Ok(AuditEntry {
                    id: r.get(0)?,
                    ts: ts(r.get(1)?),
                    user_id: o(2)?,
                    project_id: o(3)?,
                    run_id: o(4)?,
                    action: r.get(5)?,
                    detail: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or(Value::Null),
                })
            })?
            .collect::<Result<_, _>>()?;
        Ok(v)
    }
}

const RUN_SELECT: &str =
    "SELECT id,workspace_id,model,prompt,status,step,error,created_by,created_at,updated_at,
            COALESCE(json_extract(state_json,'$.mode'),'') AS mode FROM runs";

fn enum_str<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default()
}

fn user_row(r: &Row) -> rusqlite::Result<User> {
    Ok(User { id: uid(r.get(0)?), name: r.get(1)?, is_admin: r.get(2)? })
}

fn project_row(r: &Row) -> rusqlite::Result<Project> {
    Ok(Project {
        id: uid(r.get(0)?),
        name: r.get(1)?,
        repo_url: r.get(2)?,
        default_branch: r.get(3)?,
        test_command: r.get(4)?,
        allow_external_llm: r.get(5)?,
        approval_mode: serde_json::from_value(Value::String(r.get(6)?)).unwrap_or_default(),
        allow_direct_merge: r.get(7)?,
        issue_tracker: r.get(8)?,
    })
}

fn ws_row(r: &Row) -> rusqlite::Result<WorkspaceRow> {
    Ok(WorkspaceRow {
        ws: Workspace {
            id: uid(r.get(0)?),
            project_id: uid(r.get(1)?),
            name: r.get(2)?,
            branch: r.get(3)?,
            base_branch: r.get(4)?,
            created_by: uid(r.get(5)?),
            created_at: ts(r.get(6)?),
            archived: r.get::<_, Option<String>>(8)?.is_some(),
            path: r.get(7)?,
        },
        path: r.get(7)?,
    })
}

fn run_row(r: &Row) -> rusqlite::Result<Run> {
    Ok(Run {
        id: uid(r.get(0)?),
        workspace_id: uid(r.get(1)?),
        model: r.get(2)?,
        prompt: r.get(3)?,
        status: RunStatus::parse(&r.get::<_, String>(4)?).unwrap_or(RunStatus::Failed),
        step: r.get(5)?,
        error: r.get(6)?,
        created_by: uid(r.get(7)?),
        created_at: ts(r.get(8)?),
        updated_at: ts(r.get(9)?),
        mode: r.get("mode")?,
    })
}

fn checkpoint_row(r: &Row) -> rusqlite::Result<Checkpoint> {
    Ok(Checkpoint {
        id: uid(r.get(0)?),
        run_id: uid(r.get(1)?),
        step: r.get(2)?,
        commit: r.get(3)?,
        created_at: ts(r.get(4)?),
    })
}
