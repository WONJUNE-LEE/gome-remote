package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/net/tsaddr"
)

const (
	relayDialLimit = 5 * time.Second
	// A key frame arrives as one burst; a default socket buffer could drop part of it.
	relayBuffer = 4 << 20
	// A read error (for example "port unreachable" from an earlier send) does not end a
	// relay; only closing it does. The pause keeps a lasting error from spinning.
	relayErrorPause = 10 * time.Millisecond
)

func relayTarget(ip string, port uint16) (string, error) {
	addr, err := netip.ParseAddr(ip)
	if err != nil || port == 0 || !tsaddr.IsTailscaleIP(addr) {
		return "", errors.New("not a tailnet address")
	}
	return netip.AddrPortFrom(addr, port).String(), nil
}

// relaySlot holds the one open relay; opening a new one closes the previous one.
type relaySlot struct {
	dial    dialFunc
	mu      sync.Mutex
	current *relay
}

func (s *relaySlot) open(ip string, port uint16) (int, error) {
	target, err := relayTarget(ip, port)
	if err != nil {
		return 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.current != nil {
		s.current.close()
		s.current = nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), relayDialLimit)
	defer cancel()
	remote, err := s.dial(ctx, "udp", target)
	if err != nil {
		return 0, err
	}
	local, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		remote.Close()
		return 0, err
	}
	local.SetReadBuffer(relayBuffer)
	local.SetWriteBuffer(relayBuffer)
	s.current = &relay{local: local, remote: remote}
	go s.current.outbound()
	go s.current.inbound()
	return local.LocalAddr().(*net.UDPAddr).Port, nil
}

// relay forwards datagrams between a loopback socket and one tailnet address. What comes
// back goes to whoever sent to the loopback socket last.
type relay struct {
	local  *net.UDPConn
	remote net.Conn
	sender atomic.Pointer[netip.AddrPort]
	closed atomic.Bool
}

func (r *relay) close() {
	r.closed.Store(true)
	r.local.Close()
	r.remote.Close()
}

func (r *relay) outbound() {
	buf := make([]byte, 64<<10)
	for {
		n, from, err := r.local.ReadFromUDPAddrPort(buf)
		if r.closed.Load() {
			return
		}
		if err != nil {
			time.Sleep(relayErrorPause)
			continue
		}
		r.sender.Store(&from)
		r.remote.Write(buf[:n])
	}
}

func (r *relay) inbound() {
	buf := make([]byte, 64<<10)
	for {
		n, err := r.remote.Read(buf)
		if r.closed.Load() {
			return
		}
		if err != nil {
			time.Sleep(relayErrorPause)
			continue
		}
		if to := r.sender.Load(); to != nil {
			r.local.WriteToUDPAddrPort(buf[:n], *to)
		}
	}
}
