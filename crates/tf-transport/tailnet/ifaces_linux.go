package main

/*
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
*/
import "C"

import (
	"fmt"
	"net"
	"unsafe"

	"golang.org/x/sys/unix"
	"tailscale.com/net/netmon"
)

// getifaddrsInterfaces lists the network interfaces with libc's getifaddrs. On Android (see
// ifaces_android.go) apps may call it on every version: since Android 11 bionic learns names and
// flags through ioctls instead of the RTM_GETLINK netlink requests apps are refused there, which
// break Go's net.Interfaces (golang/go#40569). Hardware addresses stay hidden from apps;
// Tailscale does not use them. Built on Linux as well so the tests can compare it with
// net.Interfaces.
func getifaddrsInterfaces() ([]netmon.Interface, error) {
	var head *C.struct_ifaddrs
	if rc, err := C.getifaddrs(&head); rc != 0 {
		return nil, fmt.Errorf("getifaddrs: %w", err)
	}
	defer C.freeifaddrs(head)
	// For SIOCGIFMTU; without it MTUs stay 0, which netmon tolerates.
	sock, err := unix.Socket(unix.AF_INET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, 0)
	if err == nil {
		defer unix.Close(sock)
	} else {
		sock = -1
	}
	var out []netmon.Interface
	index := map[string]int{}
	for ifa := head; ifa != nil; ifa = ifa.ifa_next {
		if ifa.ifa_name == nil {
			continue
		}
		name := C.GoString(ifa.ifa_name)
		i, ok := index[name]
		if !ok {
			i = len(out)
			index[name] = i
			ni := &net.Interface{Index: int(C.if_nametoindex(ifa.ifa_name)), Name: name, Flags: netFlags(uint32(ifa.ifa_flags))}
			if sock >= 0 {
				ni.MTU = interfaceMTU(sock, name)
			}
			// A non-nil AltAddrs is what netmon reads instead of net.Interface.Addrs (netlink).
			out = append(out, netmon.Interface{Interface: ni, AltAddrs: []net.Addr{}})
		}
		if a := ipNet(ifa.ifa_addr, ifa.ifa_netmask); a != nil {
			out[i].AltAddrs = append(out[i].AltAddrs, a)
		}
	}
	return out, nil
}

func netFlags(f uint32) net.Flags {
	var out net.Flags
	for _, m := range []struct {
		sys uint32
		fl  net.Flags
	}{
		{unix.IFF_UP, net.FlagUp},
		{unix.IFF_BROADCAST, net.FlagBroadcast},
		{unix.IFF_LOOPBACK, net.FlagLoopback},
		{unix.IFF_POINTOPOINT, net.FlagPointToPoint},
		{unix.IFF_MULTICAST, net.FlagMulticast},
		{unix.IFF_RUNNING, net.FlagRunning},
	} {
		if f&m.sys != 0 {
			out |= m.fl
		}
	}
	return out
}

func interfaceMTU(sock int, name string) int {
	ifr, err := unix.NewIfreq(name)
	if err != nil || unix.IoctlIfreq(sock, unix.SIOCGIFMTU, ifr) != nil {
		return 0
	}
	return int(ifr.Uint32())
}

// ipNet converts an IPv4 or IPv6 interface address and its netmask; nil for other families.
func ipNet(addr, mask *C.struct_sockaddr) *net.IPNet {
	if addr == nil {
		return nil
	}
	var off, size int
	switch addr.sa_family {
	case C.AF_INET:
		off, size = int(unsafe.Offsetof(C.struct_sockaddr_in{}.sin_addr)), 4
	case C.AF_INET6:
		off, size = int(unsafe.Offsetof(C.struct_sockaddr_in6{}.sin6_addr)), 16
	default:
		return nil
	}
	ip := net.IP(C.GoBytes(unsafe.Add(unsafe.Pointer(addr), off), C.int(size)))
	m := net.CIDRMask(size*8, size*8)
	if mask != nil {
		m = net.IPMask(C.GoBytes(unsafe.Add(unsafe.Pointer(mask), off), C.int(size)))
	}
	return &net.IPNet{IP: ip, Mask: m}
}
