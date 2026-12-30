/**
 * Fallback tests — foreground forced refresh does not notify background listeners.
 *
 * Empty agent dir. forceRefreshModelsDevData() starts a refresh with
 * background=false even on success, so subscribed listeners must not run.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  abortModelsDevRefresh,
  forceRefreshModelsDevData,
  onModelsDevBackgroundRefresh,
} from "../extensions/ollama-cloud/fallback.ts";
import type { ModelsDevModelData } from "../extensions/ollama-cloud/fallback.ts";

const SAMPLE_MODELS: Record<string, ModelsDevModelData> = {
  "new-model": {
    name: "New Model",
    reasoning: true,
    limit: { context: 256_000, output: 65_536 },
    modalities: { input: ["text"] },
  },
};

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
  tempDir = mkdtempSync(join(tmpdir(), "ollama-force-no-listener-"));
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

describe("forceRefreshModelsDevData — no listener notification", () => {
  it("succeeds without notifying background listeners", async () => {
    let listenerCalls = 0;
    unsubscribers.push(
      onModelsDevBackgroundRefresh(() => {
        listenerCalls++;
      }),
    );
    mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ "ollama-cloud": { models: SAMPLE_MODELS } }), { status: 200 }),
    );

    const result = await forceRefreshModelsDevData();
    await flushTicks();

    assert.ok(result);
    assert.ok(result!.has("new-model"));
    assert.strictEqual(listenerCalls, 0);
    assert.strictEqual(unhandled.length, 0);
  });
});
