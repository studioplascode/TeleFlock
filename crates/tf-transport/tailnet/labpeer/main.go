// labpeer is the far end of the tailnet lab (scripts/lab/tailnet/lab.sh): a tsnet node that signs
// in with the pre-auth key in $TS_AUTHKEY and forwards its tailnet port 22 to a local SSH server.
// It prints "ready <tailnet IPv4>" once it runs, and exits when stdin closes.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"time"

	"tailscale.com/tsnet"
)

func main() {
	control := flag.String("control", "", "coordination server URL")
	dir := flag.String("dir", "", "state directory")
	hostname := flag.String("hostname", "labpeer", "device name")
	forward := flag.String("forward", "", "host:port that tailnet port 22 forwards to")
	flag.Parse()

	s := &tsnet.Server{Dir: *dir, Hostname: *hostname, ControlURL: *control, Logf: log.Printf}
	defer s.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	st, err := s.Up(ctx)
	cancel()
	if err != nil {
		log.Fatalf("up: %v", err)
	}
	ln, err := s.Listen("tcp", ":22")
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	ip4, _ := s.TailscaleIPs()
	fmt.Printf("ready %s %s\n", ip4, st.Self.DNSName)

	go func() {
		io.Copy(io.Discard, os.Stdin)
		s.Close()
		os.Exit(0)
	}()
	for {
		c, err := ln.Accept()
		if err != nil {
			log.Fatalf("accept: %v", err)
		}
		go func() {
			defer c.Close()
			up, err := net.Dial("tcp", *forward)
			if err != nil {
				log.Printf("forward: %v", err)
				return
			}
			defer up.Close()
			done := make(chan struct{})
			go func() {
				io.Copy(up, c)
				up.(*net.TCPConn).CloseWrite()
				close(done)
			}()
			io.Copy(c, up)
			if cw, ok := c.(interface{ CloseWrite() error }); ok {
				cw.CloseWrite()
			}
			<-done
		}()
	}
}
