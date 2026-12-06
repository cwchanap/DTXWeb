# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Drumery is a rhythm game platform for DTX (drum simulation) files. It's a Bun-workspaces monorepo (orchestrated by Turborepo) with seven packages:

- `packages/common` (`@dtx/common`) - Shared Svelte component library, DTX file parsing, game scenes and audio/encoding helpers
- `packages/dtx-web` (`dtx-web`) - SvelteKit web application (main app), deployed to Cloudflare Workers
- `packages/dtx-desktop` (`dtx-desktop`) - Tauri 2 desktop app: Svelte/Vite frontend (`src/`) + Rust backend (`src-tauri/`)
- `packages/dtx-api` (`dtx-api`) - GraphQL API on Cloudflare Workers (Pothos + GraphQL Yoga), backing both web and desktop; owns D1 access/queries/migrations, R2 helpers, and KV rate limiting
- `packages/infrastructure` (`@dtx/infrastructure`) - Pulumi infrastructure as code for Cloudflare resources (Zero Trust Access, D1 instances, R2 buckets, KV namespaces, Worker custom domains)
- `packages/e2e-web` (`dtx-e2e-web`) - Playwright end-to-end tests for the web application
- `packages/e2e-desktop` (`dtx-e2e-desktop`) - WebdriverIO/Tauri end-to-end tests for the desktop application

> The desktop app was migrated from Electron to Tauri. References to Electron, the "main process", or `electron-builder` elsewhere in older docs are obsolete — the native layer is now Rust under `src-tauri/`.
>
> `AGENTS.md` (referenced by `README.md` as the contributor guide) is a symlink to this file, so editing `CLAUDE.md` updates both — no manual sync needed. The former `.cursor/rules/*.mdc` files (Electron-era, npm-workspace, 4-package) have been consolidated into this file and removed; trust this file as the single source of truth.

## Development Commands

### Package-specific commands

Use `--filter={package}` flag to run commands in specific packages:

```bash
# Testing (JS/TS via Vitest)
bun run --filter=dtx-web test         # Run web app tests
bun run --filter=dtx-web test -- TestFile.test.ts  # Run a single test file
bun run --filter=dtx-desktop test     # Run desktop frontend tests
bun run --filter=dtx-api test         # Run API tests
bun run --filter=@dtx/common test     # Run common package tests

# Cloudflare infrastructure (Pulumi)
bun run --filter=@dtx/infrastructure check
bun run --filter=@dtx/infrastructure test:coverage

# Desktop Rust backend (run from packages/dtx-desktop/src-tauri)
cargo test --manifest-path packages/dtx-desktop/src-tauri/Cargo.toml      # Rust unit tests
cargo fmt --check --manifest-path packages/dtx-desktop/src-tauri/Cargo.toml  # Format check (enforced by pre-commit hook)
cargo clippy --manifest-path packages/dtx-desktop/src-tauri/Cargo.toml    # Lints

# Type checking (source-only; no shared-package build step)
bun run --filter=@dtx/common check    # svelte-kit sync + svelte-check
bun run --filter=dtx-web check        # SvelteKit sync + svelte-check
bun run --filter=dtx-desktop check     # Desktop svelte-check (tsconfig.web.json)
bun run --filter=dtx-api check        # tsc --noEmit

# GraphQL codegen (web client types are generated from the dtx-api schema)
bun run --filter=dtx-web codegen      # Regenerate src/lib/api/generated/ after schema changes
bun run --filter=dtx-api gen-schema   # Regenerate the GraphQL schema from the API
```

> **CI codegen sequence**: `lint-and-format.yml` regenerates the schema before verifying the client — it runs `bun run --filter=dtx-api gen-schema` (step "Generate GraphQL schema") and then `bun run --filter=dtx-web lint:codegen` (step "Verify generated GraphQL client"). `lint:codegen` runs `codegen` and then fails if `src/lib/api/generated/` has uncommitted changes, so when you change the API schema or any GraphQL operation, run `gen-schema` first (writes `packages/dtx-api/dist/schema.graphql`), then `codegen` (writes `packages/dtx-web/src/lib/api/generated/`), and commit both regenerated paths.

### Project-wide commands

