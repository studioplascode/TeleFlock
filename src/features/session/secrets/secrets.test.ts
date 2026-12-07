import { describe, expect, test } from "bun:test";
import { formatBytes, hostKeepsSecrets, replacedName, SECRET_NAME_MAX, SECRET_VALUE_MAX, secretNameError, secretValueError } from "./secrets";

describe("secret names and values", () => {
  test("names follow tf-proto's rule", () => {
    for (const ok of ["A", "DB_PASSWORD", "key.pem", "9-lives", "x".repeat(SECRET_NAME_MAX)]) expect(secretNameError(ok)).toBeNull();
    expect(secretNameError("")).toBe("Give it a name");
    expect(secretNameError("x".repeat(SECRET_NAME_MAX + 1))).toContain("At most");
    for (const bad of [".env", "_x", "-x", "a b", "a/b", "é"]) expect(secretNameError(bad)).toContain("Letters");
  });

  test("a name in another case replaces the stored one", () => {
    expect(replacedName("token", ["API", "TOKEN"])).toBe("TOKEN");
    expect(replacedName("other", ["API"])).toBeUndefined();
  });

  test("values: not empty, at most 64 KiB of UTF-8, spaces and newlines kept as they are", () => {
    expect(secretValueError("")).toBe("Enter the value");
    expect(secretValueError(" ")).toBeNull();
    expect(secretValueError("é".repeat(SECRET_VALUE_MAX / 2))).toBeNull();
    expect(secretValueError("é".repeat(SECRET_VALUE_MAX / 2 + 1))).toBe("At most 64 KiB");
  });

  test("an older host announces no count", () => {
    expect(hostKeepsSecrets(undefined)).toBe(false);
    expect(hostKeepsSecrets({})).toBe(false);
    expect(hostKeepsSecrets({ secrets: 0 })).toBe(true);
    expect([formatBytes(12), formatBytes(1500), formatBytes(20_480)]).toEqual(["12 B", "1.5 KB", "20 KB"]);
  });
});
