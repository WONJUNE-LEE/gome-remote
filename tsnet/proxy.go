package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync/atomic"
	"time"

	"tailscale.com/client/local"
)

// dialFunc dials inside the node's own network stack. tsnet's Server.Dial is not used: for an
// address that is not a peer it goes out through the operating system, and so through a
// Tailscale installed on the device.
type dialFunc func(ctx context.Context, addr netip.AddrPort) (net.Conn, error)

const (
	dialLimit = 30 * time.Second
	// Measured on a tsnet node in another app of the owner: after a network change a connect
	// waited 7 to 15 s for its next SYN resend; a fresh dial gets through sooner.
	dialAttempt = 3 * time.Second
)

// proxy is the loopback HTTP proxy the app's window uses. It serves CONNECT to the
// configured gateway and refuses everything else.
type proxy struct {
	peers   *local.Client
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
	up, err := p.dialGateway(ctx, gateway)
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

func (p *proxy) dialGateway(ctx context.Context, gateway string) (net.Conn, error) {
	addr, err := p.peerAddr(ctx, gateway)
	if err != nil {
		return nil, err
	}
	for {
		attempt, cancel := context.WithTimeout(ctx, dialAttempt)
		conn, err := p.dial(attempt, addr)
		slow := attempt.Err() != nil
		cancel()
		if err == nil || ctx.Err() != nil || !slow {
			return conn, err
		}
	}
}

// peerAddr finds the gateway's address among the node's peers.
func (p *proxy) peerAddr(ctx context.Context, gateway string) (netip.AddrPort, error) {
	host, port, _ := net.SplitHostPort(gateway)
	st, err := p.peers.Status(ctx)
	if err != nil {
		return netip.AddrPort{}, err
	}
	for _, peer := range st.Peer {
		if strings.TrimSuffix(strings.ToLower(peer.DNSName), ".") == host && len(peer.TailscaleIPs) > 0 {
			return netip.ParseAddrPort(net.JoinHostPort(peer.TailscaleIPs[0].String(), port))
		}
	}
	return netip.AddrPort{}, errors.New("the gateway is not in this tailnet")
}