```bash
# Development servers
bun run dev                     # Apply local D1 migrations, then run API (8787) + web (5173) + desktop (Tauri)
bun run dev:seed                # Reset, migrate, and seed the local D1/R2 stack
bun run dev:web                 # Run web app only (port 5173)
bun run dev:desktop             # Run desktop app only (tauri dev)
bun run dev:common              # Run common package dev server
bun run dev:all                 # Run all dev servers + common

# Linting & formatting
bun run lint                    # ESLint over .js/.ts/.svelte
bun run format                  # Prettier auto-format (tabs, single quotes, width 100)
bun run check                   # Type-check across packages

# Building and testing
bun run build                   # Build the application bundles (Turborepo)
bun run test                    # Run tests for all packages
bun run test:coverage           # Run tests with coverage
bun run test:web | test:desktop | test:common  # Per-package test shortcuts

# E2E tests
bun run e2e                     # Run all web Playwright e2e tests
bun run e2e:web                 # Run all web Playwright e2e tests
bun run e2e:ui                  # Run web e2e tests in interactive UI mode
bun run e2e:desktop             # Build and run the desktop Tauri e2e tests
bun run fixtures:generate       # Generate MIDI test fixtures for e2e tests
bun run fixtures:verify         # Verify e2e test fixtures are valid

# Deployment (Cloudflare Workers) — explicit Wrangler scripts (see notes below on Workers Builds)
bun run deploy:web                       # Build and deploy web app with Wrangler env production
bun run deploy:web:preprod               # Build and deploy web app with Wrangler env pre-prod
bun run deploy:api                       # Apply production migrations and deploy API with Wrangler env production
bun run deploy:api:preprod               # Apply pre-prod migrations and deploy API with Wrangler env pre-prod

# Native type generation
bun run gen:native-types       # Generate TypeScript contracts from Rust

# Clean dependencies
bun run clean                  # Remove all node_modules
```

> **E2E note**: `packages/e2e-web/playwright.config.ts` auto-starts its own servers (web on 5173 + API via `wrangler dev`) and seeds a local D1 stack (`packages/e2e-web/setup/prepare-stack.ts`, `seed.sql`, `global.setup.ts` for auth storage state). Do **not** manually start dev servers before running `bun run e2e` — Playwright manages the full stack. Override the target with `PLAYWRIGHT_BASE_URL`.

> **R2 uploads**: `scripts/cli.py` is a standalone Python (Click + boto3) tool — `python scripts/cli.py upload_r2 <file> [<bucket>:<path>]` — for pushing assets to Cloudflare R2. It is independent of the Bun workspace: `pip install -r scripts/requirements.txt` and set `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_ACCESS_KEY_ID` / `CLOUDFLARE_ACCESS_KEY_SECRET` in `.env`.

## Architecture

### Technology Stack

- **Frontend**: Svelte 5 + SvelteKit 2.x + TypeScript 5.x
- **Game Engine**: Phaser 3.88 for rhythm game mechanics
- **Styling**: TailwindCSS 4.x + Skeleton UI components
- **API**: `dtx-api` — GraphQL on Cloudflare Workers (Pothos schema-builder + GraphQL Yoga); web client types generated via graphql-codegen
- **Backend services**: Better Auth on Cloudflare D1, plus Cloudflare R2 for simfile storage
- **Desktop**: Tauri 2 — Svelte/Vite webview frontend + Rust backend (`src-tauri/`), Rust 1.95 / edition 2021
- **Build**: Vite 6.x + Bun workspaces + Turborepo

### DTX File Processing

The core of the application is DTX file parsing and gameplay:

- `DTXFile` class handles parsing DTX drum chart files
- `SimFile` manages sound chips and measure-based note timing
- Phaser scenes: `Preloader` → `Editor` → `Preview` (web); `Preloader` → `Editor` → `DesktopPreview` (desktop); `Editor` and `Preview` extend `BaseGame`
- Audio processing via xa_decoder for various audio formats

### Package Dependencies

`@dtx/common` is consumed directly from source; there is no shared-package build step or `dist` output to produce before tests, checks, dev servers or application builds. The package declares explicit source exports:

- `.` — root barrel (types, parsing, utilities)
- `./components` — `Button`, `Modal`, `UploadedAssetFiles`, `ChartDetail`, `MainTab`, `SoundTab` and `PreviewTab`
- `./game` — Phaser scenes and game helpers
- `./audio` — audio engine entry points
- `./encoding` — text/encoding helpers
- `./services/fileManager` — the shared module-level FileManager map

Application builds (`vite build`, `tauri build`) and type checks resolve these TypeScript/Svelte sources directly through workspace linking.

### GraphQL API (`dtx-api`)

