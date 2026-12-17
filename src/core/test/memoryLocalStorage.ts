import { afterAll } from "bun:test";

/**
 * An in-memory `localStorage` (bun has none) for the calling test file, kept in `mem`: installed now,
 * and what was there before is put back once the file's tests ran. bun runs every test file in one
 * process, so a stand-in left behind would serve the files after it. Call it at the file's top
 * level, before loading a module that reads the storage at load.
 */
export function memoryLocalStorage(mem: Record<string, string> = {}): Record<string, string> {
  const g = globalThis as { localStorage?: Storage };
  const before = g.localStorage;
  g.localStorage = {
    getItem: (k) => mem[k] ?? null,
    setItem: (k, v) => {
      mem[k] = v;
    },
    removeItem: (k) => {
      delete mem[k];
    },
    clear: () => {
      for (const k of Object.keys(mem)) delete mem[k];
    },
    key: (i) => Object.keys(mem)[i] ?? null,
    get length() {
      return Object.keys(mem).length;
    },
  };
  afterAll(() => {
    if (before === undefined) delete g.localStorage;
    else g.localStorage = before;
  });
  return mem;
}
