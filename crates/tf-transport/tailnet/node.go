package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

var (
	nodesMu sync.Mutex
	nodes   = map[int64]*node{}
	lastID  int64
)

func newNode() int64 {
	nodesMu.Lock()
	defer nodesMu.Unlock()
	lastID++
	nodes[lastID] = &node{changed: make(chan struct{}), status: nodeStatus{State: stateStopped}}
	return lastID
}

func lookup[H ~int64](h H) (*node, error) {
	nodesMu.Lock()
	defer nodesMu.Unlock()
	if n := nodes[int64(h)]; n != nil {
		return n, nil
	}
	return nil, &apiError{codeInvalid, fmt.Sprintf("no tailnet node %d", h)}
}

func takeNode(h int64) *node {
	nodesMu.Lock()
	defer nodesMu.Unlock()
	n := nodes[h]
	delete(nodes, h)
	return n
}

// States as tf-transport names them (NodeState).
const (
	stateStopped          = "Stopped"
	stateStarting         = "Starting"
	stateNeedsLogin       = "NeedsLogin"
	stateNeedsMachineAuth = "NeedsMachineAuth"
	stateRunning          = "Running"
)

func stateName(s ipn.State) string {
	switch s {
	case ipn.NeedsLogin:
		return stateNeedsLogin
	case ipn.NeedsMachineAuth:
		return stateNeedsMachineAuth
	case ipn.Running:
		return stateRunning
	case ipn.Stopped:
		return stateStopped
	default: // NoState, Starting, InUseOtherUser (Windows only)
		return stateStarting
	}
}

// nodeStatus is the JSON tf-transport reads into NodeStatus.
type nodeStatus struct {
	Seq            uint64   `json:"seq"`
	State          string   `json:"state"`
	AuthURL        string   `json:"authUrl,omitempty"`
	Tailnet        string   `json:"tailnet,omitempty"`
	MagicDNSSuffix string   `json:"magicDnsSuffix,omitempty"`
	DNSName        string   `json:"dnsName,omitempty"`
	IPs            []string `json:"ips"`
	User           string   `json:"user,omitempty"`
	Tags           []string `json:"tags"`
	KeyExpiryMs    *int64   `json:"keyExpiryMs,omitempty"`
	Expired        bool     `json:"expired"`
	Error          string   `json:"error,omitempty"`
}

func (s nodeStatus) json() []byte {
	if s.IPs == nil {
		s.IPs = []string{}
	}
	if s.Tags == nil {
		s.Tags = []string{}
	}
	b, _ := json.Marshal(s)
	return b
}

func (s nodeStatus) sameAs(o nodeStatus) bool {
	s.Seq, o.Seq = 0, 0
	return string(s.json()) == string(o.json())
}

// fill takes the node's identity from a LocalAPI status (all of it: a signed-out node has none).
func (s *nodeStatus) fill(st *ipnstate.Status) {
	s.State = backendState(st)
	if st.AuthURL != "" {
		s.AuthURL = st.AuthURL
	}
	s.Tailnet, s.MagicDNSSuffix = "", st.MagicDNSSuffix
	if t := st.CurrentTailnet; t != nil {
		s.Tailnet = t.Name
		if t.MagicDNSSuffix != "" {
			s.MagicDNSSuffix = t.MagicDNSSuffix
		}
	}
	ips := slices.Clone(st.TailscaleIPs)
	slices.SortStableFunc(ips, func(a, b netip.Addr) int { // IPv4 first
		switch {
		case a.Is4() == b.Is4():
			return 0
		case a.Is4():
			return -1
		default:
			return 1
		}
	})
	s.IPs = s.IPs[:0]
	for _, ip := range ips {
		s.IPs = append(s.IPs, ip.String())
	}
	s.DNSName, s.User, s.Tags, s.KeyExpiryMs, s.Expired = "", "", nil, nil, false
	if self := st.Self; self != nil {
		s.DNSName = strings.TrimSuffix(self.DNSName, ".")
		if self.Tags != nil && self.Tags.Len() > 0 {
			s.Tags = self.Tags.AsSlice()
		} else if u, ok := st.User[self.UserID]; ok {
			s.User = u.LoginName
		}
		if self.KeyExpiry != nil && !self.KeyExpiry.IsZero() {
			ms := self.KeyExpiry.UnixMilli()
			s.KeyExpiryMs = &ms
		}
		s.Expired = self.Expired
	}
}

