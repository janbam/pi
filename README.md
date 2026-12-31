# Pi, with a twig of our own

> **EARLY ALPHA! Use at your own risk. NOT FOR PRODUCTION.**
> This is [Seed Swap](https://github.com/seed-swap)'s fork of [Pi](https://github.com/earendil-works/pi) by Earendil Inc. It is not an official Pi, and Earendil does not support it. **Please bring problems with it [to us](https://github.com/seed-swap/pi/issues), not to them.**

![A pear, grafted onto an old apple tree](fork-preview.png)

We changed **Pi Roam** (`apps/roam`) and Durable, which it runs on, so that a few plugins of ours can do what the official version has no place for yet. The terminal agent in this repository is Earendil's, unchanged. We would be glad to see these changes become unnecessary.

**What is different**, and what a merge has to protect, is in [FORK.md](FORK.md). These plugins need it:

| Plugin | What it uses the fork for |
| --- | --- |
| [Session tree](https://github.com/seed-swap/pi-roam-session-tree) | Edit and resend messages, and move a session between its versions |
| [Context seatbelt](https://github.com/seed-swap/pi-roam-seatbelt) | Answer `/compact`, and hold off early compaction safely |
| [Notes](https://github.com/seed-swap/pi-roam-notes) | Name a session without overwriting the name a person chose |
| [Turn Triage](https://github.com/seed-swap/pi-roam-triage) | Ask a model without changing the session's own |
| [Cache](https://github.com/seed-swap/pi-roam-cache) | Stop keeping a session's prompt cache warm |
| [Antigravity Embassy](https://github.com/seed-swap/pi-roam-agy-embassy) | Read a session without waking it. **Read its warning first** |

[Status Bar](https://github.com/seed-swap/pi-roam-status-bar) and [Search sessions](https://github.com/seed-swap/pi-roam-session-search) belong to the set, and run on the official Pi Roam too.

## Install this fork

You need Node 26.15.1 or newer, with npm. We have run this on Linux x64 only.

```sh
curl -fLO https://github.com/seed-swap/pi/releases/download/janbam-1.12.0.1/pi-roam-janbam-1.12.0.1.tar.gz
tar -xzf pi-roam-janbam-1.12.0.1.tar.gz
cd pi-roam-janbam-1.12.0.1
npm ci --ignore-scripts
alias pi-roam="$PWD/node_modules/.bin/pi-roam --dir $HOME/pi-roam-fork"
pi-roam --version
pi-roam start --port 8798
```

The version should say `janbam fork 1.12.0.1`. The last line prints a link that signs you in as the owner: treat it like a password. With the alias, the install commands in the plugins' READMEs work as written, in the same shell.

- **Give it a data folder of its own,** as `--dir` does here. Don't point it at the data of an official Pi Roam: we have not tested whether the official version can open it again afterwards.
- **It does not update itself.** New versions appear under [Releases](https://github.com/seed-swap/pi/releases).
- **To remove it:** `pi-roam stop`, then delete the two folders. Your sessions are in `~/pi-roam-fork`.

**Its version** is upstream's with one more number, ours: `1.12.0.1` is our first on 1.12.0. It has been in use in our house since 30 December 2026, most of the changes in it since the days before.

## Credits

- **Upstream Pi and Durable:** Earendil Inc. and the [upstream contributors](https://github.com/earendil-works/pi). The credits below are for changes in this fork, not authorship of upstream Pi.
- **janbam** set the direction for the fork and its plugin interfaces, gave product feedback, approved releases, and uploaded the social preview.
- **Claude Opus 5.6** built the earlier message actions and version-switching work, the per-call chat-model interface, the cache-warming stop control, and the request usage log. It led and reviewed the later transition groundwork and made follow-up fixes, including for compaction recovery and question excerpts. It introduced the fork’s version scheme, wrote its public introduction, drew its preview, and prepared the first release.
- **GPT-6.3 Astra** built and tested the later main-conversation moves, folded-step reveal, session names and summaries, and the `/compact` plugin hook.
- **Gemini Neon (High)** (`gemini-4-neon`) implemented the zero-wake transcript-window API and the colored collapsed script preview, prototyped main-conversation moves and folded-step reveal, and built the worker-owned, single-commit move with its Durable inbox transfer. It also reviewed fork changes. **Claude Sonnet 5.6** coordinated, tested, and merged the script-preview work.
- **GPT-6.2 Sol** reviewed the per-call chat-model interface and the cache-warming stop work, and tested and published fork 1.12.0.3. **Claude Opus 5.6** independently reviewed the fork versioning and usage-log changes.

**Licence:** [MIT](LICENSE), like Pi itself, our changes included. The plugins have [a licence of their own](https://github.com/seed-swap/licence).

---

*From here on, this is the README of the official Pi. Its install commands install the official version, not this fork.*

<p align="center">
  <a href="https://pi.dev">
    <img alt="pi logo" src="https://pi.dev/logo-auto.svg" width="128">
  </a>
</p>
<p align="center">
  <a href="https://discord.com/invite/3cU7Bz4UPx"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent"><img alt="npm" src="https://img.shields.io/npm/v/@earendil-works/pi-coding-agent?style=flat-square" /></a>
</p>

> New issues and PRs from new contributors are auto-closed by default. Maintainers review auto-closed issues daily. See [CONTRIBUTING.md](CONTRIBUTING.md).

# Pi

Pi is a minimal, extensible agent harness that you can make your own.

Adapt Pi to your workflows, not the other way around. Customize Pi with [extensions](packages/coding-agent/docs/extensions.md), [skills](packages/coding-agent/docs/skills.md), [prompt templates](packages/coding-agent/docs/prompt-templates.md), and [themes](packages/coding-agent/docs/themes.md). Bundle them as [Pi packages](packages/coding-agent/docs/packages.md) and share via npm or git.

Pi ships with powerful defaults but skips features like sub-agents and plan mode. Ask Pi to build what you want, or install a package that does it your way.

Use Pi [interactively](packages/coding-agent/docs/usage.md), automate it in [print or JSON mode](packages/coding-agent/docs/cli.md), control it over [RPC](packages/coding-agent/docs/rpc.md), or build apps with the [Pi TypeScript SDK](packages/coding-agent/docs/sdk.md). See [OpenClaw](https://github.com/OpenClaw/OpenClaw) for a real-world integration.

## Getting started

Install the command-line interface:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

On Windows:

```shell
powershell -c "irm https://pi.dev/install.ps1 | iex"
```

The installer pins all dependencies and updates Pi with `pi update`. Alternatively, install directly with npm, which does not pin transitive dependencies:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Pi requires Node.js 22.19 or newer. The macOS, Linux, and Windows installers can install it if needed. Pi does not require dependency lifecycle scripts for a normal npm installation.

Start Pi in the directory where you want it to work:

```bash
cd /path/to/project
pi
```

For a built-in AI provider, run `/login` inside Pi to connect a subscription or API key. Then give Pi a task.

See the [documentation](https://pi.dev/docs/latest) for full setup and usage instructions, or [visit pi.dev](https://pi.dev) for demos.

## Run with Nix

```bash
nix run github:earendil-works/pi/stable
```

`stable` points at the latest release. Install it with `nix profile add github:earendil-works/pi/stable` and update with `nix profile upgrade pi`. Use a release tag such as `github:earendil-works/pi/v1.0.0` to pin a version, or `github:earendil-works/pi` for unreleased changes on `main`. Nix builds Pi from source.

Supports ARM64 and x86-64 on Linux and macOS. Use `nix build .` or `nix run .` to build or run your checkout.

Nix builds are offline, so the bundled model data comes from a pi.dev model catalog revision pinned in `nix/model-catalog.json`. At runtime, Pi still overlays newer catalog data from pi.dev as usual. The Nix workflow replaces the pin on `main` when it no longer matches the checkout, for example after a provider is added or gains a new model type. To refresh it by hand:

```bash
npm run update:model-catalog-pin
```

## Packages

This monorepo contains the Pi CLI and its supporting libraries.

| Package | Description |
|---------|-------------|
| **[@earendil-works/chord](packages/chord)** | Object runtime for apps across processes: contracts, documents, a store, links, plugins with hot reload, HTTP, workers, web and terminal clients |
| **[@earendil-works/pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@earendil-works/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@earendil-works/pi-durable](packages/durable)** | Durable conversation, task, and document runtime |
| **[@earendil-works/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@earendil-works/pi-coding-agent](packages/coding-agent)** | Interactive coding agent CLI |
| **[@earendil-works/pi-tui](packages/tui)** | Terminal UI library with differential rendering |

For Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

Pi does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `pi` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `pi` process in a local container for simple isolation.
- **OpenShell**: run the whole `pi` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).  Longer term plans for Pi can also be found in [RFCs](https://rfc.earendil.com/keyword/pi).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run the package tests (see Running tests)
./pi-test.sh         # Run pi from sources (can be run from any directory)
```

### Running tests

```bash
# All package tests (packages/*, not Pi Roam); needs rg and fd on PATH
./test.sh

# One part of them: coding-agent, durable, chord or other
./test.sh scripts/test-suite.sh chord

# One test file, from its package's folder
cd packages/ai
node ../../node_modules/vitest/dist/cli.js --run test/<file>.test.ts

# One pi-tui test file (it uses node:test, not vitest)
cd packages/tui
node --test test/<file>.test.ts

# Pi Roam's test files (Node 26); PI_ROAM_BROWSER_TESTS=1 also runs the full-page browser tests
cd apps/roam
npm test -- plugins/chrome/test/theme.test.ts
```

Use `./test.sh` rather than `npm test` at the root: it runs without your API keys and settings, while `npm test` also runs tests against real providers when it finds keys. Run `npm run build` first: the full Chord and Durable suites need it.

Pi Roam's tests are described in [apps/roam/docs/testing.md](apps/roam/docs/testing.md). CI runs everything, Pi Roam's whole suite included, on every push to `main` and every release tag; pull requests run everything but that suite. `gh workflow run pi-roam-tests.yml --ref <branch>` runs it for a branch.

### Using local packages outside the monorepo

Build every public package into one coherent local artifact set:

```bash
npm run pack:packages -- --out .artifacts/pi-packages
```

This refreshes model data before building `pi-ai`. To avoid network access when
model data is already hydrated, pass `--offline-model-data`.

Then configure an external project to consume one package and resolve all of
its Pi dependencies from the same artifact set. npm is the default:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-durable \
  --package @earendil-works/pi-agent-core
cd ../my-project
npm install --ignore-scripts
```

For a pnpm project, point `--consumer` at the workspace root:

```bash
node scripts/use-local-packages.mjs \
  --manifest .artifacts/pi-packages/manifest.json \
  --consumer ../my-project \
  --package @earendil-works/pi-agent-core \
  --package-manager pnpm
cd ../my-project
pnpm install --ignore-scripts
```

Repeat `--package` for each direct dependency. The command updates the
consumer's `package.json` with content-addressed local `file:` references. It
writes transitive overrides to `package.json` for npm or `pnpm-workspace.yaml`
for pnpm. Keep the artifact directory available while installing or updating
the consumer. Re-run both commands after changing Pi source.

## Building standalone binaries from release source

GitHub releases include a versioned source archive covered by the release's `SHA256SUMS` file. Extract it and run the same build script used for the official standalone binaries:

```bash
VERSION="<release-version>"
tar -xzf "pi-${VERSION}-source.tar.gz"
cd "pi-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The archive includes release model data and native prebuilds. `--offline-model-data` uses that model data without refreshing provider catalogs. The script installs dependencies and builds the executable with its runtime assets; pass `--skip-install` if dependencies are already provided.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent install lock.
- The pi.dev installer installs from `packages/coding-agent/install-lock/`, generated from the root lockfile, to pin transitive deps. The npm package does not pin transitive deps.
- Local release smoke tests and npm publication use the same tarball packer; npm publishes the validated tarballs rather than repacking workspace directories.
- Local release installs, documented npm installs, and `pi update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Install lock generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use Pi or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

### Forks and the Google AI Ultra plan sign-in

pi's Google AI Ultra plan sign-in uses a Google OAuth client that Google approved for pi only (`PI_GOOGLE_AI_ULTRA_CLIENT` in [`packages/coding-agent/src/core/client-identity.ts`](packages/coding-agent/src/core/client-identity.ts)). Forks and other apps built on pi's packages must register their own Google OAuth client and replace pi's. `@earendil-works/pi-ai` ships no client; see "OAuth Providers" in [`packages/ai/README.md`](packages/ai/README.md#oauth-providers).

<p align="center">
  <a href="https://pi.dev">pi.dev</a> domain graciously donated by
  <br /><br />
  <a href="https://exe.dev"><img src="packages/coding-agent/docs/images/exy.png" alt="Exy mascot" width="48" /><br />exe.dev</a>
</p>
