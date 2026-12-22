# Open Science Infra for iOS & iPadOS

Unified, offline-first, MIT-licensed Tauri v2 iOS & iPadOS application uniting all 6 scientific studios from [openscienceinfra.com](https://openscienceinfra.com/):

- **pStash** — Molecular cloning, plasmids & sequencing traces
- **FlowCyto** — Flow, 64-detector spectral & CyTOF cytometry
- **Pixelogy** — Bio-imaging, 3D confocal, blots, gels & histology (RUO)
- **BondSmith** — Publication chemical CAD & 120fps Bruker 1D NMR (with static `ChemRdkit.xcframework`)
- **SigCurve** — Biostatistics, 43 curve models & publication graphing
- **FigSmith** — Scientific schematics, journal plates & 60fps Motion Studio (`AVAssetWriter`)

## Adding a New Studio (#7+)

See [`STUDIO_CONTRACT.md`](./STUDIO_CONTRACT.md):
1. Implement `npm run build:ios-module` (emitting `dist-ios/studio.manifest.json`) in the new studio repo.
2. Add 1 entry to [`studios.lock.json`](./studios.lock.json).
3. If the studio has native Rust commands, add 1 line to `src-tauri/Cargo.toml` and `.plugin(...)` in `src-tauri/src/lib.rs`.
4. Run `npm run sync:studios`.

## Local Verification (Zero Local Xcode Required)

```bash
npm install
npm run sync:studios
npm run typecheck
npm run test
npm run build:hub
cargo test --manifest-path plugins/tauri-plugin-osi-platform/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios
```
