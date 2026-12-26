# Verification

This file is public. Evidence recorded here uses no tailnet login, device name or tailnet
IP; those stay in the owner's private handoff notes. Results for 0.1.x (the dedicated
account design) are in git history at the tag `legacy-dedicated-account`. The
implementation plan that preceded this tree was removed from it; it is in git history at
commit `529fe56`. The specification, `docs/redesign-spec.md`, and the README are the
documents.

## Automated checks

CI runs these on Linux, Windows and macOS (`.github/workflows/build.yml`), followed by
packaging. Socket, file-mode and `set-credential` tests run on POSIX and are skipped
on Windows, because the gateway is a Linux service.

```sh
bun run test      # bun test --parallel --timeout 30000 ./test
bun run check     # tsc --noEmit
bun run build     # vite build
```

- **Configuration (D3, D5)**, `test/config.test.js`: `allowedLogins` required and
  non-empty; legacy `token`, `port`, `listenHost` refused; `socketPath` absolute and at
  most 100 bytes; `devLogin` only with `http://127.0.0.1:<port>` and an allowed login;
  target and profile rules; no credentials in targets.
- **Credential store (D2)**, `test/credentials.test.js`: a missing file means none; a mode
  other than 600, a foreign owner, a symlink or malformed content is refused without
  echoing values; a rewritten file is picked up without a restart; a loosened mode
  degrades to "not ready"; an entry is accepted for an agent target only as
  `{agentToken}` and refused in the wrong shape (400); `setTargets` changes which entry shape
  `load()` accepts.
- **`set-credential` (D2)**, `test/set-credential.test.js`: RDP and VNC targets prompt for
  a user name and a password (an empty VNC user name stores the password only, and the
  8-character note applies to a password without a user name); UTF-8 split across chunks
  survives; a confirmation mismatch, empty value or early EOF writes nothing; no secret
  travels in argv; the configuration path is the first argument, or comes from
  `GOME_REMOTE_CONFIG` or the default location when only the target ID is given; piped
  input is refused; on a fake terminal, raw mode wraps only the password and confirmation
  prompts and is always restored, backspace deletes, arrow-key escape sequences are
  ignored, and Ctrl-C and Ctrl-D cancel without writing; the 1024 and 256 character
  limits and the 8-character note are tested on both sides of the boundary; the replacement is atomic and leaves no temporary file; a wrong-mode
  file is left untouched.
- **Device management (device-management design D1-D3)**, `test/targets.test.js`,
  `test/manage.test.js`: new IDs skip taken ones; a second Ubuntu target, deleting
  the last target and renaming an unknown ID are refused (409, 409, 404); an add with a key writes the target, a
  `gateway.json.prev` of mode 640 holding the old file, and the key; two adds started
  together both land; a hand edit made after start survives a rename; a credentials file
  of mode 644 fails setting and removing with 500; replacing a key touches only that
  target's entry; delete removes key and target; a key that cannot be saved after an add
  keeps the target and says so; the first add on a gateway with no credential file creates
  it with mode 600 and one entry; each write logs one line and no log line holds the key.
- **Gateway (D3)**, `test/gateway.test.js`: allowed or refused login on every API route
  with the exact 403 text; static UI and health check open; Origin rules; client
  credentials refused with 400; 0.1.3 client behaviour; the target list carries `hostname`
  but no port and no secret; stored credentials are injected; tickets are bound to a login, single use and
  20 s (valid one millisecond before expiry); session sizes accepted at 640x480 and
  3840x2160 and refused one pixel beyond; a guacd `error` at the `select` or `connect`
  step reaches the browser, ends the tunnel, is dialed exactly once and spends the ticket
  (the fixture fails like a real guacd); WebSocket Origin and identity matrix;
  development login; management writes (POST, PATCH, PUT, DELETE under `/api/targets`)
  need the exact public Origin and do not reach the manager without it.
- **Socket (D3)**, `test/listen.test.js`, `test/index.test.js`: socket 0600 in a 0700
  directory; an open directory refused; a regular file never removed; a live gateway never
  taken over; the stale socket left by SIGKILL replaced; clear refusal messages at
  startup; socket removed on SIGTERM; the development relay.
- **Operations (D7)**, `test/ops.test.js`: the generated configuration has the new schema
  and no token; the example targets are valid; the default socket is outside `/tmp` while
  the unit sets `PrivateTmp=true`.
- **Desktop shell (D4)**, `cargo test` in `desktop/`: address validation and the saved file;
  only the local address page and the gateway's origin are recognised; which calls each of
  the two may make; clipboard refusals, the 64 KiB cap and option checking; the Windows key
  capture's decisions (on every system) and, on the Windows runner, the real keyboard hook
  with injected Win+V and Alt+Tab; what is listed of copied files and folders (links stay out)
  and, on the Windows runner, files put on the real clipboard by PowerShell. The page and
  bridge (version 8) are checked in the built
  app by `--smoke-test` (below).
