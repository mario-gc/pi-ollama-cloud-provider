/**
 * Model discovery from the Ollama Cloud API.
 *
 * Priority chain (per model):
 *   1. POST /api/show          — capabilities, context length (primary)
 *   2. https://models.dev/api.json — fallback if /api/show fails
 *   3. Name-based inference    — last resort
 *
 * Discovery modes:
 *   "ollama"    — try /api/show first, fallback to models.dev (default)
 *   "modelsdev" — bypass /api/show, use models.dev data directly
 */

import { isDeepStrictEqual } from "node:util";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OllamaShowResponse, CacheEntry, ModelSource } from "./cache.ts";
import { readCache, writeCache } from "./cache.ts";
import {
  getModelsDevData,
  forceRefreshModelsDevData,
  maybeRefreshModelsDevForMissingModels,
  resolveFromModelsDev,
  inferFromName,
  type ModelsDevModelData,
  type ResolvedModelData,
} from "./fallback.ts";
import { buildThinkingLevelMap, buildThinkingLevelMapFromShow } from "./thinking-levels.ts";
import { isOffline } from "./offline.ts";

export const OLLAMA_BASE = "https://ollama.com";
const FETCH_TIMEOUT_MS = 10_000;

// --- API helpers ---

function extractContextLength(modelInfo: Record<string, unknown>): number {
  for (const [key, value] of Object.entries(modelInfo)) {
    if (key.endsWith(".context_length") && typeof value === "number") {
      return value;
    }
  }
  return 128_000;
}

async function fetchModelIds(signal?: AbortSignal): Promise<string[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await fetch(`${OLLAMA_BASE}/v1/models`, {
      signal: combinedSignal,
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = (await res.json()) as { data: Array<{ id: string }> };
    return data.data.map((m) => m.id);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchModelShow(modelId: string, signal?: AbortSignal): Promise<OllamaShowResponse | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId }),
      signal: combinedSignal,
    });
    if (!res.ok) return null;
    return (await res.json()) as OllamaShowResponse;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// --- Fallback resolution ---

function resolveFallback(
  id: string,
  modelsDevData: Map<string, ModelsDevModelData> | null,
): { data: ResolvedModelData; source: Exclude<ModelSource, "ollama"> } {
  // Priority 1: models.dev exact match
  if (modelsDevData) {
    const fromModelsDev = resolveFromModelsDev(id, modelsDevData);
    if (fromModelsDev) return { data: fromModelsDev, source: "modelsdev" };
  }

  // Priority 2: name-based inference
  return { data: inferFromName(id), source: "inference" };
}

// --- Model assembly ---

function buildModelConfig(
  id: string,
  show: OllamaShowResponse | null,
  fallback: ResolvedModelData,
): ProviderModelConfig {
  let contextWindow: number;
  let reasoning: boolean;
  let input: ("text" | "image")[];

  const showThinkingResult = show
    ? buildThinkingLevelMapFromShow(show.thinking)
    : undefined;

  if (show) {
    // Primary: real /api/show data
    contextWindow = extractContextLength(show.model_info ?? {});
    reasoning = showThinkingResult
      ? showThinkingResult.supportsThinking
      : (show.capabilities?.includes("thinking") ?? false);
    input = show.capabilities?.includes("vision")
      ? ["text", "image"]
      : ["text"];
  } else {
    // Fallback data
    contextWindow = fallback.contextWindow;
    reasoning = fallback.reasoning;
    input = fallback.input;
  }

  // Prefer /api/show thinking metadata; fall back to models.dev reasoning_options
  const thinkingLevelMap = reasoning
    ? showThinkingResult?.map ?? buildThinkingLevelMap(fallback.reasoning_options)
    : undefined;

  return {
    id,
    name: id,
    reasoning,
    thinkingLevelMap,
    input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: fallback.maxTokens,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
  };
}

// --- Registration tracking / discovery idle state ---

let lastRegisteredModels: ProviderModelConfig[] | null = null;
let activeDiscoveryCount = 0;
const discoveryIdleResolvers: Array<() => void> = [];

export function isDiscoveryInFlight(): boolean {
  return activeDiscoveryCount > 0;
}

export function whenDiscoveryIdle(): Promise<void> {
  if (activeDiscoveryCount === 0) return Promise.resolve();
  return new Promise((resolve) => {
    discoveryIdleResolvers.push(resolve);
  });
}

export function resetLastRegisteredModels(): void {
  lastRegisteredModels = null;
}

export function registerProvider(pi: ExtensionAPI, models: ProviderModelConfig[]) {
  pi.registerProvider("ollama-cloud", {
    name: "Ollama Cloud",
    baseUrl: `${OLLAMA_BASE}/v1`,
    apiKey: "$OLLAMA_CLOUD_API_KEY",
    api: "openai-completions",
    models,
  });
  lastRegisteredModels = models;
}

// --- Background discovery coordination ---

let activeBackgroundDiscoveryController: AbortController | null = null;
let activeBackgroundDiscoveryClear: (() => void) | null = null;

