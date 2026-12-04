/**
 * Pure storage snapshot and leak-restore helpers shared by the browser isolation
 * setup (`browser-isolation-setup.ts`) and keyless unit tests (#5169).
 */

export function snapshotStorage(storage: Storage): Map<string, string> {
  const entries = new Map<string, string>();
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== null) {
      const value = storage.getItem(key);
      if (value !== null) entries.set(key, value);
    }
  }
  return entries;
}

/**
 * Diff `storage` against `baseline`, restore any added/modified/removed keys so
 * subsequent tests in the same worker see a clean origin, and return the sorted
 * list of leaked key descriptions for fail-loud reporting.
 */
export function diffAndRestoreStorage(storage: Storage, baseline: Map<string, string>): string[] {
  const leaks: string[] = [];
  const currentKeys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key !== null) currentKeys.push(key);
  }
  for (const key of currentKeys) {
    if (!baseline.has(key)) {
      leaks.push(key);
      storage.removeItem(key);
    } else if (storage.getItem(key) !== baseline.get(key)) {
      leaks.push(`${key} (modified)`);
      storage.setItem(key, baseline.get(key)!);
    }
  }
  for (const [key, value] of baseline) {
    if (storage.getItem(key) === null) {
      leaks.push(`${key} (removed)`);
      storage.setItem(key, value);
    }
  }
  return leaks.sort();
}
