/**
 * Index integration tests — extension factory resets lastRegisteredModels.
 *
 * Runtime 1 factory registers seeded models. Removing models.json and calling
 * the factory for a fresh mock pi runtime 2 must reset tracking with no
 * cacheOnly registration. Restoring the same models.json and calling
 * refreshRegisteredModelsFromCache(pi2) registers once on pi2 even though
 * identical configs were registered on runtime 1.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import ollamaCloudFactory from "../extensions/ollama-cloud/index.ts";
import { writeCache } from "../extensions/ollama-cloud/cache.ts";
import { abortModelsDevRefresh } from "../extensions/ollama-cloud/fallback.ts";
import { abortActiveMenuRefresh } from "../extensions/ollama-cloud/menu.ts";
import {
  abortActiveBackgroundDiscovery,
  refreshRegisteredModelsFromCache,
  resetLastRegisteredModels,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type EventHandler = (event?: unknown, ctx?: unknown) => Promise<void> | void;

interface Harness {
  pi: ExtensionAPI;
  registrations: Array<{
    name: string;
    config: Record<string, unknown>;
    models: Array<Record<string, unknown>>;
  }>;
  handlers: Record<string, EventHandler[]>;
}

async function flushTicks(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

function cacheDir(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "cache", "ollama-cloud");
}

function cacheFile(): string {
  return join(cacheDir(), "models.json");
}

let tempDir: string;
let savedAgentDir: string | undefined;
let savedOffline: string | undefined;
let harnesses: Harness[] = [];
let unhandled: unknown[] = [];

function onUnhandled(reason: unknown): void {
  unhandled.push(reason);
}

async function bootFactory(): Promise<Harness> {
  const registrations: Harness["registrations"] = [];
  const handlers: Harness["handlers"] = {};
  const piMock = {
    registerProvider(name: string, config: Record<string, unknown>) {
      registrations.push({
        name,
        config,
        models: (config.models as Array<Record<string, unknown>>) ?? [],
      });
    },
    on(event: string, handler: EventHandler) {
      (handlers[event] ??= []).push(handler);
    },
    registerCommand(_name: string, _opts: unknown) {},
  };
  const h: Harness = {
    pi: piMock as unknown as ExtensionAPI,
    registrations,
    handlers,
  };
  harnesses.push(h);
  await ollamaCloudFactory(h.pi);
  return h;
}

async function callSessionShutdown(h: Harness): Promise<void> {
  for (const handler of h.handlers["session_shutdown"] ?? []) {
    await handler();
  }
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ollama-index-md-rereg-factory-reset-"));
  harnesses = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = tempDir;
  delete process.env.PI_OFFLINE;
});

afterEach(async () => {
  for (const h of harnesses) {
    try {
      await callSessionShutdown(h);
    } catch {
      // ignore cleanup handler errors
    }
  }
  harnesses = [];
  abortActiveBackgroundDiscovery();
  trackBackgroundDiscovery(null);
  abortModelsDevRefresh();
  abortActiveMenuRefresh();
  resetLastRegisteredModels();
  await flushTicks();
  process.off("unhandledRejection", onUnhandled);
  mock.restoreAll();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = savedOffline;
  rmSync(tempDir, { recursive: true, force: true });
});

describe("index.ts — factory resets lastRegisteredModels per runtime", () => {
  it("registers once on the second runtime despite identical configs from runtime 1", async () => {
    mkdirSync(cacheDir(), { recursive: true });
    writeFileSync(
      join(cacheDir(), "models-dev.json"),
      JSON.stringify({ timestamp: Date.now(), models: {} }, null, 2),
    );

    let fetchCalls = 0;
    mock.method(globalThis, "fetch", () => {
      fetchCalls++;
      return Promise.reject(new Error("must not fetch"));
    });

    const entries = [{ id: "zz-reset-model", show: null, source: "inference" as const }];
    writeCache({ timestamp: Date.now(), models: entries });
    const restoredRaw = readFileSync(cacheFile(), "utf-8");

    const h1 = await bootFactory();
    assert.strictEqual(h1.registrations.length, 1);
    assert.deepStrictEqual(
      h1.registrations[0].models.map((model) => model.id),
      ["zz-reset-model"],
    );

    rmSync(cacheFile());
    const h2 = await bootFactory();
    assert.strictEqual(h2.registrations.length, 0, "no cache means no cacheOnly registration");

    writeFileSync(cacheFile(), restoredRaw);
    assert.strictEqual(readFileSync(cacheFile(), "utf-8"), restoredRaw);

    const changed = await refreshRegisteredModelsFromCache(h2.pi);

    assert.strictEqual(changed, true, "reset tracking allows the first registration on runtime 2");
    assert.strictEqual(h2.registrations.length, 1);
    assert.deepStrictEqual(
      h2.registrations[0].models.map((model) => model.id),
      ["zz-reset-model"],
    );
    assert.strictEqual(h1.registrations.length, 1);
    assert.strictEqual(fetchCalls, 0);
    assert.strictEqual(unhandled.length, 0);
  });
});
