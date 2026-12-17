import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { ReasoningOption } from "./fallback.ts";

export type ThinkingLevelMap = NonNullable<
  Extract<ProviderModelConfig, { type?: "chat" }>["thinkingLevelMap"]
>;

type NamedLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const NAMED_LEVELS: NamedLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

function emptyLevelMap(): ThinkingLevelMap {
  return {
    off: null,
    minimal: null,
    low: null,
    medium: null,
    high: null,
    xhigh: null,
    max: null,
  };
}

function isNamedLevel(value: string): value is NamedLevel {
  return (NAMED_LEVELS as string[]).includes(value);
}

export interface ShowThinkingResult {
  supportsThinking: boolean;
  map?: ThinkingLevelMap;
}

/**
 * Build a thinkingLevelMap from /api/show `thinking` metadata.
 *
 * Matching rules:
 * - Exact lowercase supported names map to the identical Pi level.
 * - `off` maps to "none" when `false` or the string "none" is listed;
 *   otherwise `off` is hidden.
 * - Boolean-only values expose `off` + `high` when `true` is present.
 * - Values containing only `false` or "none" mean no thinking support.
 * - Missing levels among off through high are explicitly null, and `xhigh`
 *   and `max` are exposed only when listed.
 *
 * Returns undefined when `thinking` is malformed or not representable as Pi
 * levels, so callers can fall back to models.dev or DEFAULT_MAP.
 */
export function buildThinkingLevelMapFromShow(
  thinking: unknown,
): ShowThinkingResult | undefined {
  if (
    typeof thinking !== "object" ||
    thinking === null ||
    Array.isArray(thinking) ||
    !Array.isArray((thinking as { values?: unknown }).values)
  ) {
    return undefined;
  }

  const rawValues = (thinking as { values: unknown[] }).values;
  const values = rawValues.filter(
    (value): value is boolean | string =>
      typeof value === "boolean" || typeof value === "string",
  );
  if (values.length === 0) return undefined;

  const hasFalse = values.includes(false);
  const hasTrue = values.includes(true);
  const strings = values.filter((value): value is string => typeof value === "string");
  const hasOff = hasFalse || strings.includes("none");
  const presentLevels = strings.filter(isNamedLevel);

  if (presentLevels.length > 0) {
    const map = emptyLevelMap();
    map.off = hasOff ? "none" : null;
    for (const level of presentLevels) {
      map[level] = level;
    }
    return { supportsThinking: true, map };
  }

  if (hasTrue) {
    const map = emptyLevelMap();
    map.off = hasOff ? "none" : null;
    map.high = "high";
    return { supportsThinking: true, map };
  }

  if (values.every((value) => value === false || value === "none")) {
    return { supportsThinking: false };
  }

  return undefined;
}

/**
 * DEFAULT map for models not in models.dev or with no reasoning_options.
 * Exposes off, high, max — the most commonly supported levels.
 */
export const DEFAULT_MAP: ThinkingLevelMap = {
  off: "none",
  minimal: null,
  low: null,
  medium: null,
  high: "high",
  xhigh: null,
  max: "max",
};

/**
 * Build a thinkingLevelMap from models.dev reasoning_options.
 *
 * Mapping rules:
 * - Toggle present or effort value "none" → off: "none"
 * - Otherwise off: null (hide off)
 * - Exact lowercase effort levels map to the identical Pi level
 * - Missing levels among off through high are explicitly null
 * - xhigh and max map only when listed
 * - Toggle-only or empty effort options expose off + high
 * - Non-level-only effort values do not invent high
 *
 * Returns undefined if the model is not a thinking model (no reasoning_options).
 * Returns DEFAULT_MAP if reasoning_options is empty or missing.
 */
export function buildThinkingLevelMap(
  reasoning_options?: ReasoningOption[],
): ThinkingLevelMap | undefined {
  if (!reasoning_options || reasoning_options.length === 0) {
    return DEFAULT_MAP;
  }

  const hasToggle = reasoning_options.some((opt) => opt.type === "toggle");
  const effortValues = reasoning_options
    .filter((opt) => opt.type === "effort")
    .flatMap((opt) => (Array.isArray(opt.values) ? opt.values : []));
  const hasOff = hasToggle || effortValues.includes("none");
  const presentLevels = effortValues.filter(
    (value): value is NamedLevel => typeof value === "string" && isNamedLevel(value),
  );

  if (presentLevels.length > 0) {
    const map = emptyLevelMap();
    map.off = hasOff ? "none" : null;
    for (const level of presentLevels) {
      map[level] = level;
    }
    return map;
  }

  if (hasToggle || effortValues.length === 0) {
    const map = emptyLevelMap();
    map.off = hasOff ? "none" : null;
    map.high = "high";
    return map;
  }

  const map = emptyLevelMap();
  map.off = hasOff ? "none" : null;
  return map;
}
