#!/usr/bin/env bash
# Creates a local demo: a sample git repo, an admin user and a project.
# The API key is written to .ade-data/dev-api-key.txt (gitignored).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f ade-server.toml ] || cp ade-server.example.toml ade-server.toml
cargo build -q -p ade-server
BIN=target/debug/ade-server
mkdir -p .ade-data
REPO="$PWD/.ade-data/demo-repo"
if [ ! -d "$REPO/.git" ]; then
  mkdir -p "$REPO" && cd "$REPO"
  git init -q -b main
  printf '# Demo\n\nTODO: write the setup steps.\n' > README.md
  printf 'def add(a, b):\n    return a + b  # TODO: add types\n' > calc.py
  printf 'from calc import add\nassert add(2, 3) == 5\nprint("ok")\n' > test_calc.py
  git add . && git -c user.name=dev -c user.email=dev@local commit -qm "initial"
  cd - >/dev/null
fi
if ! $BIN user-add --name dev --admin > .ade-data/user.out 2>/dev/null; then
  echo "user 'dev' already exists; issuing a new key"
  $BIN key-add --name dev > .ade-data/user.out
fi
grep -o 'ade_k_[0-9a-f]*' .ade-data/user.out > .ade-data/dev-api-key.txt; rm .ade-data/user.out
$BIN project-add --name demo --repo "$REPO" --branch main --test-command "python3 test_calc.py" 2>/dev/null || true
echo "API key written to .ade-data/dev-api-key.txt"
echo "Start the server with: target/debug/ade-server serve"
