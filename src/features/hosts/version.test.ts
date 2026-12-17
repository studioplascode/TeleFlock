import { describe, expect, test } from "bun:test";
import { versionBelow } from "./version";

describe("versionBelow", () => {
  test("compares the first version in the text", () => {
    expect(versionBelow("omp 18.11.9", "18.12")).toBe(true);
    expect(versionBelow("18.12.0", "18.12")).toBe(false);
    expect(versionBelow("omp/18.12.3 linux-x64", "18.12")).toBe(false);
    expect(versionBelow("19.0", "18.12")).toBe(false);
    expect(versionBelow("17.40.1", "18.12")).toBe(true);
  });

  test("no version found is not 'below'", () => {
    expect(versionBelow("not found", "18.12")).toBe(false);
    expect(versionBelow(undefined, "18.12")).toBe(false);
  });
});
