import { describe, expect, test } from "bun:test";
import { saveThroughPlugin } from "./download";

const MIB = 1 << 20;

/** The plugin's side: what each command got; `save_file` answers `saved`. */
function plugin(saved = true) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  const call = async <T,>(cmd: string, args: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    return (cmd.endsWith("|save_file") ? { saved } : { size: 0 }) as T;
  };
  const staged = () => calls.filter((c) => c.cmd.endsWith("|stage_file")).map((c) => c.args);
  return { calls, call, staged };
}

describe("saving in the Android app", () => {
  test("a file reaches the plugin a MiB at a time, whole and in order, the first piece starting it over; then the save dialog", async () => {
    const bytes = new Uint8Array(2 * MIB + 3).map((_, i) => i % 251);
    const p = plugin();
    expect(await saveThroughPlugin(new Blob([bytes], { type: "application/pdf" }), "q3-report.pdf", p.call)).toBe(true);
    const pieces = p.staged();
    expect(pieces.map((a) => [a.name, a.first])).toEqual([
      ["q3-report.pdf", true],
      ["q3-report.pdf", false],
      ["q3-report.pdf", false],
    ]);
    const joined = Uint8Array.from(pieces.flatMap((a) => Array.from(atob(a.data as string), (c) => c.charCodeAt(0))));
    expect(joined.length === bytes.length && joined.every((b, i) => b === bytes[i])).toBe(true);
    expect(p.calls.at(-1)).toEqual({ cmd: "plugin:teleflock-android|save_file", args: { name: "q3-report.pdf", mime: "application/pdf" } });
  });

  test("an empty file is one empty piece, whole pieces leave no empty one after them, and the type drops its parameters", async () => {
    const empty = plugin();
    await saveThroughPlugin(new Blob([]), "empty.txt", empty.call);
    expect(empty.staged()).toEqual([{ name: "empty.txt", data: "", first: true }]);
    expect(empty.calls.at(-1)?.args.mime).toBe("application/octet-stream");
    const whole = plugin();
    await saveThroughPlugin(new Blob([new Uint8Array(2 * MIB)], { type: "text/html;charset=utf-8" }), "page.html", whole.call);
    expect(whole.staged().map((a) => a.first)).toEqual([true, false]);
    expect(whole.calls.at(-1)?.args.mime).toBe("text/html");
  });

  test("backing out of the dialog saves nothing", async () => {
    expect(await saveThroughPlugin(new Blob(["a"]), "a.txt", plugin(false).call)).toBe(false);
  });
});
