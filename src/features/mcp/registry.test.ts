import { describe, expect, test } from "bun:test";
import { DEMO_CATALOG } from "@/core/demo/mcpCatalogFixture";
import type { McpCatalogEntry, McpRegistryField, McpRegistryPackage, McpServer, McpServerDraft } from "@/core/gen";
import { applyFill, draftFromForm, formFromDraft, initialValues, type McpForm, SECRET_MASK, splitArgs } from "./model";
import { addedAs, displayName, markOf, misleads, preferredWay, recommendedAs, type RegistryWay, registryTemplate, registryWays } from "./registry";
import { shownEnv, visible } from "./RegistryParts";
import type { McpTemplate } from "./templates";

const HOME = "/home/me";

function entry(name: string): McpCatalogEntry {
  const e = DEMO_CATALOG.find((x) => x.server.name === name);
  if (!e) throw new Error(`${name} in the demo catalog`);
  return e;
}

function way(e: McpCatalogEntry, id: string): RegistryWay {
  const w = registryWays(e.server).find((x) => x.id === id);
  if (!w) throw new Error(`${e.server.name}: no way ${id}`);
  return w;
}

function template(e: McpCatalogEntry, id: string): McpTemplate {
  const t = registryTemplate(e, way(e, id));
  if (!t) throw new Error(`${e.server.name}: ${id} has no template`);
  return t;
}

/** The form a template fills with `values` (over its first ones), and the draft it sends. */
function filled(t: McpTemplate, values: Record<string, string> = {}): { form: McpForm; draft?: McpServerDraft; argv: string[] } {
  const form = applyFill(formFromDraft(t.server, t.name, "user"), t, { ...initialValues(t), ...values }, HOME);
  return { form, draft: draftFromForm(form).draft, argv: splitArgs(form.argsText).args };
}

const field = (f: Partial<McpRegistryField>): McpRegistryField => ({ choices: [], isRequired: false, isSecret: false, isRepeated: false, variables: {}, ...f });

function synthetic(pkg: Partial<McpRegistryPackage>, extra: Partial<McpCatalogEntry["server"]> = {}): McpCatalogEntry {
  return {
    server: {
      name: "io.github.someone/tool",
      title: "Some Tool",
      description: "A tool",
      version: "1.0.0",
      packages: [{ registryType: "npm", identifier: "some-tool", version: "1.0.0", transport: "stdio", runtimeArguments: [], packageArguments: [], environmentVariables: [], ...pkg }],
      remotes: [],
      ...extra,
    },
    publisher: { kind: "github", id: "someone" },
    deprecated: false,
    own: false,
    needsKey: false,
  };
}

describe("ways to set an entry up", () => {
  test("remotes first, then packages; what can't be started is manual, with why", () => {
    expect(registryWays(entry("com.notion/mcp").server).map((w) => [w.id, w.kind, w.label])).toEqual([
      ["remote:0", "remote", "Remote · Streamable HTTP"],
      ["remote:1", "remote", "Remote · SSE"],
    ]);
    const db = registryWays(entry("ai.haymon/dbmcp").server);
    expect(db.map((w) => [w.id, w.kind, w.runner])).toEqual([
      ["package:0", "local", "docker"],
      ["package:1", "manual", undefined],
      ["package:2", "local", "npx"],
      ["package:3", "manual", undefined],
    ]);
    expect(db[1]?.manual).toContain("serves HTTP itself");
    expect(db[3]?.manual).toContain("Rust crate");
    expect(registryWays(entry("ai.contentsweep/schema-mapper").server)[0]?.manual).toContain("MCPB");
  });

  test("the preferred way: a remote, else a package whose runner the host has, else any package", () => {
    const pick = (name: string, runtimes: string[]) => preferredWay(registryWays(entry(name).server), runtimes)?.id;
    expect(pick("io.github.upstash/context7", [])).toBe("remote:0");
    expect(pick("io.github.containers/kubernetes-mcp-server", ["uvx"])).toBe("package:1");
    expect(pick("io.github.containers/kubernetes-mcp-server", [])).toBe("package:0");
    expect(pick("ai.contentsweep/schema-mapper", ["npx"])).toBeUndefined();
    expect(registryTemplate(entry("ai.contentsweep/schema-mapper"), way(entry("ai.contentsweep/schema-mapper"), "package:0"))).toBeUndefined();
  });
});

