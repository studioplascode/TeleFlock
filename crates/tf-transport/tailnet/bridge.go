package main

import (
	"io"
	"net"
	"os"
	"sync"
	"syscall"
)

// bridge carries one tailnet connection to the caller over an AF_UNIX socket pair: the caller
// gets an ordinary file descriptor, and EOF and half-closes pass through both ways.
type bridge struct {
	tc   net.Conn      // the tailnet side (gVisor TCP)
	uc   *net.UnixConn // our end of the socket pair
	once sync.Once
	done chan struct{}
}

func (b *bridge) close() {
	b.once.Do(func() {
		b.tc.Close()
		b.uc.Close()
	})
}

// bridge wraps tc in a socket pair and returns the caller's end (CLOEXEC, blocking).
func (r *run) bridge(tc net.Conn) (int, error) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		tc.Close()
		return -1, &apiError{codeDial, "socketpair: " + err.Error()}
	}
	f := os.NewFile(uintptr(fds[1]), "tailnet")
	fc, err := net.FileConn(f) // a duplicate of fds[1], non-blocking for Go's poller
	f.Close()
	if err != nil {
		syscall.Close(fds[0])
		tc.Close()
		return -1, &apiError{codeDial, "socketpair: " + err.Error()}
	}
	b := &bridge{tc: tc, uc: fc.(*net.UnixConn), done: make(chan struct{})}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		b.close()
		syscall.Close(fds[0])
		return -1, &apiError{codeNotReady, stateStopped}
	}
	r.bridges[b] = struct{}{}
	r.mu.Unlock()
	go b.pump(r)
	return fds[0], nil
}

// pump copies both ways until both sides are done. An EOF half-closes the other side; an error
// closes everything.
func (b *bridge) pump(r *run) {
	defer func() {
		b.close()
		r.mu.Lock()
		delete(r.bridges, b)
		r.mu.Unlock()
		close(b.done)
	}()
	toApp := make(chan struct{})
	go func() {
		defer close(toApp)
		if _, err := io.Copy(b.uc, b.tc); err != nil {
			b.close()
			return
		}
		b.uc.CloseWrite()
	}()
	if _, err := io.Copy(b.tc, b.uc); err != nil {
		b.close()
	} else if cw, ok := b.tc.(interface{ CloseWrite() error }); !ok || cw.CloseWrite() != nil {
		b.close()
	}
	<-toApp
}

// closeBridges ends every connection of the run and refuses new ones.
func (r *run) closeBridges() {
	r.mu.Lock()
	r.closed = true
	bs := make([]*bridge, 0, len(r.bridges))
	for b := range r.bridges {
		bs = append(bs, b)
	}
	r.mu.Unlock()
	for _, b := range bs {
		b.close()
	}
}

// waitBridges waits until the pumps of closed connections have returned.
func (r *run) waitBridges() {
	r.mu.Lock()
	bs := make([]*bridge, 0, len(r.bridges))
	for b := range r.bridges {
		bs = append(bs, b)
	}
	r.mu.Unlock()
	for _, b := range bs {
		<-b.done
	}
}
