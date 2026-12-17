package main

import (
	"net"
	"slices"
	"testing"
)

// The getifaddrs list that netmon uses on Android must say what net.Interfaces says where that
// works (Linux): names, indexes, flags, MTUs and addresses.
func TestGetifaddrsMatchesNetInterfaces(t *testing.T) {
	got, err := getifaddrsInterfaces()
	if err != nil {
		t.Fatal(err)
	}
	want, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]net.Interface{}
	for _, w := range want {
		byName[w.Name] = w
	}
	if len(got) == 0 {
		t.Fatal("no interfaces")
	}
	for _, g := range got {
		w, ok := byName[g.Name]
		if !ok {
			t.Errorf("%s: not in net.Interfaces", g.Name)
			continue
		}
		if g.Index != w.Index || g.Flags != w.Flags || g.MTU != w.MTU {
			t.Errorf("%s: index %d flags %v mtu %d; net.Interfaces: %d %v %d", g.Name, g.Index, g.Flags, g.MTU, w.Index, w.Flags, w.MTU)
		}
		wantAddrs, err := w.Addrs()
		if err != nil {
			t.Fatal(err)
		}
		var ga, wa []string
		for _, a := range g.AltAddrs {
			ga = append(ga, a.String())
		}
		for _, a := range wantAddrs {
			wa = append(wa, a.String())
		}
		slices.Sort(ga)
		slices.Sort(wa)
		if !slices.Equal(ga, wa) {
			t.Errorf("%s: addresses %v; net.Interfaces: %v", g.Name, ga, wa)
		}
	}
}