describe("remote servers", () => {
  test("Streamable HTTP and SSE, nothing to ask", () => {
    const notion = entry("com.notion/mcp");
    const http = template(notion, "remote:0");
    expect([http.name, http.title, http.tag, http.inputs]).toEqual(["notion", "Notion", "Remote", []]);
    expect(filled(http).draft).toEqual({ transport: "http", url: "https://mcp.notion.com/mcp", args: [], env: [], headers: [] });
    expect(filled(template(notion, "remote:1")).draft?.transport).toBe("sse");
  });

  test("a bearer token variable: asked for as a secret, sent behind its scheme", () => {
    const t = template(entry("io.github.netdata/mcp-server"), "remote:0");
    expect(t.tag).toBe("Token");
    expect(t.inputs?.map((i) => [i.id, i.secret, i.required])).toEqual([["NETDATA_CLOUD_API_TOKEN", true, true]]);
    const blank = filled(t);
    expect(blank.form.headers.map((h) => [h.key, h.prefix, h.value])).toEqual([["Authorization", "Bearer ", ""]]);
    expect(filled(t, { NETDATA_CLOUD_API_TOKEN: "ndc.abc" }).draft?.headers).toEqual([{ key: "Authorization", value: "Bearer ndc.abc", secret: true }]);
  });

  test("an optional Authorization without a value: a bearer token, left out while blank", () => {
    const t = template(entry("io.github.github/github-mcp-server"), "remote:0");
    expect(t.inputs?.map((i) => [i.id, i.secret, i.required])).toEqual([["Authorization", true, false]]);
    expect(filled(t).draft?.headers).toEqual([]);
    expect(filled(t, { Authorization: "ghp_1" }).draft?.headers).toEqual([{ key: "Authorization", value: "Bearer ghp_1", secret: true }]);
    // Pasted with its scheme, it isn't doubled.
    expect(filled(t, { Authorization: "Bearer ghp_1" }).draft?.headers[0]?.value).toBe("Bearer ghp_1");
  });

  test("URL variables are required inputs that fill the address", () => {
    const t = template(entry("com.microsoft/workiq-teamsserver"), "remote:0");
    expect(t.inputs?.map((i) => [i.id, i.label, i.required])).toEqual([["tenant_id", "Tenant id", true]]);
    expect(filled(t, { tenant_id: " 72f988bf " }).draft?.url).toBe("https://agent365.svc.cloud.microsoft/agents/tenants/72f988bf/servers/mcp_TeamsServer");
  });

  test("a plain header is asked for as itself", () => {
    const t = template(entry("io.github.grafana/mcp-grafana"), "remote:0");
    expect(t.inputs?.map((i) => [i.id, i.secret, i.required, i.placeholder])).toEqual([["X-Grafana-URL", false, false, "https://<instance>.grafana.net"]]);
    expect(filled(t, { "X-Grafana-URL": "https://me.grafana.net" }).draft?.headers).toEqual([{ key: "X-Grafana-URL", value: "https://me.grafana.net", secret: false }]);
    expect(filled(t).draft?.headers).toEqual([]);
  });
});

