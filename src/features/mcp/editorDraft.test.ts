import { beforeEach, describe, expect, test } from "bun:test";
import { drafts, formChanges, useDrafts } from "@/core";
import type { McpServerDraft } from "@/core/gen";
import { editorDrafts, fromDisk, type Kept, type Typed } from "./editorDraft";
import { applyFill, emptyForm, formFromDraft, initialValues, type McpForm, SECRET_MASK } from "./model";
import { MCP_TEMPLATES, type McpTemplate } from "./templates";

const KEY = "mcp.editor\u0000forge\u0000\u0000new";
/** What reaches the disk for `typed`, as text. */
function written(typed: Partial<Typed> & { form: McpForm }, listed: McpForm = emptyForm("user")): string {
  editorDrafts.set(KEY, { inputs: {}, generated: "", ...typed }, listed);
  return drafts.get(KEY);
}
const row = (key: string, value: string) => ({ id: 1, key, value, secret: false, stored: false });
/** The template with `values` typed into its inputs. */
function filled(t: McpTemplate, values: Record<string, string>): Typed {
  const inputs = { ...initialValues(t), ...values };
  const form = applyFill(formFromDraft(t.server, t.name, "user"), t, inputs, "/home/you");
  return { template: t, form, inputs, generated: form.argsText };
}

beforeEach(() => {
  editorDrafts.clear(KEY);
  useDrafts.setState({ drafts: {} });
});

describe("a server's draft on disk", () => {
  test("holds no env or header value, whatever the key is called, and no client secret", () => {
    const base = emptyForm("user");
    const text = written({
      form: { ...base, name: "billing", env: [row("DATABASE", "postgres-pass-1"), row("GITHUB_TOKEN", "ghp_x")], headers: [row("X-Team", "header-value")], oauth: { ...base.oauth, clientId: "app-1", clientSecret: "client-hush" } },
    });
    for (const secret of ["postgres-pass-1", "ghp_x", "header-value", "client-hush"]) expect(text).not.toContain(secret);
    for (const kept of ["billing", "DATABASE", "GITHUB_TOKEN", "X-Team", "app-1"]) expect(text).toContain(kept);
  });

  test("leaves out arguments and URLs that may hold a secret, and keeps the others", () => {
    const base = emptyForm("user");
    const kept = (form: Partial<McpForm>) => written({ form: { ...base, ...form } });
    expect(kept({ argsText: "-y my-mcp --api-key abc" })).not.toContain("abc");
    expect(kept({ argsText: "-y my-mcp sk1a2b3c4d5e6f7g8h9i0j" })).not.toContain("sk1a2b3c");
    expect(kept({ url: "https://mcp.example.com/api/mcp/s/NzM4OTk5MjEtYmFzZTY0/mcp" })).not.toContain("NzM4OTk5");
    expect(kept({ url: "https://me:hush@mcp.example.com/" })).not.toContain("hush");
    expect(kept({ url: "https://mcp.example.com/sse?id=42" })).not.toContain("id=42");
    // The same value typed as a secret elsewhere
    expect(kept({ argsText: "connect plainword", env: [row("PASS", "plainword")] })).not.toContain("plainword");
    expect(kept({ command: "npx", argsText: "-y @modelcontextprotocol/server-memory", url: "https://mcp.linear.app/sse" })).toContain("server-memory");
    expect(drafts.get(KEY)).toContain("https://mcp.linear.app/sse");
  });

  test("leaves out a template's secret input wherever it was written", () => {
    const t: McpTemplate = {
      ...(MCP_TEMPLATES[0] as McpTemplate),
      inputs: [
        { id: "org", label: "Organisation" },
        { id: "pat", label: "Access", secret: true },
      ],
      fill: { args: [{ words: ["--org", "{org}"] }, { words: ["--with", "{pat}"] }] },
    };
    const text = written(filled(t, { org: "flock", pat: "plainsecret" }));
    expect(text).not.toContain("plainsecret");
    expect(text).toContain("flock");
  });
});

describe("after a restart", () => {
  const stored = () => JSON.parse(drafts.get(KEY)) as Kept;

  test("a template's form comes back filled from the inputs that were kept", () => {
    const t: McpTemplate = {
      ...(MCP_TEMPLATES[0] as McpTemplate),
      server: { transport: "stdio", command: "npx", args: [], env: [], headers: [] },
      inputs: [
        { id: "org", label: "Organisation" },
        { id: "pat", label: "Access", secret: true, required: true },
      ],
      fill: { args: [{ words: ["-y", "flock-mcp"] }, { words: ["--org", "{org}"] }, { words: ["--with", "{pat}"] }], env: [{ key: "FLOCK_PAT", value: "{pat}", secret: true }] },
    };
    written(filled(t, { org: "flock", pat: "plainsecret" }));
    const back = fromDisk(stored(), emptyForm("user"));
    expect(back.form.command).toBe("npx");
    expect(back.form.argsText).toBe("-y flock-mcp --org flock");
    expect(back.generated).toBe(back.form.argsText);
    expect(back.form.env.map((r) => [r.key, r.value])).toEqual([["FLOCK_PAT", ""]]);
    expect(back.restarted).toBe(true);
  });

  test("an edited server takes the listed values for what was left out, and keeps the rest of the edit", () => {
    const def: McpServerDraft = { transport: "stdio", command: "npx", args: ["-y", "a"], env: [{ key: "LEVEL", value: "info", secret: false }, { key: "TOKEN", value: SECRET_MASK, secret: true }], headers: [] };
    const listed = formFromDraft(def, "a", "user");
    written({ form: { ...listed, timeoutMs: "5000", env: listed.env.map((r) => (r.key === "TOKEN" ? { ...r, value: "typed-over" } : r)) }, generated: listed.argsText }, listed);
    const back = fromDisk(stored(), formFromDraft({ ...def, args: ["-y", "b"] }, "a", "user"));
    expect(back.form.timeoutMs).toBe("5000");
    expect(back.form.argsText).toBe("-y b");
    expect(back.form.env.map((r) => [r.key, r.value, r.stored])).toEqual([["LEVEL", "info", false], ["TOKEN", "", true]]);
  });
});

test("while the app runs, reopening the editor brings the secrets back too", () => {
  const listed = emptyForm("user");
  const form = { ...listed, name: "gh", headers: [row("Authorization", "ghp_x")] };
  editorDrafts.set(KEY, { form, inputs: {}, generated: "" }, listed);
  const back = editorDrafts.get(KEY, emptyForm("user"));
  expect(back?.restarted).toBeFalsy();
  expect(formChanges(form, back?.form ?? listed)).toEqual([]);
  editorDrafts.clear(KEY);
  expect(editorDrafts.get(KEY, listed)).toBeUndefined();
});
