/**
 * Discovery tests — background discovery abort coordinator.
 *
 * Verifies slot clearing, synchronous abort/clear invocation, and replacement
 * semantics of trackBackgroundDiscovery / abortActiveBackgroundDiscovery.
 *
 * Run with: npm test (bare `node --test`)
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert";
import {
  abortActiveBackgroundDiscovery,
  trackBackgroundDiscovery,
} from "../extensions/ollama-cloud/discovery.ts";

afterEach(() => {
  abortActiveBackgroundDiscovery();
  trackBackgroundDiscovery(null);
});

describe("background discovery coordinator", () => {
  it("abortActiveBackgroundDiscovery clears slots, aborts, and invokes clear synchronously once", () => {
    const ac = new AbortController();
    let clearCalls = 0;
    trackBackgroundDiscovery(ac, () => {
      clearCalls++;
    });

    abortActiveBackgroundDiscovery();

    assert.strictEqual(ac.signal.aborted, true);
    assert.strictEqual(clearCalls, 1);

    abortActiveBackgroundDiscovery();
    assert.strictEqual(clearCalls, 1);
  });

  it("replacing the tracked controller aborts only the latest controller and its clear callback", () => {
    const first = new AbortController();
    const second = new AbortController();
    let firstClearCalls = 0;
    let secondClearCalls = 0;
    trackBackgroundDiscovery(first, () => {
      firstClearCalls++;
    });
    trackBackgroundDiscovery(second, () => {
      secondClearCalls++;
    });

    abortActiveBackgroundDiscovery();

    assert.strictEqual(first.signal.aborted, false);
    assert.strictEqual(second.signal.aborted, true);
    assert.strictEqual(firstClearCalls, 0);
    assert.strictEqual(secondClearCalls, 1);
  });

  it("trackBackgroundDiscovery(null) clears the stored clear callback without aborting", () => {
    const ac = new AbortController();
    let clearCalls = 0;
    trackBackgroundDiscovery(ac, () => {
      clearCalls++;
    });

    trackBackgroundDiscovery(null);
    abortActiveBackgroundDiscovery();

    assert.strictEqual(ac.signal.aborted, false);
    assert.strictEqual(clearCalls, 0);
  });
});