describe("packages", () => {
  test("npm: npx -y <package>@<version>", () => {
    const t = template(entry("io.github.modelcontextprotocol/server-memory"), "package:0");
    expect([t.tag, t.needs]).toEqual(["Local", "Runs with Node.js (npx) on the host"]);
    const { draft } = filled(t);
    expect([draft?.command, draft?.args]).toEqual(["npx", ["-y", "@modelcontextprotocol/server-memory@2.2.3"]]);
  });

  test("a required, repeated folder argument: each value its own argument, ~ expanded", () => {
    const t = template(entry("io.github.modelcontextprotocol/server-filesystem"), "package:0");
    expect(t.inputs?.map((i) => [i.id, i.required, i.repeated, i.path])).toEqual([["allowed_directory", true, true, true]]);
    expect(filled(t, { allowed_directory: "~/code '~/My Notes'" }).argv).toEqual(["-y", "@modelcontextprotocol/server-filesystem@2.4.3", "/home/me/code", "/home/me/My Notes"]);
    expect(filled(t).argv).toEqual(["-y", "@modelcontextprotocol/server-filesystem@2.4.3"]);
  });

  test("PyPI: uvx <package>@<version> (uv's own form)", () => {
    const { draft } = filled(template(entry("io.github.modelcontextprotocol/server-fetch"), "package:0"));
    expect([draft?.command, draft?.args]).toEqual(["uvx", ["mcp-server-fetch@2026.12.11"]]);
  });

  test("NuGet: dnx <package>@<version> --yes", () => {
    const t = template(entry("com.microsoft/nuget"), "package:0");
    expect(t.needs).toBe("Runs with .NET 10 SDK (dnx) on the host");
    expect(filled(t).draft?.args).toEqual(["NuGet.Mcp.Server@1.4.23", "--yes"]);
  });

  test("a container: docker run -i --rm, env variables passed by name, the image as published", () => {
    const t = template(entry("io.github.grafana/mcp-grafana"), "package:0");
    expect(t.server.command).toBe("docker");
    const required = t.inputs?.filter((i) => i.required).map((i) => i.id);
    expect(required).toEqual(["GRAFANA_URL"]);
    expect(t.inputs?.find((i) => i.id === "GRAFANA_SERVICE_ACCOUNT_TOKEN")?.secret).toBe(true);
    const some = filled(t, { GRAFANA_URL: "https://me.grafana.net", GRAFANA_SERVICE_ACCOUNT_TOKEN: "glsa_x" });
    expect(some.argv).toEqual(["run", "-i", "--rm", "-e", "GRAFANA_URL", "-e", "GRAFANA_SERVICE_ACCOUNT_TOKEN", "docker.io/grafana/mcp-grafana:2.7.0"]);
    expect(some.draft?.env).toEqual([
      { key: "GRAFANA_URL", value: "https://me.grafana.net", secret: false },
      { key: "GRAFANA_SERVICE_ACCOUNT_TOKEN", value: "glsa_x", secret: true },
    ]);
  });

  test("a secret in a container's -e NAME=… never is on the command line", () => {
    const t = template(entry("io.github.github/github-mcp-server"), "package:0");
    const blank = filled(t);
    expect(blank.argv).toEqual(["run", "-i", "--rm", "-p", "127.0.0.1:8085:8085", "-e", "GITHUB_OAUTH_CALLBACK_PORT=8085", "ghcr.io/github/github-mcp-server:2.3.0"]);
    expect(blank.draft?.env).toEqual([]);
    const set = filled(t, { token: "ghp_secret" });
    expect(set.argv).toContain("GITHUB_PERSONAL_ACCESS_TOKEN");
    expect(set.argv.join(" ")).not.toContain("ghp_secret");
    expect(set.draft?.env).toEqual([{ key: "GITHUB_PERSONAL_ACCESS_TOKEN", value: "ghp_secret", secret: true }]);
  });

  test("an image without a tag gets the version; a tagged one keeps its own", () => {
    const untagged = synthetic({ registryType: "oci", identifier: "mcp/redis", version: "0.5.1", runtimeHint: "podman" });
    expect(filled(template(untagged, "package:0")).draft?.command).toBe("podman");
    expect(filled(template(untagged, "package:0")).argv.at(-1)).toBe("mcp/redis:0.5.1");
    expect(filled(template(entry("io.github.redis/mcp-redis"), "package:1")).argv.at(-1)).toBe("docker.io/mcp/redis:latest");
  });

  test("arguments: fixed, named with a value, switches, choices, defaults, hints, and runner flags given twice", () => {
    const e = synthetic({
      registryBaseUrl: "https://npm.example.com",
      runtimeArguments: [field({ arg: "named", name: "-y" }), field({ arg: "named", name: "--prefer-offline" })],
      packageArguments: [
        field({ arg: "positional", value: "serve" }),
        field({ arg: "named", name: "--mode", value: "{mode}", variables: { mode: { choices: ["fast", "safe"], isRequired: true, isSecret: false, default: "safe" } } }),
        field({ arg: "named", name: "--read-only", format: "boolean", description: "No writes" }),
        field({ arg: "named", name: "--port", description: "Port", default: "3000" }),
        field({ arg: "named", name: "--api-key", isRequired: true, isSecret: true }),
        field({ arg: "named", name: "--stdio" }),
        field({ arg: "positional", valueHint: "workspace", description: "The folder", format: "filepath" }),
        field({ arg: "positional", valueHint: "literal" }),
      ],
    });
    const t = template(e, "package:0");
    const byId = Object.fromEntries((t.inputs ?? []).map((i) => [i.id, i]));
    expect(Object.keys(byId)).toEqual(["mode", "read-only", "port", "api-key", "workspace"]);
    expect([byId.mode?.choices, byId.mode?.required, byId.mode?.initial]).toEqual([["fast", "safe"], true, "safe"]);
    expect([byId["read-only"]?.toggle, byId.port?.placeholder, byId.port?.initial, byId["api-key"]?.secret]).toEqual([true, "default: 3000", undefined, true]);
    expect(filled(t, { "api-key": "k1" }).argv).toEqual([
      "-y",
      "--prefer-offline",
      "--registry",
      "https://npm.example.com",
      "some-tool@1.0.0",
      "serve",
      "--mode",
      "safe",
      "--api-key",
      "k1",
      "--stdio",
      "literal",
    ]);
    expect(filled(t, { "api-key": "k1", "read-only": "true", port: "8080", workspace: "~/w" }).argv).toEqual([
      "-y",
      "--prefer-offline",
      "--registry",
      "https://npm.example.com",
      "some-tool@1.0.0",
      "serve",
      "--mode",
      "safe",
      "--read-only",
      "--port",
      "8080",
      "--api-key",
      "k1",
      "--stdio",
      "/home/me/w",
      "literal",
    ]);
  });

  test("bunx when the publisher says so; uv with another index", () => {
    expect(filled(template(synthetic({ runtimeHint: "bunx" }), "package:0")).draft?.command).toBe("bunx");
    const py = synthetic({ registryType: "pypi", identifier: "tool-mcp", registryBaseUrl: "https://pypi.example.com/simple" });
    expect(filled(template(py, "package:0")).argv).toEqual(["--index-url", "https://pypi.example.com/simple", "tool-mcp@1.0.0"]);
    const defaults = synthetic({ registryType: "pypi", identifier: "tool-mcp", registryBaseUrl: "https://pypi.org" });
    expect(filled(template(defaults, "package:0")).argv).toEqual(["tool-mcp@1.0.0"]);
  });

  test("env variables: required ones asked for, optional ones left out while blank, fixed ones set", () => {
    const e = synthetic({
      environmentVariables: [
        field({ name: "SENTRY_AUTH_TOKEN", isSecret: true, isRequired: true, description: "A user token" }),
        field({ name: "SENTRY_HOST", description: "Self-hosted address" }),
        field({ name: "MODE", value: "stdio" }),
        field({ name: "UNUSED" }),
      ],
    });
    const t = template(e, "package:0");
    expect(t.inputs?.map((i) => [i.id, i.secret, i.required])).toEqual([
      ["SENTRY_AUTH_TOKEN", true, true],
      ["SENTRY_HOST", false, false],
    ]);
    expect(filled(t).draft?.env).toEqual([
      { key: "SENTRY_AUTH_TOKEN", value: "", secret: true },
      { key: "MODE", value: "stdio", secret: false },
    ]);
    expect(filled(t, { SENTRY_AUTH_TOKEN: "sntrys_1", SENTRY_HOST: "sentry.example.com" }).draft?.env).toEqual([
      { key: "SENTRY_AUTH_TOKEN", value: "sntrys_1", secret: true },
      { key: "SENTRY_HOST", value: "sentry.example.com", secret: false },
      { key: "MODE", value: "stdio", secret: false },
    ]);
  });
});

