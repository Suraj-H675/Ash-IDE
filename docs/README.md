# Ash IDE engineering documentation

## Native Windows development

Use a native Windows checkout, PowerShell, the Node and pnpm pins in the [Foundation workflow](../.github/workflows/foundation.yml), and the native build dependencies described by the project scripts. No WSL product dependency is intended.

Run from the repository root:

| Task                             | Command                        |
| -------------------------------- | ------------------------------ |
| Install locked dependencies      | pnpm install --frozen-lockfile |
| Start the desktop in development | pnpm dev                       |
| Test                             | pnpm test                      |
| Check TypeScript                 | pnpm typecheck                 |
| Build Windows package            | pnpm run build:win             |

The source-only and test-only checks do not imply packaged Windows product acceptance. See [README](../README.md) for the current implementation and limitations.

## Reference and evidence

- [Architecture](architecture/initial-desktop.md): initial system design.
- [Native build notes](native-build/agent-browser-owned-source.md): pinned browser build provenance and method; historical platform assumptions are not current product support claims.
- [QA history](qa/): dated acceptance records and reproduction notes; preserve evidence, distinguish historical Linux from native Windows.
- [Source provenance](provenance/): license/source import and adaptations/exclusions; preserve these ledgers.

After the private-folder protections are verified, local engineering notes may live in the ignored repository-root .private directory. Do not put credentials, signing keys, real user profiles, or other secrets there; it is not an encrypted vault and is not a published documentation destination.
