package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestProxyReachesOnlyTheGateway(t *testing.T) {
	var dialled []string
	p := &proxy{dial: func(_ context.Context, network, addr string) (net.Conn, error) {
		dialled = append(dialled, network+" "+addr)
		here, there := net.Pipe()
		go io.Copy(there, there) // echo
		return here, nil
	}}
	p.setGateway("Server.Example.ts.net:8450")
	srv := httptest.NewServer(p)
	defer srv.Close()

	// request sends one request with early data behind it.
	request := func(line, early string) (int, *bufio.Reader, net.Conn) {
		c, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(5 * time.Second))
		fmt.Fprintf(c, "%s HTTP/1.1\r\nHost: x\r\n\r\n%s", line, early)
		r := bufio.NewReader(c)
		res, err := http.ReadResponse(r, &http.Request{Method: "CONNECT"})
		if err != nil {
			t.Fatal(line, err)
		}
		return res.StatusCode, r, c
	}
	for line, want := range map[string]int{
		"CONNECT server.example.ts.net:443":            403,
		"CONNECT other.example.ts.net:8450":            403,
		"CONNECT 100.64.0.10:8450":                     403,
		"CONNECT server.example.ts.net.evil.test:8450": 403,
		"GET http://server.example.ts.net:8450/":       405,
	} {
		got, _, c := request(line, "")
		c.Close()
		if got != want {
			t.Errorf("%s: %d, want %d", line, got, want)
		}
	}
	if len(dialled) != 0 {
		t.Fatalf("refused requests were dialled: %v", dialled)
	}

	got, r, c := request("CONNECT SERVER.example.ts.net.:8450", "early")
	defer c.Close()
	io.WriteString(c, " late")
	echo := make([]byte, len("early late"))
	if _, err := io.ReadFull(r, echo); got != 200 || err != nil || string(echo) != "early late" {
		t.Fatalf("tunnel: %d %q %v", got, echo, err)
	}
	if strings.Join(dialled, ",") != "tcp server.example.ts.net:8450" {
		t.Fatalf("dialled %v", dialled)
	}
}

func TestRelayTarget(t *testing.T) {
	for _, c := range []struct {
		ip   string
		port uint16
		want string
	}{
		{"100.64.0.1", 5000, "100.64.0.1:5000"},
		{"100.127.255.254", 1, "100.127.255.254:1"},
		{"fd7a:115c:a1e0::1234", 5000, "[fd7a:115c:a1e0::1234]:5000"},
		{"100.64.0.1", 0, ""},
		{"100.63.255.255", 5000, ""},
		{"100.128.0.1", 5000, ""},
		{"127.0.0.1", 5000, ""},
		{"192.168.0.5", 5000, ""},
		{"fd7a:115c:a1e1::1", 5000, ""},
		{"server.example.ts.net", 5000, ""},
	} {
		got, err := relayTarget(c.ip, c.port)
		if got != c.want || (err == nil) != (c.want != "") {
			t.Errorf("%s port %d: %q, %v", c.ip, c.port, got, err)
		}
	}
}

func TestRelayForwardsBothWaysAndHasOneSlot(t *testing.T) {
	agent, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer agent.Close()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := agent.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			agent.WriteToUDPAddrPort(append([]byte("re:"), buf[:n]...), from)
		}
	}()
	s := &relaySlot{dial: func(_ context.Context, _, addr string) (net.Conn, error) {
		if addr != "100.64.0.10:5000" {
			t.Errorf("dialled %s", addr)
		}
		return net.Dial("udp4", agent.LocalAddr().String())
	}}
	open := func() net.Conn {
		t.Helper()
		port, err := s.open("100.64.0.10", 5000)
		if err != nil {
			t.Fatal(err)
		}
		c, err := net.Dial("udp4", fmt.Sprintf("127.0.0.1:%d", port))
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(5 * time.Second))
		return c
	}
	exchange := func(c net.Conn, text string) {
		t.Helper()
		buf := make([]byte, 2048)
		io.WriteString(c, text)
		if n, err := c.Read(buf); err != nil || string(buf[:n]) != "re:"+text {
			t.Fatalf("%q, %v", buf[:n], err)
		}
	}

	a := open()
	defer a.Close()
	b, err := net.Dial("udp4", a.RemoteAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	b.SetDeadline(time.Now().Add(5 * time.Second))
	exchange(a, "one")
	exchange(b, "two") // replies follow the last sender
	exchange(a, "three")

	old := s.current
	c := open()
	defer c.Close()
	if !old.closed.Load() {
		t.Fatal("the previous relay is still open")
	}
	exchange(c, "four")
}
