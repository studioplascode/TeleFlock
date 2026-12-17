import { describe, expect, test } from "bun:test";
import type { DevServer, Service, ServiceList, TunnelInfo } from "@/core/gen";
import { agentAddress, agentOfTunnel, chipLabel, chipTitle, isPreviewPage, type KeyedAgent, listedForTunnel, panelUrl, previewUrl, remoteHostOf, servesThere, tunnelOfUrl } from "./servers";

const tunnel = (hostId: string, remotePort: number, localPort: number, url = `http://127.0.0.1:${localPort}/`, remoteHost = "127.0.0.1"): TunnelInfo => ({
  tunnelId: `t-${localPort}`,
  hostId,
  remoteHost,
  remotePort,
  localPort,
  url,
  openedAt: 0,
});

const server = (name: string, ports: number[], path?: string, more: Partial<DevServer> = {}): DevServer => ({ name, ports, since: 0, ...(path ? { path } : {}), ...more });

const agent = (hostId: string, id: string, servers?: DevServer[]): KeyedAgent => ({
  id,
  key: `${hostId}::${id}`,
  hostId,
  name: id,
  omp: servers ? ({ devServers: servers } as KeyedAgent["omp"]) : undefined,
});

describe("the chip's words", () => {
  test("a service's name and the port its preview opens; a unit id or hash says nothing", () => {
    expect(chipLabel(server("web", [5173, 24678]))).toBe("web :5173");
    expect(chipLabel(server("sha256:5f1c-github-a", [3000]))).toBe(":3000");
    expect(chipLabel(server("0198a1b2c3d4e5f6", [8080]))).toBe(":8080");
    expect(chipLabel(server("a-very-long-service-name-nobody-reads", [4000]))).toBe(":4000");
  });

  test("one server opens at once, several offer a pick", () => {
    expect(chipTitle([server("web", [5173])], "pricing-fix")).toBe("Preview pricing-fix's dev server web :5173.");
    expect(chipTitle([server("web", [5173]), server("api", [8080])], "pricing-fix")).toBe("pricing-fix's dev servers: web :5173, api :8080. Pick one to preview.");
  });

  test("a server the host can't confirm says why Send to agent is off", () => {
    const unsure = server("web", [5173], undefined, { unconfirmed: "TeleFlock couldn't list this host's listening sockets (lsof: boom)" });
    expect(chipTitle([unsure], "pricing-fix")).toBe(
      "Preview pricing-fix's dev server web :5173. Send to agent is off for web :5173: the host can't confirm it is what listens on that port (TeleFlock couldn't list this host's listening sockets (lsof: boom)).",
    );
  });
});