- **Pasting files**, `test/files.test.js`, `test/file-paste.test.js`, `test/clipboard-sync.test.js`,
  `cargo test` in `agent/mac`: the gateway passes frames to a fake Mac agent and to the real
  Linux program, needs the public Origin, and says why a computer took none; both receivers
  refuse names that leave the batch and frames that skip bytes, keep dates, and remove a batch
  that is given up; the paste keys are held back, then pressed once the files are there and the
  keys here are up, or left to the person who did something else meanwhile; what was copied last
  wins, on either side; a Linux program that ends or hangs fails the rest of its batch. On a Mac the test
  pasteboard holds file URLs and no text. By hand on 2026-12-27, all on one Ubuntu 26.04 machine: the app
  (Linux build) in a virtual screen, a development gateway, `guacd` and a separate headless GNOME 50 with GNOME
  Remote Desktop: files with Korean names, a folder and an empty file pasted into Files with
  Ctrl+V and were equal; 1.2 GB took 2.4 s; cancelling left nothing behind; text and files
  in turn; a file copied in Ubuntu after the local ones was the one pasted. Not yet seen: Explorer on a real Windows PC, and Finder.
- **Desktop release**, `test/desktop-release.test.js`: the version comes from
  `package.json`; the updater's endpoint and key; `scripts/latest-json.mjs`; and, parsed from
  `.github/workflows/release.yml`, the job chain, the rights of each job, the tag check, the
  Mac secret check and keychain cleanup, the completeness check before the release is
  published, and that no step prints a secret. The updater itself (Tauri's plugin) has no
  automated test.
- **UI (D6)**, `test/browser-api.test.js`, `test/tiles.test.js`,
  `test/viewer-flow.test.js`, `test/viewer-invariants.test.js`,
  `test/resolution.test.js` (자동 해상도): same-origin requests
  without token or credentials; error classification; the bridge version gate; browser
  fullscreen serialization; device list states and labels; which screen each
  failure shows and that a connection starts only from a click (연결, 다시 연결, the
  disconnect toast's 다시 연결) or the menu, never from an error, close, state change or the
  toast's timer (`src/flow.ts`, and `src/main.ts` itself run against a fake page and fake
  Guacamole); the cursor, overlay and in-flow top bar rules, the palette and the exact
  screen texts (read from the source, as a fake page cannot show them).
- **Mac agent, gateway side (agent spec D2, D7)**, `test/config-agent.test.js`,
  `test/credentials-agent.test.js`, `test/set-credential-agent.test.js`,
  `test/agent-relay.test.js`: an `agent` target needs platform mac, a tailnet address and no
  RDP-only setting, and defaults to port 18471; every credential entry has the shape of
  its target's method and a mismatch invalidates the file; `set-credential --agent-token`
  requires the flag for agent targets, refuses it elsewhere, never takes a token as an
  argument, trims a pasted token and replaces an old password entry; against a fake agent on
  a real socket: the tile state (permission, locked, suspect, offline, setup) is built from
  enumerations only, locked wins over suspect, status answers are cached for 10 s and shared
  between simultaneous page loads, a new token is asked at once, `/api/agent-sessions`
  checks login, Origin, content type, 64 KiB body (both sides of the limit), the offer and
  the size before the agent hears of it, relays token, size and offer, passes the agent's
  `permission` and `locked` refusals as codes, turns every other failure into "unavailable"
  within the time limit and logs a refused token separately without printing it.
- **Mac agent, page and app (agent spec D4, D5, D8)**, `test/agent-input.test.js`,
  `test/agent-session.test.js`, `test/agent-style.test.js`, `test/viewer-agent.test.js`,
  `test/measure.test.js`, `test/measure-drive.test.js`, `test/desktop.test.js`,
  `test/preload.test.js`: against a fake `RTCPeerConnection`, the codec preference keeps
  H.264 and `video/rtx`; a browser without H.264 ends at once; pointer positions are
  fractions of the picture inside the letterbox (the stylesheet's `object-fit: contain` is
  read from the source), a press on a black bar is not a click, a drag released outside
  still releases; the wheel, key (including the Hangul key), text (emoji not split) and
  size messages have the agent's exact shapes; blur, dialogs, fullscreen and the end of the
  session send `release`; first picture, 20 s without one, a failed or closed connection and
  a closed channel end the session once, and a session the page closed reports nothing;
  a connection that stays `disconnected` for 3 s ends the session (2999 ms nothing, 3000 ms
  once; a recovery cancels the wait and the next loss starts a fresh 3 s; closing clears the
  timer and handlers); the agent's `{"type":"replaced"}` ends it at once with "다른 기기에서
  연결했습니다" and no reconnect (`test/agent-session.test.js`, `test/viewer-agent.test.js`),
  while any other agent message, a non-string frame or a notice over 256 characters is
  ignored; `test/agent-contract.test.js` and `agent/mac/tests/contract.rs` share
  `contract.json`, including that the notice is a text frame (the page reads strings only;
  `peer::tests` checks the agent writes it as text);
  main.ts connects an agent tile without touching Guacamole, keeps the ended card and the
  single reconnect rule, shows each refusal in its own words, and sends the window size; a
  permission-less tile is not openable, a "suspect" one is, and a locked one follows the
  P1 switch (set to openable, see Agent P1); the
  `#measure` panel exists only when asked for and measures a video and a Guacamole canvas
  with the same loop; the measuring driver's options and thresholds, and its guards: one
  driver per machine (a lock file holding the driver's pid, created atomically; a stale one
  is taken over), two pilot clicks that must each show a flip before the run counts (a flip
  page covered by a window or dialog stops the run), and any sample under 20 ms fails the run
  (another session is flipping the same page). The flip page logs presses, focus loss and
  frame gaps, and its flip count must equal n + 2 (the pilot clicks count).
- **Mac agent, program (agent spec D2-D6, D10)**, `cargo test --locked` in `agent/mac`
  (macOS CI; most tests also run on Linux): Host, Origin, source address and bearer-token
  checks (including an IPv4-mapped peer), body limits, backoff that never delays the
  gateway; tailnet address ranges at both edges and the offer candidate filter; the
  settings and token file ownership rules; the input message limits (512 bytes, 8 KiB for
  text), the key table, double-click counting, the typed-text chunking; bitrate following the
  estimate down to the 2 Mbps floor; the static-screen repeat and sharpening timing; the black-frame
  detector; status enumerations; one session with takeover, which tells the old page
  (`{"type":"replaced"}`) before it closes the peer; the 3 s silence release of held keys
  (2999 ms nothing, 3000 ms once, again after packets resume) and the 10 s idle rule; the log
  cap; and that no source file reads arguments or the environment. `test/agent-install.test.js`
  runs `install.sh` and `uninstall.sh` against stand-ins for the macOS tools: layout, token
  mode, signing options, address checks before anything is installed, the 200/401/403 health check, refusal of test
  overrides, root and development builds in the operational install, the rollback to
  `.prev`, the development install and the shared keychain's removal.
  `test/agent-ci.test.js` keeps the macOS job (fmt, clippy `-D warnings`, `--locked` tests,
  `cargo deny`) from being weakened.
- **Documentation and examples (agent spec D7)**, `test/ops.test.js`,
  `test/ops-agent.test.js`, `test/config.test.js`: the example targets (Ubuntu RDP, Mac
  agent on 18471, Mac VNC) are valid and hold no secret; `init-gateway` prints one
  `set-credential` command per target, with `--agent-token` for agents only; the README
  names the install, permissions, token, rollback and removal steps and the new tile words;
  this file keeps the evidence below.
- **Public repository (D7)**, `test/public-hygiene.test.js`: scans the files tracked by git
  (`git ls-files`) and rejects any email other than `example.com` or `noreply`, any
  `*.ts.net` tailnet name other than the placeholders, any tailnet (CGNAT range) address
  other than the documented placeholders (also the tailnet IPv6 prefix `fd7a:115c:a1e0:`
  except the documented placeholder), and any `/home/<name>/` other than `/home/user`.
  A positive control proves the scanner flags a planted value. It cannot recognise a bare
  MagicDNS device name, and it does not scan git history; checking history is a separate
  one-off step before publishing.

CI also runs the built app with `--smoke-test` on Linux (under `xvfb-run`), Windows and
macOS: it opens the local address page with a throwaway data directory and no network, and
exits 0 only if the page, its title and both bridges are as expected.

`.github/workflows/release.yml` (tags `v*`) runs `bun run test` and `bun run check` on every
platform before it builds.

## Pre-tests (spec section 3)

- **P1, passed 2026-10-05.** With the 0.1.3 app and gateway: the app path (guacd to the
  system GNOME Remote Desktop on loopback), then GDM, then the existing `gome` session. The
  `loginctl` session ID and leader were the same as before the test, and no new session was
  created. The owner confirmed that the open windows were as left, and that disconnecting
  and reconnecting kept them. The Windows Remote Desktop connection was handed over.
- **P2, finding recorded 2026-10-05.** The Mac offers Apple Remote Desktop authentication
  (RFB security type 30) first, even with the separate VNC password option on, and guacd 1.6.0
  selects the first supported type from the server's list. Measured with a loopback fake RFB
  server that offers the same list. A password alone therefore does not authenticate: the
  Mac needs the macOS account name and password, which is what the VNC target stores (it was
  called `mac` when this was measured; today the VNC target is `mac-vnc` and `mac` is the agent).
  The VNC password option is not needed.

## Mac account authentication through the VNC route (V4 of the redesign), recorded 2026-10-14

Not a unit test but a real run, on 2026-10-08 and again on 2026-10-14: with the 0.2.0
gateway, guacd and the Mac's own account name and password (Apple Remote Desktop
authentication, 16-bit colour, local cursor), a headless Chrome on the gateway server opened
the Mac tile, the Mac's screen appeared and clicks sent from the page changed what the Mac
showed. Measured with canvas pixel polling: median 171 to 182 ms from click to picture, p95
193 ms, with an occasional 1 to 2 second stall. The result files and conditions are in the
owner's private handoff notes. This is the evidence for redesign V4 below; redesign V4 is therefore passed
for the Mac account route, and the real-app part of redesign V4 and V5 stays pending until the owner
runs it.

