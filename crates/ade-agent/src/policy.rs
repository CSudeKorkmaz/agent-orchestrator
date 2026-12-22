//! Human-in-the-loop policy: which tool calls need explicit approval.

use ade_protocol::ApprovalMode;
use serde_json::Value;

pub fn approval_reason(mode: ApprovalMode, tool: &str, input: &Value) -> Option<String> {
    let is_write = matches!(tool, "write_file" | "edit_file");
    let is_mcp = tool.starts_with("mcp__");
    match mode {
        ApprovalMode::Never => None,
        ApprovalMode::Always => {
            if is_write {
                Some("File change (approval mode: always)".into())
            } else if tool == "run_command" {
                Some("Shell command".into())
            } else if is_mcp {
                Some("External MCP tool".into())
            } else {
                None
            }
        }
        ApprovalMode::Risky => {
            if tool == "run_command" {
                let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
                (!is_read_only_command(cmd)).then(|| "Shell command (not read-only)".into())
            } else if is_mcp {
                Some("External MCP tool".into())
            } else {
                None
            }
        }
    }
}

/// Conservative allow-list: a single, simple, read-only command with no shell
/// metacharacters (so it cannot chain, redirect or substitute anything).
pub fn is_read_only_command(cmd: &str) -> bool {
    let cmd = cmd.trim();
    if cmd.is_empty() || cmd.chars().any(|c| ";&|><$`\\\n(){}*?!~".contains(c)) {
        return false;
    }
    let mut words = cmd.split_whitespace();
    match words.next() {
        Some("ls" | "pwd" | "cat" | "head" | "tail" | "wc" | "grep" | "tree" | "stat" | "file") => true,
        Some("git") => matches!(words.next(), Some("status" | "diff" | "log" | "show" | "branch" | "rev-parse")),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_only_detection() {
        assert!(is_read_only_command("ls -la src"));
        assert!(is_read_only_command("git status --short"));
        assert!(!is_read_only_command("git push"));
        assert!(!is_read_only_command("ls; rm -rf /"));
        assert!(!is_read_only_command("cat a > b"));
        assert!(!is_read_only_command("cat $(whoami)"));
        assert!(!is_read_only_command("rm -rf ."));
    }

    #[test]
    fn modes() {
        let rm = json!({"command": "rm x"});
        assert!(approval_reason(ApprovalMode::Risky, "run_command", &rm).is_some());
        assert!(approval_reason(ApprovalMode::Risky, "write_file", &json!({})).is_none());
        assert!(approval_reason(ApprovalMode::Always, "write_file", &json!({})).is_some());
        assert!(approval_reason(ApprovalMode::Never, "run_command", &rm).is_none());
        assert!(approval_reason(ApprovalMode::Risky, "mcp__jira__create", &json!({})).is_some());
    }
}
