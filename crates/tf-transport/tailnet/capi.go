// Package main is libtf_tailnet: embedded Tailscale nodes (tsnet with its in-process LocalAPI
// client) behind a small C API, for tf-transport's `tailnet` feature
// (crates/tf-transport/src/tailnet/embedded.rs). Built with -buildmode=c-shared by
// scripts/build-tailnet.sh.
//
// Every call may be made from any thread. Start, stop, login, logout, status waits and dials
// block; the caller makes them on threads that may block. Strings returned through `char **`
// are malloc'd: free them with tf_tailnet_free_string. Calls that can fail return one of the
// TF_* codes below with a message.
package main

/*
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

typedef void (*tf_log_fn)(int32_t level, const char *msg, size_t len);
*/
import "C"

import (
	"runtime"
	"time"
	"unsafe"
)

// Result codes, mirrored in embedded.rs.
const (
	codeOK          = 0
	codeNotReady    = 1 // message: the node's state (Stopped, Starting, NeedsLogin, NeedsMachineAuth)
	codeUnknownHost = 2 // message: the tailnet's name, or empty
	codeRefused     = 3 // the host refused the connection
	codeTimeout     = 4 // the connect timed out
	codeDial        = 5 // any other dial failure
	codeUnavailable = 6 // the node cannot start here
	codeFailed      = 7 // sign-in or sign-out failed
	codeInvalid     = 8 // bad handle or argument
)

type apiError struct {
	code int32
	msg  string
}

func (e *apiError) Error() string { return e.msg }

func main() {}

// tf_tailnet_set_logger routes every log line (secrets removed) up to maxLevel (1 error …
// 4 debug) to fn, which may be called from any thread. NULL stops logging.
//
//export tf_tailnet_set_logger
func tf_tailnet_set_logger(fn C.tf_log_fn, maxLevel C.int32_t) {
	setLogger(fn, int32(maxLevel))
}

// tf_tailnet_new returns the handle of a new, stopped node.
//
//export tf_tailnet_new
func tf_tailnet_new() C.int64_t {
	return C.int64_t(newNode())
}

// tf_tailnet_free stops the node and forgets its handle.
//
//export tf_tailnet_free
func tf_tailnet_free(h C.int64_t) {
	if n := takeNode(int64(h)); n != nil {
		n.stop()
	}
}

// tf_tailnet_start starts the node with its state in dir (restarting it if it runs). authKey
// and controlURL may be NULL; authKey is used for this start only.
//
//export tf_tailnet_start
func tf_tailnet_start(h C.int64_t, dir, hostname, authKey, controlURL *C.char, msg **C.char) C.int32_t {
	n, err := lookup(h)
	if err == nil {
		err = n.start(startOpts{dir: goString(dir), hostname: goString(hostname), controlURL: goString(controlURL)}, goString(authKey))
	}
	return result(err, msg)
}

// tf_tailnet_next_status waits until the status' seq is above after, or waitMs passed, and
// returns it as JSON in *out.
//
//export tf_tailnet_next_status
func tf_tailnet_next_status(h C.int64_t, after C.uint64_t, waitMs C.int64_t, out **C.char) C.int32_t {
	n, err := lookup(h)
	if err != nil {
		return result(err, out)
	}
	*out = C.CString(string(n.nextStatus(uint64(after), time.Duration(waitMs)*time.Millisecond).json()))
	return codeOK
}

// tf_tailnet_login starts an interactive sign-in; the URL arrives in the status.
//
//export tf_tailnet_login
func tf_tailnet_login(h C.int64_t, msg **C.char) C.int32_t {
	n, err := lookup(h)
	if err == nil {
		err = n.login()
	}
	return result(err, msg)
}

// tf_tailnet_logout signs the node out at the coordination server, then stops it.
//
//export tf_tailnet_logout
func tf_tailnet_logout(h C.int64_t, msg **C.char) C.int32_t {
	n, err := lookup(h)
	if err == nil {
		err = n.logout()
	}
	return result(err, msg)
}

// tf_tailnet_stop stops the node and returns once none of its goroutines runs.
//
//export tf_tailnet_stop
func tf_tailnet_stop(h C.int64_t) {
	if n, err := lookup(h); err == nil {
		n.stop()
	}
}

// tf_tailnet_resolve returns host's tailnet address in *out, from the netmap only.
//
//export tf_tailnet_resolve
func tf_tailnet_resolve(h C.int64_t, host *C.char, out **C.char) C.int32_t {
	n, err := lookup(h)
	if err != nil {
		return result(err, out)
	}
	ip, err := n.resolve(goString(host))
	if err != nil {
		return result(err, out)
	}
	*out = C.CString(ip.String())
	return codeOK
}

// tf_tailnet_dial connects to host:port through the tailnet. On success *fd is the caller's end
// of a CLOEXEC AF_UNIX stream socket carrying the connection (shutdown(SHUT_WR) half-closes)
// and *out the peer's tailnet address.
//
//export tf_tailnet_dial
func tf_tailnet_dial(h C.int64_t, host *C.char, port C.uint16_t, timeoutMs C.int64_t, fd *C.int32_t, out **C.char) C.int32_t {
	n, err := lookup(h)
	if err != nil {
		return result(err, out)
	}
	f, ip, err := n.dial(goString(host), uint16(port), time.Duration(timeoutMs)*time.Millisecond)
	if err != nil {
		return result(err, out)
	}
	*fd = C.int32_t(f)
	*out = C.CString(ip.String())
	return codeOK
}

// tf_tailnet_network_changed makes a running node re-check interfaces and paths now. It does not
// block.
//
//export tf_tailnet_network_changed
func tf_tailnet_network_changed(h C.int64_t) {
	if n, err := lookup(h); err == nil {
		n.networkChanged()
	}
}

// tf_tailnet_goroutines returns how many goroutines exist (tests check that stop leaves none).
//
//export tf_tailnet_goroutines
func tf_tailnet_goroutines() C.int64_t {
	return C.int64_t(runtime.NumGoroutine())
}

// tf_tailnet_stacks returns the stacks of all goroutines (for a test that found some left).
//
//export tf_tailnet_stacks
func tf_tailnet_stacks() *C.char {
	buf := make([]byte, 1<<20)
	return C.CString(string(buf[:runtime.Stack(buf, true)]))
}

//export tf_tailnet_free_string
func tf_tailnet_free_string(s *C.char) {
	C.free(unsafe.Pointer(s))
}

func goString(s *C.char) string {
	if s == nil {
		return ""
	}
	return C.GoString(s)
}

func result(err error, msg **C.char) C.int32_t {
	if err == nil {
		return codeOK
	}
	e, ok := err.(*apiError)
	if !ok {
		e = &apiError{codeFailed, err.Error()}
	}
	*msg = C.CString(e.msg)
	return C.int32_t(e.code)
}