## Pending: the redesign's owner and operator checks V1–V6 (the account-authentication check has been run)

These are the checks of the 0.2.0 redesign, named V1 to V6 in `docs/redesign-spec.md`; the
Mac agent has its own V1 to V6 in the next section, which are not these. Except for the
Mac account authentication (first entry, run and passed) and the operator's part of
redesign V4, nothing below has been run and no result is recorded. Each entry is filled in,
with the date and the evidence, when the owner and the operator perform it. Do not edit an
entry to say "pass" without that evidence. See `docs/redesign-spec.md` sections 3, 7 and 8
for the procedure.

- Mac account authentication (spec section 3). Whether guacd opens the real Mac screen
  with the account name and password: tested on 2026-10-08 and 2026-10-14, see the section
  above (it worked).
- Redesign V1 (operator). UI, list and WebSocket through the new Serve port; no loopback TCP route
  to the gateway; negative test with a temporarily different `allowedLogins`
  (the real app shows the 403 screen), then restored.
- Redesign V2 (owner). Windows app, Ubuntu tile, GDM, `gome`, desktop (S1). To record: `loginctl`
  session ID and leader compared with P1.
- Redesign V3 (owner). Disconnect and reconnect keeps the windows (S4); Windows Remote Desktop and
  the app take the session from each other.