describe("which tunnel and agent a page belongs to", () => {
  const tunnels = [tunnel("forge", 5173, 49152), tunnel("forge", 8080, 49153), tunnel("studio", 5173, 49154)];

  test("a page at 127.0.0.1 on this device at a tunnel's local port; `localhost` and `[::1]` are not the tunnel", () => {
    expect(tunnelOfUrl("http://127.0.0.1:49152/settings?tab=2#top", tunnels)?.tunnelId).toBe("t-49152");
    expect(tunnelOfUrl("https://127.0.0.1:49153/", tunnels)?.tunnelId).toBe("t-49153");
    // The tunnel listens on 127.0.0.1 only: a browser may reach `localhost` at `::1`, where another
    // program on this device may answer on the same port.
    expect(tunnelOfUrl("http://localhost:49153/", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("http://LOCALHOST:49152/", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("http://[::1]:49154/x", tunnels)).toBeUndefined();
  });

  test("another host, port, scheme or an unreadable address belongs to no tunnel", () => {
    expect(tunnelOfUrl("http://192.168.1.5:49152/", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("http://127.0.0.1:5173/", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("https://example.com/", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("file:///home/demo/index.html", tunnels)).toBeUndefined();
    expect(tunnelOfUrl("not a url", tunnels)).toBeUndefined();
    // A default port is still a port: nothing tunnels there.
    expect(tunnelOfUrl("http://127.0.0.1/", tunnels)).toBeUndefined();
  });

  test("a tunnel goes where the host found the server: IPv6 loopback for one listening only there, never `localhost`", () => {
    const vite = server("web", [5173, 24678], undefined, { ipv6Ports: [5173] });
    expect(remoteHostOf(vite, 5173)).toBe("::1");
    expect(remoteHostOf(vite, 24678)).toBe("127.0.0.1");
    expect(remoteHostOf(server("api", [8080]), 8080)).toBe("127.0.0.1");
  });

  test("a tunnel to another address than the server's, or a server read from a ready line alone, is nobody's", () => {
    const agents = [agent("forge", "pricing", [server("web", [5173], undefined, { ipv6Ports: [5173] })]), agent("forge", "docs", [server("docs", [4000], undefined, { unconfirmed: "no socket table" })])];
    // web listens on [::1]:5173 only: a tunnel to 127.0.0.1:5173 reaches whoever took that, not web.
    expect(agentOfTunnel(tunnel("forge", 5173, 49152), agents)).toBeUndefined();
    expect(agentOfTunnel(tunnel("forge", 5173, 49153, undefined, "::1"), agents)?.agent.id).toBe("pricing");
    expect(agentOfTunnel(tunnel("forge", 5173, 49154, undefined, "localhost"), agents)).toBeUndefined();
    expect(agentOfTunnel(tunnel("forge", 4000, 49155), agents)).toBeUndefined();
  });

  test("the agent whose dev server listens on the tunnel's remote port, on the tunnel's host", () => {
    const agents = [agent("forge", "docs", [server("docs", [4000])]), agent("studio", "same-port", [server("web", [5173])]), agent("forge", "pricing", [server("web", [5173, 24678]), server("api", [8080])]), agent("forge", "idle")];
    expect(agentOfTunnel(tunnels[0]!, agents)?.agent.id).toBe("pricing");
    expect(agentOfTunnel(tunnels[0]!, agents)?.server.name).toBe("web");
    expect(agentOfTunnel(tunnels[1]!, agents)?.server.name).toBe("api");
    expect(agentOfTunnel(tunnels[2]!, agents)?.agent.id).toBe("same-port");
    // A server listening on another of its ports (HMR) still belongs to it.
    expect(agentOfTunnel(tunnel("forge", 24678, 49160), agents)?.server.name).toBe("web");
    expect(agentOfTunnel(tunnel("forge", 9999, 49161), agents)).toBeUndefined();
  });
});

describe("whether a server is still listed where a tunnel goes", () => {
  const svc = (name: string, more: Partial<Service> = {}): Service => ({
    name,
    id: `u-${name}`,
    kind: "proc",
    state: "ready",
    createdAt: 0,
    startedAt: 0,
    restartCount: 0,
    outputBytes: 0,
    persist: false,
    detached: false,
    supervised: true,
    ports: [5173],
    agentId: "pricing",
    ...more,
  });
  const list = (...services: Service[]): ServiceList => ({ at: 0, scopes: [{ kind: "project", runtimeDir: "project:/w", projectDir: "/w", services }] });
  const at = { remoteHost: "127.0.0.1", remotePort: 5173 };

  test("a fresh services list confirms the agent's server where the tunnel goes", () => {
    expect(servesThere(list(svc("web")), "pricing", at)).toBe(true);
    // Vite on `localhost` = `::1`: only a tunnel to ::1 reaches it.
    const v6 = svc("web", { ipv6Ports: [5173] });
    expect(servesThere(list(v6), "pricing", at)).toBe(false);
    expect(servesThere(list(v6), "pricing", { remoteHost: "::1", remotePort: 5173 })).toBe(true);
  });

  test("not once it stopped or moved, nor another agent's, an unconfirmed port, omp's own or another kind of unit", () => {
    for (const s of [
      svc("web", { state: "exited", ports: [] }),
      svc("web", { state: "failed" }),
      svc("web", { ports: [5174] }),
      svc("web", { agentId: "docs" }),
      svc("web", { agentId: undefined }),
      svc("web", { portsUnconfirmed: "TeleFlock couldn't list this host's listening sockets (lsof: boom)" }),
      svc("omp.browser.headless"),
      svc("python-eval:4202", { kind: "external" }),
    ]) {
      expect(servesThere(list(s), "pricing", at)).toBe(false);
    }
    expect(servesThere(list(), "pricing", at)).toBe(false);
  });

  test("a tunnel is listed while some card on its host lists a server there, confirmed or not", () => {
    const t = tunnel("forge", 5173, 49152);
    expect(listedForTunnel(t, [agent("forge", "pricing", [server("web", [5173])])])).toBe(true);
    expect(listedForTunnel(t, [agent("forge", "pricing", [server("web", [5173], undefined, { unconfirmed: "no socket table" })])])).toBe(true);
    expect(listedForTunnel(t, [agent("forge", "pricing", [server("web", [5174])]), agent("studio", "web", [server("web", [5173])])])).toBe(false);
    expect(listedForTunnel(t, [agent("forge", "pricing", [server("web", [5173], undefined, { ipv6Ports: [5173] })])])).toBe(false);
    expect(listedForTunnel(t, [agent("forge", "pricing")])).toBe(false);
  });
});

describe("addresses", () => {
  test("the agent knows a page by its host's address: path, query and fragment kept", () => {
    expect(agentAddress("http://127.0.0.1:49152/settings?tab=2#billing", tunnel("forge", 5173, 49152))).toBe("http://127.0.0.1:5173/settings?tab=2#billing");
    expect(agentAddress("https://localhost:49152/", { remoteHost: "::1", remotePort: 8443 })).toBe("https://[::1]:8443/");
    // The demo's documents have no such address: the server's root.
    expect(agentAddress("blob:http://localhost:1420/6c1e", tunnel("forge", 5173, 49152))).toBe("http://127.0.0.1:5173/");
  });

  test("a preview opens at the path the server's ready line named", () => {
    expect(previewUrl(tunnel("forge", 4200, 49152), server("admin", [4200], "/admin/"))).toBe("http://127.0.0.1:49152/admin/");
    expect(previewUrl(tunnel("forge", 4200, 49152), server("admin", [4200]))).toBe("http://127.0.0.1:49152/");
    expect(previewUrl(tunnel("forge", 4200, 49152, "blob:http://localhost:1420/6c1e"), server("admin", [4200], "/admin/"))).toBe("blob:http://localhost:1420/6c1e");
  });

  test("a path never takes a preview off the tunnel's own origin", () => {
    const t = tunnel("forge", 5173, 49152);
    for (const path of [
      "//evil.example/x",
      "/\\evil.example/x",
      "\\\\evil.example/x",
      "http://evil.example/",
      "https://127.0.0.1:49152/x",
      "http://127.0.0.1:49153/x",
      "//user:pw@127.0.0.1:49152/x",
      "http://127.0.0.1:49152@evil.example/",
      "//127.0.0.1:49152@evil.example/",
      "javascript:alert(1)",
    ]) {
      expect(previewUrl(t, server("web", [5173], path))).toBe("http://127.0.0.1:49152/");
      expect(panelUrl(t, server("web", [5173], path))).toBe("http://127.0.0.1:49152/");
    }
    // Encoded slashes are a path of the server's own like any other.
    expect(previewUrl(t, server("web", [5173], "/%2F%2Fevil"))).toBe("http://127.0.0.1:49152/%2F%2Fevil");
    // The demo's documents: the dev server's page at the tunnel's loopback address, its origin kept too.
    const blob = tunnel("forge", 5173, 49152, "blob:http://localhost:1420/6c1e");
    expect(panelUrl(blob, server("web", [5173], "//evil.example/"))).toBe("http://127.0.0.1:49152/");
    expect(panelUrl(blob, server("web", [5173], "/admin/"))).toBe("http://127.0.0.1:49152/admin/");
  });

  test("the browser panel opens only a live tunnel's own pages", () => {
    const tunnels = [tunnel("forge", 5173, 49152)];
    expect(isPreviewPage("http://127.0.0.1:49152/admin/?x=1#y", tunnels)).toBe(true);
    for (const url of ["http://localhost:49152/", "http://[::1]:49152/", "http://evil.example/", "http://127.0.0.1:49153/", "http://user:pw@127.0.0.1:49152/", "http://127.0.0.1:49152@evil.example/", "file:///etc/passwd", "not a url"]) {
      expect(isPreviewPage(url, tunnels)).toBe(false);
    }
  });
});
