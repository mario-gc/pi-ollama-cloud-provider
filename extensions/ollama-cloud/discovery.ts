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

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { OllamaShowResponse, CacheEntry, CacheData, ModelSource } from "./cache.ts";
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

// --- Offline check ---

function isOffline(): boolean {
  return process.env.PI_OFFLINE === "1" || process.env.PI_OFFLINE === "true";
}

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

async function fetchModelIds(): Promise<string[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${OLLAMA_BASE}/v1/models`, {
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    const data = (await res.json()) as { data: Array<{ id: string }> };
    return data.data.map((m) => m.id);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchModelShow(modelId: string): Promise<OllamaShowResponse | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId }),
      signal: controller.signal,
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
  source: ModelSource,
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

export function registerProvider(pi: ExtensionAPI, models: ProviderModelConfig[]) {
  pi.registerProvider("ollama-cloud", {
    baseUrl: `${OLLAMA_BASE}/v1`,
    apiKey: "$OLLAMA_CLOUD_API_KEY",
    api: "openai-completions",
    models,
  });
}

// --- Discovery (shared by startup and refresh) ---

export type DiscoveryMode = "ollama" | "modelsdev";

export interface DiscoverResult {
  count: number;
  sources: Record<ModelSource, number>;
  error?: string;
}

export async function discoverModels(
  pi: ExtensionAPI,
  options: { force?: boolean; mode?: DiscoveryMode; allowBackgroundRefresh?: boolean } = {},
): Promise<DiscoverResult> {
  const { force = false, mode = "ollama", allowBackgroundRefresh = true } = options;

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
        models.push(buildModelConfig(entry.id, entry.show, fallback, actualSource));
        sources[actualSource]++;
      }
      registerProvider(pi, models);
      return { count: models.length, sources };
    }
    return {
      count: 0,
      sources: { ollama: 0, modelsdev: 0, inference: 0 },
      error: "Offline mode: no cached models available",
    };
  }

  // MODE: models.dev only — bypass /api/show entirely
  if (mode === "modelsdev") {
    const modelsDevData = force
      ? await forceRefreshModelsDevData()
      : await getModelsDevData({ allowBackgroundRefresh });
    if (!modelsDevData || modelsDevData.size === 0) {
      return {
        count: 0,
        sources: { ollama: 0, modelsdev: 0, inference: 0 },
        error: !modelsDevData ? "models.dev refresh failed" : "models.dev data unavailable",
      };
    }

    const entries: CacheEntry[] = [];
    const models: ProviderModelConfig[] = [];
    const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };

    for (const [id, data] of modelsDevData) {
      const resolved = resolveFromModelsDev(id, modelsDevData)!;
      const config = buildModelConfig(id, null, resolved, "modelsdev");
      entries.push({ id, show: null, source: "modelsdev" });
      models.push(config);
      sources.modelsdev++;
    }

    writeCache({ timestamp: Date.now(), models: entries });
    registerProvider(pi, models);
    return { count: models.length, sources };
  }

  // MODE: ollama (default) — try /api/show first

  // Try cache first (unless forced)
  const cached = !force ? readCache() : null;
  if (cached) {
    const modelsDevData = await getModelsDevData({ allowBackgroundRefresh }); // always fetch for reasoning_options
    if (allowBackgroundRefresh) {
      maybeRefreshModelsDevForMissingModels(
        cached.models.map((entry) => entry.id),
        modelsDevData,
      );
    }

    const models: ProviderModelConfig[] = [];
    const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };
    for (const entry of cached.models) {
      const { data: fallback, source } = await resolveFallback(entry.id, modelsDevData);
      const actualSource = entry.show ? "ollama" : source;
      models.push(buildModelConfig(entry.id, entry.show, fallback, actualSource));
      sources[actualSource]++;
    }
    registerProvider(pi, models);
    return { count: models.length, sources };
  }

  // Fetch fresh
  let modelIds: string[];
  try {
    modelIds = await fetchModelIds();
  } catch (err) {
    return {
      count: 0,
      sources: { ollama: 0, modelsdev: 0, inference: 0 },
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }

  // Step 1: Try /api/show for ALL models
  const results = await Promise.allSettled(
    modelIds.map(async (id) => {
      const show = await fetchModelShow(id);
      return { id, show };
    }),
  );

  // Step 2: Separate successes from failures
  const successes: Array<{ id: string; show: OllamaShowResponse }> = [];
  const failedIds: string[] = [];

  for (const result of results) {
    if (result.status === "fulfilled" && result.value.show) {
      successes.push({ id: result.value.id, show: result.value.show });
    } else if (result.status === "fulfilled") {
      failedIds.push(result.value.id);
    } else {
      failedIds.push("unknown");
    }
  }

  // Step 3: Always fetch models.dev for reasoning_options (not just on failure)
  const modelsDevData = await getModelsDevData({ allowBackgroundRefresh });
  if (allowBackgroundRefresh) {
    maybeRefreshModelsDevForMissingModels(modelIds, modelsDevData);
  }

  // Step 4: Build configs with source tracking
  const entries: CacheEntry[] = [];
  const models: ProviderModelConfig[] = [];
  const sources: Record<ModelSource, number> = { ollama: 0, modelsdev: 0, inference: 0 };

  for (const { id, show } of successes) {
    const { data: fallback } = await resolveFallback(id, modelsDevData);
    entries.push({ id, show, source: "ollama" });
    models.push(buildModelConfig(id, show, fallback, "ollama"));
    sources.ollama++;
  }

  for (const id of failedIds) {
    const { data: fallback, source } = await resolveFallback(id, modelsDevData);
    entries.push({ id, show: null, source });
    models.push(buildModelConfig(id, null, fallback, source));
    sources[source]++;
  }

  writeCache({ timestamp: Date.now(), models: entries });
  registerProvider(pi, models);

  return { count: models.length, sources };
}
