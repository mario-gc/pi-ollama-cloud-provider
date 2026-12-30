# pi-ollama-cloud-provider

Ollama Cloud provider extension for [pi](https://github.com/earendil-works/pi) coding agent with dynamic model discovery.

[![npm version](https://img.shields.io/npm/v/pi-ollama-cloud-provider.svg)](https://www.npmjs.com/package/pi-ollama-cloud-provider)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![pi-package](https://img.shields.io/badge/pi--package-yes-brightgreen)](https://pi.dev/packages)
[![CI](https://img.shields.io/github/actions/workflow/status/mario-gc/pi-ollama-cloud-provider/ci.yml)](https://github.com/mario-gc/pi-ollama-cloud-provider/actions/workflows/ci.yml)

## Features

- **Non-blocking startup** — cached models register immediately from disk; when online, missing or expired caches refresh in the background after a session starts
- **Dynamic model discovery** — when online, fetches the Ollama Cloud model list and per-model metadata with `/v1/models` and `/api/show`
- **Interactive management** — `/ollama-cloud` menu for refresh, status, and cache inspection
- **Persistent cache** — model details cached for 1 hour for instant subsequent startups
- **Stale-cache startup fallback** — when an online session background refresh fails on an expired cache, previously cached models stay registered and a warning notification appears
- **Background metadata refresh** — when online, a successful background models.dev refresh re-registers cached models when metadata changes
- **Startup feedback** — footer status while an online session refresh runs, plus outcome notifications for changed models or failures
- **Cancellable discovery** — a cancelled discovery never writes the cache or registers degraded models
- **Capability detection** — reasoning (thinking) and vision support from `/api/show`
- **Accurate context windows** — extracted from model metadata, not hardcoded
- **Fallback chain** — when `/api/show` fails, resolves from models.dev or name inference
- **Source tracking** — cache records where each model's metadata came from
- **Zero-cost tracking** — Ollama Cloud uses flat subscription pricing
- **OpenAI-compatible** endpoint via `openai-completions` API
- **Per-model thinking levels** — thinking levels detected from `/api/show`
  `thinking` metadata, with models.dev `reasoning_options` fallback; `max`
  and `xhigh` appear when the model supports them

## Installation

```bash
# npm (recommended — versioned, respects pi update)
pi install npm:pi-ollama-cloud-provider

# git (bleeding edge — always pulls main)
pi install git:github.com/mario-gc/pi-ollama-cloud-provider

# local path (development)
pi install /path/to/pi-ollama-cloud-provider
```

## Quick Start

### 1. Get an API key

Sign up at [ollama.com](https://ollama.com) and generate an API key from your account settings.

### 2. Configure the API key

**Option A:** Set the environment variable:
```bash
export OLLAMA_CLOUD_API_KEY="your-key"
```

**Option B (recommended):** Run `/login ollama-cloud` in pi and enter your API
key when prompted. Pi stores the credential in the agent directory's
`auth.json` (default `~/.pi/agent/auth.json`). Run `/logout` (select
`Ollama Cloud` in the list) or `pi auth logout ollama-cloud` to remove the
stored credential. A stored credential takes precedence over `OLLAMA_CLOUD_API_KEY`.

Alternatively, add the entry to `~/.pi/agent/auth.json`, merging it with any
existing entries instead of overwriting the file:

```json
{
  "ollama-cloud": {
    "type": "api_key",
    "key": "your-key"
  }
}
```

### 3. Select a model

Start pi and use `/model`, `Ctrl+P` (cycle), or `Ctrl+L` (open model selector) to select an Ollama Cloud model. Cached or discovered models appear under the `ollama-cloud` provider; on a first run with no cache, wait for background discovery in an online interactive session or use `/ollama-cloud` → **Refresh Models**. Reopen an already-open `/model` picker after background discovery or metadata re-registration, or close it and use `Ctrl+P` from the editor. UI lists such as `/login` and `/logout` show the display name `Ollama Cloud`; the provider ID, the `auth.json` key, and `/login ollama-cloud` matching stay `ollama-cloud`.

## Available Models

Models are discovered dynamically from the Ollama Cloud API and cached for 1 hour. Cached models register immediately at startup; when online, missing or expired caches refresh in the background after a session starts. Registered models include accurate context windows and capability detection (reasoning, vision).

Run `pi --list-models | grep ollama-cloud` to see cached models when credentials are configured and cached models exist. On a first run with no cache it shows none and never starts background discovery; start an online interactive session or use `/ollama-cloud` → **Refresh Models**.

The catalog includes models from various families: GLM, Qwen, DeepSeek, Kimi, GPT OSS, MiniMax, Gemma, Mistral, Nemotron, Cogito, Gemini, and more.

## Commands

### `/ollama-cloud`

Opens an interactive TUI menu with the following options:

| Option | Description |
|--------|-------------|
| **Refresh Models** | Submenu to update model list |
| **Status** | View mode, model metadata, source breakdown, and cache status |
| **Cache Info** | Cache age, size, and model count |

In fullscreen mode, the menu supports mouse wheel scrolling and clicking rows to
select or open submenus (terminals with SGR mouse reporting; click without
dragging). Keyboard navigation works in every mode.

Escape follows pi's native `SettingsList` behavior:

- On the main menu, Escape closes `/ollama-cloud`.
- Inside Status or Refresh Models, Escape returns to the main menu and puts the
  selection back on the item that opened the submenu.
- During an in-flight menu refresh, Escape cancels that menu refresh run
  immediately (working message clears right away) and returns to the main menu
  without showing an error notification. Pressing Escape again after the
  submenu has already closed closes `/ollama-cloud` (normal two-level Escape
  behavior).

#### Refresh Models Submenu

| Option | Description |
|--------|-------------|
| **From Ollama API** | Fetches `/v1/models` and `/api/show` for all models, falls back to models.dev if needed (default) |
| **From models.dev** | Forces a live models.dev fetch, bypasses `/api/show`, and uses models.dev metadata directly for all models |

After refresh, the menu shows the source breakdown: e.g., `Registered 39 models (28 ollama, 10 modelsdev, 1 inference)`.

Only one menu refresh runs at a time. Selecting a refresh option again (by key
or click) while a menu refresh is still active (not cancelled) shows
`Refresh already in progress` and leaves the submenu open. If a refresh fails
(including `/v1/models` failing for **From Ollama API**), it shows an error
notification and leaves existing model registration and caches unchanged by
that run; an independent background models.dev refresh may still update
`models-dev.json` and re-register cached models when metadata changes.
Cancelling via Escape or menu disposal never lets that cancelled run write
`models.json` or re-register models. The shared models.dev metadata fetch
itself may finish in the background after cancellation and update
`models-dev.json` (the 7-day metadata cache); when started as a background
refresh, a successful one can also re-register cached models when metadata
changes, without a separate notification. Cancelling via session shutdown
additionally aborts the shared models.dev refresh and unsubscribes its
listener, so no cache update or re-registration follows. The main menu
`Cache Info` row updates after each completed menu refresh.

#### Status Submenu

Displays:
- Total registered models (from the cached model snapshot; the cache is read
  regardless of its 1-hour TTL, so it matches Cache Info for expired and
  offline caches)
- Source breakdown (how many models from Ollama API, models.dev, or inference)
- API endpoint URL
- Cache status (age, size, model count)
- Cache TTL (1 hour)

## How it Works

### Discovery Flow

At startup, the extension registers cached models immediately without waiting for the network. When online, live Ollama discovery starts in the background after a session starts when `models.json` is missing or its 1-hour TTL has expired:

1. **Fetch model IDs** — `GET https://ollama.com/v1/models` returns all available model IDs
2. **Fetch per-model details** — `POST https://ollama.com/api/show` for each model (parallel, 10s timeout each)
3. **Extract metadata** — context length from `model_info.*.context_length`, capabilities from `capabilities` array
4. **Load models.dev metadata** — startup reads `~/.pi/agent/cache/ollama-cloud/models-dev.json` from disk only (fresh or stale, 7-day TTL) for `maxTokens` (`limit.output`), `reasoning_options` thinking-level fallback, and—for entries without `/api/show` data—`contextWindow`, `reasoning`, and `input`. A missing or stale models.dev cache never blocks startup and never starts a fetch in the extension factory. When online, a background models.dev refresh starts on session start when its cache is missing (at most once per 24 hours per pi process) or older than 7 days; a stale cache older than 7 days also starts a refresh when discovery loads models.dev data. When discovered model IDs are missing from the cache and the cache is at least 24 hours old, a background refresh starts at most once per 24 hours, including after background Ollama discovery finds new IDs. A fresh complete models.dev cache starts none, and offline starts no models.dev refresh. A background refresh is aborted when the session shuts down, and a successful one re-registers cached models when metadata changes.
5. **Build thinking level map** — per-model `thinkingLevelMap` built from `/api/show` `thinking` when present, else models.dev `reasoning_options`, else the default `off`, `high`, `max`
6. **Register provider** — all models registered with pi under the `ollama-cloud` provider, including per-model `thinkingLevelMap`
7. **Write cache** — results cached to `~/.pi/agent/cache/ollama-cloud/models.json`

**Cache-first startup:** Online startup never waits for `ollama.com` or `models.dev`. When `models.json` exists (fresh or expired), its models register immediately using only on-disk models.dev data or name inference. With no `models.json`, the extension registers no `ollama-cloud` models until background discovery or a manual menu refresh succeeds when online. `pi --list-models` shows cached models immediately when credentials are configured and cached models exist, shows none on a first-run empty cache, and never starts background discovery. Non-interactive print, JSON, or RPC runs that resolve no model exit before `session_start`, so when online discovery or refresh starts in an interactive session, a non-interactive run with a resolvable model, or via a manual menu refresh. An already-open `/model` picker does not subscribe to late registration; reopen it, or close it and use `Ctrl+P` from the editor.

**Session background refresh:** When online and `models.json` is missing or expired, `session_start` runs Ollama discovery in the background. A fresh `models.json` cache starts no Ollama discovery, and `PI_OFFLINE` starts neither Ollama nor models.dev background refresh. A fresh `models.json` can still trigger background models.dev metadata refresh when `models-dev.json` is missing (at most once per 24 hours per pi process), older than 7 days, or missing discovered IDs when the cache is at least 24 hours old (at most once per 24 hours). While the refresh runs, interactive footer status shows `Refreshing Ollama Cloud models...`; RPC mode emits extension UI status events and print/JSON modes are no-ops. On success, the status clears and, when the set of model IDs changed, a notification shows `Ollama Cloud: N models available` with type `info`. When the model IDs are unchanged, no notification appears. On a failed live request with cached models (including a stale-cache fallback), the status clears and a notification shows `Ollama Cloud: refresh failed; using cached models` with type `warning`. Without cached models (including a stale empty cache), a notification shows `Ollama Cloud: model discovery failed` with type `error`. The stale cache timestamp stays unchanged so the next session retries live discovery. Forced refreshes from `/ollama-cloud` never use stale fallback. On failure, the forced run reports an error and does not write `models.json` or register models for that run; an independent in-flight session models.dev refresh may still update `models-dev.json` and re-register cached models when metadata changes. A forced menu refresh aborts an active session background Ollama discovery, clearing the footer status synchronously. Pi's `pi update --models` command and `/model` background catalog refresh do not refresh extension-registered static model lists such as `ollama-cloud`; use `/ollama-cloud` to refresh models.

### Fallback Chain

If `/api/show` fails for a model (network issue, rate limit, new model not yet indexed), metadata is resolved through:

1. **https://models.dev/api.json** — provides the `ollama-cloud` section (cached separately for 7 days). Startup loads `maxTokens` (`limit.output`), `reasoning_options` thinking-level fallback, and—for entries without `/api/show` data—`contextWindow`, `reasoning`, and `input` from the disk cache only (fresh or stale). A missing cache is loaded empty without blocking startup or fetching synchronously; name inference and safe defaults cover values until a background refresh completes when online. When online, a background refresh starts on session start when the models.dev cache is missing (at most once per 24 hours per pi process) or older than 7 days; a stale cache older than 7 days also starts a refresh when discovery loads models.dev data. When discovered model IDs are missing from the cache and the cache is at least 24 hours old, a background refresh starts at most once per 24 hours, including after background Ollama discovery finds new IDs. A fresh complete cache starts none, and offline starts no refresh. It is aborted when the session shuts down and re-registers cached models when refreshed metadata changes.
2. **Name-based inference** — pattern matching on model ID (e.g., `kimi-*` → 262K context, reasoning enabled)
3. **Safe defaults** — 128K context, 32K max output, text-only, no reasoning

All fallback metadata uses zero cost since Ollama Cloud uses flat subscription pricing, not per-token billing.

### Thinking Levels

Models that support thinking expose their available levels in pi's thinking
selector (`/thinking` or `Shift+Tab`). Each model shows only the levels it supports.
The thinking level map is built from `/api/show` `thinking` metadata when
present, falling back to models.dev `reasoning_options` when `/api/show`
omits it, and finally to the default `off`, `high`, `max` map when neither
source has metadata.

Mapping rules:

- Exact lowercase supported names (`minimal`, `low`, `medium`, `high`,
  `xhigh`, `max`) map to the identical pi level.
- `off` is shown as `none` when `/api/show` lists `false` or `"none"` (or
  models.dev includes the effort value `"none"`); otherwise `off` is hidden.
- Boolean-only models show `off` + `high` when both are supported, or just
  `high` when `false` is absent.
- `xhigh` appears when `/api/show` (or models.dev effort values) lists it.
- Pi's `max` maps only to Ollama's `max` when listed, never to `xhigh`.
- Values such as `/api/show` `thinking.values: [false]` mean thinking is not
  supported.

| Model | Levels shown |
|---|---|
| `deepseek-v4.1-flash:1214` | off, low, high, max |
| `muse-spark-open` | off, low, medium, high, xhigh |
| `minimax-m3` | off, high |
| `beam` | low, medium, high, xhigh, max |
| `gpt-oss:120b` | low, medium, high |
| `mistral-large-4` | off, high |

models.dev is still used for `maxTokens` (`limit.output`) because `/api/show`
has no output-token limit field.

Ollama Cloud's OpenAI-compatible endpoint accepts `reasoning_effort` with
model-defined names and compatibility aliases. Pi sends the mapped provider
value for each selected level, including `"none"` for off.

### Cache

| File | TTL | Purpose |
|------|-----|---------|
| `~/.pi/agent/cache/ollama-cloud/models.json` | 1 hour | Raw `/api/show` responses per model |
| `~/.pi/agent/cache/ollama-cloud/models-dev.json` | 7 days | Full models.dev `ollama-cloud` section |

Each cache entry tracks its source: `ollama` (from `/api/show`), `modelsdev` (from models.dev), or `inference` (name-based).

Read-only cache reads do not create the cache directory. A cache write creates it on demand.

Startup reads `models-dev.json` from disk only. A missing or stale models.dev cache never blocks startup and never starts a fetch in the extension factory. When online, a background refresh starts on session start when the cache is missing (at most once per 24 hours per pi process) or older than 7 days; a stale cache older than 7 days also starts a refresh when discovery loads models.dev data. When discovered model IDs are missing from the cache and the cache is at least 24 hours old, a background refresh starts at most once per 24 hours, including after background Ollama discovery finds new IDs; offline starts no refresh. It is aborted when the session shuts down; an aborted refresh leaves the disk and memory caches unchanged. A successful refresh attempts to update the disk cache and updates memory, then re-registers cached models when metadata changed, without writing `models.json` or showing a separate notification. A session that ends before the refresh finishes, such as a short print or JSON run, leaves the cache unchanged; models.dev provides `maxTokens` for every model, `reasoning_options` for thinking-level fallback, and `contextWindow`, `reasoning`, and `input` for entries without `/api/show` data. The cache itself expires after 7 days.

Online startup reads `models.json` with its TTL ignored when the cache exists, so cached models register immediately even when expired. A missing `models.json` registers no `ollama-cloud` models until a session background Ollama discovery or a manual menu refresh succeeds when online. A successful session background Ollama discovery writes `models.json` and re-registers models; a failed non-forced `GET /v1/models` request with an expired `models.json` falls back to stale models without rewriting the timestamp; with cached models it shows the warning notification, and without cached models (including an empty stale cache) it shows the error notification. Forced menu refreshes never use stale fallback; on failure they report an error and do not write `models.json` or register models for that run, while an independent in-flight session models.dev refresh may still update `models-dev.json` and re-register cached models when metadata changes.

### Refresh Sources

The `/ollama-cloud` menu lets you choose the refresh source:

- **From Ollama API** — hits `/v1/models` and `/api/show` for all models, uses fallback chain for per-model `/api/show` failures. On `/v1/models` failure it shows an error and leaves existing models and caches unchanged by that run; an independent background models.dev refresh may update `models-dev.json` and re-register cached models when metadata changes. Most accurate but slowest.
- **From models.dev** — forces a live models.dev fetch with a 15-second timeout, bypassing `/api/show`. On success it updates both caches and re-registers models. On failure it shows an error and leaves existing cache and registration unchanged.

## Configuration

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `OLLAMA_CLOUD_API_KEY` | Ollama Cloud API key | *(required unless a credential is stored in auth.json or --api-key is used)* |
| `PI_CODING_AGENT_DIR` | Custom pi agent directory (overridden by `--agent-dir`) | `~/.pi/agent` |
| `PI_OFFLINE` | Offline mode when set to `1`, `true`, or `yes` (case-insensitive): no network calls, cached data only | *(unset)* |

### API Key Resolution

Pi resolves credentials for `ollama-cloud` in this order:

1. Runtime `--api-key` override (requires `--model` or `--models`; it is not
   persisted)
2. A stored credential in the agent directory's `auth.json` (default
   `~/.pi/agent/auth.json`), for example from `/login ollama-cloud`
3. The `OLLAMA_CLOUD_API_KEY` environment variable, read through the
   extension's `apiKey: "$OLLAMA_CLOUD_API_KEY"` setting

A stored `auth.json` credential takes precedence over `OLLAMA_CLOUD_API_KEY`
when both are set.

## Troubleshooting

### No models appear under ollama-cloud

1. Check your API key is set with `echo $OLLAMA_CLOUD_API_KEY`, sign in with
   `/login ollama-cloud`, or check the stored credential in `auth.json`.
2. Send a prompt with an `ollama-cloud` model to verify the API key is accepted.
3. Run `/ollama-cloud` → **Status** to check mode, model metadata, and cache
   status; **Cache Info** shows cache age, size, and model count.
4. Try **Refresh Models** → **From Ollama API** (or **From models.dev**).
   Status and Refresh Models do not validate the API key because discovery
   requests send no Authorization header.
5. Check pi's logs for error messages

If `/v1/models` fails and an expired `models.json` with cached models exists, the session background refresh keeps the previous catalog and shows `Ollama Cloud: refresh failed; using cached models` (type `warning`). Fix connectivity or API availability and run **Refresh Models** to update the cache. With no cached models (including an empty stale cache), a session background failure shows `Ollama Cloud: model discovery failed` (type `error`); start an online interactive pi session and wait for background discovery, or use **Refresh Models** after connectivity returns. `pi --list-models` shows cached models only when credentials are configured and cached models exist, and never starts background discovery.

### Cache not working

1. Check cache directory exists: `ls -la ~/.pi/agent/cache/ollama-cloud/`
2. Delete cache to force fresh fetch: `rm -rf ~/.pi/agent/cache/ollama-cloud/`
3. Restart pi

On restart with a deleted cache, startup registers no `ollama-cloud` models; when online, an interactive session starts background discovery on `session_start`, or use **Refresh Models**. Non-interactive print, JSON, or RPC runs that resolve no model exit before discovery starts.

### Models show incorrect context window

Context windows come from `/api/show` (primary) or models.dev (fallback). If you see unexpected values:
1. Run **Refresh Models** → **From Ollama API** to get fresh data
2. Check the **Status** submenu for source breakdown

### "400 developer is not one of ['system', 'assistant', 'user', 'tool']" error

Some Ollama Cloud models may reject the `developer` message role. The extension applies `compat.supportsDeveloperRole: false` to each registered model to prevent this. If you still see this error, report it as an issue.

## How is this different from `ollama launch pi`?

[`ollama launch pi`](https://docs.ollama.com/integrations/pi) is Ollama's built-in one-command setup that configures pi to talk to your **local Ollama server**. This extension takes a different approach: it connects pi **directly** to Ollama Cloud's hosted API at `ollama.com`.

| | `ollama launch pi` | `pi-ollama-cloud-provider` |
|---|---|---|
| **Provider name** | `ollama` | `ollama-cloud` |
| **Endpoint** | Local Ollama server (`http://localhost:11434/v1`) | Ollama Cloud (`https://ollama.com/v1`) |
| **Local models** | Yes | No |
| **Cloud models** | Proxied through local server | Connected directly |
| **Local Ollama required?** | Yes | No |
| **Authentication** | Handled by local server | Ollama Cloud API key |
| **Model discovery** | `ollama launch pi` or `--model deepseek-v4.1-flash:cloud` | Dynamic — fetches all available cloud models |
| **Web tools** | `@ollama/pi-web-search` managed automatically when launched via `ollama launch pi` | Not included (manual install: `pi install npm:@ollama/pi-web-search`) |
| **Use when** | You're running Ollama locally and want the default experience | You want direct cloud access without a local server |

**You can use both at the same time.** The providers live under different names, so you can switch between them with `/model`, `Ctrl+P`, or `Ctrl+L` (open model selector).

## Contributing

Contributions are welcome! Please open an issue or pull request on [GitHub](https://github.com/mario-gc/pi-ollama-cloud-provider).

### Development

```bash
# Clone the repo
git clone https://github.com/mario-gc/pi-ollama-cloud-provider.git
cd pi-ollama-cloud-provider

# Install dependencies
npm install

# Type-check the extension
npm run typecheck

# Run unit tests
npm test

# Test locally in pi
pi install /path/to/pi-ollama-cloud-provider
```

CI runs type checking, unit tests, and package validation on every push to
`main` and every pull request.

### Project structure

```
├── .github/
│   └── workflows/
│       └── ci.yml       # CI: typecheck, tests, package validation
├── extensions/
│   └── ollama-cloud/
│       ├── index.ts        # Entry point, command registration, main menu
│       ├── discovery.ts    # API fetch, model assembly, provider registration
│       ├── cache.ts        # Persistent cache with TTL and source tracking
│       ├── fallback.ts     # models.dev fetch, name inference
│       ├── offline.ts      # Shared PI_OFFLINE truthy check (1, true, yes case-insensitive)
│       ├── thinking-levels.ts  # Per-model thinking level map builder
│       └── menu.ts         # Interactive TUI menu with SettingsList
├── tests/                  # Unit tests (node --test, zero network)
├── tsconfig.json           # TypeScript config for typechecking
├── package.json            # pi package manifest (extensions, scripts)
├── CHANGELOG.md            # Manually maintained changelog (Keep a Changelog)
├── LICENSE                 # MIT license text
└── README.md               # This file
```

## License

MIT. See [LICENSE](./LICENSE).
