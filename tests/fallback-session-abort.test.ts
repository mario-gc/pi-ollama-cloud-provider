/**
 * Fallback tests — session shutdown abort behavior.
 *
 * Seeds a stale models-dev.json, starts a session-start refresh whose fetch
 * rejects when its signal aborts, then calls abortModelsDevRefresh(). The
 * fetch signal must be aborted, models-dev.json must remain unchanged, and a
 * second abortModelsDevRefresh() call must not throw.
 *
 * node --test runs each file in its own process, so module-level state in
 * fallback.ts starts empty and the disk seed is actually read.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  abortModelsDevRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const STALE_MODELS: Record<string, ModelsDevModelData> = {
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

function modelsDevCacheFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud", "models-dev.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-session-abort-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(() => {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("abortModelsDevRefresh — aborts an in-flight session-start refresh", () => {
  it("aborts the fetch signal, leaves the cache unchanged, and is idempotent", async () => {
    const staleTimestamp = Date.now() - 8 * 24 * 3600 * 1000; // 8 days — expired
    seedModelsDevCache(staleTimestamp, STALE_MODELS);
    const seededRaw = readFileSync(modelsDevCacheFile(), "utf-8");

    let fetchSignal: AbortSignal | undefined;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      (_url: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal ?? undefined;
        fetchSignal = signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted", "AbortError")),
            { once: true },
          );
        });
      },
    );

    triggerModelsDevRefreshOnSessionStart([]);

    assert.strictEqual(fetchMock.mock.calls.length, 1, "stale cache starts one refresh");
    assert.ok(fetchSignal, "fetch received an AbortSignal");
    assert.strictEqual(fetchSignal!.aborted, false, "signal is not aborted before shutdown");

    abortModelsDevRefresh();

    assert.strictEqual(fetchSignal!.aborted, true, "abortModelsDevRefresh aborts the fetch signal");
    assert.doesNotThrow(() => abortModelsDevRefresh(), "abort helper is idempotent");

    await Promise.allSettled([fetchMock.mock.calls[0].result]);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const afterRaw = readFileSync(modelsDevCacheFile(), "utf-8");
    assert.strictEqual(afterRaw, seededRaw, "models-dev.json unchanged after abort");
    const raw = JSON.parse(afterRaw) as { timestamp: number; models: Record<string, unknown> };
    assert.strictEqual(raw.timestamp, staleTimestamp);
    assert.deepStrictEqual(raw.models, STALE_MODELS);

    fetchMock.mock.restore();
  });
});