- A Cloudflare Worker exposing a GraphQL endpoint via GraphQL Yoga; the schema is built code-first with Pothos (`schema/`), backed by `services/` (D1/R2) and `rest/` handlers.
- The API Worker owns its persistence layer: D1 queries and schema live in `src/db/`, D1 migrations in `d1-migrations/` (applied via Wrangler), R2 helpers in `src/lib/r2Files.ts`, and the KV-backed rate limiter in `src/lib/rateLimiter.ts`. Worker-only helpers (`workerLogger`, `zipBuilder`) also live in `src/lib/` — `@dtx/common` stays a pure parsing/UI/game package with no server utilities.
- Auth uses Better Auth and Pothos scope-auth; requests carry the Better Auth session context (`context.ts`). Desktop clients authenticate through OAuth Device Authorization and send Bearer session tokens (`Authorization: Bearer`).
- The web client consumes it through generated typed documents: edit a GraphQL operation, then run the web `codegen` script to refresh `src/lib/api/generated/`. `lint:codegen` fails CI if generated output is stale, so commit regenerated files.
- During SSR the web Worker reaches the API through the `API` service binding when one is configured (`ctx.platform.env.API` in `wrangler.jsonc`): production binds `API` → `dtx-api`, pre-prod binds `API` → `dtx-api-pre-prod`, and local dev declares no binding, so SSR falls back to `PUBLIC_DTX_API_URL` the same way browsers do. Local dev runs the API on port `8787` (`dtx-api#dev:local`); web/desktop point at it via `VITE_DTX_API_URL` / `PUBLIC_DTX_API_URL`.

### Desktop (Tauri) Backend

- Native logic lives in Rust under `packages/dtx-desktop/src-tauri/src/`: `api.rs` (API calls), `auth.rs` (Device Authorization, session validation, and external URL handling), `filesystem.rs` (workspace file access), `songs.rs`, `updater.rs`, `models.rs`, `error.rs`. Commands are exposed to the Svelte frontend via Tauri's IPC.
- The frontend calls Rust commands through `@tauri-apps/api`; capabilities/permissions are declared in `src-tauri/capabilities/` and `tauri.conf.json`.
- Rust tests live in `src-tauri/src/tests/` (use `wiremock` for HTTP, `tempfile` for fs). `cargo fmt --check` is enforced by the pre-commit hook for staged `.rs` files.
- `tauri build` only bundles for the host OS (`build:mac` / `build:win`); cross-OS builds must run on the target OS.

### File Structure Patterns

- Use `$lib/` aliases for imports within packages
- Shared types in `@dtx/common`
- Game scenes in `src/lib/game/scenes/`
- Components in `src/lib/components/`

## Cache Management

### Desktop Cache Clearing

The desktop app has a "Clear Cache" button in the navigation bar (when authenticated) that clears:

- SimFile cache (5-minute cached simfile data from the API)
- Template cache (user-created song templates)

**Important**: The cache clear button preserves:

- Authentication session (user stays logged in)
- Workspace path (current workspace directory)

### When to Clear Cache

Clear cache when:

- Level labels are missing after database schema changes
- Stale simfile data is displayed
- Template changes aren't reflected
- Data inconsistencies after Rust backend / API updates

### Manual Cache Clearing

If needed, cache can be manually cleared via browser dev tools:

```javascript
// Clear simfile cache only
simFileService.clearCache();

// Or clear specific localStorage items
localStorage.removeItem('simfiles_cache_v2');
localStorage.removeItem('simfiles_cache_timestamp_v2');
localStorage.removeItem('dtx_linkage_cache_v2');
localStorage.removeItem('song_templates');

// DO NOT clear these (breaks auth/workspace)
// localStorage.removeItem('workspace_path');
// localStorage.removeItem('auth_session');
```

The `auth_session` key is the desktop session mirror: the Tauri backend
completes the OAuth Device Authorization flow and makes API calls with a
`Bearer` session token, while the renderer seeds sign-in state from this key
and revalidates it natively on startup. Clearing it forces a re-login.

## Testing

### Global Mocks

Check `__mocks__/` folder before creating new mocks:

- `__mocks__/phaser.ts` - Complete Phaser.js mock with Scene, GameObjects, Sound, etc.
- `__mocks__/svelte-i18n.ts` - Internationalization mock
- `__mocks__/svelte/store.ts` - Global mock for Svelte store APIs (`get`, `writable`, `readable`, `derived`)
- `__mocks__/@dtx/common.ts` - Shared package mock for consumer tests
- `__mocks__/@skeletonlabs/skeleton-svelte.ts` - Skeleton UI component mock; desktop tests must
  activate it explicitly with `vi.mock('@skeletonlabs/skeleton-svelte')`