func backendState(st *ipnstate.Status) string {
	s, _ := ipn.StateFromString(st.BackendState)
	return stateName(s)
}

type startOpts struct {
	dir, hostname, controlURL string
}

// node is one embedded Tailscale node. Its status (and seq) lives across restarts.
type node struct {
	op sync.Mutex // serializes start, stop, login and logout

	mu      sync.Mutex
	run     *run // the running server, or nil
	status  nodeStatus
	changed chan struct{} // closed and replaced on every status change
}

// run is one start of a node: a tsnet.Server, which cannot be restarted once closed.
type run struct {
	srv     *tsnet.Server
	lc      *local.Client
	opts    startOpts
	withKey bool // started with an auth key
	ctx     context.Context
	cancel  context.CancelFunc
	watched chan struct{} // closed when the IPN bus watcher has returned

	mu      sync.Mutex
	bridges map[*bridge]struct{}
	closed  bool
}

func (n *node) current() *run {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.run
}

// update changes the status if r (nil: no run) is still the node's run, bumping seq on a change.
func (n *node) update(r *run, f func(*nodeStatus)) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.run != r {
		return
	}
	s := n.status
	s.IPs, s.Tags = slices.Clone(s.IPs), slices.Clone(s.Tags)
	f(&s)
	if s.sameAs(n.status) {
		return
	}
	s.Seq = n.status.Seq + 1
	n.status = s
	close(n.changed)
	n.changed = make(chan struct{})
}

func (n *node) nextStatus(after uint64, wait time.Duration) nodeStatus {
	deadline := time.Now().Add(wait)
	for {
		n.mu.Lock()
		s, changed := n.status, n.changed
		n.mu.Unlock()
		left := time.Until(deadline)
		if s.Seq > after || left <= 0 {
			return s
		}
		t := time.NewTimer(left)
		select {
		case <-changed:
		case <-t.C:
		}
		t.Stop()
	}
}

func (n *node) start(o startOpts, authKey string) error {
	if o.dir == "" {
		return &apiError{codeInvalid, "no state directory"}
	}
	if o.hostname == "" {
		o.hostname = "teleflock" // tsnet would name the device after the executable (app_process64 on Android)
	}
	n.op.Lock()
	defer n.op.Unlock()
	n.stopLocked()
	return n.startLocked(o, authKey)
}

func (n *node) startLocked(o startOpts, authKey string) error {
	r := &run{opts: o, withKey: authKey != "", watched: make(chan struct{}), bridges: map[*bridge]struct{}{}}
	r.ctx, r.cancel = context.WithCancel(context.Background())
	srv := &tsnet.Server{
		Dir:        o.dir,
		Hostname:   o.hostname,
		ControlURL: o.controlURL,
		AuthKey:    authKey,
		// tsnet's own messages are for developers too (and repeat the sign-in URL every 5 s).
		UserLogf: tsLogf(levelDebug, authKey),
	}
	if logEnabled(levelDebug) {
		srv.Logf = tsLogf(levelDebug, authKey)
	}
	n.update(nil, func(s *nodeStatus) { s.State, s.AuthURL, s.Error = stateStarting, "", "" })
	if err := srv.Start(); err != nil {
		srv.Close() // releases what the failed start set up
		r.cancel()
		logf(levelWarn, "tailnet: start failed: %v", err)
		n.update(nil, func(s *nodeStatus) { s.State, s.Error = stateStopped, err.Error() })
		return &apiError{codeUnavailable, err.Error()}
	}
	srv.AuthKey = "" // tsnet passed it on during Start; nothing reads it later
	r.srv = srv
	r.lc, _ = srv.LocalClient() // cannot fail once Start succeeded
	n.mu.Lock()
	n.run = r
	n.mu.Unlock()
	go n.watch(r)
	return nil
}

func (n *node) stop() {
	n.op.Lock()
	defer n.op.Unlock()
	n.stopLocked()
}