export function trackBackgroundDiscovery(
  controller: AbortController | null,
  clear?: () => void,
): void {
  activeBackgroundDiscoveryController = controller;
  activeBackgroundDiscoveryClear = controller ? (clear ?? null) : null;
}

export function abortActiveBackgroundDiscovery(): void {
  const controller = activeBackgroundDiscoveryController;
  const clear = activeBackgroundDiscoveryClear;
  activeBackgroundDiscoveryController = null;
  activeBackgroundDiscoveryClear = null;
  controller?.abort();
  clear?.();
}

// --- Discovery (shared by startup and refresh) ---

export type DiscoveryMode = "ollama" | "modelsdev";

export interface DiscoverResult {
  count: number;
  sources: Record<ModelSource, number>;
  /** Registered model IDs in registration order. Empty for aborted/error/no-model results. */
  modelIds: string[];
  /** True when a non-forced fetch failure fell back to the stale models.json cache, including an empty list. */
  staleFallback?: boolean;
  error?: string;
}

export const DISCOVERY_ABORTED_ERROR = "Discovery aborted";

function abortedResult(): DiscoverResult {
  return {
    count: 0,
    sources: { ollama: 0, modelsdev: 0, inference: 0 },
    modelIds: [],
    error: DISCOVERY_ABORTED_ERROR,
  };
}

function buildModelsFromCachedEntries(
  cache: { models: CacheEntry[] },
  modelsDevData: Map<string, ModelsDevModelData>,
): { models: ProviderModelConfig[]; sources: Record<ModelSource, number> } {
  const models: ProviderModelConfig[] = [];
  const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };
  for (const entry of cache.models) {
    const { data: fallback, source } = resolveFallback(entry.id, modelsDevData);
    const actualSource = entry.show ? "ollama" : source;
    models.push(buildModelConfig(entry.id, entry.show, fallback));
    sources[actualSource]++;
  }
  return { models, sources };
}

function registerFromCachedEntries(
  pi: ExtensionAPI,
  cache: { models: CacheEntry[] },
  modelsDevData: Map<string, ModelsDevModelData>,
  allowBackgroundRefresh: boolean,
  signal?: AbortSignal,
): DiscoverResult {
  if (signal?.aborted) return abortedResult();
  if (allowBackgroundRefresh) {
    maybeRefreshModelsDevForMissingModels(
      cache.models.map((entry) => entry.id),
      modelsDevData,
    );
  }

  const { models, sources } = buildModelsFromCachedEntries(cache, modelsDevData);

  if (signal?.aborted) return abortedResult();
  registerProvider(pi, models);
  return { count: models.length, sources, modelIds: models.map((model) => model.id) };
}

export async function refreshRegisteredModelsFromCache(
  pi: ExtensionAPI,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const { signal } = options;
  if (signal?.aborted) return false;
  const cached = readCache({ ignoreTTL: true });
  if (!cached || !Array.isArray(cached.models)) return false;
  const modelsDevData = await getModelsDevData({
    allowBackgroundRefresh: false,
    allowNetwork: false,
  });
  if (signal?.aborted) return false;
  const latest = readCache({ ignoreTTL: true });
  if (!latest || !Array.isArray(latest.models)) return false;
  const { models } = buildModelsFromCachedEntries(latest, modelsDevData);
  if (isDeepStrictEqual(models, lastRegisteredModels)) return false;
  if (signal?.aborted || isDiscoveryInFlight()) return false;
  registerProvider(pi, models);
  return true;
}

type DiscoverOptions = {
  force?: boolean;
  mode?: DiscoveryMode;
  allowBackgroundRefresh?: boolean;
  signal?: AbortSignal;
  cacheOnly?: boolean;
};