### Testing Commands

- Use workspace-specific: `bun run --filter=dtx-web test -- TestFile.test.ts`
- Vitest with jsdom environment
- Package test setups auto-load their configured global mocks; other manual mocks require
  `vi.mock(...)`

### Affected CI matrix

Pull requests keep the required unit and lint workflows present; affected scope
only gates their expensive steps. The expected validation matrix is:

| Change                                                                 | Unit | ESLint/Prettier | Heavy lint | Web E2E | Desktop E2E | Rust CI | Packaging | CodeQL         |
| ---------------------------------------------------------------------- | ---- | --------------- | ---------- | ------- | ----------- | ------- | --------- | -------------- |
| docs only                                                              | skip | run             | skip       | skip    | skip        | skip    | skip      | skip           |
| web/API                                                                | run  | run             | run        | run     | skip        | skip    | skip      | JS/TS          |
| common                                                                 | run  | run             | run        | run     | run         | skip    | skip      | JS/TS          |
| desktop renderer                                                       | run  | run             | run        | skip    | run         | run     | skip      | JS/TS          |
| desktop Rust                                                           | run  | run             | run        | skip    | run         | run     | skip      | Rust           |
| `tsconfig.base.json`                                                   | run  | run             | run        | run     | run         | skip    | skip      | JS/TS          |
| Turbo global inputs (`__mocks__/**`, `eslint.config.js`, unit/lint CI) | run  | run             | run        | skip    | skip        | skip    | skip      | file-dependent |

The required `test` context belongs to the unit workflow; Playwright publishes
the `playwright` context. Required workflows are never event-level path-skipped.
If affected-scope detection is uncertain, unit and lint run more validation and
CodeQL analyzes all languages. Codecov upload transport is informational by
HPA-613 design. Risky desktop packaging changes can be exercised with
`workflow_dispatch` before merge; normal PR packaging is intentionally absent.
CodeQL uses `build-mode: none`, runs all languages on `main` pushes and scheduled
scans, and conservatively selects mapped languages for pull requests.

### Unit Testing Approach

- For unit tests, only write tests involving code logic
- Never write trivial tests (like testing variable assignment, simple math)
- Assert observable behavior through public APIs, not private members or internal implementation details
- **ALWAYS check the `__mocks__` folder** before creating new mocks for external libraries
- Prefer mocking dependencies over installing additional test packages
- Enhance global mocks rather than creating local ones when possible; use local mocks only for project-specific modules or one-off test-specific behavior
- Use `Preview.test.ts` as the reference pattern for test structure (beforeEach/afterEach setup, vi.mock at the top)
- Use workspace-specific test commands for individual packages

## Code Conventions

### Svelte/TypeScript

- Use early returns for readability
- Prefer `const` over `function`
- Event handlers prefixed with "handle" (e.g., `handleClick`)
- Use `class:` directive over ternary operators in classes
- TypeScript types for all functions/components

### Accessibility

Interactive elements (non-button tags with click handlers) must be keyboard-focusable (normally `tabindex="0"`), have an accessible name (`aria-label` or `aria-labelledby`), and handle keyboard interaction alongside `onclick`. Modal backdrops/dialog containers may use `tabindex="-1"` when the dialog is programmatically focused, has `aria-labelledby`, supports Escape, and exposes a visible close button; backdrop click must not be the only close path.

### Styling

- Use Skeleton UI (3.x) components when available
- TailwindCSS utility classes in markup
- No direct CSS/style modifications to base.css
- Dynamic classes with template literals when needed
- For complex components, use `@apply` in a scoped `<style>` block rather than long inline class strings
- Tailwind 4 scoped `<style>` blocks using `@apply` must start with `@reference` so utilities resolve at build time — otherwise the build fails with `Cannot apply unknown utility class ...`. In the web app (`packages/dtx-web`) use `@reference 'tailwindcss';` (default colors). In the desktop renderer (`packages/dtx-desktop/src/renderer`) use `@reference '../../assets/base.css';` so `@apply` also resolves custom theme colors (`border-hairline`, `bg-surface-1`, etc.) defined in `base.css`'s `@theme` block

### Import Patterns

```typescript
// Aliased imports
import Component from '$lib/components/Component.svelte';
import { util } from '$lib/utils';

// Cross-package imports
import { DTXFile } from '@dtx/common';
import { Button } from '@dtx/common/components';
```

### Import Recommendations

