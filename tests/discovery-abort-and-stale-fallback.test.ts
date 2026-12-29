/**
 * Discovery tests — abort signal handling, startup stale-cache fallback,
 * fresh-fetch model ordering, and read/write cache directory behavior.
 *
 * All network access is stubbed via globalThis.fetch and the agent dir points
 * to a fresh temp directory per test.
 *
 * Run with: npm test (node --test)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverModels, DISCOVERY_ABORTED_ERROR } from "../extensions/ollama-cloud/discovery.ts";
import { writeCache, CACHE_TTL_MS } from "../extensions/ollama-cloud/cache.ts";
import type { CacheEntry } from "../extensions/ollama-cloud/cache.ts";
import { getModelsDevData, forceRefreshModelsDevData } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let controllers: AbortController[] = [];

function makeController(): AbortController {
  const ac = new AbortController();
  controllers.push(ac);
  return ac;
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

function modelsDevFile(): string {
  return join(cacheDir(), "models-dev.json");
}

function seedModelsJson(timestamp: number, models: CacheEntry[]) {
  writeCache({ timestamp, models });
}

function seedModelsDevCacheAt(timestamp: number, models: Record<string, unknown>) {
  mkdirSync(cacheDir(), { recursive: true });
  writeFileSync(modelsDevFile(), JSON.stringify({ timestamp, models }, null, 2));
}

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
  const piObj = {
    registerProvider(name: string, config: Record<string, unknown>) {
      calls.push({ name, config });
    },
  };
  return { pi: piObj as unknown as ExtensionAPI, calls };
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(cond(), "condition met within 5s");
}

function abortablePendingFetch(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal ?? undefined;
    signal?.addEventListener(
      "abort",
      () => reject(new DOMException("The operation was aborted", "AbortError")),
      { once: true },
    );
  });
}

async function runStartupStaleFallback(mode: "network" | "http503" | "abort-error"): Promise<void> {
  const { pi, calls } = createMockPi();
  seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
    { id: "zz-stale-show-9f2a", show: validShow, source: "ollama" },
    { id: "zz-stale-fb-9f2a", show: null, source: "inference" },
  ]);
  const seededRaw = readFileSync(cacheFile(), "utf-8");

  let listFetchCount = 0;
  let showFetchCount = 0;
  mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://ollama.com/v1/models") {
      listFetchCount++;
      if (mode === "network") return Promise.reject(new TypeError("network down"));
      if (mode === "abort-error") {
        // Internal 10s timer aborts fetchModelIds's internal controller: fetch rejects
        // with AbortError while the caller signal (ac.signal below) is NEVER aborted.
        return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
      }
      return Promise.resolve(new Response("service unavailable", { status: 503 }));
    }
    if (url === "https://ollama.com/api/show") {
      showFetchCount++;
      return Promise.reject(new Error("unexpected /api/show in stale fallback"));
    }
    if (url === "https://models.dev/api.json") {
      return Promise.resolve(new Response("unavailable", { status: 503 }));
    }
    return Promise.reject(new Error("unexpected fetch " + url));
  });

  const ac = makeController();
  const result = await discoverModels(pi, { signal: ac.signal, allowBackgroundRefresh: false });
  await flushTicks();

  assert.strictEqual(ac.signal.aborted, false, "caller signal was never aborted");
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.count, 2);
  assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 0, inference: 1 });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].name, "ollama-cloud");
  assert.strictEqual(calls[0].config.name, "Ollama Cloud");
  assert.strictEqual(calls[0].config.baseUrl, "https://ollama.com/v1");
  assert.strictEqual(calls[0].config.apiKey, "$OLLAMA_CLOUD_API_KEY");
  assert.strictEqual(calls[0].config.api, "openai-completions");
  assert.strictEqual((calls[0].config.models as Array<{ id: string }>).length, 2);
  assert.deepStrictEqual(
    (calls[0].config.models as Array<{ id: string }>).map((m) => m.id),
    ["zz-stale-show-9f2a", "zz-stale-fb-9f2a"],
  );
  for (const m of calls[0].config.models as Array<{ compat?: unknown }>) {
    assert.deepStrictEqual(m.compat, { supportsDeveloperRole: false, supportsReasoningEffort: true });
  }
  assert.strictEqual(readFileSync(cacheFile(), "utf-8"), seededRaw);
  assert.strictEqual(listFetchCount, 1);
  assert.strictEqual(showFetchCount, 0);
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-disc-abort-stale-"));
  controllers = [];
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  for (const ac of controllers) ac.abort();
  await flushTicks();
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("discoverModels — abort signal and startup stale-cache fallback", () => {
  it("pre-aborted signal returns aborted result across modes and offline with zero fetch or registration", async () => {
    const ac = makeController();
    ac.abort();
    const { pi, calls } = createMockPi();
    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.resolve(new Response("should not fetch", { status: 500 }));
    });

    const onlineCombos = [
      { mode: "ollama" } as const,
      { mode: "ollama", force: true } as const,
      { mode: "modelsdev", force: true } as const,
    ];
    for (const combo of onlineCombos) {
      const result = await discoverModels(pi, { ...combo, signal: ac.signal });
      assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
      assert.strictEqual(result.count, 0);
      assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    }

    process.env.PI_OFFLINE = "1";
    for (const opts of [{ signal: ac.signal }, { mode: "modelsdev" as const, signal: ac.signal }]) {
      const result = await discoverModels(pi, opts);
      assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
      assert.strictEqual(result.count, 0);
      assert.deepStrictEqual(result.sources, { ollama: 0, modelsdev: 0, inference: 0 });
    }
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
  });

  it("caller abort during fetchModelIds skips stale fallback and cache write for force false and true", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-seed-m1", show: validShow, source: "ollama" },
    ]);
    const seededRaw = readFileSync(cacheFile(), "utf-8");
    const { pi, calls } = createMockPi();
    const capturedSignals: AbortSignal[] = [];
    let modelsDevFetchCount = 0;

    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        const signal = init?.signal ?? undefined;
        assert.ok(signal);
        capturedSignals.push(signal);
        return abortablePendingFetch(init);
      }
      if (url === "https://models.dev/api.json") {
        modelsDevFetchCount++;
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      throw new Error("unexpected fetch " + url);
    });

    for (const force of [false, true]) {
      capturedSignals.length = 0;
      modelsDevFetchCount = 0;
      const ac = makeController();
      const p = discoverModels(pi, { signal: ac.signal, force });
      assert.strictEqual(capturedSignals.length, 1);
      assert.notStrictEqual(capturedSignals[0], ac.signal);
      assert.strictEqual(capturedSignals[0].aborted, false);

      ac.abort();
      assert.strictEqual(capturedSignals[0].aborted, true);
      const result = await p;
      await flushTicks();

      assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
      assert.strictEqual(result.count, 0);
      assert.strictEqual(modelsDevFetchCount, 0);
      assert.strictEqual(readFileSync(cacheFile(), "utf-8"), seededRaw);
      assert.strictEqual(calls.length, 0);
    }
  });

  it("caller abort during getModelsDevData returns aborted result without writeCache or registerProvider", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-sentinel-9q", show: validShow, source: "ollama" },
    ]);
    const seededRaw = readFileSync(cacheFile(), "utf-8");
    const { pi, calls } = createMockPi();
    let resolveModelsDev: ((r: Response) => void) | undefined;
    let modelsDevFetchCount = 0;

    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        return Promise.resolve(
          new Response(JSON.stringify({ data: [{ id: "zz-slow-md-9q" }] }), { status: 200 }),
        );
      }
      if (url === "https://ollama.com/api/show") {
        return Promise.resolve(new Response(JSON.stringify(validShow), { status: 200 }));
      }
      if (url === "https://models.dev/api.json") {
        modelsDevFetchCount++;
        return new Promise<Response>((resolve) => {
          resolveModelsDev = resolve;
        });
      }
      throw new Error("unexpected fetch " + url);
    });

    const ac = makeController();
    const p = discoverModels(pi, { signal: ac.signal });
    await waitFor(() => resolveModelsDev !== undefined);
    assert.strictEqual(modelsDevFetchCount, 1);

    ac.abort();
    resolveModelsDev!(
      new Response(
        JSON.stringify({ "ollama-cloud": { models: { "other-model": { name: "Other", reasoning: false } } } }),
        { status: 200 },
      ),
    );

    const result = await p;
    await flushTicks();

    assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), seededRaw);
    assert.strictEqual(modelsDevFetchCount, 1);
  });

  it("caller abort during fetchModelShow skips writeCache and registerProvider for force false and true", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "prior-model", show: validShow, source: "ollama" },
    ]);
    const seededRaw = readFileSync(cacheFile(), "utf-8");
    const { pi, calls } = createMockPi();
    const showSignals: AbortSignal[] = [];
    let modelsDevFetchCount = 0;

    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "zz-show-a1" }, { id: "zz-show-b2" }] }), { status: 200 }));
      }
      if (url === "https://ollama.com/api/show") {
        const s = init?.signal ?? undefined;
        assert.ok(s);
        showSignals.push(s);
        return abortablePendingFetch(init);
      }
      if (url === "https://models.dev/api.json") {
        modelsDevFetchCount++;
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      throw new Error("unexpected fetch " + url);
    });

    for (const force of [false, true]) {
      showSignals.length = 0;
      modelsDevFetchCount = 0;
      const ac = makeController();
      const p = discoverModels(pi, { force, signal: ac.signal });
      await waitFor(() => showSignals.length === 2);
      assert.strictEqual(showSignals.length, 2);

      ac.abort();
      const result = await p;
      await flushTicks();

      assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
      assert.strictEqual(result.count, 0);
      assert.ok(showSignals.every((s) => s.aborted));
      assert.notStrictEqual(showSignals[0], ac.signal);
      assert.strictEqual(readFileSync(cacheFile(), "utf-8"), seededRaw);
      assert.strictEqual(modelsDevFetchCount, 0);
      assert.strictEqual(calls.length, 0);
    }
  });

  it("non-forced startup falls back to stale cache on network error", async () => {
    await runStartupStaleFallback("network");
  });

  it("non-forced startup falls back to stale cache on HTTP 503", async () => {
    await runStartupStaleFallback("http503");
  });

  it("non-forced startup falls back to stale cache on AbortError rejection without caller abort", async () => {
    await runStartupStaleFallback("abort-error");
  });

  it("non-forced startup with no cache returns error and no registration on fetch failure", async () => {
    const { pi, calls } = createMockPi();
    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") return Promise.reject(new TypeError("network down"));
      if (url === "https://models.dev/api.json") return Promise.resolve(new Response("unavailable", { status: 503 }));
      throw new Error("unexpected fetch " + url);
    });

    const result = await discoverModels(pi, { allowBackgroundRefresh: false });
    await flushTicks();

    assert.ok(typeof result.error === "string" && result.error.length > 0);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
  });

  it("forced refresh failure with expired cache returns error and leaves cache unchanged", async () => {
    seedModelsJson(Date.now() - 2 * CACHE_TTL_MS, [
      { id: "zz-forced-stale-4c", show: validShow, source: "ollama" },
    ]);
    const seededRaw = readFileSync(cacheFile(), "utf-8");
    const { pi, calls } = createMockPi();
    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") return Promise.reject(new TypeError("network down"));
      if (url === "https://models.dev/api.json") return Promise.resolve(new Response("unavailable", { status: 503 }));
      throw new Error("unexpected fetch " + url);
    });

    const result = await discoverModels(pi, { force: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.ok(typeof result.error === "string" && result.error.length > 0);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), seededRaw);
  });

  it("fresh fetch keeps successes first then failedIds order", async () => {
    seedModelsDevCacheAt(Date.now(), {
      "other-model": { name: "Other", reasoning: false },
    });
    const { pi, calls } = createMockPi();
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ data: [{ id: "zz-order-fail" }, { id: "zz-order-ok" }] }),
            { status: 200 },
          ),
        );
      }
      if (url === "https://ollama.com/api/show") {
        const body = JSON.parse(String(init?.body)) as { model: string };
        if (body.model === "zz-order-fail") {
          return Promise.resolve(new Response("not found", { status: 500 }));
        }
        return Promise.resolve(new Response(JSON.stringify(validShow), { status: 200 }));
      }
      if (url === "https://models.dev/api.json") {
        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }
      throw new Error("unexpected fetch " + url);
    });

    const result = await discoverModels(pi, { force: true, allowBackgroundRefresh: false });
    await flushTicks();

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.sources, { ollama: 1, modelsdev: 0, inference: 1 });
    assert.strictEqual(calls.length, 1);
    const registeredIds = (calls[0].config.models as Array<{ id: string }>).map((m) => m.id);
    assert.deepStrictEqual(registeredIds, ["zz-order-ok", "zz-order-fail"]);
    assert.ok(registeredIds.every((id) => id !== "unknown"));
  });

  it("modelsdev mode caller abort returns DISCOVERY_ABORTED_ERROR when shared fetch resolves null", async () => {
    const { pi, calls } = createMockPi();
    let resolveMd: ((r: Response) => void) | undefined;
    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://models.dev/api.json") {
        return new Promise<Response>((resolve) => {
          resolveMd = resolve;
        });
      }
      throw new Error("unexpected fetch " + url);
    });

    const ac = makeController();
    const p = discoverModels(pi, { mode: "modelsdev", force: true, signal: ac.signal });
    await waitFor(() => resolveMd !== undefined);
    ac.abort();
    resolveMd!(new Response("unavailable", { status: 503 }));

    const result = await p;
    assert.strictEqual(result.error, DISCOVERY_ABORTED_ERROR);
    assert.strictEqual(result.count, 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(existsSync(cacheFile()), false);
  });

  it("read path creates no cache directories and write path still creates them", async () => {
    process.env.PI_OFFLINE = "1";
    const cacheParent = join(process.env.PI_CODING_AGENT_DIR!, "cache");
    assert.strictEqual(existsSync(cacheParent), false);

    const data = await getModelsDevData();
    assert.strictEqual(data.size, 0);
    assert.strictEqual(existsSync(cacheParent), false);

    delete process.env.PI_OFFLINE;
    mock.method(globalThis, "fetch", (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://models.dev/api.json") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              "ollama-cloud": {
                models: { "m-live-fb8": { name: "Live", reasoning: false } },
              },
            }),
            { status: 200 },
          ),
        );
      }
      throw new Error("unexpected fetch " + url);
    });

    const refreshed = await forceRefreshModelsDevData();
    assert.ok(refreshed !== null);
    assert.strictEqual(existsSync(modelsDevFile()), true);
  });
});