// stopLocked closes the current run and waits until its goroutines are gone.
func (n *node) stopLocked() {
	n.mu.Lock()
	r := n.run
	n.run = nil
	n.mu.Unlock()
	if r == nil {
		return
	}
	r.cancel()
	r.closeBridges()
	r.srv.Close()
	<-r.watched
	r.waitBridges()
	n.update(nil, func(s *nodeStatus) { s.State, s.AuthURL = stateStopped, "" })
}

// watch follows the IPN bus into the status until the run stops.
func (n *node) watch(r *run) {
	defer close(r.watched)
	for r.ctx.Err() == nil {
		w, err := r.lc.WatchIPNBus(r.ctx, ipn.NotifyInitialState|ipn.NotifyInitialStatus)
		if err != nil {
			if r.ctx.Err() == nil {
				logf(levelDebug, "tailnet: watching the IPN bus: %v", err)
			}
		} else {
			for {
				nf, err := w.Next()
				if err != nil {
					break
				}
				n.apply(r, &nf)
			}
			w.Close()
		}
		select {
		case <-r.ctx.Done():
		case <-time.After(time.Second):
		}
	}
}

func (n *node) apply(r *run, nf *ipn.Notify) {
	st := nf.InitialStatus
	if st == nil && (nf.State != nil || nf.LoginFinished != nil || nf.SelfChange != nil || nf.BrowseToURL != nil) {
		ctx, cancel := context.WithTimeout(r.ctx, 10*time.Second)
		st, _ = r.lc.StatusWithoutPeers(ctx)
		cancel()
	}
	n.update(r, func(s *nodeStatus) {
		if nf.State != nil {
			s.State = stateName(*nf.State)
		}
		if nf.BrowseToURL != nil {
			s.AuthURL = *nf.BrowseToURL
		}
		if nf.ErrMessage != nil {
			s.Error = *nf.ErrMessage
		}
		if nf.LoginFinished != nil {
			s.AuthURL, s.Error = "", ""
		}
		if st != nil {
			s.fill(st)
		}
		if s.State == stateRunning {
			s.AuthURL, s.Error = "", ""
		}
	})
}

func (n *node) login() error {
	n.op.Lock()
	defer n.op.Unlock()
	r := n.current()
	if r == nil {
		return &apiError{codeNotReady, stateStopped}
	}
	if r.withKey {
		// The control client of this run keeps the auth key and would sign in with it again;
		// a run without it asks for a sign-in URL.
		o := r.opts
		n.stopLocked()
		if err := n.startLocked(o, ""); err != nil {
			return err
		}
		r = n.current()
	}
	n.update(r, func(s *nodeStatus) { s.Error = "" })
	ctx, cancel := context.WithTimeout(r.ctx, 20*time.Second)
	defer cancel()
	if err := r.lc.StartLoginInteractive(ctx); err != nil {
		return &apiError{codeFailed, fmt.Sprintf("could not start the sign-in: %v", err)}
	}
	return nil
}

func (n *node) logout() error {
	n.op.Lock()
	defer n.op.Unlock()
	r := n.current()
	if r == nil {
		return &apiError{codeNotReady, stateStopped}
	}
	ctx, cancel := context.WithTimeout(r.ctx, 20*time.Second)
	st, err := r.lc.StatusWithoutPeers(ctx)
	if err == nil && st.HaveNodeKey {
		err = r.lc.Logout(ctx)
	}
	cancel()
	n.stopLocked()
	if err != nil {
		return &apiError{codeFailed, fmt.Sprintf("the coordination server did not confirm the sign-out: %v", err)}
	}
	return nil
}

func (n *node) networkChanged() {
	r := n.current()
	if r == nil {
		return
	}
	if sys := r.srv.Sys(); sys != nil {
		if nm, ok := sys.NetMon.GetOK(); ok && nm != nil {
			nm.InjectEvent()
		}
	}
}

