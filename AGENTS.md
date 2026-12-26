# OpenScienceInfra-iOS Agent & Developer Fast-Tooling Guide

## Fast Code Search
- **NEVER run `grep -rn` across the repo root** (crawls `src-tauri/target/`, `plugins/*/target/`, `node_modules/`, and `apps/hub/public/studios/`).
- **ALWAYS use `git grep`**:
  ```bash
  git grep -n "pattern" -- src-tauri/src/ plugins/ apps/hub/src/ packages/ scripts/
  ```

## Fast Rust & Host Builds
- Both `src-tauri/Cargo.toml` and `plugins/tauri-plugin-osi-platform/Cargo.toml` configure `[profile.dev] debug = "line-tables-only"` and `[profile.dev.package."*"] opt-level = 2, debug = 0` to keep `target/` compact and dependency test execution fast.
- Do **not** `rm -rf plugins/tauri-plugin-osi-platform/target` before running tests unless troubleshooting a stale build script; wiping `target/` triggers 15–30 minute cold rebuilds.
