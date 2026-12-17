import { describe, expect, test } from "bun:test";
import type { DevServer, TunnelInfo } from "@/core/gen";
import type { CoreState } from "@/core/store/state";
import { ownerOfTunnel, ownerOfUrl } from "./owner";

const tunnel: TunnelInfo = { tunnelId: "t-49152", hostId: "forge", remoteHost: "127.0.0.1", remotePort: 5173, localPort: 49152, url: "http://127.0.0.1:49152/", openedAt: 0 };

/** The board with one agent, `pricing` on host `forge`, running `servers`. */
const board = (servers?: DevServer[]) =>
  ({
    agents: { "forge::pricing": { id: "pricing", key: "forge::pricing", hostId: "forge", name: "pricing", omp: servers ? { devServers: servers } : {} } },
    tunnels: [tunnel],
  }) as unknown as Pick<CoreState, "agents" | "tunnels">;

describe("whose preview a tunnel is", () => {
  test("the agent's while its host lists its server there; nobody's once the server stopped", () => {
    const running = board([{ name: "web", ports: [5173], since: 0 }]);
    expect(ownerOfTunnel(running, tunnel)).toMatchObject({ agentKey: "forge::pricing", agentName: "pricing", server: "web" });
    expect(ownerOfUrl(running, "http://127.0.0.1:49152/pricing?x=1")).toMatchObject({ agentKey: "forge::pricing", agentUrl: "http://127.0.0.1:5173/pricing?x=1" });
    // The server stopped (whoever binds 5173 next answers the tunnel): the preview opened for the
    // agent is no longer taken as its page, so Send to agent goes.
    const stopped = board();
    expect(ownerOfTunnel(stopped, tunnel)).toBeUndefined();
    expect(ownerOfUrl(stopped, "http://127.0.0.1:49152/pricing")).toBeUndefined();
  });

  test("not where the host can't confirm the server, nor at another loopback address than the server's", () => {
    expect(ownerOfTunnel(board([{ name: "web", ports: [5173], since: 0, unconfirmed: "no socket table" }]), tunnel)).toBeUndefined();
    expect(ownerOfTunnel(board([{ name: "web", ports: [5173], ipv6Ports: [5173], since: 0 }]), tunnel)).toBeUndefined();
    expect(ownerOfTunnel(board([{ name: "web", ports: [5173], ipv6Ports: [5173], since: 0 }]), { ...tunnel, remoteHost: "::1" })?.agentKey).toBe("forge::pricing");
  });
});
