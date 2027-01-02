# Open Science Infra — iOS/iPadOS Studio Plugin Contract (v2)

This document is the single source of truth for integrating any Open Science Infra studio (the 7 core studios—pStash, FlowCyto, Pixelogy, CytoCount, BondSmith, SigCurve, FigSmith—and all future apps #8+) into the unified `OpenScienceInfra-iOS` Tauri v2 iOS/iPadOS & PWA application.

---

## 0. OSI v2 Platform Invariants

Every studio and host component MUST obey these cross-platform OSI v2 contracts:

1. **Naming & Vault Root:** Packages and CLIs publish under `@openscienceinfra/*` / `openscienceinfra`. Desktop Project Vaults default to `~/OSI-Vault/<project>/`; iOS sandboxes use `<App>/Documents/OSI-Vault/` with canonical artifact folders `{Plasmids, Cytometry, Imaging, CellCounts, Chemistry, Stats, Figures, Handoff}` plus dynamic `Apps/<slug>/` for App #8+ and root-level study design files (`samples.csv`, `design.json`).
2. **Spatial Calibration (`um_per_px`):** Canonical physical calibration unit is `um_per_px` (positive floating-point µm/pixel). Missing calibration MUST remain `null` with `calibrationSource: "uncalibrated"` and `status: "refused"` for physical-unit metrics—NEVER fabricate `1.0 µm/px`. Downsized/annotated raster exports MUST propagate `umPerExportedPx`.
3. **Default Categorical Palette (`okabe-ito`):** All cross-studio categorical plots and figure exports default to `okabe-ito` (`["#E69F00", "#56B4E9", "#009E73", "#F0E442", "#0072B2", "#D55E00", "#CC79A7", "#000000"]`) with a `>=7pt` font floor.
4. **Privacy Default (`Summary-Only`) & Hub-Only Strict Offline:** Default privacy tier is `summary_only` (zero pixels emitted to external/AI clients by default without hash-bound approval; typed metadata allowlist). `set_strict_offline` is restricted exclusively to the Hub shell (`osi-platform:hub`); mounted studio sub-apps CANNOT downgrade Strict Offline Mode or write across another studio's Vault folder.
5. **Cross-Studio Handoff (`osi-handoff-v2`):** Immutable Vault envelopes live at `OSI-Vault/Handoff/<uuid>/envelope.json` (with `handoff.json` v1 dual-read compatibility), open studio slugs, closed payload contracts (`osi.panel.svg/1`, `osi.panel.svg-raster/1`, `osi.panel.png/1`, `osi.table/1`, `osi.plate/1`, `osi.roi/1`, `osi.design/1`), mandatory payload `sha256` verification, provenance (`sourceUri`, `sourceRev`, `appVersion`, `recipeSha256`, `rawInputSha256s[]`, `attachedFiles[]`), and `application/vnd.osi.artifact-ref+json` Vault-reference mode for large (>512 MiB) datasets.
6. **Batch Imports (`osi.refs/1`):** Multi-file imports never overwrite colliding basenames (keyed by folder + content SHA-256) and pass a dot-free Run ID (`?run=<runId>`) pointing to `OSI-Vault/Handoff/Runs/<runId>/osi-refs.json`.

---

## 1. Per-Repo Deliverables

Each studio repository MUST provide:

1. **Frontend Mobile Module Build (`npm run build:ios-module`)**
   - Emits a self-contained static bundle to `dist-ios/` (at the repo root or `apps/web/dist-ios/` — declared in `studios.lock.json`).
   - Built with Vite `base: "./"` and `VITE_OSI_MOBILE=1`.
   - Omits desktop-only marketing/download pages (`download/`, `guide/`) to keep the IPA lean.
   - Emits `dist-ios/studio.manifest.json` conforming to Section 2.
   - Emits `dist-ios/icon.svg` (square brand icon).

2. **Decoupled Tauri v2 Plugin Crate (`tauri-plugin-<slug>`)**
   - Lives inside the studio's own repo (e.g., `crates/tauri-plugin-<slug>/` or `packages/tauri-plugin-<slug>/`).
   - Crate name: `tauri-plugin-<slug>`, lib name: `tauri_plugin_<slug>`.
   - Exposes:
     ```rust
     pub fn init<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R>
     ```
   - All commands are automatically namespaced by Tauri v2 as `plugin:<slug>|<command_name>`.
   - **Zero desktop-only crates on iOS**: `rfd`, `portable-pty`, `window-vibrancy`, `objc2-app-kit`, `windows-sys`, `libloading`, `tauri-plugin-updater`, `tauri-plugin-shell`, `tauri-plugin-process`, and local stdio MCP/CLI spawners MUST be gated out of `cfg(target_os = "ios")` (or omitted from the mobile plugin crate).
   - **TLS on iOS**: Any `reqwest` dependency MUST use `rustls` / `rustls-tls` (never `native-tls` / OpenSSL) on `target_os = "ios"`.
   - **Must pass**:
     ```bash
     cargo check --manifest-path <plugin>/Cargo.toml --target aarch64-apple-ios
     cargo check --manifest-path <plugin>/Cargo.toml --target aarch64-apple-ios-sim
     ```
   - **Custom URI Schemes (optional)**: Studios with custom binary protocols (`bioimg://` for Pixelogy, `figasset://` for FigSmith) export a helper function `pub fn register_protocol<R: tauri::Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R>` (or protocol handler + shared state) so the unified host attaches them to `WKURLSchemeHandler`.

3. **Zero Desktop Regressions**
   - Existing desktop builds (`macOS`, `Windows`, `Linux`), web studio builds, CLI/MCP builds, and unit tests MUST remain 100% intact and green.

---

## 2. `studio.manifest.json` Schema (v1)

```json
{
  "schemaVersion": 1,
  "slug": "pstash",
  "name": "pStash",
  "version": "0.2.1",
  "discipline": "biology",
  "tagline": "Molecular cloning, plasmid maps & sequencing checks",
  "replaces": "SnapGene & Benchling",
  "accentHex": "#a78bfa",
  "icon": "icon.svg",
  "entry": "index.html",
  "pluginName": "pstash",
  "supportedExtensions": ["pstash", "dna", "gb", "gbk", "ape", "fasta", "fastq", "ab1"],
  "handoffIn": ["application/vnd.pstash.construct+json"],
  "handoffOut": ["image/svg+xml", "application/pdf", "text/csv"],
  "minRamMb": 256,
  "supportsApplePencil": true,
  "requiresCamera": false,
  "requiresVideoExport": false,
  "odrPacks": []
}
```

Allowed `discipline` values: `"biology" | "chemistry" | "analysis"`.

---

## 3. Runtime Host Context (`window.__OSI_HOST__`)

When a studio runs inside `OpenScienceInfra-iOS`, the host injects `window.__OSI_HOST__` before any studio script executes (via Tauri `initialization_script` + query/hash params):

```ts
export interface OsiHostContext {
  readonly schemaVersion: 1;
  readonly hostVersion: string;
  readonly platform: "ios" | "ipados" | "macos" | "windows" | "linux";
  readonly studioSlug: string;
  readonly vaultRoot: string;
  readonly safeAreaInsets: { top: number; right: number; bottom: number; left: number };
  readonly applePencilConnected: boolean;
  readonly pendingOpenFile?: string | null;
  readonly pendingHandoffId?: string | null;
  readonly pendingRunId?: string | null;
  readonly returnToHub: () => void;
  readonly openStudio: (slug: string, options?: { handoffId?: string; filePath?: string; runId?: string }) => Promise<void>;
}
```

### IPC Namespacing Rule
Each studio's centralized IPC adapter MUST check for `window.__OSI_HOST__`:
- **Standalone Desktop**: `invoke(cmd, args)` (unchanged).
- **Inside OSI iOS Host**:
  - Studio-owned commands: `invoke(\`plugin:${slug}|${cmd}\`, args)`
  - Shared native iOS capabilities: `invoke(\`plugin:osi-platform|${cmd}\`, args)`

---

## 4. Shared `plugin:osi-platform|*` Command Surface

Every studio can invoke these native iOS commands (implemented in `OpenScienceInfra-iOS/plugins/tauri-plugin-osi-platform`):

| Command | Purpose |
|---|---|
| `plugin:osi-platform\|get_system_info` | Device class (`iphone`/`ipad`), iOS version, RAM tier, safe area insets, vault root, strict offline flag |
| `plugin:osi-platform\|set_strict_offline` | Persists global strict-offline toggle across all studios |
| `plugin:osi-platform\|pick_files` | `UIDocumentPickerViewController` multi-file import (returns copied/bookmarked vault paths) |
| `plugin:osi-platform\|pick_folder` | `UIDocumentPickerViewController` folder import (e.g. Bruker 1D NMR folder, OME-Zarr directory) |
| `plugin:osi-platform\|save_or_share_file` | Writes bytes atomically to temp/vault and opens `UIActivityViewController` (Share Sheet) |
| `plugin:osi-platform\|vault_list` | Lists files under `/Vault/<studio>/` or `/Vault/Handoff/` |
| `plugin:osi-platform\|vault_read_bytes` | Reads a file from the shared OSI Vault (returns base64 or raw binary) |
| `plugin:osi-platform\|vault_write_bytes` | Writes a file atomically into the shared OSI Vault |
| `plugin:osi-platform\|write_clipboard_multi_uti` | `UIPasteboard` simultaneous `com.adobe.pdf`, `public.svg-image`, `public.png`, and custom studio UTIs |
| `plugin:osi-platform\|capture_lab_image` | `AVCaptureSession` 16-bit RAW/DNG or uncompressed TIFF/PNG camera capture (gel/blot/plate) |
| `plugin:osi-platform\|video_export_probe` | Reports hardware `AVAssetWriter` capabilities (`h264`, `hevc`, `gif`, `webp`) |
| `plugin:osi-platform\|video_export_start` | Starts hardware MP4/GIF/WebP encoding session |
| `plugin:osi-platform\|video_export_push_frame` | Streams raw RGBA frame bytes to active `AVAssetWriter` session |
| `plugin:osi-platform\|video_export_finish` | Finalizes `+faststart` MP4/GIF/WebP and returns vault path (ready for Share Sheet) |
| `plugin:osi-platform\|video_export_cancel` | Cancels & cleans up active export session |
| `plugin:osi-platform\|create_handoff` | Writes a structured cross-studio handoff payload into `/Vault/Handoff/<id>/` |
| `plugin:osi-platform\|consume_handoff` | Reads a handoff payload by ID (and lists inbox items for target studio) |
| `plugin:osi-platform\|list_handoffs` | Lists pending/recent cross-studio handoffs |
| `plugin:osi-platform\|trigger_haptic` | `UIImpactFeedbackGenerator` (`light`, `medium`, `heavy`, `selection`, `success`, `warning`) |
| `plugin:osi-platform\|ensure_odr_pack` | Requests an Apple On-Demand Resources pack tag (e.g. `figsmith-icons-full`) and returns local mount path |
| `plugin:osi-platform\|live_v2_sign_envelope` | Signs an `osi-live-v2` payload with HMAC-SHA256 over RFC 8785 canonical JSON |
| `plugin:osi-platform\|live_v2_verify_envelope` | Verifies an inbound `osi-live-v2` signed envelope (constant-time HMAC-SHA256, TTL/skew, replay guard, local-only origin) |
| `plugin:osi-platform\|create_ios_pairing_challenge` | Creates a local LAN/USB `IosQrPairingChallengeV2` & `pixelogy-osi://pair?v=2&payload=` QR URI honoring `strict_offline` |
| `plugin:osi-platform\|verify_ios_pairing_ack` | Verifies an `IosQrPairingAckV2` handshake against a QR challenge (session, expiry, constant-time pairing code digest) |
| `plugin:osi-platform\|validate_pencil_stroke_batch` | Validates & sequence-orders `IosPencilStrokeV2` batches (normalized coords, pressure, altitude/azimuth, 6 tools) with optional HMAC signing |
| `plugin:osi-platform\|rectify_quad_homography_params` | Computes exact 4-corner planar homography (Hartley DLT + inverse) and tilt/reprojection QC for crooked bench captures |
| `plugin:osi-platform\|evaluate_capture_glare_and_scale` | Evaluates real-time specular glare, sensor clipping, and physical `um_per_px` calibration (90 mm Petri dish / 96-well plate / fiducial ruler) |

### Shared Events Emitted by Host
- `osi:memory-warning` — Studio MUST flush undo snapshots, tile caches, and unused WebGL buffers.
- `osi:open-file` — `{ path, extension, targetStudio }` when user opens a file from Files.app / AirDrop.
- `osi:handoff-received` — `{ handoffId, fromStudio, toStudio, mimeType, filePath, label }`.
- `osi:pencil-double-tap` — Apple Pencil double-tap gesture (toggle tool / undo).

---

## 5. Mobile UX & Touch Ergonomics Checklist (Required for All 6 Studios)

1. **Viewport & Safe Areas**: Use `100dvh` (never `100vh`), respect `env(safe-area-inset-top/bottom/left/right)`, and render a compact floating `← Hub` button (or mount `StudioHeaderBar` from `@osi/mobile-kit`) when `window.__OSI_HOST__` is present.
2. **Touch Targets**: All primary buttons, tabs, and tool icons ≥ `44×44px` on touch devices (`@media (pointer: coarse)`).
3. **Canvas Gestures**: Use Pointer Events (`touch-action: none` on canvases): 1-finger primary action/draw (with Apple Pencil `pointerType === 'pen'` palm rejection), 2-finger pinch-zoom & pan, 500ms long-press opening the existing context menu (replacing right-click).
4. **Adaptive Layouts**:
   - **iPad Landscape (≥ 1024px)**: Full studio layout with collapsible sidebars.
   - **iPad Portrait / Split View (640–1023px)**: Collapsible drawer sidebar + toggleable inspector sheet.
   - **iPhone (< 640px)**: Focused full-bleed canvas/editor + bottom toolbar + slide-over sheets for file browser & inspector.
5. **Desktop-Only UI Hidden on iOS**: Hide PTY terminals, local stdio MCP / CLI installers, macOS Gatekeeper hints, and desktop self-updaters when running inside `window.__OSI_HOST__`.
