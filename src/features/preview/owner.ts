import { core, parseAgentKey, useCore } from "@/core";
import type { CoreState } from "@/core/store/state";
import type { ServiceList, TunnelInfo } from "@/core/gen";
import { describeError } from "../workspace/shared/errors";
import { agentAddress, agentOfTunnel, servesThere, shownName, tunnelOfUrl } from "./servers";

/*
 * Whose work a preview shows. A tunnel is an agent's preview only while its host lists that agent's
 * dev server listening on the tunnel's remote port, at the loopback address the tunnel goes to and
 * confirmed by the host's socket table (`OmpInfo.devServers`, hosts ≥ 0.10.0; `agentOfTunnel`).
 * Nothing is remembered: once the server stops, whoever takes the port next is nobody's, so Send to
 * agent goes with the server. The cards are the host's last look (up to 15 s old), so a capture and
 * a send each ask the host again first ({@link hostConfirms}).
 */

export interface PreviewOwner {
  agentKey: string;
  agentName: string;
  hostId: string;
  /** omp's name for the dev server, when it says something (`web`). */
  server?: string;
  tunnel: TunnelInfo;
}

/** The agent whose dev server `tunnel` reaches now, when it is on the board. */
export function ownerOfTunnel(s: Pick<CoreState, "agents">, tunnel: TunnelInfo): PreviewOwner | undefined {
  const live = agentOfTunnel(tunnel, Object.values(s.agents));
  if (!live) return undefined;
  const server = shownName(live.server.name);
  return { agentKey: live.agent.key, agentName: live.agent.name, hostId: tunnel.hostId, ...(server ? { server } : {}), tunnel };
}

/** The agent preview a page address of this device belongs to (a tab of the TeleFlock Browser), and the address the agent knows it by. */
export function ownerOfUrl(s: Pick<CoreState, "agents" | "tunnels">, url: string | undefined): (PreviewOwner & { agentUrl: string }) | undefined {
  const tunnel = url ? tunnelOfUrl(url, s.tunnels) : undefined;
  const owner = tunnel ? ownerOfTunnel(s, tunnel) : undefined;
  return owner && url ? { ...owner, agentUrl: agentAddress(url, owner.tunnel) } : undefined;
}

/**
 * Asks the agent's host now whether the agent's dev server still listens where the preview's tunnel
 * goes (`at`: its remote port and loopback address): `services.list {refresh: true}` reads `omp ps`
 * and the socket table fresh (§3.48), and the host's cards follow that read. Null when it does,
 * else why not: a server that crashed, and a port someone else took since, must not get a capture
 * or a note credited to the agent before the host's next look.
 */
export async function hostConfirms(agentKey: string, at: Pick<TunnelInfo, "remoteHost" | "remotePort">): Promise<string | null> {
  const { hostId, agentId } = parseAgentKey(agentKey);
  let list: ServiceList;
  try {
    list = await core.host(hostId).call("services.list", { refresh: true });
  } catch (e) {
    return `The host couldn't confirm the agent's dev server still answers there (${describeError(e).title.replace(/\.$/, "")}).`;
  }
  return servesThere(list, agentId, at) ? null : "The agent's dev server no longer answers there: it stopped or moved, or the host can't confirm what listens on its port now.";
}

/** {@link ownerOfUrl}, kept current. Compared by what the UI shows, so new board patches don't re-render. */
export function usePreviewOwner(url: string | undefined): (PreviewOwner & { agentUrl: string }) | undefined {
  return useCore(
    (s) => ownerOfUrl(s, url),
    (a, b) => a?.agentKey === b?.agentKey && a?.agentName === b?.agentName && a?.server === b?.server && a?.agentUrl === b?.agentUrl && a?.tunnel.tunnelId === b?.tunnel.tunnelId,
  );
}

/** {@link ownerOfTunnel} for a tunnel the UI shows (a preview sheet), kept current. */
export function useTunnelOwner(tunnel: TunnelInfo | null): PreviewOwner | undefined {
  return useCore(
    (s) => (tunnel ? ownerOfTunnel(s, tunnel) : undefined),
    (a, b) => a?.agentKey === b?.agentKey && a?.agentName === b?.agentName && a?.server === b?.server && a?.tunnel.tunnelId === b?.tunnel.tunnelId,
  );
}
