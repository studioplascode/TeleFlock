import { describe, expect, test } from "bun:test";
import type { McpList, McpServer, McpServerDraft, McpTestResult, Workspace } from "@/core/gen";
import {
  applyFill,
  definedIn,
  draftFromForm,
  dropScheme,
  emptyForm,
  endpointKey,
  endpointKind,
  errorField,
  fieldMessage,
  findSame,
  formEndpoint,
  formFromDraft,
  headerRow,
  initialValues,
  joinArgs,
  kvRow,
  lastGoodCheck,
  looksSecret,
  nameError,
  projectFolders,
  reloadNote,
  type RowTest,
  rowState,
  SECRET_MASK,
  setArgAt,
  shadowedBy,
  shareList,
  splitArgs,
  splitCommandLine,
  startHint,
  typeValue,
  summarize,
  uniqueName,
} from "./model";
import { MCP_TEMPLATES } from "./templates";

const http = (url: string, extra: Partial<McpServerDraft> = {}): McpServerDraft => ({ transport: "http", url, args: [], env: [], headers: [], ...extra });

function server(name: string, extra: Partial<McpServer> = {}): McpServer {
  return { name, origin: "user", server: http(`https://${name}.dev/mcp`), enabled: true, signedIn: false, shadowed: false, status: "connected", tools: [], extra: [], ...extra };
}

describe("argument line", () => {
  test("round-trips any argument list (spaces, quotes, JSON, newlines, the mask, empty)", () => {
    const cases: string[][] = [
      ["-y", "@modelcontextprotocol/server-filesystem", "/home/me/My Folder", "/tmp"],
      ["--config", JSON.stringify({ apiKey: "a b", n: 1 }), "it's", 'say "hi"'],
      ["multi\nline", "tab\there", "back\\slash", "$HOME", ""],
      [`--token=${SECRET_MASK}`, SECRET_MASK, "C:\\Users\\me"],
    ];
    for (const args of cases) expect(splitArgs(joinArgs(args))).toEqual({ args });
  });

  test("reads what people type like a shell", () => {
    expect(splitArgs(`-y pkg "My Folder" 'a b' c\\ d`).args).toEqual(["-y", "pkg", "My Folder", "a b", "c d"]);
    expect(splitArgs(`--config '{"x":1}'`).args).toEqual(["--config", '{"x":1}']);
    // A Windows path survives: a backslash escapes only spaces, quotes, $ and itself.
    expect(splitArgs(String.raw`C:\Users\me`).args).toEqual([String.raw`C:\Users\me`]);
    expect(splitArgs(`"unclosed`).error).toContain('"');
    expect(splitArgs(`  `).args).toEqual([]);
  });

  test("an argument is set in place or appended", () => {
    expect(setArgAt("-y pkg", 2, "/home/me/x y")).toBe("-y pkg '/home/me/x y'");
    expect(setArgAt("-y pkg /old", 2, "/new")).toBe("-y pkg /new");
  });
});

describe("a command line in Command", () => {
  const form = (command: string, argsText = "") => ({ ...emptyForm("user"), name: "sentry", command, argsText });

  test("splits into the program and its arguments, also for what goes out to the host", () => {
    const f = splitCommandLine(form("npx @sentry/mcp-server@latest"));
    expect([f.command, f.argsText]).toEqual(["npx", "@sentry/mcp-server@latest"]);
    // Left unsplit in the field, the draft still starts npx, never a program named after the line.
    expect(draftFromForm(form("npx -y @sentry/mcp-server@latest")).draft).toMatchObject({ command: "npx", args: ["-y", "@sentry/mcp-server@latest"] });
  });

  test("its words go before the arguments there, or replace them when a paste replaced the field", () => {
    expect(splitCommandLine(form("npx -y", "pkg --verbose")).argsText).toBe("-y pkg --verbose");
    expect(splitCommandLine(form("npx -y pkg", "old-pkg"), true).argsText).toBe("-y pkg");
  });

  test("a path stays whole unless quoted; one word or an unclosed quote stays as it is", () => {
    for (const command of ["/opt/My Tools/server", String.raw`C:\Program Files\nodejs\npx.cmd`, "npx", `npx "unclosed`]) {
      expect(splitCommandLine(form(command, "a")).command).toBe(command);
    }
    const quoted = splitCommandLine(form(String.raw`"C:\Program Files\nodejs\npx.cmd" -y pkg`));
    expect([quoted.command, quoted.argsText]).toEqual([String.raw`C:\Program Files\nodejs\npx.cmd`, "-y pkg"]);
  });

  test("a start failure's hint names the program to fix", () => {
    expect(startHint(`Executable not found in $PATH: "npx"`)).toContain("“npx”");
    // A whole line in Command: the hint names its program, not the line.
    const line = startHint("ENOENT: no such file or directory, posix_spawn 'npx @sentry/mcp-server@latest'");
    expect(line).toContain("“npx”");
    expect(line).not.toContain("“npx @sentry");
    expect(startHint("ENOENT: no such file or directory, posix_spawn '/opt/tools/server'")).toContain("“/opt/tools/server”");
    expect(startHint("MCP error -32000: Connection closed")).toBeUndefined();
  });
});

