package main

/*
#include <stddef.h>
#include <stdint.h>

typedef void (*tf_log_fn)(int32_t level, const char *msg, size_t len);

static void tf_call_log(tf_log_fn fn, int32_t level, const char *msg, size_t len) {
	fn(level, msg, len);
}
*/
import "C"

import (
	"fmt"
	"log"
	"regexp"
	"strings"
	"sync/atomic"
	"unsafe"

	"tailscale.com/types/logger"
)

// Log levels, numbered like Rust's log::Level.
const (
	levelError = 1
	levelWarn  = 2
	levelInfo  = 3
	levelDebug = 4
)

var (
	logFn    atomic.Pointer[C.tf_log_fn] // nil: logs are dropped
	logLevel atomic.Int32                // most verbose level the sink wants
)

func init() {
	// Go's standard logger (used here and there in tailscale) would write to stderr, which an
	// Android app does not have. Send it to the sink as well.
	log.SetFlags(0)
	log.SetOutput(stdLogWriter{})
}

func setLogger(fn C.tf_log_fn, maxLevel int32) {
	if fn == nil {
		logFn.Store(nil)
		return
	}
	logFn.Store(&fn)
	logLevel.Store(maxLevel)
}

func logEnabled(level int32) bool {
	return logFn.Load() != nil && level <= logLevel.Load()
}

// logf sends one line to the sink with secrets removed.
func logf(level int32, format string, args ...any) {
	if logEnabled(level) {
		emit(level, redact(fmt.Sprintf(format, args...), ""))
	}
}

// tsLogf is a tailscale logger at `level` that also removes `authKey` (the key of the node's
// current start, if any) from every line.
func tsLogf(level int32, authKey string) logger.Logf {
	return func(format string, args ...any) {
		if logEnabled(level) {
			emit(level, redact(fmt.Sprintf(format, args...), authKey))
		}
	}
}

func emit(level int32, msg string) {
	fn := logFn.Load()
	if fn == nil {
		return
	}
	msg = strings.TrimRight(msg, "\n")
	if msg == "" {
		return
	}
	b := []byte(msg)
	C.tf_call_log(*fn, C.int32_t(level), (*C.char)(unsafe.Pointer(unsafe.SliceData(b))), C.size_t(len(b)))
}

type stdLogWriter struct{}

func (stdLogWriter) Write(p []byte) (int, error) {
	if logEnabled(levelDebug) {
		emit(levelDebug, redact(string(p), ""))
	}
	return len(p), nil
}

var (
	// Tailscale (tskey-auth-…, tskey-client-…) and Headscale (hskey-auth-…) keys.
	keyPattern = regexp.MustCompile(`\b(tskey|hskey)-[A-Za-z0-9_-]+`)
	// The path and query of a URL can be a secret (sign-in URLs: /a/<id>, /register/<id>).
	urlPattern = regexp.MustCompile(`\b(https?://[^/\s"'<>]+)/[^\s"'<>]+`)
)

// redact removes auth keys and the paths of URLs from a log line, keeping the hosts.
func redact(s, authKey string) string {
	if authKey != "" {
		s = strings.ReplaceAll(s, authKey, "[auth key]")
	}
	s = keyPattern.ReplaceAllString(s, "$1-[redacted]")
	return urlPattern.ReplaceAllString(s, "$1/[redacted]")
}
