# ADE control plane image. Build from the repo root:
#   docker build -f deploy/Dockerfile -t 127.0.0.1:5000/ade/ade-server:<tag> .
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
# The desktop crate is a workspace member; only its manifest is needed to resolve the workspace.
COPY apps/desktop/src-tauri/Cargo.toml apps/desktop/src-tauri/Cargo.toml
RUN mkdir -p apps/desktop/src-tauri/src && echo "fn main() {}" > apps/desktop/src-tauri/src/main.rs \
 && touch apps/desktop/src-tauri/src/lib.rs
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release -p ade-server && cp target/release/ade-server /ade-server

FROM debian:bookworm-slim
# Agents run commands with bash/git/python in their workspace (LocalRuntime, until KubeRuntime lands).
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash git ca-certificates python3 python3-pip curl ripgrep tini \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 10001 --create-home ade
COPY --from=build /ade-server /usr/local/bin/ade-server
USER ade
WORKDIR /home/ade
ENV ADE_CONFIG=/etc/ade/ade-server.toml
EXPOSE 8787
ENTRYPOINT ["tini", "--", "ade-server"]
CMD ["serve"]
