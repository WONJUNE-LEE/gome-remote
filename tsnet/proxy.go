package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"time"
)

type dialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

const (
	dialLimit = 30 * time.Second
	// A TCP connect inside the node resends its SYN at 1, 3, 7 and 15 s. While the path is
	// still coming up (right after start or a network change) a fresh dial gets through
	// sooner than the next resend.
	dialAttempt = 3 * time.Second
	// Right after Running, MagicDNS may not know the gateway's name yet.
	lookupLimit = 5 * time.Second
	lookupPause = 250 * time.Millisecond
)

// proxy is the loopback HTTP proxy the app's window uses. It serves CONNECT to the
// configured gateway and refuses everything else.
type proxy struct {
	dial    dialFunc
	gateway atomic.Value // string, normalised "host:port"
}

func normalise(hostport string) string {
	host, port, err := net.SplitHostPort(hostport)
	if err != nil {
		return ""
	}
	return net.JoinHostPort(strings.TrimSuffix(strings.ToLower(host), "."), port)
}

func (p *proxy) setGateway(hostport string) { p.gateway.Store(normalise(hostport)) }

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		http.Error(w, "only CONNECT", http.StatusMethodNotAllowed)
		return
	}
	gateway := p.gateway.Load().(string)
	if gateway == "" || normalise(r.Host) != gateway {
		http.Error(w, "not the gateway", http.StatusForbidden)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), dialLimit)
	defer cancel()
	up, err := dialGateway(ctx, p.dial, gateway)
	if err != nil {
		logf("proxy: %v", err)
		http.Error(w, "gateway unreachable", http.StatusBadGateway)
		return
	}
	defer up.Close()
	down, buffered, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return
	}
	defer down.Close()
	if _, err := io.WriteString(down, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	done := make(chan struct{}, 2)
	go func() {
		io.Copy(up, buffered) // starts with what the client sent right after the request
		done <- struct{}{}
	}()
	go func() {
		io.Copy(down, up)
		done <- struct{}{}
	}()
	<-done
}

func dialGateway(ctx context.Context, dial dialFunc, addr string) (net.Conn, error) {
	lookupEnd := time.Now().Add(lookupLimit)
	for {
		attempt, cancel := context.WithTimeout(ctx, dialAttempt)
		conn, err := dial(attempt, "tcp", addr)
		slow := attempt.Err() != nil
		cancel()
		if err == nil || ctx.Err() != nil {
			return conn, err
		}
		if slow {
			continue
		}
		var dns *net.DNSError
		unknown := errors.As(err, &dns) || strings.Contains(err.Error(), "no such host")
		if !unknown || time.Now().After(lookupEnd) {
			return nil, err
		}
		time.Sleep(lookupPause)
	}
}