- Always using top level imports whenever possible
- Avoid relative paths for cross-package imports
- For internal components, use `$lib/` alias instead of relative paths
- For external libraries, use absolute import paths

## Deployment & Infrastructure

- **Web App**: Deployed to Cloudflare Workers via @sveltejs/adapter-cloudflare
- **GraphQL API** (`dtx-api`): Worker release, configuration, and D1 schema migrations are deployed via Wrangler (`deploy:api*`)
- **Cloudflare infrastructure** (`@dtx/infrastructure`): Pulumi owns Access, D1, R2, the active rate-limit KV namespaces, and Worker custom domains; `.github/workflows/deploy-cloudflare-infrastructure.yml` updates the pre-production stack before production
- **Desktop**: Built with Tauri (`tauri build`), with auto-update via `tauri-plugin-updater`; distributed via GitHub releases (`desktop-build-deploy.yml`)
- **Database**: Cloudflare D1
- **Storage**: Cloudflare R2 (and AWS S3) for game assets
- **Wrangler runtime ownership**: Worker release/configuration, D1 schema migrations, and Workflow/Container/Durable Object definitions remain in the Worker packages

### Deployment Environments

The Worker packages use local-only top-level Wrangler configuration plus explicit `production` and `pre-prod` environments:

| Command                      | Wrangler env | Domain                      | D1 Database       | R2 Bucket             | Use Case                    |
| ---------------------------- | ------------ | --------------------------- | ----------------- | --------------------- | --------------------------- |
| `bun run deploy:web`         | `production` | `dtx.hapadona.com`          | `dtx-web`         | `simfile-dtx`         | Production releases         |
| `bun run deploy:web:preprod` | `pre-prod`   | `pre-prod.dtx.hapadona.com` | `dtx-web-preprod` | `simfile-dtx-preprod` | Isolated pre-production use |

All web commands build first (`vite build`) then deploy via `wrangler deploy --env` with the named environment. API commands apply the matching remote D1 migrations before `wrangler deploy --env`. Both Workers are connected to Git through Cloudflare Workers Builds, which has produced automated builds for pull-request revisions observed on this repository (the `Workers Builds: dtx-api` / `Workers Builds: dtx-web` GitHub checks); the services' full branch/trigger configuration lives in the Cloudflare dashboard and is not verifiable from this repo. No GitHub Actions workflow deploys Workers. Whether a Workers Builds build is promoted to a production deployment is an account-level setting that is explicitly unverified here — use the Wrangler scripts above for an explicit deploy, and check the Workers Builds console for the account's promotion behavior. Pulumi infrastructure updates run through the generalized infrastructure workflow.

### R2 Bucket Configuration

Production and pre-production have separate R2 buckets (`simfile-dtx` and `simfile-dtx-preprod`) and separate D1 databases (`dtx-web` and `dtx-web-preprod`) for complete environment isolation.

## Environment Setup

- Node.js 22.x or later
- Bun v1.3.9 (package manager and runtime)
- Rust 1.77+ toolchain (required to build/test the desktop `src-tauri` backend)
- Uses bun workspaces for monorepo management
- Turborepo for build orchestration and caching
- Uses husky + lint-staged for git hooks (lint-staged + `cargo fmt --check` on staged Rust files)
- Prettier for code formatting (tabs, single quotes, width 100)
- ESLint for TypeScript and Svelte linting
- Wrangler for local D1 development and Cloudflare Workers tooling
- CI (`.github/workflows/`) includes required `lint-and-format` and `unit-test` workflows, plus path-filtered pull-request checks for web/desktop E2E, Rust, and CodeQL. `desktop-build-deploy` runs only on `preview`/`main` pushes, version tags, or `workflow_dispatch`. Both Workers have Git-connected Cloudflare Workers Builds that have produced automated builds for observed pull-request revisions (push/branch trigger coverage is Cloudflare-side and unverified here); production promotion is likewise unverified, and the Wrangler `deploy:*` scripts remain the explicit deploy path.

## Code Maintenance

- Remove and clean up unused files and code for refactoring work. Never mark them deprecated.

## Important Instructions for Agents

- Do what has been asked; nothing more, nothing less
- NEVER create files unless they're absolutely necessary for achieving your goal
- ALWAYS prefer editing an existing file to creating a new one
- NEVER proactively create documentation files (\*.md) or README files. Only create documentation files if explicitly requested by the User
- NEVER run development servers (`bun run dev`) or build commands (`bun run build`) unless the user explicitly instructs you to do so
