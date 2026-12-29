/**
 * Discovery tests — abort during the stale-fallback models.dev metadata load.
 *
 * An expired models.json plus a failing /v1/models enters the stale fallback.
 * Aborting the caller during the models.dev fetch must return
 * DISCOVERY_ABORTED_ERROR with staleFallback undefined and modelIds [], and
 * must not register models or write models.json.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels, DISCOVERY_ABORTED_ERROR } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

function createMockPi(): {
  pi: ExtensionAPI;
  calls: Array<{ name: string; config: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; config: Record<string, unknown> }> = [];
  const pi = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi: pi as unknown as ExtensionAPI, calls };
}

function cacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models.json");
}

function modelsDevFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-stale-abort-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  abortModelsDevRefresh();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

async function runAbortedStaleFallback(settle: "http503" | "reject"): Promise<void> {
  writeCache({
    timestamp: Date.now() - 2 * CACHE_TTL_MS,
    models: [{ id: "zz-stale-abort-md", show: validShow, source: "ollama" }],
  });
  const beforeRaw = readFileSync(cacheFile(), "utf-8");
  const { pi, calls } = createMockPi();

  let resolveModelsDev: ((r: Response) => void) | undefined;
  let rejectModelsDev: ((e: unknown) => void) | undefined;
  let modelsDevFetchCount = 0;

  mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://ollama.com/v1/models") {
      return Promise.reject(new TypeError("network down"));
    }
    if (url === "https://ollama.com/api/show") {
      throw new Error("unexpected /api/show call");
    }
    if (url === "https://models.dev/api.json") {
      modelsDevFetchCount++;
      return new Promise<Response>((resolve, reject) => {
        resolveModelsDev = resolve;
        rejectModelsDev = reject;
      });
    }
    throw new Error("unexpected fetch " + url);
  });

  const ac = new AbortController();
  const p = discoverModels(pi, { signal: ac.signal, allowBackgroundRefresh: false });
  await waitFor(() => resolveModelsDev !== undefined);
  assert.strictEqual(modelsDevFetchCount, 1);

  ac.abort();
  if (settle === "http503") {
    resolveModelsDev!(new Response("unavailable", { status: 503 }));
  } else {
    rejectModelsDev!(new TypeError("models.dev down"));
  }

  const result = await p;
  await flushTicks();

  assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
  assert.strictEqual(result.staleFallback, undefined);
  assert.deepStrictEqual(result.modelIds, []);
  assert.strictEqual(result.count, 0);
  assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(readFileSync(cacheFile(), "utf-8"), beforeRaw);
  assert.strictEqual(existsSync(modelsDevFile()), false);
}

describe("discoverModels — abort during stale-fallback models.dev load", () => {
  it("returns aborted result without staleFallback when models.dev resolves 503 after abort", async () => {
    await runAbortedStaleFallback("http503");
  });

  it("returns aborted result without staleFallback when models.dev rejects after abort", async () => {
    await runAbortedStaleFallback("reject");
  });
});