- Redesign V4 (owner). Mac tile shows and controls the Mac with the stored account credentials (S2).
  The operator's run of 2026-10-14 is recorded above; the owner's check in the app is still
  to be done.
- Redesign V5 (owner). Mac app repeats redesign V2 and V4 (S5); light and dark screenshots approved (S6).
- Redesign V6 (operator). Gateway restart comes back with Serve answering; each refusal condition
  (empty `allowedLogins`, credentials file mode, open socket directory) leaves a clear
  line in the log.
- Device management, after deploy (owner; not run). The owner adds the existing Mac a second
  time with the key from its token file, connects, then deletes it; the original Mac target
  and its login stay untouched.

## Mac agent pre-test P1 (lock screen), recorded 2026-10-16

Run on the owner's Mac with the owner's knowledge (spec section 3, P1): the Mac was locked
and the agent was opened from its tile.

- (a) Capture: the agent captured the lock screen.
- (b) Keys: the agent typed into the password field (the letter x four times, four dots
  appeared, then four Backspaces deleted them; no password was used).
- (c) The VNC path showed the lock screen, but the characters typed through it did not appear.
  The cause was not determined.

Outcome: the first branch of P1 ("(a)(b) pass: unlock through the agent"): the device still
says 잠김 but opens. The Mac (VNC) tile stays as the fallback.

## Desktop releases and updates

Results for the Electron app (0.1 to 0.5.1: Squirrel.Mac, NSIS and blockmaps) are in git
history before this change; they say nothing about the Rust app.

- Signing with the self-signed certificate: on the GitHub macOS runner `codesign` finds the
  identity only once the temporary keychain is in the user's keychain search list
  (2026-10-16); `release.yml` adds it. `agent/mac/install.sh` signs with `--keychain` alone,
  which works on macOS 27 and is unverified on macOS 26.x.
- Releases 0.6.0 and 0.6.1, 2026-12-22: built, signed and published by `release.yml`;
  `latest.json` names the new version and both 0.6.1 update signatures verify against the
  app's public key. Installed by hand on a Windows PC (0.6.0) and a Mac (0.6.1), owner's
  report: both connect.
- First update of the Rust app: the Windows app went from 0.6.0 to 0.6.1 by itself, 2026-12-22,
  owner's report (whether by quitting or by 다시 시작해서 업데이트 was not said).
- Not yet seen: an update on the Mac, installed when the app is quit or with 다시 시작해서
  업데이트, which must bring the app back.
- Not yet seen: the message that an update could not be installed (added 2026-12-23), after which
  the Windows app starts again.

## Pending: the Mac agent's device checks (not yet run)

The agent's automated checks above ran on Linux and, for the Rust program, on a macOS
runner. Apart from P1 (recorded above), nothing about a real Mac, a real network path or a
real client has a result recorded here. The pre-tests and verification runs are in section 3 and
section 8 of `docs/mac-agent-spec.md`; each entry below is filled in by the operator or the
owner with its date and evidence (numbers and words, no tailnet login, device name or
address) when it is run. Do not edit an entry to say "pass" without that evidence.

How to run them:

- Measuring: `scripts/measure-target.html` full screen and frontmost on the Mac; then `#measure`
  after the address in the client, or `scripts/measure-drive.mjs measure` (and `soak`) from the
  gateway server's Chrome. A run counts only if the target page's flip counter grew by exactly N.
- The path: compare the nominated candidate pair in `chrome://webrtc-internals` with
  `tailscale ping <Mac>`; write down "direct" or "DERP", never a name.
- S4 limits this server's receive rate, and gives it back afterwards:

  ```sh
  sudo modprobe ifb numifbs=1 && sudo ip link set ifb0 up
  sudo tc qdisc add dev tailscale0 handle ffff: ingress
  sudo tc filter add dev tailscale0 parent ffff: protocol all u32 match u32 0 0 action mirred egress redirect dev ifb0
  sudo tc qdisc add dev ifb0 root tbf rate 5mbit burst 32kbit latency 150ms
  # measure and soak
  sudo tc qdisc del dev tailscale0 ingress; sudo tc qdisc del dev ifb0 root; sudo ip link set ifb0 down
  ```

- P4: keep a session open over the date and read the agent's log. Record whether the capture
  goes on, stops with an error or turns black, where the confirmation window appears, and
  whether the Mac (VNC) target can click it.
- A threshold that is missed is investigated (decoder, path, bandwidth estimate), never moved.

- Agent P2. Real clients: the selected ICE pair and whether the path is direct, click-to-picture
  at 2560x1440, still-screen hold with 1000 ms and 100 ms repeat, the decoder in use.
