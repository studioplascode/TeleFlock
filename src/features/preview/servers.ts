/**
 * Agents' dev servers (`OmpInfo.devServers`, hosts ≥ 0.10.0; host side docs/architecture.md §3.48)
 * and the tunnels that reach them: the chip's words, which agent a page of the TeleFlock Browser
 * shows the work of, and the address the agent knows that page by.
 */
import type { Agent, DevServer, Service, ServiceList, TunnelInfo } from "@/core/gen";

/** The dev servers an agent's omp session started that listen now, the likeliest page first. */
export function devServersOf(agent: Pick<Agent, "omp"> | undefined): DevServer[] {
  return agent?.omp?.devServers ?? [];
}

/** The port a server's preview opens (its ready line's, else its lowest). */
export const previewPort = (s: Pick<DevServer, "ports">): number => s.ports[0] ?? 0;

/**
 * The name, when it says something: omp names a `bash` service after its `name` (`web`,
 * `api-dev`); a unit id or a hash (`sha256:5f1c…`, `0198a1b2…`) is left out.
 */
export function shownName(name: string): string | null {
  const n = name.trim();
  if (!n || n.length > 32 || /[:/\\\s]/.test(n) || /^[0-9a-f-]{12,}$/i.test(n)) return null;
  return n;
}

/** The chip's words: `web :5173`, or `:5173` when the name says nothing. */
export function chipLabel(s: Pick<DevServer, "name" | "ports">): string {
  const name = shownName(s.name);
  return name ? `${name} :${previewPort(s)}` : `:${previewPort(s)}`;
}

/**
 * What the chip's tooltip says about an agent's servers (one opens at once, several offer a pick),
 * and, for one the host can't confirm is what listens on its port, that its page isn't taken as the
 * agent's and why.
 */
export function chipTitle(servers: readonly Pick<DevServer, "name" | "ports" | "unconfirmed">[], agentName: string): string {
  if (servers.length === 0) return "";
  const unsure = servers.find((s) => s.unconfirmed);
  const why = unsure ? ` ${unconfirmedNote(unsure)}` : "";
  if (servers.length === 1) return `Preview ${agentName}'s dev server ${chipLabel(servers[0]!)}.${why}`;
  return `${agentName}'s dev servers: ${servers.map(chipLabel).join(", ")}. Pick one to preview.${why}`;
}

/** Why a server's preview has no Send to agent: the host can't confirm it is what listens on its port. */
export function unconfirmedNote(s: Pick<DevServer, "name" | "ports" | "unconfirmed">): string {
  return `Send to agent is off for ${chipLabel(s)}: the host can't confirm it is what listens on that port (${s.unconfirmed ?? "no socket table"}).`;
}

/**
 * The host's loopback address a server's port is tunnelled to: `::1` for one it listens on at IPv6
 * loopback only (`DevServer.ipv6Ports`: Vite on `localhost` where that is `::1`; `127.0.0.1` there
 * may be another process's), else `127.0.0.1`. Never `localhost`, which either may answer.
 */
export function remoteHostOf(server: Pick<DevServer, "ipv6Ports">, port: number): string {
  return server.ipv6Ports?.includes(port) ? "::1" : "127.0.0.1";
}

/** `127.0.0.1:5173`, `[::1]:5173`. */
export function hostPort(host: string, port: number): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

/**
 * The host a tunnel's local address is reached at: a preview tunnel listens on `127.0.0.1` only
 * (`tf-client` `tunnel.rs`). `localhost` and `[::1]` are not it: a browser may try `::1` first, where
 * another program on this device may answer on the same port.
 */
const TUNNEL_HOST = "127.0.0.1";

/** The port of an http(s) page at a tunnel's local address on this device (`http://127.0.0.1:49152/x` → 49152); undefined for any other address, `localhost` and `[::1]` too. */
export function localPortOf(url: string): number | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.hostname !== TUNNEL_HOST) return undefined;
  return Number(u.port || (u.protocol === "https:" ? 443 : 80));
}

/**
 * The live tunnel a page address belongs to: an http(s) page at `127.0.0.1` on this device at a
 * tunnel's local port (`http://127.0.0.1:49152/settings` → the tunnel listening on 49152).
 */
export function tunnelOfUrl(url: string, tunnels: readonly TunnelInfo[]): TunnelInfo | undefined {
  const port = localPortOf(url);
  return port === undefined ? undefined : tunnels.find((t) => t.localPort === port);
}

/**
 * A page's address as the agent knows it: the tunnel's local address swapped for the agent host's
 * (`http://127.0.0.1:49152/settings?tab=2` → `http://127.0.0.1:5173/settings?tab=2`).
 */
export function agentAddress(url: string, tunnel: Pick<TunnelInfo, "remoteHost" | "remotePort">): string {
  const host = hostPort(tunnel.remoteHost, tunnel.remotePort);
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.protocol}//${host}${u.pathname}${u.search}${u.hash}`;
  } catch {
    // not an address the agent could use (the demo's documents): its server's root
  }
  return `http://${host}/`;
}