// resolve finds host in the netmap: a MagicDNS name (short, or full with or without the
// trailing dot) or a tailnet address. Never the system resolver.
func (n *node) resolve(host string) (netip.Addr, error) {
	r := n.current()
	if r == nil {
		return netip.Addr{}, &apiError{codeNotReady, stateStopped}
	}
	ctx, cancel := context.WithTimeout(r.ctx, 10*time.Second)
	defer cancel()
	st, err := r.lc.Status(ctx)
	if err != nil {
		if r.ctx.Err() != nil {
			return netip.Addr{}, &apiError{codeNotReady, stateStopped}
		}
		return netip.Addr{}, &apiError{codeFailed, fmt.Sprintf("reading the netmap: %v", err)}
	}
	if state := backendState(st); state != stateRunning {
		return netip.Addr{}, &apiError{codeNotReady, state}
	}
	if ip, ok := lookupPeer(st, host); ok {
		return ip, nil
	}
	tailnet := ""
	if st.CurrentTailnet != nil {
		tailnet = st.CurrentTailnet.Name
	}
	return netip.Addr{}, &apiError{codeUnknownHost, tailnet}
}

// lookupPeer matches host against the peers' addresses and MagicDNS names: a full name first,
// then a short name in this node's tailnet, then in tailnets that share devices with it.
func lookupPeer(st *ipnstate.Status, host string) (netip.Addr, bool) {
	host = strings.TrimSuffix(strings.TrimSpace(host), ".")
	if host == "" {
		return netip.Addr{}, false
	}
	if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		ip = ip.Unmap()
		for _, p := range st.Peer {
			if slices.Contains(p.TailscaleIPs, ip) {
				return ip, true
			}
		}
		return netip.Addr{}, false
	}
	var own, shared *ipnstate.PeerStatus
	suffix := "." + st.MagicDNSSuffix + "."
	for _, p := range st.Peer {
		name := p.DNSName
		if name == "" || len(p.TailscaleIPs) == 0 {
			continue
		}
		if strings.EqualFold(strings.TrimSuffix(name, "."), host) {
			return peerAddr(p), true
		}
		base, _, _ := strings.Cut(name, ".")
		if !strings.EqualFold(base, host) {
			continue
		}
		if st.MagicDNSSuffix != "" && strings.HasSuffix(strings.ToLower(name), strings.ToLower(suffix)) {
			own = p
		} else if shared == nil {
			shared = p
		}
	}
	if own != nil {
		return peerAddr(own), true
	}
	if shared != nil {
		return peerAddr(shared), true
	}
	return netip.Addr{}, false
}

// peerAddr is the peer's IPv4 tailnet address, else its first one.
func peerAddr(p *ipnstate.PeerStatus) netip.Addr {
	for _, ip := range p.TailscaleIPs {
		if ip.Is4() {
			return ip
		}
	}
	return p.TailscaleIPs[0]
}

// dial connects to host:port through the tailnet and hands the connection over as a socket.
// While the node is still starting it waits (up to timeout) for it to run.
func (n *node) dial(host string, port uint16, timeout time.Duration) (int, netip.Addr, error) {
	deadline := time.Now().Add(timeout)
	for {
		n.mu.Lock()
		state, changed := n.status.State, n.changed
		n.mu.Unlock()
		if state == stateRunning {
			break
		}
		left := time.Until(deadline)
		if state != stateStarting || left <= 0 {
			return -1, netip.Addr{}, &apiError{codeNotReady, state}
		}
		t := time.NewTimer(left)
		select {
		case <-changed:
		case <-t.C:
		}
		t.Stop()
	}
	ip, err := n.resolve(host)
	if err != nil {
		return -1, netip.Addr{}, err
	}
	r := n.current()
	if r == nil {
		return -1, netip.Addr{}, &apiError{codeNotReady, stateStopped}
	}
	ctx, cancel := context.WithDeadline(r.ctx, deadline)
	defer cancel()
	c, err := r.srv.Dial(ctx, "tcp", netip.AddrPortFrom(ip, port).String())
	if err != nil {
		switch {
		case r.ctx.Err() != nil:
			return -1, ip, &apiError{codeNotReady, stateStopped}
		case errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil:
			return -1, ip, &apiError{codeTimeout, err.Error()}
		case strings.Contains(err.Error(), "refused"):
			return -1, ip, &apiError{codeRefused, err.Error()}
		default:
			return -1, ip, &apiError{codeDial, err.Error()}
		}
	}
	fd, err := r.bridge(c)
	if err != nil {
		return -1, ip, err
	}
	return fd, ip, nil
}