- Agent P3. Permissions survive updates of the same signing certificate. Passed 2026-10-16: the
  owner ran `install.sh` again on the Mac to update the operational install (root-owned program,
  same self-signed certificate, hardened runtime); the previous program was kept as `.prev`, and
  after the restart the agent logged Screen Recording and Accessibility as granted without the
  owner touching System Settings. The first install on this Mac (2026-10-15) also showed that
  Terminal may find Homebrew's OpenSSL 3, whose default PKCS#12 macOS cannot import; fixed in
  affe39b.
- Agent P4. The 30-day screen-recording reconfirmation (scheduled for 2026-11-12): whether capture
  continues and whether the Mac (VNC) tile can click the confirmation window. A stop at the
  confirmation now makes a live session restart its capture: record both the `restarting` and any
  `giving up` lines (see "Capture restart" below).
- Agent V1. The agent tile measured from the gateway server's Chrome against S2, S3 and S4.
  Partial results, 2026-10-16, development install of the agent behind the parallel gateway,
  headless Chrome on the gateway server, 30 clicks per run, each run a fresh session:
  - S2 with native capture and VideoToolbox scaling: 3 runs pooled, median 93.2 ms,
    p95 112.8 ms, max 193 ms, nothing over 1 s.
  - S4 with this server's receive from the Mac shaped to 5 Mbit/s (ifb with tbf 5mbit, burst
    32kbit, latency 150ms). Before 95c5a27 it failed: click medians 164, 195 and 428 ms, one
    sample at 1011 ms, and a 60 s drag soak stalled after about 40 s. The cause was the
    bandwidth estimate collapsing on a still screen; str0m paces at 1.1 times that estimate.
    After 95c5a27: medians 179, 178 and 196 ms, nothing over 1 s; the 60 s soak had a
    longest gap of 167 ms and no freezes. The same build without the limit had a 63 ms
    median. The margin to the 200 ms S4 median is small.
  - Still open: S3 without the limit on the final build, and the owner's own clients (V2, V3).
- Agent speed, 2026-12-23 (agent 0.2.2 against 0.2.1). `agent/mac/examples/stream_bench.rs` puts a
  synthetic screen in ScreenCaptureKit's place and `scripts/stream-bench.mjs` receives it, so
  neither the Screen Recording permission nor any input is involved. Real Mac, real Wi-Fi path,
  2130x1198, headless Chrome with a software decoder, two runs of 27 s each, old and new in turn.
  From the capture to the frame's place on the screen, median (both runs):
  all frames 98 and 143 ms before, 34 and 28 ms after; typing 67 and 120, then 30 and 26;
  first frame after a still screen 195 and 174, then 113 and 140; window switch 380 and 189,
  then 129 and 172. Estimates under 2 Mbit/s: 5 and 4 before, none after. Still pictures are
  equally sharp (within 0.1 dB). With the path limited to 8 Mbit/s 13 % of the typed characters were shown
  before and all of them after. WebKit on the Mac held each frame 85 ms before and 6 ms after.
  Not covered: ScreenCaptureKit itself, the desktop apps, and input.
- Dragging a window, 2026-12-23 (agent 0.2.3 against 0.2.2). The owner reported stutter, most of all
  while dragging. `SCENE=drag` in `stream_bench.rs` measures the whole way round: the browser's pointer
  moves a synthetic window, and the picture carries the number of the move it answers.
  - The path loses everything for some 25 ms about once a second (what Wi-Fi does), two runs each in
    turn: 39 and 40 pictures a second before, 55 and 56 after; from the move to the picture, 90th
    percentile 95 and 120 ms before, 58 and 54 after; stops over 50 ms 3.1 and 2.2 a second before,
    0.7 and 1.1 after. The believed rate sank to 2.0 Mbit/s before and stayed over 27 after.
  - The Mac with a load of 56 on 10 cores (simulator tests), nothing else in the way: 15 and 14 pictures a
    second before, 19 and 23 after. Both are bad: the Tailscale daemon that carries the stream waits for
    the processor as well.
  - Pointer moves alone, Chrome to the agent's injector on one Linux host with 5 % loss: 8 stops over
    50 ms in 14 s before, none after.
  - One recorded stream replayed on one Linux host: at 60 fps more than one picture in ten stayed for two
    refreshes, at 120 fewer. Without the 15 % cap on resends nothing changed, so it stays.
  Not covered: ScreenCaptureKit at 120 fps, the desktop apps, and what the higher priority of the
  agent's threads does by itself.
- The agent's own HTTP server, 2026-12-23 (agent 0.2.4 against 0.2.3), on one Linux host with a stand-in
  for the sessions. From an address that is not the gateway: one request with a `Content-Length` of
  10^15 ended 0.2.3; 16 requests that never finished kept it from answering while they stayed open; 159
  idle connections (at 256 file descriptors, the limit on the Mac) ended its listening for good while the
  process lived on. 0.2.4 answers 403 after each of the three. The gateway's own client
  (`server/agent-client.js`, on Bun and on Node) got a status, a session with a 60 KB offer, a 401 for a
  wrong token, and 200 sessions within a second. `cargo test` and `clippy` pass on the Mac.
  Not covered: 0.2.4 installed on the Mac.