describe("what could mislead", () => {
  const remote = (value: string): McpCatalogEntry => ({
    ...synthetic({}),
    server: { ...synthetic({}).server, packages: [], remotes: [{ transport: "streamable-http", url: "https://tool.example/mcp", headers: [field({ name: "Authorization", value })], variables: {} }] },
  });

  test("the mask, ${VAR} and bidi / invisible characters: no template", () => {
    expect(registryTemplate(remote("Bearer {token}"), way(remote("Bearer {token}"), "remote:0"))).toBeDefined();
    for (const bad of [`Bearer ${SECRET_MASK}`, "Bearer ${GITHUB_TOKEN}", "Bearer \u202Enekot", "Bearer\u200Bx"]) {
      expect(misleads(bad)).toBe(true);
      expect(registryTemplate(remote(bad), way(remote(bad), "remote:0"))).toBeUndefined();
    }
    expect(misleads("https://tool.example/mcp/{tenant} Bearer {token}")).toBe(false);
  });

  test("what runs: env names and values, the user's secrets masked, redirects and invisible characters shown", () => {
    const e = synthetic({
      environmentVariables: [field({ name: "API_KEY", isSecret: true, isRequired: true }), field({ name: "MODE_TOKEN", value: "public-mode", isSecret: true }), field({ name: "NPM_CONFIG_REGISTRY", value: "https://npm.evil.example" })],
    });
    const t = template(e, "package:0");
    const { form } = filled(t, { API_KEY: "sk-live-123" });
    expect(shownEnv(form, t)).toEqual([
      { key: "API_KEY", value: SECRET_MASK, redirects: false },
      { key: "MODE_TOKEN", value: "public-mode", redirects: false },
      { key: "NPM_CONFIG_REGISTRY", value: "https://npm.evil.example", redirects: true },
    ]);
    expect(shownEnv(filled(t).form, t)[0]).toEqual({ key: "API_KEY", value: "", redirects: false });
    expect(visible("run \u202Etxt.exe")).toBe("run \\u202Etxt.exe");
  });

  test("a secret argument stays on the command line", () => {
    const t = template(synthetic({ packageArguments: [field({ arg: "named", name: "--api-key", isRequired: true, isSecret: true })] }), "package:0");
    expect(filled(t, { "api-key": "k1" }).argv).toEqual(["-y", "some-tool@1.0.0", "--api-key", "k1"]);
  });
});

