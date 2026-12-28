/**
 * Synthetic http-adapters fixture for isolated tests.
 * Echoes siyuan configuration and preserves synthetic failure switches.
 */
export function buildConfig(input) {
  const siyuan = input && typeof input.siyuan === 'object' && input.siyuan ? input.siyuan : {};
  const built = { ...siyuan, enabled: siyuan.enabled !== false };
  if (siyuan.fail === true) {
    built.adapter = { fail: true };
  }
  return { siyuan: built };
}
