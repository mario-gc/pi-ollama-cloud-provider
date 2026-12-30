/**
 * Discovery tests — helper refuses to register while discovery is in flight.
 *
 * Seeds models.json and a fresh complete models-dev.json; starts a forced
 * discoverModels with a deferred /v1/models fetch so isDiscoveryInFlight() is
 * true. refreshRegisteredModelsFromCache returns false without registering.
 * Settling discovery then registers once.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  discoverModels,
  isDiscoveryInFlight,
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
} from "../extensions/ollama-cloud/discovery.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const validShow = {
  details: { family: "test", parameter_size: "7b" },
  model_info: { "test.context_length": 131072 },
  capabilities: ["thinking"],
};

interface DeferredFetch {
  promise: Promise<Response>;
  resolve: (r: Response) => void;
  reject: (e: unknown) => void;
}

function makeDeferredFetch(init?: RequestInit): DeferredFetch {
  let resolve!: (r: Response) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
    const signal = init?.signal ?? undefined;
    signal?.addEventListener(
      "abort",
      () => rej(new DOMException("The operation was aborted", "AbortError")),
      { once: true },
    );
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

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

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-reregister-disc-inflight-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  resetLastRegisteredModels();
  abortModelsDevRefresh();
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("refreshRegisteredModelsFromCache — discovery in flight", () => {
  it("returns false while discovery owns registration and registers once afterwards", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      join(cacheDir(), "models-dev.json"),
      JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
    );
    writeCache({
      timestamp: Date.now(),
      models: [{ id: "zz-old-cached", show: null, source: "inference" }],
    });

    let listDeferred: DeferredFetch | undefined;
    let modelsDevFetchCalls = 0;
    mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://ollama.com/v1/models") {
        listDeferred = makeDeferredFetch(init);
        return listDeferred.promise;
      }
      if (url === "https://ollama.com/api/show") {
        return Promise.resolve(jsonResponse(validShow));
      }
      if (url === "https://models.dev/api.json") {
        modelsDevFetchCalls++;
        return Promise.reject(new Error("models.dev must not be fetched"));
      }
      return Promise.reject(new Error("unexpected fetch " + url));
    });

    const { pi, calls } = createMockPi();
    const discoveryPromise = discoverModels(pi, { force: true });
    assert.ok(listDeferred, "/v1/models fetch started");
    assert.strictEqual(isDiscoveryInFlight(), true);

    const changed = await refreshRegisteredModelsFromCache(pi);
    assert.strictEqual(changed, false);
    assert.strictEqual(calls.length, 0, "no concurrent registration while discovery is in flight");
    assert.strictEqual(modelsDevFetchCalls, 0);

    listDeferred!.resolve(jsonResponse({ data: [{ id: "zz-disc-inflight" }] }));
    const result = await discoveryPromise;

    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.count, 1);
    assert.strictEqual(isDiscoveryInFlight(), false);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(
      (calls[0].config.models as Array<{ id: string }>).map((model) => model.id),
      ["zz-disc-inflight"],
    );
    assert.strictEqual(modelsDevFetchCalls, 0);
  });
});
