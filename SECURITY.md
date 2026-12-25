# Security Policy

## Supported Versions

Security fixes are applied to the latest commit on the `main` branch of `OpenScienceInfra-iOS`
(covering the unified Tauri v2 Desktop/iOS host, `tauri-plugin-osi-platform`, `@osi/mobile-kit`,
and the Web/PWA Hub).

## Security & Privacy Architecture

Open Science Infra is designed as an offline-first, least-privilege scientific host:

- **Strict Offline Mode & Clinical PHI Floor:** Whole-slide pathology and clinical imaging formats
  (`.svs`, `.scn`, `.ndpi`, `.mrxs`, `.dcm`, `.qptiff`) automatically enforce `strict_offline`
  egress locks, path redaction, and local-only storage.
- **Per-Studio Isolation:** On Desktop, each studio runs in an isolated `studio-<slug>` window
  with `withGlobalTauri: false`, dedicated profile storage, and least-privilege dynamic ACLs.
- **Signed Supply Chain:** Studio bundles and registry catalogs are verified with TUF-style
  threshold Ed25519 signatures and SHA-256 integrity digests.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via GitHub Security Advisories:
- https://github.com/jameshyojaelee/OpenScienceInfra-iOS/security/advisories/new

Please include:
1. Affected component (`src-tauri`, `tauri-plugin-osi-platform`, `apps/hub`, `@osi/mobile-kit`, or scripts)
2. Reproduction steps or minimal proof of concept
3. Impact assessment (e.g., Strict Offline bypass, PHI leakage, capability escalation, or signature bypass)

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.
