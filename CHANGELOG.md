# Changelog

All notable changes to this project will be documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- 

### Changed
- 

### Fixed
- 

## [0.9.0] - 2026-12-30

### Added
- MIT LICENSE file added at the repository root.

### Changed
- README updated for `/ollama-cloud` Escape, `Cache Info` freshness,
  refresh cancellation and concurrency guard, `--agent-dir` precedence over
  `PI_CODING_AGENT_DIR`, `ollama launch pi` web tools comparison, provider
  display label, and `offline.ts` in Project structure.
- Startup is now non-blocking: cached models register immediately from disk, and
  when online, missing or expired `models.json` caches refresh in an Ollama
  background discovery on `session_start`. Fresh caches start no Ollama
  discovery, and `PI_OFFLINE` starts no Ollama or models.dev refresh. With no
  cache, startup registers no models until background discovery or a manual menu
  refresh succeeds when online. While the refresh runs, interactive footer
  status shows `Refreshing Ollama Cloud models...`; outcome notifications use
  exact types: `Ollama Cloud: N models available` (type `info`, only when the
  set of model IDs changed), `Ollama Cloud: refresh failed; using cached models`
  (type `warning`, stale fallback or error with cached models), and
  `Ollama Cloud: model discovery failed` (type `error`, failure without cached
  models, including an empty stale cache). Background models.dev refresh can
  also run when its cache is missing (on session start, at most once per
  24 hours per pi process), older than 7 days, or missing discovered model IDs
  when the cache is at least 24 hours old (at most once per 24 hours, including
  after background discovery finds new IDs).
- A successful background models.dev refresh now re-registers cached models
  when metadata changes, without writing `models.json` and without a separate
  notification.

### Fixed
- `package.json` `repository.url` now uses the normalized `git+https` VCS URL, removing the npm publish normalization warning.
- Closing the `/ollama-cloud` Status or Refresh Models submenu with Escape now
  returns the selection cursor to the item that opened it instead of resetting
  to the top of the menu, and the `Cache Info` row now refreshes after a
  completed menu refresh.
- Menu refreshes no longer run concurrent duplicate fetches on repeated
  activation and now cancel their menu run on Escape, menu disposal, or session
  shutdown with the working message cleared immediately, without overwriting
  `models.json` or re-registering models from the cancelled run.
- Session background discovery on an expired `models.json` cache with cached
  models keeps the stale models registered and shows
  `Ollama Cloud: refresh failed; using cached models` (type `warning`) when a
  live `GET /v1/models` request fails (network error, non-2xx status, or
  timeout), without rewriting the cache timestamp. Failed background discovery
  without cached models shows `Ollama Cloud: model discovery failed` (type
  `error`) and registers nothing. Forced refreshes that fail report an error
  and leave existing models and caches unchanged by that run; an independent
  in-flight session models.dev refresh may still update `models-dev.json` and
  re-register cached metadata. Non-interactive print, JSON, or RPC runs that
  resolve no model exit before `session_start`.
- Provider display name is now `Ollama Cloud` in UI lists such as `/login` and
  `/logout`; the provider ID and auth key remain `ollama-cloud`.
- Read-only cache reads no longer create the cache directory.
- Model discovery accepts a cancellation signal and never writes the cache or
  registers degraded models when cancelled.
- Startup with a fresh `models.json` cache no longer blocks up to 15s on a
  synchronous models.dev fetch when `models-dev.json` is missing; the factory
  reads the models.dev cache from disk only and refreshes it in the background
  when online after a session starts. The 15s timeout still applies to
  background and forced models.dev fetches but no longer blocks startup.

## [0.8.0] - 2026-12-28

### Added
- Offline mode now recognizes `PI_OFFLINE` values `1`, `true`, and `yes`
  (case-insensitive, no trimming), matching pi's flag parsing; other values
  keep the extension online.

### Changed
- README authentication guidance updated: API-key resolution order matches pi, and /login ollama-cloud is documented as the recommended stored-credential path.

### Fixed
- `/ollama-cloud` menu components now forward mouse wheel and click input to
  the `SettingsList`, including clicks on items below the title header and
  after a menu rebuild.
- `/ollama-cloud` Status submenu now uses TTL-free cache info for model counts
  and source breakdown, matching the Cache Info display for stale and offline
  caches.

## [0.7.0] - 2026-12-22

### Changed
- README shortcut names and models.dev refresh lifecycle documentation updated
  to current pi behavior.

### Fixed
- `/ollama-cloud` Refresh Models submenu now closes with Escape and returns to
  the main menu.
- Fullscreen PageUp/PageDown now reaches the `/ollama-cloud` menu list via
  `capturesViewportInput`.
- `/ollama-cloud` now returns an error notification in non-TUI modes instead of
  calling `ctx.ui.custom()`.