/**
 * The address a server's preview opens through its tunnel: its path (`/admin/`) on the tunnel's
 * local address. Only a page of the tunnel's own origin: a path that resolves anywhere else
 * (`//evil.example/`, `/\evil.example/`, an address with a user name) opens the tunnel's root.
 */
export function previewUrl(tunnel: Pick<TunnelInfo, "url">, server: Pick<DevServer, "path">): string {
  if (!server.path) return tunnel.url;
  try {
    const base = new URL(tunnel.url);
    if (base.protocol !== "http:" && base.protocol !== "https:") return tunnel.url;
    const u = new URL(server.path, base);
    // Same scheme, host and port, and no user name or password in it.
    return u.origin === base.origin && !u.username && !u.password ? u.toString() : tunnel.url;
  } catch {
    return tunnel.url;
  }
}

/**
 * A preview may open `url`: an http(s) page of a live tunnel's own local address on this device
 * (`http://127.0.0.1:<its local port>/…`), without a user name or password.
 */
export function isPreviewPage(url: string, tunnels: readonly TunnelInfo[]): boolean {
  const tunnel = tunnelOfUrl(url, tunnels);
  if (!tunnel) return false;
  try {
    const u = new URL(url);
    return !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * The address a server's preview opens at in the TeleFlock Browser: {@link previewUrl}. A tunnel
 * whose page is a document the app made (the demo's `blob:` previews) opens at its loopback address,
 * which is what a real tunnel's page is (`http://127.0.0.1:<local port>/`): the demo's browser
 * serves the dev server's page there.
 */
export function panelUrl(tunnel: Pick<TunnelInfo, "url" | "localPort">, server: Pick<DevServer, "path"> = {}): string {
  if (localPortOf(tunnel.url) !== undefined) return previewUrl(tunnel, server);
  return previewUrl({ url: `http://127.0.0.1:${tunnel.localPort}/` }, server);
}

/** An agent of the store: its key and host with the card. */
export type KeyedAgent = Pick<Agent, "id" | "name" | "omp"> & { key: string; hostId: string };

/**
 * The agent whose dev server a tunnel reaches now: on the tunnel's host, listening on its remote
 * port at the loopback address the tunnel goes to ({@link remoteHostOf}; a tunnel to `127.0.0.1`
 * doesn't reach a server on `[::1]` only, whoever answers there), as the host confirmed it (not one
 * read from a ready line alone). Two servers can't take one port and address; the first agent found
 * wins.
 */
export function agentOfTunnel(tunnel: Pick<TunnelInfo, "hostId" | "remoteHost" | "remotePort">, agents: Iterable<KeyedAgent>): { agent: KeyedAgent; server: DevServer } | undefined {
  for (const agent of agents) {
    if (agent.hostId !== tunnel.hostId) continue;
    const server = devServersOf(agent).find((s) => !s.unconfirmed && reaches(tunnel, s));
    if (server) return { agent, server };
  }
  return undefined;
}

/** `tunnel` goes to one of `server`'s ports, at the loopback address the host found it on. */
const reaches = (tunnel: Pick<TunnelInfo, "remoteHost" | "remotePort">, server: Pick<DevServer, "ports" | "ipv6Ports">): boolean =>
  server.ports.includes(tunnel.remotePort) && remoteHostOf(server, tunnel.remotePort) === tunnel.remoteHost;

/**
 * Some agent's card on the tunnel's host lists a dev server where the tunnel goes, confirmed by the
 * host or not: while none does, the tunnel reaches no server of an agent's (it stopped, moved, or
 * its agent is gone), whoever takes the port next.
 */
export function listedForTunnel(tunnel: Pick<TunnelInfo, "hostId" | "remoteHost" | "remotePort">, agents: Iterable<KeyedAgent>): boolean {
  for (const agent of agents) if (agent.hostId === tunnel.hostId && devServersOf(agent).some((s) => reaches(tunnel, s))) return true;
  return false;
}

/**
 * Whether a services list read fresh (`services.list {refresh: true}`, §3.48) shows agent `agentId`'s
 * dev server where the tunnel goes: a live command its omp session started, not one of omp's own
 * (`omp.*`), listening on the tunnel's remote port at the tunnel's loopback address as the host's
 * socket table confirms (what its card's `DevServer` says, read now rather than at the last look).
 */
export function servesThere(list: Pick<ServiceList, "scopes">, agentId: string, at: Pick<TunnelInfo, "remoteHost" | "remotePort">): boolean {
  const serves = (s: Service) =>
    s.agentId === agentId && (s.kind ?? "proc") === "proc" && s.state !== "exited" && s.state !== "failed" && !s.name.startsWith("omp.") && !s.portsUnconfirmed && reaches(at, s);
  return list.scopes.some((scope) => scope.services.some(serves));
}
