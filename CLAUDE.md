# CLAUDE.md

Guidance for working in this repository.

## What this project is

`transcriptor` is a Node.js CLI that collects YouTube video transcripts. It reads
YouTube URLs from a `youtube.md` file, fetches each transcript once, caches it in a
central per-user store, and exposes the transcripts as Markdown files via symbolic
links in the current project's `./transcripts/` directory.

The scope is intentionally narrow: **fetch, cache, and store transcripts as local
files.** There is no analysis/generation layer. (A previous "RAG generation" feature
was removed; do not reintroduce RAG, Gemini, or post-processing of transcripts.)

## Commands

```bash
transcriptor                      # default: process youtube.md in the current dir
transcriptor help                 # detailed usage
transcriptor data                 # repository statistics
transcriptor clean YYYY-MM-DD     # remove transcripts older than the given date
# Global flags: -q/--quiet, -v/--verbose (mutually exclusive)
```

Dev scripts (see `package.json`):

```bash
npm test                # jest
npm run lint            # eslint .  (config: .eslintrc.js, eslint ^8)
npm run format          # prettier --write .
npm run lint:all        # lint + format:check
npm run install:global  # node scripts/install.js   (global npm install + validation)
npm run uninstall:global
```

Note: `node_modules` may not be installed in a fresh checkout — run `npm install`
first. ESLint is pinned to v8 (`.eslintrc.js` legacy config); do not invoke a v9+
binary via `npx`, it will fail on the config format.

## Architecture

Entry point: `bin/transcriptor` (shebang) loads env via `src/utils/envLoader`, then
delegates to `src/index.js`, a commander.js router that wires the commands in
`src/commands/`.

Processing pipeline (`src/commands/process.js` → `TranscriptService`):

1. Validate `youtube.md` exists, read and parse URLs (skip comments/invalid/dupes).
2. Run maintenance integrity validation on the registry.
3. For each URL: extract video ID, check cache, fetch on miss, fetch metadata,
   persist, and create a symlink in `./transcripts/`.
4. Display a results summary.

### Services (`src/services/`)

- **TranscriptService** — orchestrates per-URL acquisition with a cache-first strategy.
- **APIClient** — calls the Scrape Creators API (`https://api.scrapecreators.com`,
  endpoint `/v1/youtube/video/transcript`, auth header `x-api-key`). Config in
  `src/constants/APIClientConstants.js`.
- **MetadataService** — fetches video titles via the YouTube oEmbed API.
- **StorageService** — file persistence and the JSON registry; uses RegistryCache.
- **RegistryCache** — in-memory caching layer over the registry for large datasets.
- **LinkManager** — creates/removes the symbolic links between central storage and
  the project-local `./transcripts/`.
- **MaintenanceService** — automated integrity validation (removes orphans, etc.).
- **MigrationService** — migrates older on-disk data structures to the current format.

### Storage layout (`src/utils/pathResolver.js`)

- `~/.transcriptor/transcripts/` — central transcript Markdown files (source of truth).
- `~/.transcriptor/data.json` — registry (metadata + link locations).
- `./transcripts/` — per-project symlinks pointing into central storage.

## Configuration

Copy `.env.example` to `.env`:

- `SCRAPE_CREATORS_API_KEY` — **required**; obtain from https://api.scrapecreators.com.
- `DEBUG` — optional; enables debug/stack-trace logging.
- `TRANSCRIPTOR_STORAGE_PATH` — optional; overrides the default `~/.transcriptor`.

## Conventions

- CommonJS modules (`require`/`module.exports`); Node >= 18.
- Code references requirement IDs in comments (`FR-*`, `TR-*`) that map to the specs
  in `docs/requirements_functional.md` and `docs/requirements_technical.md`.
- URLs are sanitized before logging; paths are absolute to avoid traversal issues.
- Transcript fetch failures are non-fatal — the batch continues and reports errors.
- `dev/` holds planning artifacts; `dev/archived-*/` is historical and read-only.