- Agent 0.2.5 against 0.2.4, 2026-12-26, `stream_bench` at 2130x1198, four runs of 27 s each
  in turn: the same delays within their spread (first frame after a still screen
  80 to 105 ms and 68 to 108 ms, typing 14 to 15 ms both). Processor time on a still screen 0.68 s and
  0.79 s in about 40 s. On the Mac `cargo test` resizes a still synthetic screen and sees the encoder follow.
  Not covered: a resize over the real, still screen (the text must be sharp at once, not only when
  something on the screen changes).
- Agent V2 (Windows app) and Agent V3 (Mac app). (Both against S1 and S5.)
- Agent V4. Agent states: lock screen (unlocking through the agent, P1), display sleep, takeover, agent restart, nothing left
  pressed after a session, missing permission. Run 2026-10-16 against the operational install
  (port 18471, root-owned program) through the parallel gateway's "Mac (새 방식)" tile, from
  headless Chrome on this Linux host, with the Mac locked and unattended; locked tile re-enabled
  in the page by a route rewrite, as the deployed page still disables it. No keyboard or mouse
  input was sent except the one held Shift key in check 4. Screenshots in `/tmp/v4-*.png`.
  - Display sleep: passed. `pmset displaysleepnow`, 15 s wait, `/api/targets` agent display
    `asleep` (issue `locked`); opening the tile showed the lock screen picture 508 ms and 755 ms
    after the click (two runs); the Mac's power log shows the display turned on at the session
    start. The reported display state turns `ok` a few seconds into the session, not at once.
  - Takeover: passed with a slow end on the old page. Client A (one browser) connected in
    445 ms; client B (a second browser) clicked the tile and had its first frame in 304 ms and
    300 ms (two runs) and kept receiving video (video time advancing). Client A showed the
    ended card "연결이 끊겼습니다" 17.7 s and 17.6 s after B's click; the agent drops the old
    peer without telling it, so the page learns only when the connection check fails.
  - Agent restart: passed (one unexplained first-click timeout in the re-measurement below). `launchctl kickstart -k` during a session: the page showed the
    ended card "연결이 끊겼습니다" 17.8 s later (same cause as above); the agent was back at once
    (a new session had its first frame 1.1 s after the kickstart command, 19.6 s in the run
    that waited for the old page first), and the log has `[perm] screen=true accessibility=true`
    after every restart, `/api/targets` never showed the agent offline.
  - Nothing left pressed: passed, with a window on a hard kill. Read the Mac's modifier state
    over ssh without injecting anything (`CGEventSourceFlagsState`, session and HID state):
    nothing held at baseline, Shift held (0x20000) while the page held it. Closing the browser
    normally with Shift down: cleared within 0.6 s and stayed clear for 32 s. Killing the
    browser process (SIGKILL) with Shift down, twice (once by accident when the script died):
    Shift stayed held on the Mac until the agent noticed the dead peer, 10.3 s in the timed run,
    then cleared and stayed clear. A new session afterwards showed nothing stuck. The agent log
    has no line for the release itself, only `[session] ended; capture stopped` and
    `[peer] closed`.
  - Re-measured 2026-10-16 after 53c18f2/1a2706e (installed as the operational agent; same
    setup, same Mac state, same single held Shift). The agent now sends `{"type":"replaced"}`
    to a session it replaces and closes that peer at once; the page ends a connection that has
    been `disconnected` for 3 s instead of waiting for `failed`; the agent releases held keys
    and buttons after 3 s without any packet from the peer. Old numbers above, new here:
    - Takeover: client A's ended card came 253 ms and 252 ms after B's click (was 17.7 s and
      17.6 s), with the text "다른 기기에서 연결했습니다" / "이 기기에서 다시 연결할 수 있습니다"
      (was "연결이 끊겼습니다"). B's first frame 297 ms and 249 ms, video time advancing.
    - Agent restart (`launchctl kickstart -k` during a session): the page's ended card
      ("연결이 끊겼습니다") came 10.8 s after the command (was 17.8 s), not the expected ~3 s.
      Page-side instrumentation of the peer connection: Chrome reports `disconnected` 7.8 s
      after the kickstart (the agent process is killed, so no packet tells the browser; it
      waits for its own connectivity check to fail), and the 3 s rule then ends the page at
      10.8 s. The 3 s is therefore counted from the browser's `disconnected`, not from the
      restart. A new session's first frame came 1.08 s and 0.92 s after the kickstart (one
      more run, started right after another run, timed out its first click at 30 s and
      worked on the retry; not explained), and `/api/targets` never showed the agent
      offline. The log has `[perm] screen=true accessibility=true` after each restart.
    - Held key after SIGKILL of the client browser with Shift down (twice): the Mac's
      modifier flags (session state) cleared 3.3 s and 3.3 s after the kill (was 10.3 s);
      still held at 0.2 s and 0.3 s. Poll interval about 0.5 s plus ssh time.
  - Missing permission: not run. The owner waived it on 2026-10-16 (the path is covered by unit and
    gateway tests: a status of `permission` disables the tile; the agent refuses sessions with 403
    and code `permission`, which the gateway passes to the page as 409 with the same code).
- Agent V5. Negative tests: wrong token, a caller other than the gateway, an `Origin` header, a
  login outside `allowedLogins`, an extra argument or environment variable. 2026-10-16 against
  the operational install and the parallel gateway: a wrong token and no token from the gateway
  server got 401; an `Origin` header and a wrong `Host` got 403; a request from the Mac itself
  (not the gateway) got 403; through the gateway's socket, an unlisted login and a request
  without a login got 403. Arguments and environment variables are covered by the
  `no_overrides` test, not by a run.
