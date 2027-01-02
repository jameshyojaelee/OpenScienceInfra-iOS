# Open Science Infra for iOS and iPadOS

An open-source iPhone and iPad app that puts seven lab tools from [openscienceinfra.com](https://openscienceinfra.com/) in one place. It is designed to work offline.

| Studio | Use it for |
|---|---|
| [pStash](https://github.com/jameshyojaelee/pStash) | Molecular cloning, plasmids and sequencing traces |
| [FlowCyto](https://github.com/jameshyojaelee/FlowCyto) | Flow, spectral and CyTOF cytometry |
| [Pixelogy](https://github.com/jameshyojaelee/Pixelogy) | Microscopy, blots, gels and histology (research use only) |
| [CytoCount](https://github.com/jameshyojaelee/CytoCount) | Brightfield and fluorescence cell counting |
| [BondSmith](https://github.com/jameshyojaelee/BondSmith) | Chemical drawing and 1D/2D NMR |
| [ChromSmith](https://github.com/jameshyojaelee/ChromSmith) | Chromatography, FPLC/SEC, chiral HPLC and LC-MS *(desktop & web; iOS module planned)* |
| [SigCurve](https://github.com/jameshyojaelee/SigCurve) | Statistics, curve fitting and graphs |
| [FigSmith](https://github.com/jameshyojaelee/FigSmith) | Scientific figures and animations |

## Development

These steps are for building from source. The app needs iOS 16 or later and is built with Tauri v2.

Clone the studio repositories next to this one and build their iOS modules first. `sync:studios` copies the modules in and warns about any that are missing. [`studios.lock.json`](studios.lock.json) lists the expected folders and build commands.

```bash
npm install
npm run sync:studios
npm run typecheck
npm run test
npm run build:hub
cargo test --manifest-path plugins/tauri-plugin-osi-platform/Cargo.toml
cargo check --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios
```

## Adding a studio

1. In the studio's repository, add an `npm run build:ios-module` script that writes `dist-ios/studio.manifest.json`.
2. Add the studio to [`studios.lock.json`](studios.lock.json).
3. If it has native Rust commands, add its plugin to `src-tauri/Cargo.toml` and `src-tauri/src/lib.rs`.
4. Run `npm run sync:studios`.

See [`STUDIO_CONTRACT.md`](STUDIO_CONTRACT.md) for the full requirements.

## License

MIT. See [LICENSE](LICENSE).
