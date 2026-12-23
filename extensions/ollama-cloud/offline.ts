/**
 * Shared offline-mode check for the extension.
 *
 * Matches pi's isTruthyEnvFlag semantics for PI_OFFLINE:
 * true only for "1", or case-insensitive "true" or "yes".
 */
export function isOffline(): boolean {
  const value = process.env.PI_OFFLINE;
  if (!value) return false;
  return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}