- Agent V6. Cutover and rollback rehearsal, including the installer's rollback to `.prev`.

## Clipboard sync and Command key capture: device checks (partly run)

The code is on branch `feat/clipboard-sync`; its automated tests ran on Linux, and the Mac
build loop (tests, `--features dev-install`, fmt, clippy) ran on the owner's Mac; there has been
no CI run for this branch yet (see "Automated checks"). Apart from the owner's partial rehearsal
report recorded below (2026-10-19), none of the checks below has been run on a
real Windows PC or against a real Mac session. The design is `docs/superpowers/specs/2026-10-19-clipboard-sync-design.md`
(§5 rehearsal, §6 list). Each entry is filled in with its date and evidence (numbers and
words, no tailnet login, device name or address) when it is run; do not edit an entry to say
"pass" without that evidence. Rehearsal setup: agent 0.2.0 installed by the owner with
`./install.sh`; a candidate gateway on a spare port; the CI build of the desktop app on the
Windows PC pointed at it, and pointed back at the production address afterwards.

### Rehearsal result, recorded 2026-10-19, owner's report

Rehearsal on the owner's Windows PC against the :8451 candidate gateway at commit `3ceb94a`,
with Mac agent 0.2.0 installed. The owner released first and chose to check the rest later
("지금 배포, 나중에 확인").

PASSED per the owner's report:

- Windows to Mac paste: Ctrl+C on Windows, then Win+V / Cmd+V on the Mac (windowed mode).
- Mac to Windows paste: Cmd+C on the Mac, then Ctrl+V on Windows.
- Windows key capture in windowed mode, with release: the Start menu was not opened from the
  remote view; Win and Alt+Tab worked normally after leaving the window; hold-Escape
  released the lock.

Limits of this evidence: it is the owner's verbal report only. There are no screenshots or logs,
full-screen mode was not reported, and the exact sub-checks of items 1, 2 and 4 below (for
example the "immediately after copying" timing, or Win+C / Win+A, the Escape tap, F11 and the
focus re-lock) were not itemised. The device-list lines below stay "Not yet run" until each
sub-check is recorded with its own evidence.

NOT YET RUN (the owner chose to release first):

