/**
 * Fallback metadata from https://models.dev/api.json
 *
 * Always loaded for fallback metadata (/api/show gaps, reasoning_options, maxTokens).
 * Cached locally with 7-day TTL; expired cache is served stale and refreshed in the background.
 * Background refresh is session-scoped: triggered on session_start and aborted on session_shutdown.
 * Missing model IDs trigger a background refresh at most once per 24 hours.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isOffline } from "./offline.ts";

const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (metadata changes rarely)
const MODELS_DEV_MISS_REFRESH_MS = 24 * 60 * 60 * 1000; // 24 hours
const FETCH_TIMEOUT_MS = 15_000;

// --- Types ---

export interface ReasoningOption {
  type: "toggle" | "effort";
  values?: string[]; // present when type === "effort"
}

export interface ModelsDevModelData {
  name: string;
  reasoning: boolean;
  reasoning_options?: ReasoningOption[];
  limit?: {
    context?: number;
    output?: number;
  };
  modalities?: {
    input?: string[];
    output?: string[];
  };
  cost?: unknown;
}

export interface ResolvedModelData {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ("text" | "image")[];
  reasoning_options?: ReasoningOption[]; // passed through for thinkingLevelMap
}

// --- Cache ---

interface ModelsDevCacheData {
  timestamp: number;
  models: Map<string, ModelsDevModelData>;
}

function getModelsDevCacheFile(): string {
  return join(getAgentDir(), "cache", "ollama-cloud", "models-dev.json");
}

function readModelsDevCache(options?: { ignoreTTL?: boolean }): ModelsDevCacheData | null {
  try {
    const file = getModelsDevCacheFile();
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const data = parsed as Record<string, unknown>;
    const timestamp = data.timestamp;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null;
    const models = data.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) return null;
    if (!options?.ignoreTTL && Date.now() - timestamp > MODELS_DEV_TTL_MS) return null;
    return {
      timestamp,
      models: new Map(Object.entries(models as Record<string, ModelsDevModelData>)),
    };
  } catch {
    return null;
  }
}

function writeModelsDevCache(models: Record<string, ModelsDevModelData>): number {
  const timestamp = Date.now();
  try {
    const dir = join(getAgentDir(), "cache", "ollama-cloud");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      getModelsDevCacheFile(),
      JSON.stringify({ timestamp, models }, null, 2),
    );
  } catch {
    // Ignore
  }
  return timestamp;
}

// --- Fetch and cache (always loaded for fallback metadata) ---

let modelsDevCache: Map<string, ModelsDevModelData> | null = null;
let modelsDevCacheTimestamp: number | null = null;
let lastRefreshAttemptAt: number | null = null;
let refreshPromise: Promise<Map<string, ModelsDevModelData> | null> | null = null;
let refreshController: AbortController | null = null;

// --- Background refresh listeners ---

export type ModelsDevBackgroundRefreshListener = (
  data: Map<string, ModelsDevModelData>,
) => void | Promise<void>;

const backgroundRefreshListeners = new Set<ModelsDevBackgroundRefreshListener>();

export function onModelsDevBackgroundRefresh(
  listener: ModelsDevBackgroundRefreshListener,
): () => void {
  backgroundRefreshListeners.add(listener);
  return () => {
    backgroundRefreshListeners.delete(listener);
  };
}

function notifyBackgroundRefreshListeners(
  data: Map<string, ModelsDevModelData>,
): void {
  for (const listener of [...backgroundRefreshListeners]) {
    try {
      void Promise.resolve(listener(data)).catch(() => {
        // A listener failure must not reject the shared refresh promise.
      });
    } catch {
      // A sync listener failure must not reject the shared refresh promise.
    }
  }
}

function parseModelsDevPayload(data: unknown): Record<string, ModelsDevModelData> | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const ollamaCloud = (data as Record<string, unknown>)["ollama-cloud"];
  if (!ollamaCloud || typeof ollamaCloud !== "object" || Array.isArray(ollamaCloud)) return null;
  const models = (ollamaCloud as Record<string, unknown>).models;
  if (!models || typeof models !== "object" || Array.isArray(models)) return null;
  const entries = Object.entries(models as Record<string, unknown>);
  if (entries.length === 0) return null;
  for (const [, value] of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  }
  return models as Record<string, ModelsDevModelData>;
}

async function fetchAndStoreModelsDev(
  signal?: AbortSignal,
): Promise<Map<string, ModelsDevModelData> | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const combinedSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  try {
    const res = await fetch(MODELS_DEV_URL, { signal: combinedSignal });
    if (!res.ok) return null;
    const models = parseModelsDevPayload(await res.json());
    if (!models) return null;
    if (combinedSignal.aborted) return null;
    const timestamp = writeModelsDevCache(models);
    modelsDevCache = new Map(Object.entries(models));
    modelsDevCacheTimestamp = timestamp;
    return modelsDevCache;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function refreshModelsDevCache(
  background: boolean,
): Promise<Map<string, ModelsDevModelData> | null> {
  if (isOffline()) return Promise.resolve(null);
  if (refreshPromise) return refreshPromise;
  lastRefreshAttemptAt = Date.now();
  const controller = new AbortController();
  refreshController = controller;
  let request!: Promise<Map<string, ModelsDevModelData> | null>;
  request = fetchAndStoreModelsDev(controller.signal)
    .then((data) => {
      if (data && background && !controller.signal.aborted) {
        notifyBackgroundRefreshListeners(data);
      }
      return data;
    })
    .finally(() => {
      if (refreshPromise === request) refreshPromise = null;
      if (refreshController === controller) refreshController = null;
    });
  refreshPromise = request;
  return request;
}

export function abortModelsDevRefresh(): void {
  refreshController?.abort();
  refreshController = null;
  refreshPromise = null;
}

export async function forceRefreshModelsDevData(): Promise<Map<string, ModelsDevModelData> | null> {
  return refreshModelsDevCache(false);
}

export function maybeRefreshModelsDevForMissingModels(
  modelIds: string[],
  data: Map<string, ModelsDevModelData>,
): void {
  if (isOffline()) return;
  if (modelsDevCacheTimestamp === null) return;
  if (Date.now() - modelsDevCacheTimestamp < MODELS_DEV_MISS_REFRESH_MS) return;
  if (
    lastRefreshAttemptAt !== null &&
    Date.now() - lastRefreshAttemptAt < MODELS_DEV_MISS_REFRESH_MS
  ) return;
  if (modelIds.every((id) => data.has(id))) return;
  void refreshModelsDevCache(true);
}

export async function getModelsDevData(
  options?: { allowBackgroundRefresh?: boolean; allowNetwork?: boolean },
): Promise<Map<string, ModelsDevModelData>> {
  const allowBackgroundRefresh = options?.allowBackgroundRefresh ?? true;
  const allowNetwork = options?.allowNetwork ?? true;

  // OFFLINE MODE: use disk cache (even if expired), never fetch
  if (isOffline()) {
    const diskOffline = readModelsDevCache({ ignoreTTL: true });
    return diskOffline?.models ?? new Map();
  }

  if (modelsDevCache) {
    return modelsDevCache;
  }

  // Try disk cache (fresh)
  const disk = readModelsDevCache();
  if (disk) {
    modelsDevCache = disk.models;
    modelsDevCacheTimestamp = disk.timestamp;
    return disk.models;
  }

  // Stale-while-revalidate: serve stale cache immediately and refresh in the
  // background when both background refresh and network access are allowed.
  const stale = readModelsDevCache({ ignoreTTL: true });
  if (stale) {
    modelsDevCache = stale.models;
    modelsDevCacheTimestamp = stale.timestamp;
    if (allowBackgroundRefresh && allowNetwork) {
      void refreshModelsDevCache(true);
    }
    return stale.models;
  }

  // No cache at all. A disk-only caller (the extension factory) must not fetch.
  if (!allowNetwork) {
    return new Map();
  }

  // No cache at all (first run) — the foreground caller must fetch synchronously.
  const refreshed = await refreshModelsDevCache(false);
  return refreshed ?? new Map();
}

export function triggerModelsDevRefreshOnSessionStart(modelIds: string[]): void {
  if (isOffline()) return;

  let models = modelsDevCache;
  let timestamp = modelsDevCacheTimestamp;

  if (models === null || timestamp === null) {
    const disk = readModelsDevCache({ ignoreTTL: true });
    if (!disk) {
      if (
        lastRefreshAttemptAt !== null &&
        Date.now() - lastRefreshAttemptAt < MODELS_DEV_MISS_REFRESH_MS
      ) {
        return;
      }
      void refreshModelsDevCache(true);
      return;
    }
    modelsDevCache = disk.models;
    modelsDevCacheTimestamp = disk.timestamp;
    models = disk.models;
    timestamp = disk.timestamp;
  }

  if (Date.now() - timestamp > MODELS_DEV_TTL_MS) {
    void refreshModelsDevCache(true);
    return;
  }

  maybeRefreshModelsDevForMissingModels(modelIds, models);
}

// --- Name-based inference (last resort) ---

const NAME_RULES: Array<{ pattern: string; contextWindow: number; maxTokens: number; reasoning: boolean }> = [
  { pattern: "deepseek-v4", contextWindow: 1_048_576, maxTokens: 65_536, reasoning: true },
  { pattern: "deepseek", contextWindow: 262_144, maxTokens: 65_536, reasoning: true },
  { pattern: "kimi-k3", contextWindow: 1_048_576, maxTokens: 131_072, reasoning: true },
  { pattern: "kimi", contextWindow: 262_144, maxTokens: 262_144, reasoning: true },
  { pattern: "glm-5.2", contextWindow: 976_000, maxTokens: 131_072, reasoning: true },
  { pattern: "glm-5", contextWindow: 202_752, maxTokens: 131_072, reasoning: true },
  { pattern: "glm", contextWindow: 200_000, maxTokens: 65_536, reasoning: true },
  { pattern: "qwen3.5", contextWindow: 262_144, maxTokens: 65_536, reasoning: true },
  { pattern: "qwen3", contextWindow: 262_144, maxTokens: 65_536, reasoning: true },
  { pattern: "qwen", contextWindow: 128_000, maxTokens: 32_768, reasoning: false },
  { pattern: "gpt-oss", contextWindow: 131_072, maxTokens: 32_768, reasoning: true },
  { pattern: "minimax-m3", contextWindow: 512_000, maxTokens: 131_072, reasoning: true },
  { pattern: "minimax", contextWindow: 204_800, maxTokens: 131_072, reasoning: true },
  { pattern: "gemma4", contextWindow: 262_144, maxTokens: 262_144, reasoning: true },
  { pattern: "gemma3", contextWindow: 131_072, maxTokens: 8_192, reasoning: false },
  { pattern: "gemma", contextWindow: 32_768, maxTokens: 8_192, reasoning: false },
  { pattern: "mistral-large", contextWindow: 262_144, maxTokens: 262_144, reasoning: false },
  { pattern: "devstral", contextWindow: 256_000, maxTokens: 256_000, reasoning: false },
  { pattern: "ministral", contextWindow: 128_000, maxTokens: 128_000, reasoning: false },
  { pattern: "mistral", contextWindow: 32_768, maxTokens: 32_768, reasoning: false },
  { pattern: "nemotron-3-nano", contextWindow: 1_048_576, maxTokens: 131_072, reasoning: true },
  { pattern: "nemotron", contextWindow: 262_144, maxTokens: 65_536, reasoning: true },
  { pattern: "cogito", contextWindow: 262_144, maxTokens: 131_072, reasoning: true },
  { pattern: "gemini", contextWindow: 1_048_000, maxTokens: 65_536, reasoning: true },
];

export function inferFromName(modelId: string): ResolvedModelData {
  const lower = modelId.toLowerCase();
  for (const rule of NAME_RULES) {
    if (lower.includes(rule.pattern)) {
      return { contextWindow: rule.contextWindow, maxTokens: rule.maxTokens, reasoning: rule.reasoning, input: ["text"], reasoning_options: undefined };
    }
  }
  return { contextWindow: 128_000, maxTokens: 32_768, reasoning: false, input: ["text"], reasoning_options: undefined };
}

// --- Resolve from models.dev (fallback metadata when /api/show lacks data) ---

export function resolveFromModelsDev(
  id: string,
  data: Map<string, ModelsDevModelData>,
): ResolvedModelData | null {
  const entry = data.get(id);
  if (!entry) return null;

  const input: ("text" | "image")[] = entry.modalities?.input?.includes("image")
    ? ["text", "image"]
    : ["text"];

  return {
    contextWindow: entry.limit?.context ?? 128_000,
    maxTokens: entry.limit?.output ?? 32_768,
    reasoning: entry.reasoning ?? false,
    input,
    reasoning_options: entry.reasoning_options,
  };
}