async function runDiscoverModels(
  pi: ExtensionAPI,
  options: DiscoverOptions = {},
): Promise<DiscoverResult> {
  const { force = false, mode = "ollama", allowBackgroundRefresh = true, signal, cacheOnly = false } = options;

  if (signal?.aborted) return abortedResult();

  // OFFLINE MODE: use only cached data, no network calls
  if (isOffline()) {
    const cached = readCache({ ignoreTTL: true });
    if (cached) {
      const modelsDevData = await getModelsDevData(); // offline: disk cache or empty Map, no fetch
      const models: ProviderModelConfig[] = [];
      const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };
      for (const entry of cached.models) {
        const { data: fallback, source } = resolveFallback(entry.id, modelsDevData);
        const actualSource = entry.show ? "ollama" : (entry.source !== "ollama" ? entry.source : source);
        models.push(buildModelConfig(entry.id, entry.show, fallback));
        sources[actualSource]++;
      }
      if (signal?.aborted) return abortedResult();
      registerProvider(pi, models);
      return { count: models.length, sources, modelIds: models.map((model) => model.id) };
    }
    return {
      count: 0,
      sources: { ollama: 0, modelsdev: 0, inference: 0 },
      modelIds: [],
      error: "Offline mode: no cached models available",
    };
  }

  // CACHE-ONLY (extension factory): register cached models with no network calls
  if (cacheOnly) {
    const cached = readCache({ ignoreTTL: true });
    if (!cached) {
      return { count: 0, sources: { ollama: 0, modelsdev: 0, inference: 0 }, modelIds: [] };
    }
    const modelsDevData = await getModelsDevData({ allowBackgroundRefresh: false, allowNetwork: false });
    return registerFromCachedEntries(pi, cached, modelsDevData, false, signal);
  }

  // MODE: models.dev only — bypass /api/show entirely
  if (mode === "modelsdev") {
    const modelsDevData = force
      ? await forceRefreshModelsDevData()
      : await getModelsDevData({ allowBackgroundRefresh });
    if (signal?.aborted) return abortedResult();
    if (!modelsDevData || modelsDevData.size === 0) {
      return {
        count: 0,
        sources: { ollama: 0, modelsdev: 0, inference: 0 },
        modelIds: [],
        error: !modelsDevData ? "models.dev refresh failed" : "models.dev data unavailable",
      };
    }

    const entries: CacheEntry[] = [];
    const models: ProviderModelConfig[] = [];
    const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };

    for (const id of modelsDevData.keys()) {
      const resolved = resolveFromModelsDev(id, modelsDevData)!;
      const config = buildModelConfig(id, null, resolved);
      entries.push({ id, show: null, source: "modelsdev" });
      models.push(config);
      sources.modelsdev++;
    }

    if (signal?.aborted) return abortedResult();
    writeCache({ timestamp: Date.now(), models: entries });
    registerProvider(pi, models);
    return { count: models.length, sources, modelIds: entries.map((entry) => entry.id) };
  }

  // MODE: ollama (default) — try /api/show first

  // Try cache first (unless forced)
  const cached = !force ? readCache() : null;
  if (cached) {
    const modelsDevData = await getModelsDevData({ allowBackgroundRefresh }); // load models.dev metadata for fallback fields
    return registerFromCachedEntries(pi, cached, modelsDevData, allowBackgroundRefresh, signal);
  }

  // Fetch fresh
  let modelIds: string[];
  try {
    modelIds = await fetchModelIds(signal);
  } catch (err) {
    if (signal?.aborted) return abortedResult();
    if (!force) {
      const stale = readCache({ ignoreTTL: true });
      if (stale) {
        const modelsDevData = await getModelsDevData({ allowBackgroundRefresh });
        if (signal?.aborted) return abortedResult();
        const result = registerFromCachedEntries(pi, stale, modelsDevData, allowBackgroundRefresh, signal);
        return result.error ? result : { ...result, staleFallback: true };
      }
    }
    return {
      count: 0,
      sources: { ollama: 0, modelsdev: 0, inference: 0 },
      modelIds: [],
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }

  if (signal?.aborted) return abortedResult();

  // Step 1: Try /api/show for ALL models
  const fetched = await Promise.all(
    modelIds.map(async (id) => ({ id, show: await fetchModelShow(id, signal) })),
  );

  if (signal?.aborted) return abortedResult();

  // Step 2: Separate successes from failures
  const successes: Array<{ id: string; show: OllamaShowResponse }> = [];
  const failedIds: string[] = [];

  for (const item of fetched) {
    if (item.show) {
      successes.push({ id: item.id, show: item.show });
    } else {
      failedIds.push(item.id);
    }
  }

  // Step 3: Always fetch models.dev for reasoning_options (not just on failure)
  const modelsDevData = await getModelsDevData({ allowBackgroundRefresh });
  if (signal?.aborted) return abortedResult();
  if (allowBackgroundRefresh) {
    maybeRefreshModelsDevForMissingModels(modelIds, modelsDevData);
  }

  // Step 4: Build configs with source tracking
  const entries: CacheEntry[] = [];
  const models: ProviderModelConfig[] = [];
  const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };

  for (const { id, show } of successes) {
    const { data: fallback } = resolveFallback(id, modelsDevData);
    entries.push({ id, show, source: "ollama" });
    models.push(buildModelConfig(id, show, fallback));
    sources.ollama++;
  }

  for (const id of failedIds) {
    const { data: fallback, source } = resolveFallback(id, modelsDevData);
    entries.push({ id, show: null, source });
    models.push(buildModelConfig(id, null, fallback));
    sources[source]++;
  }

  if (signal?.aborted) return abortedResult();
  writeCache({ timestamp: Date.now(), models: entries });
  registerProvider(pi, models);

  return { count: models.length, sources, modelIds: entries.map((entry) => entry.id) };
}

export async function discoverModels(
  pi: ExtensionAPI,
  options: DiscoverOptions = {},
): Promise<DiscoverResult> {
  activeDiscoveryCount++;
  try {
    return await runDiscoverModels(pi, options);
  } finally {
    activeDiscoveryCount--;
    if (activeDiscoveryCount === 0) {
      for (const resolve of discoveryIdleResolvers.splice(0)) resolve();
    }
  }
}