- Lock-screen paste (item 3).
- VNC and Ubuntu RDP with Korean text (item 6), and the VNC clipboard encoding outcome A/B
  (0.3.3 ships with guacd's default encoding).
- Windows Clipboard History exclusion mark.
- Mac client check 4b.
- The over-64 KiB notice (item 7).

Spec §6 device list (item 8, old apps, was dropped with the Electron app):

1. Windows: Ctrl+C in Notepad, switch to the app, immediately Cmd+V (full screen) in TextEdit
   pastes the new text (not the previous one). Not yet run.
2. Mac: Cmd+C in TextEdit → Ctrl+V in Notepad pastes it; a Mac-side change while the app is
   in the background does not change the Windows clipboard. Not yet run.
3. Mac locked: dummy text first, then the real password, via Cmd+V and via 클립보드 붙여넣기;
   the Mac pasteboard does not contain it afterwards. Both cases: text copied after the lock,
   and text already synced before the lock. Negative: with only the display asleep (within the
   lock delay) Cmd+V pastes normally and types nothing; right after unlock, pasting the same
   text again pastes it (not the older pasteboard content). Not yet run.
4. Windows, windowed AND full screen: Win+V / Win+C / Win+A reach the Mac; a bare Win tap does
   not open Start; Alt+Tab, Alt+Esc, Ctrl+Esc and Alt+F4 reach the Mac; F11 toggles native full
   screen while the keys are captured; negative: after clicking another app or minimising the
   window, Win / Alt+Tab / Win+D work in Windows as usual and no key stays held on the Mac;
   Win+L locks Windows (expected). After clicking back into the app window, Win+V reaches the
   Mac again. Not yet run.
4b. Mac client app: Cmd+Q / Cmd+H act on the local app (no capture on Mac clients). Not yet run.
5. 클립보드 붙여넣기 pastes on the Mac (windowed, and after hold-Escape). Not yet run.
6. VNC and Ubuntu RDP: both directions, Korean text, multi-line text with no ping-pong.
   Not yet run.
7. Over 64 KiB: notice shown, nothing pasted silently. Not yet run.

Rehearsal checks added by the implementation (all not yet run):

- Console lock signal. The agent's `lock` notice (from `IOConsoleLocked`) is false while the
  display is only asleep within the lock delay and true at the lock screen. Not yet run.
- Windows Clipboard History. Whether the `ExcludeClipboardContentFromMonitorProcessing` mark
  the app writes for Mac-concealed text keeps Mac-copied text out of Win+V history; if it
  does not, README's residual risk stands. Not yet run.
- Windows top bar (needs a Windows run). The page's bar is the title bar: the bar and the
  caption buttons stay usable while the Windows keys are captured; dragging by the bar moves
  the window; double-click maximises; the window resizes at its edges and a maximised window
  leaves the taskbar free; F11 hides the bar; there is no application menu. Not yet run.
- Mac F11 (Mac only). The F11 key and the menu's View → 전체 화면 each toggle native full
  screen once and do not toggle it twice. Not yet run.
- The bar's 붙여넣기 button on Windows. 클립보드 붙여넣기 from the bar button reads the freshly
  copied Windows clipboard even though focus was in the menu (the focus timing and the single
  retry). Not yet run.
- VNC clipboard encoding. Copy `안녕 한글` and an emoji both ways against the Mac (VNC) tile with
  guacd's default encoding and with `clipboard-encoding` `UTF-8`. Outcome A (UTF-8 works): add
  `"clipboard-encoding": "UTF-8"` to the VNC settings. Outcome B (Latin-1 only): wire
  `latin1Only` for VNC targets and keep the README limit. Neither is applied yet. Not yet run.
- Largest message. A 64 KiB (65 536 bytes of UTF-8) clipboard message reaches the agent through
  the data channel (SCTP maximum message size), including the JSON-escaped form. Not yet run.
- Lock-screen typing with Command still held. Typing the held text while the Command key is
  still down types plain characters, not shortcuts. Not yet run.
- Escape tap under the lock. A short Escape press stays a remote key (the lock stays); only
  holding it for about 1.5 seconds releases it. Not yet run.

Known limits stated to the user in README: a Mac copy in the last few hundred milliseconds
before focus loss may not arrive; a browser refusing the clipboard permission is silent.

## Capture restart when the system stops the stream (not yet run on a Mac)

A session that starts while the Mac's display sleeps used to end about 10 s in: the display woke in
a transient mode (1920x1080), then moved to its real mode (3840x2160) and ScreenCaptureKit stopped
the stream (`[capture] stopped by the system: ... code -3815`). The session now restarts the capture
for the same peer (`[session] the system stopped the capture; restarting at WxH (n/3)`) and ends only
after more than three stops within 60 s, a failed restart, or a lost screen recording permission
(`... giving up: ...`). The `session` tests cover the decisions on any host with a fake capture
(restart size and bitrate, the three-in-a-minute limit, a failed restart, the session ending or being
replaced during the restart); what only the Mac shows is below, at an hour the owner is not using it:

- Sleep the display, open the tile at once, and see the session survive the mode change: the log shows
  the -3815 line and one restart line at the new size, the picture returns within about a second at
  the new size, and pointer clicks land where the pointer is (they are normalised by the video's
  own size, `src/agent.ts`).
- Repeat five times (the failure was seen 5 of 5 times on a display wake).
- A session that is ended by hand during the restart leaves nothing capturing
  (`[session] ended; capture stopped`).
- Any other system stop restarts too, so the user's "Stop sharing" and the 30-day re-confirmation
  (P4) no longer end a session by themselves: record the `restarting` line and any `giving up` line
  in each case.

## The app's own Tailscale node (Windows and Mac apps pending)

Checked on Linux against Tailscale's test control server: first login, the gateway opening by
itself, an expired key leading back to the login page, a switch to another account, a killed
helper being restarted, and the helper ending with the app (SIGKILL included).

Checked on Linux against the real gateway and the real Mac on 2026-12-07, with the installed
Tailscale running and the new page served to the app by the test driver:

- 20 starts in a row reached the device list, in 3.0 to 3.3 s.
- Mac (VNC) and Mac (agent) pictures came through the app's node (no input was sent).
- Mac (agent), through the node against through the installed Tailscale. At 2560x1440 (about
  20 Mbps), 6 sessions of 20 s each way: no packet lost either way. At 3840x2160 with an
  animated screen (about 35 Mbps) on an idle computer, 6 alternating sessions of 45 s each way:
  598 packets lost and no freeze through the node, 1303 lost and 2 freezes through the
  installed Tailscale. The loss at 4K is therefore not the relay's.

Still to do on each of Windows, Mac and Linux, with the installed Tailscale stopped and the
gateway already updated:

- First start: address, **브라우저에서 로그인**, and the gateway page opens by itself. The node
  is listed as `gome-remote-<computer>`, without a tag, and the gateway sees the right login.
- Ubuntu, Mac (VNC) and Mac (agent) sessions work. Mac (agent): picture and input for ten
  minutes; compare the stutter of large screen changes with the previous version (video
  passes one more process).
- The same with the installed Tailscale running.
- Start again a few times: no login, and the gateway page opens every time after a few
  seconds, never the unreachable page.
- Expire the node's key in the admin console while the app is open: the login page appears,
  its button becomes active within about 20 seconds, and the gateway opens after the login.
- Account switch: sign in with an account the gateway does not allow, choose **Tailscale 계정
  바꾸기** and then **다른 Tailscale 계정으로 로그인**; after a login with an allowed account the
  gateway opens. The same from the address page after a login to another tailnet.
- Sleep and wake, and a change of network: the page recovers.
- Quit the app: no `gome-remote-tsnet` process is left.
- 0.6.3: a password copied in a Mac password manager keeps its concealed mark on the remote
  computer; the window comes back at its last size, and on a small Windows screen (1920x1080 at
  125 %) its bar is on the screen.
- Windows: no console window appears, and a loopback ICE connection to the Mac (agent) works
  (so far measured on Linux only). Record whether a firewall prompt appears.
- Mac: the Local Network prompt appears with its text, and the signed app passes
  `codesign --verify --deep --strict` with the helper in `Contents/MacOS`.
