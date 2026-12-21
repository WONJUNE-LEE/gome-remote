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
npm test          # node --test test/*.test.js
npm run check     # tsc --noEmit
npm run build     # vite build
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
- **Desktop shell (D4)**, `test/desktop.test.js`, `test/preload.test.js`,
  `test/address.test.js`: address validation and storage; the legacy `vault.enc` deleted;
  window security flags; bridge calls accepted only from the gateway origin in the top
  frame; address-page channels only from the local page; navigation and new-window
  blocking; an unreachable gateway lands on the address page; the address page's own
  script is run against the URL `main.cjs` really loads (unreachable state, retry, a
  rejected save without Electron's error prefix); showing the address page closes the
  Mac Remote menu and leaves fullscreen; `--smoke-test`
  checks the page and bridge (version 6) and cannot hang; fullscreen and F11 serialization;
  Mac menu states; `remote:key-lock`
  (Windows only, focus, origin, user-gesture scripts, 2 s guard, native full screen untouched).
- **Desktop auto-update**, `test/desktop.test.js` (updater part) and
  `test/desktop-release.test.js`: against a stand-in `electron-updater`, the updater is off
  when unpackaged and in the smoke test; a packaged app checks once 30 s after start and
  every 6 hours, downloads and installs on quit; background errors are logged, never shown;
  the manual check (from the page's settings menu) reports up to date, a download, null and
  an error (with the window as parent); the Mac restart entry is hidden until
  `update-downloaded` and then calls `quitAndInstall` (the menu is rebuilt and keeps the
  viewer state); a missing or broken `electron-updater` never keeps the app
  from starting. The release
  test checks `package.json` (exact pins, draft publish to this repository, `identity: null`,
  `afterSign`), `scripts/mac-sign.cjs` with a recording `codesign` (nothing without the
  variables, one variable alone fails, sign then strict verify then the requirement, a
  failing `codesign` fails) and parses `.github/workflows/release.yml`: the job chain, the
  rights of each job, the tag check, the Mac secret check and keychain cleanup, the
  completeness check before the release is published, and that no step prints a secret.
- **UI (D6)**, `test/browser-api.test.js`, `test/tiles.test.js`,
  `test/viewer-flow.test.js`, `test/viewer-invariants.test.js`,
  `test/resolution.test.js` (자동 해상도, 구 앱 호환): same-origin requests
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
  P1 switch (set to openable, see Agent P1); bridge 3 accepts the protocol "agent" and an older app is told "rdp"; the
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
  estimate down to the 2 Mbps floor; the static-screen repeat and sharper-refresh timing; the black-frame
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

On Linux CI also runs `xvfb-run -a npx electron . --no-sandbox --smoke-test --user-data-dir=...`:
the real Electron opens the local address page with a throwaway data directory and no
network, and exits 0 only if the page, its title and both preload bridges are as expected.
`--no-sandbox` is needed because the runner's Electron lacks a configured setuid sandbox.

`.github/workflows/release.yml` (tags `v*`) runs `npm test` and `npm run check` on every
platform before it builds, so it runs the same tests, including the updater and release tests
above, and the same smoke test on Linux.

Not covered by automation: the browser rendering on a real screen, real
guacd with real GNOME Remote Desktop or macOS Screen Sharing. Those are the
pre-tests and V-checks below.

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

Outcome: the first branch of P1 ("(a)(b) pass: unlock through the agent"). The switch is set:
`REFUSE_WHEN_LOCKED = false` in `agent/mac/src/status.rs` and `LOCKED_TILE_ENABLED = true` in
`src/tiles.ts` (the tile still says 잠김 but opens). The Mac (VNC) tile stays as the fallback.

## Desktop auto-update: signing check, recorded 2026-10-16

Run on an arm64 Mac (macOS 27.0.1): a throwaway certificate made by
`scripts/make-mac-signing-cert.sh` was imported into a temporary keychain exactly as
`release.yml` does, and a test bundle was signed with
`codesign --force --deep --sign "Gome Remote Desktop Signing" --keychain <temporary keychain>`.

- Signing exited 0; `codesign --verify --deep --strict` reported the bundle valid on disk and
  satisfying its Designated Requirement.
- `security find-identity -p codesigning` without `-v` lists the identity as
  `CSSMERR_TP_NOT_TRUSTED`; with `-v` it reports 0 valid identities. Signing by name works
  regardless.
- The designated requirement is `identifier "net.gome.remote" and certificate leaf =
H"<sha1 of the certificate>"`, so a later build signed with the same certificate meets the
  requirement of the installed one (the hash is not recorded here; the certificate was thrown
  away).

This covers the keychain import and `codesign` calls only; it was not a release build and
not an update.

2026-10-16, the first v0.3.0 release run failed on the GitHub macOS runner in the `afterSign`
hook with "Gome Remote Desktop Signing: no identity found" (the temporary keychain was passed
only through `--keychain`). A probe on the runner (macOS 26.6.2) showed that signing, by name
and by SHA-1 hash, works once the keychain is in the user keychain search list, without any
trust settings, and `codesign --verify --deep --strict` passes. `release.yml` now adds the
keychain to the search list after importing it.

`agent/mac/install.sh` signs with `--keychain` alone in the same way. That worked on the owner's
Mac (macOS 27) but is unverified on macOS 26.x, where the CI runner needed the keychain in the
search list.

## Pending: the desktop auto-update's real-device checks (partly run)

Each entry is filled in with its date and evidence when it is run. Do not edit an entry to
say "pass" without that evidence.

- Real macOS signing in CI and `release.yml` end to end. Passed 2026-10-16: the `v0.3.0` tag
  run (commit 8b3d012, run 38856367017) and the `v0.3.1` tag run (commit 017eafb, run
  38857231540) succeeded on the three runners (the first `v0.3.0` run, on 4f2dce1, had failed
  in the signing hook, see above). Each created one draft, the macOS job signed the real
  Electron bundle and its zipped-app `Authority=` check passed, and the completeness check
  published the release as latest (`v0.3.0` at 05:34:59Z, `v0.3.1` at 05:45:25Z, neither a
  draft). The `v0.3.1` release carries `latest.yml`, `latest-mac.yml`, `latest-linux.yml`,
  the Windows `.exe` and `.exe.blockmap`, the Mac `.dmg`, `.dmg.blockmap` and `-mac.zip`, and
  the Linux `.AppImage`. One defect: the Mac zip's blockmap was attached as
  `Gome.Remote-0.3.1-arm64-mac.zip.blockmap` (GitHub turned the space of the product name
  into a dot) while the zip is `Gome-Remote-0.3.1-arm64-mac.zip`. electron-updater fetches
  `<zip url>.blockmap`, so Mac differential downloads fell back to full downloads through
  0.3.1. From 0.3.2 the Mac artifact names are set in `package.json` and the publish step
  refuses a release in which an `.exe` or `.zip` lacks its exact `<name>.blockmap`. Checked on
  the `v0.3.2` release (run 39030284211, commit 3bcd9f1, published 2026-10-17 11:53:41Z): the
  assets are `Gome-Remote-0.3.2-arm64-mac.zip` with `Gome-Remote-0.3.2-arm64-mac.zip.blockmap`
  (served with HTTP 200), `Gome-Remote-0.3.2-arm64.dmg` (the same name pattern as before) with
  its blockmap, the Windows `.exe` with its blockmap, the `.AppImage` and the three
  `latest*.yml`, and `latest-mac.yml` points at that zip.
- Squirrel.Mac update with the self-signed certificate, 0.3.0 to 0.3.1. Passed 2026-10-16 on
  an arm64 Mac (macOS 27.0.1): 0.3.0 was installed from the release zip (its sha512 matched
  `latest-mac.yml`); on launch it downloaded 0.3.1 in about 50 s and Squirrel.Mac accepted it
  (`nativeUpdater` reported `update-downloaded`); on quit ShipIt reported "Installation
  completed successfully"; the installed 0.3.1 was signed by the same certificate; the relaunch
  reported no newer version. Not run, still pending: the install through
  **원격 → 다시 시작해서 업데이트** (only the install on quit was seen), and that a build signed
  by another certificate is refused.
- Mac differential download: pending. It was broken through 0.3.1 by the blockmap name above.
  The updater needs the blockmap of the old version as well as the new one, so the first
  differential update is 0.3.2 to 0.3.3; check then that the download is a partial one.
- Windows NSIS update with the unsigned installer. Passed 2026-10-17 on the owner's report: asked
  to open the Windows app, installed by hand from an earlier release (0.3.0 or 0.3.1), and see
  whether it moved to 0.3.2 after the `v0.3.2` release was published, the owner answered that it
  had updated. The report names no version and does not say the in-app updater did it rather
  than a reinstall; the app's version display and update log were not read.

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
- Old-app combinations (item 8).

Spec §6 device list, verbatim:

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
   not open Start; an Escape tap reaches the Mac; F11 toggles native full screen while locked;
   hold-Escape releases the lock (notice shown) and a click on the remote view takes it again;
   negative: after clicking another app, after minimising the window, and after hold-Escape,
   Win / Alt+Tab / Win+D work in Windows as usual; Win+L locks Windows (expected). After
   clicking back into the app window, Win+V reaches the Mac again (focus re-lock). If the
   Windows key is not captured, open DevTools (if available) or note it: the page logs
   `key lock: <reason>` through console.warn. Not yet run.
4b. Mac client app: Cmd+Q / Cmd+W / Cmd+H act on the local app as in 0.3.2 (no lock on Mac
   clients). Not yet run.
5. 클립보드 붙여넣기 pastes on the Mac (windowed, and after hold-Escape). Not yet run.
6. VNC and Ubuntu RDP: both directions, Korean text, multi-line text with no ping-pong.
   Not yet run.
7. Over 64 KiB: notice shown, nothing pasted silently. Not yet run.
8. Old app against the new gateway/agent and new app against the old agent: sessions work.
   Not yet run.

Rehearsal checks added by the implementation (all not yet run):

- Console lock signal. The agent's `lock` notice (from `IOConsoleLocked`) is false while the
  display is only asleep within the lock delay and true at the lock screen. Not yet run.
- Windows Clipboard History. Whether the `ExcludeClipboardContentFromMonitorProcessing` mark
  the app writes for Mac-concealed text keeps Mac-copied text out of Win+V history, through
  Electron 44's `application/osclipboard` formats; if it does not, README's residual risk
  stands. Not yet run.
- Windows/Linux top bar (needs a Windows run). The page's bar is the title bar: the bar and the
  caption buttons stay usable while the Windows-key lock is on; dragging by the bar moves the
  window; double-click maximises; F11 hides the bar; the caption button colours (40px overlay)
  follow list, session and dark mode; there is no application menu. Not yet run.
- Menu F11 against page F11 under keyboard lock (Mac only). With the lock held, F11 (handled by the page,
  which asks main for the native toggle) and the menu's View → 전체 화면 each toggle native full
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
- Old app (0.3.2) against the new gateway and the new agent: the session works and no
  clipboard control appears. Not yet run.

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
- Quit the app: no `gome-remote-tsnet` process is left. Updating to a later version works.
- Windows: no console window appears, and a loopback ICE connection to the Mac (agent) works
  (so far measured on Linux only). Record whether a firewall prompt appears.
- Linux AppImage: 다시 시작해서 업데이트 brings the app back (the single-instance lock could
  race with the relaunch).
- Mac: the Local Network prompt appears with its text, and the signed app passes
  `codesign --verify --deep --strict` with the helper in `Contents/Resources`.