- Background models.dev refresh no longer starts in the extension factory.
  Stale cache is served at startup, refresh starts at session start, and
  in-flight refresh aborts at session shutdown.

## [0.6.0] - 2026-12-17

### Added
- Missing model IDs now trigger a background models.dev refresh,
  throttled to once per 24 hours and deduplicated with in-flight
  refreshes.

### Changed
- Menu "From models.dev" now forces a live models.dev fetch and keeps
  existing cache and registration unchanged on failure.
- Thinking levels now prefer `/api/show` `thinking` metadata, with
  models.dev `reasoning_options` fallback; exact supported names map to the
  same level, boolean-only models expose `off`/`high`, and models.dev effort
  `"none"` maps to `off`.
- Offline mode now resolves cached models.dev metadata for show-null
  entries.

### Fixed
- `xhigh` is now exposed when a model supports it, and Pi's `max` level
  maps only to Ollama `max` (never to `xhigh`).
- DeepSeek V4 name-inference output cap lowered from 1,048,576 to 65,536.
  This prevents a 400 error from Ollama Cloud when a DeepSeek V4 model is
  missing from the models.dev cache.

## [0.5.0] - 2026-08-09

### Added
- GitHub Actions CI pipeline — type checking (`tsc --noEmit`), unit tests
  (`node --test`), and package validation (`npm pack --dry-run`) on every push
  to `main` and every pull request
- Unit test suite for discovery, fallback, cache, and thinking-levels logic
  (67 tests, zero dependencies, deterministic — no network calls), and the
  models.dev stale-while-revalidate path (TTL boundary, background refresh
  success/failure, first-run fetch)

### Changed
- Provider compat flags (`supportsDeveloperRole: false`,
  `supportsReasoningEffort: true`) moved from provider-level to per-model —
  all registered models now carry the flags, matching documented intent

### Fixed
- Fixed 4 pre-existing TypeScript type errors that prevented `tsc --noEmit`
  from passing: `compat` on `ProviderConfig` (not a valid provider-level
  field), `successes.push` type narrowing, `SettingsListTheme`/`Theme`
  mismatch in refresh submenu
- Startup no longer blocks on a slow or unreachable models.dev when the
  fallback cache is expired — stale cache is served immediately and refreshed
  in the background (stale-while-revalidate), and the cache TTL was raised
  from 24h to 7 days. Thanks to [@pi-dal](https://github.com/pi-dal) for the
  contribution ([#20](https://github.com/mario-gc/pi-ollama-cloud-provider/pull/20)).

## [0.4.0] - 2026-08-06

### Added
- Max thinking level support — models that support `max` reasoning effort
  (e.g., deepseek-v4-pro, minimax-m3, kimi-k3) now show `max` in pi's
  thinking level selector
- Per-model thinking level detection from models.dev `reasoning_options` —
  each model exposes only the thinking levels it actually supports

### Changed
- models.dev is now always fetched at startup (not just as a fallback) to
  obtain per-model thinking level metadata (`reasoning_options`)
- `supportsReasoningEffort` set to `true` — pi now sends `reasoning_effort`
  to Ollama Cloud's OpenAI-compatible endpoint

## [0.3.0] - 2026-06-15

### Changed
- Migrated all package references from `@mariozechner/*` to `@earendil-works/*` scope (pi v0.74.0+)

### Fixed
- Changed apiKey to use $-prefixed env var syntax ("$OLLAMA_CLOUD_API_KEY") to eliminate deprecation warning

## [0.2.0] - 2026-05-05

### Added
- Offline mode (`PI_OFFLINE=1`) — uses cached data only, no network calls
- Cache reads ignore TTL when offline, gracefully handle missing cache
- Offline indicator in `/ollama-cloud` menu header and status view
- "Refresh Models" disabled in menu when offline, shows "Unavailable" instead

### Changed
- Removed release-it and its configuration

### Removed
- GitHub Actions publish workflow (auto-publishing on tag push)

## [0.1.0] - Initial release

### Added
- Dynamic model discovery from Ollama Cloud API (`GET /v1/models` + `POST /api/show`)
- Interactive `/ollama-cloud` management menu with SettingsList TUI
- Refresh Models submenu: choose between Ollama API or models.dev source
- Status submenu with source breakdown (ollama, modelsdev, inference)
- Persistent cache with 1-hour TTL for fast subsequent startups
- Fallback chain: `/api/show` → models.dev API → name-based inference
- Source tracking per model entry in cache
- Capability detection (reasoning/thinking, vision) from `/api/show`
- Accurate context windows and maxTokens from API metadata
- Zero-cost tracking (Ollama Cloud uses flat subscription pricing)
- Initial project scaffold with pi extension entry point
- release-it configuration for automated releases
- GitHub Actions workflow for OIDC npm publishing
