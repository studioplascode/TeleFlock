package main

import (
	"net"
	"net/netip"
	"time"

	"tailscale.com/net/netmon"
)

// In an Android app Go's net.Interfaces fails (no RTM_GETLINK for apps since Android 11), and
// netmon cannot start without interfaces. The Tailscale app hands netmon a list built in Java;
// this library builds it with getifaddrs instead, needing nothing from the app. netmon only
// polls for changes every 10 minutes on Android: tf_tailnet_network_changed is how the app tells
// it sooner.
func init() {
	netmon.RegisterInterfaceGetter(androidInterfaces)
}

func androidInterfaces() ([]netmon.Interface, error) {
	ifs, err := getifaddrsInterfaces()
	if err != nil {
		return nil, err
	}
	// The default route's interface, which netmon cannot read from /proc/net/route as an app.
	if name := defaultRouteInterface(ifs); name != "" {
		netmon.UpdateLastKnownDefaultRouteInterface(name)
	}
	return ifs, nil
}

// defaultRouteInterface is the interface holding the source address the kernel picks for the
// internet. Connecting a UDP socket sends nothing; it only chooses the route.
func defaultRouteInterface(ifs []netmon.Interface) string {
	for _, probe := range [][2]string{{"udp4", "8.8.8.8:53"}, {"udp6", "[2001:4860:4860::8888]:53"}} {
		c, err := (&net.Dialer{Timeout: time.Second}).Dial(probe[0], probe[1])
		if err != nil {
			continue
		}
		local, _ := netip.AddrFromSlice(c.LocalAddr().(*net.UDPAddr).IP)
		c.Close()
		local = local.Unmap()
		for _, it := range ifs {
			for _, a := range it.AltAddrs {
				if ipn, ok := a.(*net.IPNet); ok {
					if ip, ok := netip.AddrFromSlice(ipn.IP); ok && ip.Unmap() == local {
						return it.Name
					}
				}
			}
		}
	}
	return ""
}