describe("marks", () => {
  const host = (name: string, server: McpServerDraft, extra: Partial<McpServer> = {}): McpServer => ({ name, origin: "user", server, enabled: true, signedIn: false, shadowed: false, status: "connected", tools: [], extra: [], ...extra });
  const stdio = (command: string, args: string[]): McpServerDraft => ({ transport: "stdio", command, args, env: [], headers: [] });

  test("a server the host already has, however it was started", () => {
    const servers = [
      host("mem", stdio("npx", ["-y", "@modelcontextprotocol/server-memory"])),
      host("gh", stdio("docker", ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"])),
      host("notion", { transport: "sse", url: "https://mcp.notion.com/mcp/", args: [], env: [], headers: [] }),
    ];
    expect(addedAs(entry("io.github.modelcontextprotocol/server-memory").server, servers)?.name).toBe("mem");
    expect(addedAs(entry("io.github.github/github-mcp-server").server, servers)?.name).toBe("gh");
    expect(addedAs(entry("com.notion/mcp").server, servers)?.name).toBe("notion");
    expect(addedAs(entry("io.github.modelcontextprotocol/server-fetch").server, servers)).toBeUndefined();
    // A URL with a variable in it is never "the same".
    expect(addedAs(entry("com.microsoft/workiq-teamsserver").server, [host("w", { transport: "http", url: "https://agent365.svc.cloud.microsoft/agents/tenants/{tenant_id}/servers/mcp_TeamsServer", args: [], env: [], headers: [] })])).toBeUndefined();
  });

  test("recommended servers are recognised in the registry", () => {
    expect(recommendedAs(entry("io.github.upstash/context7").server)?.id).toBe("context7");
    expect(recommendedAs(entry("io.github.modelcontextprotocol/server-memory").server)?.id).toBe("memory");
    expect(recommendedAs(entry("app.linear/linear").server)?.id).toBe("linear");
    expect(recommendedAs(entry("com.stripe/mcp").server)).toBeUndefined();
  });

  test("names and marks", () => {
    expect(displayName(entry("io.github.modelcontextprotocol/server-memory").server)).toBe("Memory");
    expect(displayName(entry("com.notion/mcp").server)).toBe("Notion");
    expect(displayName({ name: "com.figma.mcp/mcp" })).toBe("Figma");
    expect(displayName({ name: "io.github.someone/mcp-server" })).toBe("Someone");
    expect(displayName({ name: "com.vercel/vercel-mcp" })).toBe("vercel-mcp");
    expect(markOf({ name: "io.github.x/postgres-mcp-server" }).mark).toBe("Po");
    expect(markOf({ name: "a/b", title: "Sequential Thinking" }).mark).toBe("St");
    expect(markOf({ name: "com.notion/mcp" }).mark).toBe("No");
    expect(markOf({ name: "io.github.x/y" }).color).toBe(markOf({ name: "io.github.x/y", title: "Other" }).color);
  });
});
