/**
 * Fallback tests — background joiner inherits the starter's foreground flag.
 *
 * Seeds an 8-day-old models-dev.json. forceRefreshModelsDevData() starts a
 * foreground refresh (background=false). While the fetch is pending,
 * triggerModelsDevRefreshOnSessionStart([]) loads the stale disk cache and
 * joins the in-flight promise. Because the starter was foreground, no listener
 * may run and only one fetch occurs.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  abortModelsDevRefresh,
  forceRefreshModelsDevData,
  onModelsDevBackgroundRefresh,
  triggerModelsDevRefreshOnSessionStart,
} from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const OLD_MODELS: Record<string, ModelsDevModelData> = {
  "old-model": {
    name: "Old Model",
    reasoning: false,
    limit: { context: 128_000, output: 32_768 },
    modalities: { input: ["text"] },
  },
};

const NEW_MODELS: Record<string, ModelsDevModelData> = {
  "new-model": {
    name: "New Model",
    reasoning: true,
    limit: { context: 256_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

function seedModelsDevCache(timestamp: number, models: Record<string, unknown>) {
  const dir = join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models-dev.json"), JSON.stringify({ timestamp, models }, null, 2));
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let unsubscribers: Array<() => void> = [];
let unhandled: unknown[] = [];

function onUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-bg-joins-force-no-listener-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
  unsubscribers = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  abortModelsDevRefresh();
  await flushTicks();
  process.off("unhandledRejection", onUnhandled);
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("triggerModelsDevRefreshOnSessionStart — joins foreground refresh", () => {
  it("does not notify listeners when the starter was a forced foreground call", async () => {
    seedModelsDevCache(Date.now() - 8 * 24 * 3600 * 1000, OLD_MODELS);

    let listenerCalls = 0;
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        listenerCalls++;
      }),
    );

    let resolveFetch!: (r: Response) => void;
    const fetchMock = mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );

    const forced = forceRefreshModelsDevData();
    assert.strictEqual(fetchMock.mock.calls.length, 1, "force started one fetch");

    triggerModelsDevRefreshOnSessionStart([]);
    assert.strictEqual(fetchMock.mock.calls.length, 1, "trigger joined the in-flight fetch");

    resolveFetch(
      new Response(JSON.stringify({ "ollama-cloud": { models: NEW_MODELS } }), { status: 200 }),
    );
    const result = await forced;
    await flushTicks();

    assert.ok(result);
    assert.ok(result!.has("new-model"));
    assert.strictEqual(listenerCalls, 0, "joiner does not turn the refresh into background");
    assert.strictEqual(fetchMock.mock.calls.length, 1);
    assert.strictEqual(unhandled.length, 0);
  });
});
