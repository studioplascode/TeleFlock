package main

import (
	"net/netip"
	"testing"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func peer(dnsName string, ips ...string) *ipnstate.PeerStatus {
	p := &ipnstate.PeerStatus{DNSName: dnsName}
	for _, ip := range ips {
		p.TailscaleIPs = append(p.TailscaleIPs, netip.MustParseAddr(ip))
	}
	return p
}

func TestLookupPeer(t *testing.T) {
	st := &ipnstate.Status{MagicDNSSuffix: "tail1234.ts.net", Peer: map[key.NodePublic]*ipnstate.PeerStatus{}}
	for _, p := range []*ipnstate.PeerStatus{
		peer("devbox.tail1234.ts.net.", "fd7a:115c:a1e0::5", "100.101.1.5"),
		peer("build.other-tailnet.ts.net.", "100.101.1.6"),   // shared into this tailnet
		peer("build.tail1234.ts.net.", "100.101.1.7"),        // own device wins the short name
		peer("v6only.tail1234.ts.net.", "fd7a:115c:a1e0::8"), // no IPv4 address
		peer("", "100.101.1.9"),                              // no MagicDNS name yet
	} {
		st.Peer[key.NewNode().Public()] = p
	}
	for host, want := range map[string]string{
		"devbox":                     "100.101.1.5", // IPv4 preferred
		"DevBox":                     "100.101.1.5",
		"devbox.tail1234.ts.net":     "100.101.1.5",
		"devbox.tail1234.ts.net.":    "100.101.1.5",
		"build":                      "100.101.1.7",
		"build.other-tailnet.ts.net": "100.101.1.6",
		"v6only":                     "fd7a:115c:a1e0::8",
		"100.101.1.5":                "100.101.1.5",
		"fd7a:115c:a1e0::5":          "fd7a:115c:a1e0::5",
		"[fd7a:115c:a1e0::5]":        "fd7a:115c:a1e0::5",
		"::ffff:100.101.1.6":         "100.101.1.6",
		"100.101.1.9":                "100.101.1.9",
	} {
		got, ok := lookupPeer(st, host)
		if !ok || got.String() != want {
			t.Errorf("lookupPeer(%q) = %v, %v; want %v", host, got, ok, want)
		}
	}
	// Names and addresses outside the netmap never fall through to any other resolver.
	for _, host := range []string{"", "devbox.example.com", "devbox.tail1234", "localhost", "100.101.1.99", "8.8.8.8", "tail1234.ts.net"} {
		if got, ok := lookupPeer(st, host); ok {
			t.Errorf("lookupPeer(%q) = %v; want no match", host, got)
		}
	}
}

func TestRedact(t *testing.T) {
	for in, want := range map[string]string{
		"To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/a/1a2b3c4d5e": "To start this tsnet server, restart with TS_AUTHKEY set, or go to: https://login.tailscale.com/[redacted]",
		"visit http://hs.example:8080/register/AbCdEf123 now":                                                         "visit http://hs.example:8080/[redacted] now",
		"key tskey-auth-kAbC123CNTRL-xyzXYZ rejected":                                                                 "key tskey-[redacted] rejected",
		"preauth hskey-auth-0123456789-abcdef used":                                                                   "preauth hskey-[redacted] used",
		"control: https://controlplane.tailscale.com/ is up":                                                          "control: https://controlplane.tailscale.com/ is up",
		"plain secret-marker-77 line":                                                                                 "plain [auth key] line",
	} {
		if got := redact(in, "secret-marker-77"); got != want {
			t.Errorf("redact(%q) = %q; want %q", in, got, want)
		}
	}
}