describe("templates", () => {
  test("names are valid and unique; inputs point at real places", () => {
    const ids = new Set<string>();
    for (const t of MCP_TEMPLATES) {
      expect(nameError(t.name)).toBeNull();
      expect(ids.has(t.id)).toBe(false);
      ids.add(t.id);
      const draft = t.server;
      if (draft.transport === "stdio") expect(draft.command).toBeTruthy();
      else expect(draft.url?.startsWith("https://")).toBe(true);
    }
  });

  test("the folder input becomes an argument (with ~ expanded) and blank removes it", () => {
    const fs = MCP_TEMPLATES.find((t) => t.id === "filesystem");
    if (!fs) throw new Error("filesystem template");
    const form = formFromDraft(fs.server, fs.name, "user");
    const set = applyFill(form, fs, { folder: "~/My Code" }, "/home/me");
    expect(splitArgs(set.argsText).args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/home/me/My Code"]);
    expect(splitArgs(applyFill(set, fs, { folder: "" }, "/home/me").argsText).args).toHaveLength(2);
  });

  test("the GitHub token becomes a bearer header", () => {
    const gh = MCP_TEMPLATES.find((t) => t.id === "github");
    if (!gh) throw new Error("github template");
    const blank = applyFill(formFromDraft(gh.server, gh.name, "user"), gh, initialValues(gh));
    // Still to type: the row waits behind its scheme.
    expect(blank.headers.map((h) => [h.key, h.prefix, h.value])).toEqual([["Authorization", "Bearer ", ""]]);
    const form = applyFill(blank, gh, { token: "github_pat_123" });
    expect(form.headers).toHaveLength(1);
    expect(draftFromForm(form).draft?.headers).toEqual([{ key: "Authorization", value: "Bearer github_pat_123", secret: true }]);
  });

  test("inputs fill groups of arguments, env variables, headers and the URL", () => {
    const t = {
      inputs: [
        { id: "port", label: "--port" },
        { id: "dirs", label: "Dirs", repeated: true, path: true },
        { id: "ro", label: "--read-only", toggle: true },
        { id: "token", label: "TOKEN", secret: true },
        { id: "tenant", label: "Tenant", required: true },
      ],
      fill: {
        args: [{ words: ["-y"] }, { words: ["--port", "{port}"] }, { words: ["--dir", "{dirs}"] }, { words: ["--read-only"], uses: ["ro"] }, { words: ["{unknown}"] }],
        env: [{ key: "API_TOKEN", value: "{token}", secret: true, optional: true }],
        headers: [{ key: "Authorization", prefix: "Bearer ", value: "{token}", optional: true }],
        url: "https://{tenant}.example.com/mcp",
      },
    };
    const base = { ...emptyForm("user"), env: [kvRow({ key: "KEEP", value: "1" })] };
    const empty = applyFill(base, t, {}, "/h");
    // Blank optional inputs leave their arguments, variable and header out; `{unknown}` isn't an input.
    expect(splitArgs(empty.argsText).args).toEqual(["-y", "{unknown}"]);
    expect(empty.env.map((r) => r.key)).toEqual(["KEEP"]);
    expect(empty.headers).toEqual([]);
    expect(empty.url).toBe("https://.example.com/mcp");
    const full = applyFill(base, t, { port: " 8080 ", dirs: "~/a '~/b c'", ro: "true", token: "s3cret", tenant: "acme" }, "/h");
    expect(splitArgs(full.argsText).args).toEqual(["-y", "--port", "8080", "--dir", "/h/a", "--dir", "/h/b c", "--read-only", "{unknown}"]);
    expect(full.env.map((r) => [r.key, r.value, r.secret])).toEqual([
      ["KEEP", "1", false],
      ["API_TOKEN", "s3cret", true],
    ]);
    expect(draftFromForm({ ...full, name: "x", transport: "http" }).draft?.headers).toEqual([{ key: "Authorization", value: "Bearer s3cret", secret: true }]);
    expect(full.url).toBe("https://acme.example.com/mcp");
    // Arguments edited by hand are kept; the rest still follows the inputs.
    const edited = { ...full, argsText: "--my own" };
    const kept = applyFill(edited, t, { token: "other", tenant: "acme" }, "/h", true);
    expect(kept.argsText).toBe("--my own");
    expect(kept.env.find((r) => r.key === "API_TOKEN")?.value).toBe("other");
  });
});

describe("editor form ⇄ draft", () => {
  const stored: McpServerDraft = {
    transport: "http",
    url: `https://mcp.example.com/mcp?api_key=${SECRET_MASK}`,
    args: [],
    env: [],
    headers: [
      { key: "Authorization", value: SECRET_MASK, secret: true },
      { key: "X-Team", value: "core", secret: false },
    ],
    timeoutMs: 60_000,
    oauth: { clientId: "abc", clientSecret: SECRET_MASK, callbackPort: 4100 },
  };

  test("untouched stored secrets travel back as the mask; typed ones replace them", () => {
    const form = formFromDraft(stored, "docs", "user");
    expect(form.headers[0]).toMatchObject({ key: "Authorization", value: "", stored: true, secret: true });
    expect(form.oauth).toMatchObject({ clientSecret: "", clientSecretStored: true });
    expect(draftFromForm(form).draft).toEqual(stored);
    const typed = { ...form, headers: form.headers.map((h, i) => (i === 0 ? { ...h, value: "Bearer new" } : h)) };
    expect(draftFromForm(typed).draft?.headers[0]?.value).toBe("Bearer new");
  });

  describe("authorization headers, added or edited", () => {
    const listed = (value: string, extra: Partial<McpServerDraft> = {}): McpServerDraft => ({ transport: "http", url: "https://mcp.example.com/mcp", args: [], env: [], headers: [{ key: "Authorization", value, secret: true }], ...extra });
    const edit = (value: string, change: (r: ReturnType<typeof kvRow>) => Partial<ReturnType<typeof kvRow>>) => {
      const f = formFromDraft(listed(value), "docs", "user");
      return { ...f, headers: f.headers.map((h) => ({ ...h, ...change(h) })) };
    };
    const sent = (f: ReturnType<typeof formFromDraft>) => draftFromForm(f).draft?.headers[0]?.value;
    const added = () => {
      const f = { ...emptyForm("user"), name: "x", transport: "http" as const, url: "https://x.dev/mcp" };
      return { ...f, headers: [kvRow({ key: "Authorization", secret: true, prefix: "Bearer " })] };
    };
    const type = (f: ReturnType<typeof formFromDraft>, text: string) => ({ ...f, headers: f.headers.map((h) => ({ ...h, ...typeValue(h, text) })) });

    test("a listed scheme loads as the fixed start, as a new bearer token row has it", () => {
      expect(formFromDraft(listed(`Bearer ${SECRET_MASK}`), "x", "user").headers[0]).toMatchObject({ key: "Authorization", prefix: "Bearer ", value: "", stored: true });
      expect(formFromDraft(listed(`basic ${SECRET_MASK}`), "x", "user").headers[0]).toMatchObject({ prefix: "basic ", stored: true });
      expect(formFromDraft(listed("Token ${API_TOKEN}"), "x", "user").headers[0]).toMatchObject({ prefix: "Token ", value: "${API_TOKEN}", stored: false });
      expect(headerRow({ key: "proxy-authorization", value: `Bearer ${SECRET_MASK}`, secret: true })).toMatchObject({ prefix: "Bearer ", stored: true });
      // A raw credential, other headers and other words have no scheme to split.
      expect(formFromDraft(listed(SECRET_MASK), "x", "user").headers[0]).toMatchObject({ prefix: undefined, stored: true });
      expect(headerRow({ key: "X-Api-Key", value: `Bearer ${SECRET_MASK}`, secret: true })).toMatchObject({ prefix: undefined, value: `Bearer ${SECRET_MASK}` });
      expect(headerRow({ key: "Authorization", value: "Digest abc", secret: true })).toMatchObject({ prefix: undefined, value: "Digest abc" });
    });

    test("add and edit save the same: the scheme is kept in front of a typed token", () => {
      const fresh = type(added(), "sk-new");
      const edited = type(formFromDraft(listed(`Bearer ${SECRET_MASK}`), "docs", "user"), "sk-new");
      expect(sent(fresh)).toBe("Bearer sk-new");
      expect(sent(edited)).toBe("Bearer sk-new");
      expect(sent(type(formFromDraft(listed(`basic ${SECRET_MASK}`), "docs", "user"), "dXNlcjpwdw=="))).toBe("basic dXNlcjpwdw==");
    });

    test("a stored secret left untouched travels as its scheme and the mask", () => {
      const f = formFromDraft(listed(`Bearer ${SECRET_MASK}`), "docs", "user");
      expect(draftFromForm(f).draft).toEqual(listed(`Bearer ${SECRET_MASK}`));
      // Cleared again after typing: untouched.
      expect(sent(type(type(f, "abc"), ""))).toBe(`Bearer ${SECRET_MASK}`);
    });

    test("a pasted scheme is the scheme, not part of the token", () => {
      for (const f of [added(), formFromDraft(listed(`Bearer ${SECRET_MASK}`), "docs", "user")]) {
        expect(sent(type(f, "Bearer xyz"))).toBe("Bearer xyz");
        expect(sent(type(f, "bearer   xyz"))).toBe("bearer   xyz");
        expect(sent(type(f, "Basic xyz"))).toBe("Basic xyz");
        expect(sent(type(f, "Bearerxyz"))).toBe("Bearer Bearerxyz");
      }
      // Nothing is split where no scheme is fixed.
      expect(typeValue({}, "Bearer xyz")).toEqual({ value: "Bearer xyz" });
    });

    test("another scheme over a hidden credential asks for the credential again", () => {
      const f = formFromDraft(listed(`Bearer ${SECRET_MASK}`), "docs", "user");
      // Typed (or pasted) and cleared again: the field is empty, not "Unchanged", and no mask goes
      // out under a scheme the credential was not saved with (nor under other spacing, which hostd
      // could only store as text).
      for (const text of ["Basic x", "Token x", "Bearer  x", "Bearer\tx"]) {
        const cleared = type(type(f, text), "");
        expect(cleared.headers[0]).toMatchObject({ prefix: text.slice(0, -1), stored: false });
        expect(sent(cleared)).toBe("");
      }
      // Its own scheme keeps it, in any case (auth schemes are case-insensitive; so is hostd).
      expect(sent(type(type(f, "Bearer x"), ""))).toBe(`Bearer ${SECRET_MASK}`);
      expect(sent(type(type(f, "bearer x"), ""))).toBe(`bearer ${SECRET_MASK}`);
    });

    test("the scheme can be dropped: the value goes as typed, a hidden credential is typed again", () => {
      const stored = edit(`Bearer ${SECRET_MASK}`, (r) => dropScheme(r));
      expect(stored.headers[0]).toMatchObject({ prefix: undefined, value: "", stored: false });
      expect(sent(type(stored, "raw-token"))).toBe("raw-token");
      expect(sent(type(stored, "Bearer typed"))).toBe("Bearer typed");
      const typed = type(added(), "sk-1");
      expect(sent({ ...typed, headers: typed.headers.map((h) => ({ ...h, ...dropScheme(h) })) })).toBe("Bearer sk-1");
      expect(sent(edit("Token ${T}", (r) => dropScheme(r)))).toBe("Token ${T}");
    });

    test("a scheme with no credential is not sent alone", () => {
      expect(sent(added())).toBe("");
    });

    test("a template's token pasted with its scheme is not doubled", () => {
      const gh = MCP_TEMPLATES.find((t) => t.id === "github");
      if (!gh) throw new Error("github template");
      const form = formFromDraft(gh.server, gh.name, "user");
      expect(draftFromForm(applyFill(form, gh, { token: "Bearer github_pat_1" })).draft?.headers[0]?.value).toBe("Bearer github_pat_1");
    });
  });

  test("only the chosen transport's fields go out; empty rows are dropped", () => {
    const f = { ...emptyForm("user"), name: "x", transport: "stdio" as const, command: "npx", argsText: "-y pkg", url: "https://left.over", env: [kvRow({ key: "A", value: "1" }), kvRow()] };
    expect(draftFromForm(f).draft).toEqual({ transport: "stdio", command: "npx", args: ["-y", "pkg"], cwd: undefined, env: [{ key: "A", value: "1", secret: false }], headers: [] });
  });

  test("problems are reported per field", () => {
    const f = { ...emptyForm("user"), name: "bad  name", transport: "http" as const, url: "ftp://x", headers: [kvRow({ key: "Bad Header", value: "1" })], timeoutMs: "1.5" };
    const { draft, errors } = draftFromForm(f);
    expect(draft).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(["headers", "name", "timeout", "url"]);
    expect(draftFromForm({ ...emptyForm("user"), name: "x" }).errors.command).toBeTruthy();
  });

  test("new keys that look secret default to secret", () => {
    expect(looksSecret("GITHUB_TOKEN") && looksSecret("Authorization") && looksSecret("api-key") && looksSecret("DB_PASSWORD")).toBe(true);
    expect(looksSecret("DATABASE_URL") || looksSecret("X-Team")).toBe(false);
    expect(kvRow({ key: "OPENAI_API_KEY", value: "x" }).secret).toBe(true);
  });
});

describe("host errors", () => {
  test("hostd's field prefixes pick the field; omp's wording too", () => {
    expect(errorField("name: “docs” is already used in /home/me/.omp/agent/mcp.json")).toBe("name");
    expect(errorField("headers: `Bad Header` is not a valid header name")).toBe("headers");
    expect(errorField("oauth.clientSecret: enter the client secret again")).toBe("oauth");
    expect(errorField("arguments: enter the hidden value of argument 3 again")).toBe("args");
    // `cwd:` is the page's project folder, not a form field.
    expect(errorField("cwd: the project folder is needed for a project server")).toBeNull();
    expect(errorField("constructor: x")).toBeNull();
    expect(errorField('Server "url-tool": stdio server requires "command" field')).toBe("command");
    expect(fieldMessage("env: enter the value of `TOKEN` again")).toBe("Enter the value of `TOKEN` again");
  });
});

describe("the same server twice", () => {
  const stdio = (command: string, args: string[], extra: Partial<McpServerDraft> = {}): McpServerDraft => ({ transport: "stdio", command, args, env: [], headers: [], ...extra });

  test("URLs match whatever the case of scheme and host, default port, trailing slash and credentials", () => {
    const base = endpointKey(http("https://mcp.context7.com/mcp"));
    for (const url of ["HTTPS://MCP.Context7.com/mcp/", "https://mcp.context7.com:443/mcp", `https://mcp.context7.com/mcp?api_key=${SECRET_MASK}`, "https://mcp.context7.com/mcp?token=abc#x", "  https://user:pw@mcp.context7.com/mcp  "]) {
      expect(endpointKey(http(url))).toBe(base);
    }
    expect(endpointKey(http("https://mcp.context7.com/mcp", { transport: "sse" }))).toBe(base);
    // Another path, scheme, host or plain query is another server.
    for (const url of ["https://mcp.context7.com/sse", "http://mcp.context7.com/mcp", "https://mcp.context7.com/mcp?login", "https://context7.com/mcp"]) {
      expect(endpointKey(http(url))).not.toBe(base);
    }
    expect(endpointKey(http(""))).toBeNull();
  });

  test("a package matches however its runner starts it; versions and runner flags don't count", () => {
    const memory = endpointKey(stdio("npx", ["@modelcontextprotocol/server-memory"]));
    expect(memory).toBe("npm @modelcontextprotocol/server-memory");
    const npm: [string, string[]][] = [
      ["npx", ["-y", "@modelcontextprotocol/server-memory@2.0.0"]],
      ["/usr/local/bin/npx", ["--yes", "@modelcontextprotocol/server-memory@latest", "--extra"]],
      ["npx.cmd", ["-y", "@modelcontextprotocol/server-memory"]],
      ["bunx", ["@modelcontextprotocol/server-memory"]],
      ["pnpm", ["dlx", "@modelcontextprotocol/server-memory"]],
      ["npm", ["exec", "--", "@modelcontextprotocol/server-memory"]],
      ["npx", ["-p", "@modelcontextprotocol/server-memory", "mcp-server-memory"]],
    ];
    for (const [cmd, args] of npm) expect(endpointKey(stdio(cmd, args))).toBe(memory);
    const fetch = endpointKey(stdio("uvx", ["mcp-server-fetch"]));
    expect(fetch).toBe("pypi mcp-server-fetch");
    const pypi: [string, string[]][] = [
      ["uvx", ["mcp-server-fetch==2026.10.24"]],
      ["uvx", ["Mcp_Server.Fetch@latest"]],
      ["uvx", ["--python", "3.12", "mcp-server-fetch[socks]"]],
      ["uvx", ["--from", "mcp-server-fetch", "mcp-server-fetch-cli"]],
      ["uv", ["tool", "run", "mcp-server-fetch"]],
      ["pipx", ["run", "--spec", "mcp-server-fetch==1.0", "fetch"]],
    ];
    for (const [cmd, args] of pypi) expect(endpointKey(stdio(cmd, args))).toBe(fetch);
    // An npm and a PyPI package of one name are different programs.
    expect(endpointKey(stdio("npx", ["mcp-server-fetch"]))).not.toBe(fetch);
  });

  test("a container matches by its image, without tag or digest; a .NET tool by its package", () => {
    const image = endpointKey(stdio("docker", ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server:2.3.0"]));
    expect(image).toBe("oci ghcr.io/github/github-mcp-server");
    const same: [string, string[]][] = [
      ["docker", ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "-p", "127.0.0.1:8085:8085", "ghcr.io/github/github-mcp-server", "stdio"]],
      ["podman", ["run", "--rm", "-i", "--env=X=1", "ghcr.io/github/github-mcp-server@sha256:abc"]],
      ["/usr/bin/docker", ["container", "run", "-i", "GHCR.io/github/github-mcp-server:latest"]],
    ];
    for (const [cmd, args] of same) expect(endpointKey(stdio(cmd, args))).toBe(image);
    expect(endpointKey(stdio("docker", ["run", "-i", "localhost:5000/tools/mcp"]))).toBe("oci localhost:5000/tools/mcp");
    expect(endpointKey(stdio("docker", ["ps"]))?.startsWith("cmd ")).toBe(true);
    expect(endpointKey(stdio("dnx", ["NuGet.Mcp.Server@1.2.0", "--yes"]))).toBe("nuget nuget.mcp.server");
    expect(endpointKind(stdio("docker", ["run", "-i", "img"]))).toBe("package");
  });

  test("Smithery servers match by id; other commands by their whole line and folder", () => {
    const smithery = (id: string, config = "{}") => stdio("bunx", ["-y", "@smithery/cli", "run", id, "--config", config]);
    expect(endpointKey(smithery("@upstash/context7-mcp"))).toBe(endpointKey(smithery("@upstash/context7-mcp", `{"apiKey":"${SECRET_MASK}"}`)));
    expect(endpointKey(smithery("@upstash/context7-mcp"))).not.toBe(endpointKey(smithery("@other/server")));
    const docs = stdio("bun", ["run", "scripts/docs-mcp.ts"], { cwd: "/h/code/x" });
    expect(endpointKey(docs)).toBe(endpointKey(stdio("/usr/bin/bun", ["run", "scripts/docs-mcp.ts"], { cwd: "/h/code/x" })));
    expect(endpointKey(docs)).not.toBe(endpointKey({ ...docs, cwd: "/h/code/y" }));
    expect(endpointKey(docs)).not.toBe(endpointKey({ ...docs, args: ["run", "scripts/other.ts"] }));
    expect(endpointKey(stdio("  ", []))).toBeNull();
    expect([endpointKind(docs), endpointKind(smithery("x")), endpointKind(http("https://x.dev"))]).toEqual(["command", "package", "URL"]);
  });

  test("findSame lists the one sessions load first and never the server being edited", () => {
    const own = server("context7", { server: http("https://mcp.context7.com/mcp") });
    const cursor = server("context7", {
      origin: "imported",
      sourceLabel: "Cursor",
      shadowed: true,
      server: http("https://mcp.context7.com/mcp", { headers: [{ key: "CONTEXT7_API_KEY", value: SECRET_MASK, secret: true }] }),
    });
    const list = [cursor, server("docs"), own];
    const c7 = MCP_TEMPLATES.find((t) => t.id === "context7");
    const fsTemplate = MCP_TEMPLATES.find((t) => t.id === "filesystem");
    if (!c7 || !fsTemplate) throw new Error("templates");
    expect(findSame(c7.server, list)).toEqual([own, cursor]);
    expect(findSame(own.server, list, "user:context7")).toEqual([cursor]);
    expect(findSame(http("https://elsewhere.dev/mcp"), list)).toEqual([]);
    // A template without its inputs still finds the server set up from it.
    const fs = server("filesystem", { server: stdio("npx", ["-y", "@modelcontextprotocol/server-filesystem", "/h/code", "/h/notes"]) });
    expect(findSame(fsTemplate.server, [fs])).toEqual([fs]);
    expect([definedIn(own), definedIn(cursor), definedIn({ origin: "project" })]).toEqual(["omp's config", "Cursor", "this project's config"]);
  });
});

describe("the same server, from the editor's form", () => {
  test("a half-filled form is enough to spot one", () => {
    const own = server("context7", { server: http("https://mcp.context7.com/mcp") });
    const memory = server("memory", { server: { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], env: [], headers: [] } });
    expect(findSame(formEndpoint({ ...emptyForm("user"), transport: "http", url: "https://mcp.context7.com/mcp/" }), [own, memory])).toEqual([own]);
    expect(findSame(formEndpoint({ ...emptyForm("user"), command: "bunx", argsText: "@modelcontextprotocol/server-memory@2" }), [own, memory])).toEqual([memory]);
    expect(findSame(formEndpoint(emptyForm("user")), [own, memory])).toEqual([]);
  });
});

describe("a row after its test", () => {
  const result = (status: McpTestResult["status"], extra: Partial<McpTestResult> = {}): McpTestResult => ({ status, tools: [], ms: 200, ...extra });

  test("a test newer than the last check shows its outcome and time; a check that ends later wins again", () => {
    const pg = server("postgres", { status: "failed", error: "spawn uvx ENOENT", checkedAt: 1000 });
    const failed: RowTest = { result: result("failed", { error: "spawn uvx ENOENT" }), at: 5000, since: 1000 };
    expect(rowState(pg, failed)).toEqual({ status: "failed", error: "spawn uvx ENOENT", tools: [], serverInfo: undefined, checkedAt: 5000, tested: true });
    const tools = [{ name: "query" }];
    expect(rowState(pg, { result: result("connected", { tools, serverInfo: { name: "pg" } }), at: 5000, since: 1000 })).toMatchObject({ status: "connected", error: undefined, tools, serverInfo: { name: "pg" }, checkedAt: 5000, tested: true });
    expect(rowState({ ...pg, checkedAt: 6000 }, failed)).toMatchObject({ checkedAt: 6000, tested: false });
    expect(rowState(pg, { startedAt: 4000, since: 1000 }).tested).toBe(false);
    // Never checked: the test is the first word on it.
    expect(rowState(server("new", { status: "unknown" }), { result: result("needsAuth", { error: "401" }), at: 5000 })).toMatchObject({ status: "needsAuth", error: "401", checkedAt: 5000, tested: true });
  });

  test("off, skipped, hidden and checking rows keep their state", () => {
    const t: RowTest = { result: result("connected"), at: 5000 };
    for (const s of [server("a", { status: "disabled", enabled: false }), server("b", { status: "skipped" }), server("c", { status: "checking" }), server("d", { shadowed: true, status: "unknown" })]) {
      expect(rowState(s, t)).toMatchObject({ status: s.status, tested: false });
    }
  });

  test("the last good check is the newest status of any server", () => {
    expect(lastGoodCheck([server("a", { checkedAt: 10 }), server("b"), server("c", { checkedAt: 30 })])).toBe(30);
    expect(lastGoodCheck([server("a"), server("b")])).toBeUndefined();
  });
});

describe("list helpers", () => {
  test("reload notes say what reached running sessions, worded for the change, and nothing when nothing did", () => {
    const r = { reloaded: 2, queued: 1, restartNeeded: 1, errors: [] };
    expect(reloadNote(r, "add")).toBe("applied to 2 running sessions · 1 more when it finishes its turn · restart 1 session to use it");
    expect(reloadNote(r, "change")).toBe("applied to 2 running sessions · 1 more when it finishes its turn · restart 1 session to pick it up");
    expect(reloadNote(r, "remove")).toBe("dropped by 2 running sessions · 1 more when it finishes its turn · 1 session keeps it until restarted");
    expect(reloadNote({ reloaded: 0, queued: 2, restartNeeded: 2, errors: [] }, "add")).toBe("2 busy sessions pick it up when they finish their turns · restart 2 sessions to use it");
    expect(reloadNote({ reloaded: 0, queued: 1, restartNeeded: 0, errors: [] }, "change")).toBe("1 busy session picks it up when it finishes its turn");
    expect(reloadNote({ reloaded: 0, queued: 1, restartNeeded: 2, errors: [] }, "remove")).toBe("1 busy session drops it when it finishes its turn · 2 sessions keep it until restarted");
    expect(reloadNote({ reloaded: 0, queued: 0, restartNeeded: 0, errors: [] }, "remove")).toBeNull();
  });

  test("unchanged servers keep their objects across answers (memoized rows skip rendering)", () => {
    const a = server("a");
    const b = server("b");
    const prev = { userPath: "/u", servers: [a, b], check: { running: false }, liveSessions: 0, fileErrors: [] } satisfies McpList;
    const same = shareList(prev, structuredClone(prev));
    expect(same.servers).toBe(prev.servers);
    const changed = shareList(prev, { ...structuredClone(prev), servers: [structuredClone(a), { ...structuredClone(b), status: "failed" }] });
    expect(changed.servers[0]).toBe(a);
    expect(changed.servers[1]).not.toBe(b);
  });

  test("a shadowed server names the one that hides it", () => {
    const own = server("context7");
    const cursor = server("context7", { origin: "imported", sourceLabel: "Cursor", shadowed: true });
    expect(shadowedBy(cursor, [own, cursor])).toBe("Hidden by omp's “context7”");
    expect(shadowedBy(own, [own, cursor])).toBeNull();
  });

  test("project folders: repository roots once, in board order, without home", () => {
    const ws = (id: string, cwd: string, order: number, root?: string): Workspace => ({ id, label: id, cwd, order, tabs: [], rollup: "idle", ...(root ? { repo: { root, name: root } } : {}) });
    const folders = projectFolders([ws("b", "/h/wt/x", 2, "/h/code/x"), ws("a", "/h/code/x", 1, "/h/code/x"), ws("c", "/h/notes", 3), ws("d", "/h", 0)], "/h");
    expect(folders).toEqual([
      { path: "/h/code/x", label: "x", hint: "~/code/x" },
      { path: "/h/notes", label: "notes", hint: "~/notes" },
    ]);
  });

  test("summaries, names", () => {
    expect(summarize({ transport: "stdio", command: "npx", args: ["-y", "a b"], env: [], headers: [] })).toBe("npx -y 'a b'");
    expect(summarize(http("https://mcp.context7.com/mcp/?x=1"))).toBe("mcp.context7.com/mcp");
    expect(uniqueName("github", ["github", "github-2"])).toBe("github-3");
    expect(nameError("ok name:1")).toBeNull();
    expect(nameError("double  space")).toBeTruthy();
    expect(nameError("x".repeat(101))).toBeTruthy();
  });
});
