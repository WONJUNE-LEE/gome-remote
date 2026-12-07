// Command gome-remote-tsnet is the desktop app's own Tailscale node. It joins the tailnet
// with an interactive login, opens a loopback HTTP CONNECT proxy that reaches only the
// configured gateway, and relays one UDP flow (the Mac agent's media) on request.
//
// Protocol, one JSON object per line. First stdin line: {stateDir, hostname, gateway}.
// Later stdin lines: {gateway} changes the proxy's target, {id, ip, port} opens a relay and
// is answered with {id, port} or {id, error}. Every other stdout line is the node's state:
// {state, authUrl, proxyPort, error}. The end of stdin ends the process, so it never
// outlives the app. Logs go to stderr.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
)

type config struct {
	StateDir string `json:"stateDir"`
	Hostname string `json:"hostname"`
	Gateway  string `json:"gateway"` // "host:port"
}

type command struct {
	Gateway string `json:"gateway"`
	ID      int    `json:"id"`
	IP      string `json:"ip"`
	Port    uint16 `json:"port"`
}

type relayReply struct {
	ID    int    `json:"id"`
	Port  int    `json:"port,omitempty"`
	Error string `json:"error,omitempty"`
}

type stateLine struct {
	State     string `json:"state"` // an ipn.State name, or "Error"
	AuthURL   string `json:"authUrl"`
	ProxyPort int    `json:"proxyPort"`
	Error     string `json:"error"`
}

const (
	pollEvery = 500 * time.Millisecond
	// tsnet asks for a login URL itself when it starts. A node whose key expires later (or
	// that was removed from the tailnet) stays in NeedsLogin without one until asked.
	loginKickAfter = 15 * time.Second
)

var authPath = regexp.MustCompile(`/a/\S+`)

func logf(format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	if strings.Contains(line, "[v1]") || strings.Contains(line, "[v2]") {
		return
	}
	// The login URL is for the user's browser only, not for a log.
	line = authPath.ReplaceAllString(line, "/a/...")
	fmt.Fprintln(os.Stderr, "[tsnet] "+strings.TrimSpace(line))
}

var stdout sync.Mutex

func emit(v any) {
	b, _ := json.Marshal(v)
	stdout.Lock()
	defer stdout.Unlock()
	fmt.Println(string(b))
}

func main() {
	if err := run(); err != nil {
		logf("%v", err)
		emit(stateLine{State: "Error", Error: err.Error()})
		os.Exit(1)
	}
}

func run() error {
	in := bufio.NewScanner(os.Stdin)
	if !in.Scan() {
		return nil
	}
	var cfg config
	if err := json.Unmarshal(in.Bytes(), &cfg); err != nil {
		return fmt.Errorf("config: %w", err)
	}

	// Interactive login only: a tagged node has no user, and Tailscale Serve would then send
	// the gateway no login. tsnet would otherwise take a key from these variables.
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE"} {
		os.Unsetenv(name)
	}
	// No log upload to Tailscale, and its log state stays inside the state directory.
	logtail.Disable()
	envknob.SetNoLogsNoSupport()
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return err
	}
	os.Setenv("TS_LOGS_DIR", cfg.StateDir)

	node := &tsnet.Server{
		Dir:      cfg.StateDir,
		Hostname: cfg.Hostname,
		Logf:     logf,
		UserLogf: func(string, ...any) {}, // only repeats the login URL
	}
	if err := node.Start(); err != nil {
		return err
	}
	client, err := node.LocalClient()
	if err != nil {
		return err
	}

	p := &proxy{dial: node.Dial}
	p.setGateway(cfg.Gateway)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	go http.Serve(ln, p)
	go watchState(client, ln.Addr().(*net.TCPAddr).Port)

	relays := &relaySlot{dial: node.Dial}
	for in.Scan() {
		var c command
		if err := json.Unmarshal(in.Bytes(), &c); err != nil {
			logf("command: %v", err)
			continue
		}
		if c.Gateway != "" {
			p.setGateway(c.Gateway)
			continue
		}
		// Not inline: a dial waits while the node is not running, and the end of stdin must
		// be seen at once.
		go func() {
			port, err := relays.open(c.IP, c.Port)
			if err != nil {
				emit(relayReply{ID: c.ID, Error: err.Error()})
				return
			}
			emit(relayReply{ID: c.ID, Port: port})
		}()
	}
	return nil
}

// watchState prints the node's state whenever it changes.
func watchState(client *local.Client, proxyPort int) {
	var last stateLine
	lastOK := time.Now() // when the node last was not waiting for a login URL
	for ; ; time.Sleep(pollEvery) {
		now := readState(client)
		now.ProxyPort = proxyPort
		if now != last {
			last = now
			emit(now)
		}
		if now.State != ipn.NeedsLogin.String() || now.AuthURL != "" {
			lastOK = time.Now()
		} else if time.Since(lastOK) >= loginKickAfter {
			lastOK = time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), loginKickAfter)
			if err := client.StartLoginInteractive(ctx); err != nil {
				logf("login: %v", err)
			}
			cancel()
		}
	}
}

func readState(client *local.Client) stateLine {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	st, err := client.StatusWithoutPeers(ctx)
	if err != nil {
		return stateLine{State: "Error", Error: err.Error()}
	}
	if st.BackendState == ipn.NoState.String() {
		return stateLine{State: ipn.Starting.String()}
	}
	return stateLine{State: st.BackendState, AuthURL: st.AuthURL}
}
