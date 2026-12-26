# Gome Remote

One list of your own machines, on your own tailnet. Pick the Ubuntu server or the Mac
and the desktop fills the window. The same screen runs in the Windows app, the Mac app
and a browser.

The first screen shows every machine as its own last picture, the one used last in large.
Click a picture to connect. Under it stand the name, a dot, and when it was last used, or
the state when there is one to know: 꺼짐 (off) or 설정 필요 (its login is missing, with a
**설정하기** button). A Mac, which has its own agent,
also says 오프라인 (the agent does not answer), 권한 필요 (macOS permissions are missing),
권한 필요(의심) (the screen only returns black pictures, probably a missing permission) or
잠김 (the screen is locked). A machine that is off or unusable is shown in grey and does not
open; 권한 필요(의심) and 잠김 stay openable, so that a screen that has recovered can be
used and a locked Mac can be unlocked through the agent. A Mac that also has a Screen
Sharing (VNC) target is one machine: **화면 공유(VNC)로 열기** is in its **⋯** menu, and
beside its name while the agent cannot be used.

The pictures are taken from the open session (3 seconds after it starts, once a minute, both
once the keyboard and mouse are still, and at its end), and stay in this app's own storage on
this device. Deleting a machine deletes its picture at the next look at the list. The list
itself is kept there too: the next start shows it at once, with the heading 기기를 확인하는 중
until the gateway has answered.

## How you sign in: one password

- **Ubuntu server.** Click 연결 and the Ubuntu login screen (GDM) appears. Type the
  `gome` account password there, once. You land in the desktop session that is already
  running, with your windows as you left them. Disconnect and reconnect later: the
  session is still there and GDM asks for the password again, like a lock screen.
- **Mac.** Click 연결 and the Mac screen appears. There is nothing to type in the
  app. The Mac runs a small agent of its own (see [The Mac agent](#the-mac-agent)) that
  streams the screen as H.264 video straight to your device; a second target, **Mac (VNC)**,
  keeps the older route through Apple's Screen Sharing for unlocking the Mac, for
  allowing macOS permissions, and as a way back.
- **The app itself asks for the server address and a Tailscale login,** once per device.
  The login opens in your browser; Tailscale asks for it again when the device's key expires
  (by default every 180 days).

What the machines need before their own login screen is stored on the gateway server by
its owner and injected by the gateway: the Ubuntu system Remote Login user name and
password, the Mac's macOS account name and password (Apple Remote Desktop
authentication, for the Mac (VNC) row), and the Mac agent's token. No client stores or
sends a password or a token: the gateway decides from your Tailscale login.

## How it works

```text
Windows or Mac app (a thin window with its own Tailscale node, gome-remote-<computer>)
or a browser on a device that runs Tailscale
  -> Tailscale HTTPS (Serve adds the Tailscale-User-Login header)
  -> gateway on a unix socket  (checks login and Origin, serves the UI, issues tickets)
  -> guacd on 127.0.0.1:4822   (Apache Guacamole, read-only container)
       -> 127.0.0.1:3389  GNOME Remote Desktop -> GDM -> your session
       -> <mac tailnet ip>:5900  macOS Screen Sharing   (the Mac (VNC) row)

Mac (agent): the gateway only relays the connection set-up
  page --offer--> gateway --token--> agent on the Mac (<mac tailnet ip>:18471)
  page <== H.264 video and input, WebRTC over the tailnet, directly ==> agent

Inside the app: the window reaches the tailnet through a helper process (gome-remote-tsnet)
  gateway page  -> HTTP proxy on 127.0.0.1 (only to the gateway) -> tailnet
  Mac's video   -> UDP port on 127.0.0.1 (only to the Mac)       -> tailnet
```

- The gateway listens only on a unix socket inside a 0700 directory. Only Tailscale Serve
  reaches it, and Serve overwrites the `Tailscale-User-Login` header with the real login.
- `/api/*` and the `/tunnel` WebSocket accept only logins listed in `allowedLogins`
  (required, no default). `/tunnel` also requires the exact public Origin. Connection
  tickets last 20 seconds and work once, for the login that requested them.
- The Mac agent accepts HTTP only from the gateway's tailnet address and only with the
  gateway's token; the video and the input then travel between your device and the Mac
  directly, encrypted (DTLS-SRTP), and never pass through the gateway.
- The app never uses the Tailscale installed on the device, whether it runs or not. Its node
  belongs to the person who signed in, keeps its key in the app's data directory and stops
  with the app. Known limit: while the app runs, other programs on the same device can reach
  the gateway through the app's loopback proxy, as they can with an installed Tailscale.
- The desktop is shown inside the app. Nothing opens another remote desktop client.
- The gateway and `guacd` decrypt desktop traffic and keyboard input. Run them on a machine
  you trust. Anyone who can run code as the gateway's user can read the credentials file
  and reach the socket; with a passwordless-sudo account that is as powerful as root.
  The Mac credential is the macOS account's own name and password, so a compromised
  gateway exposes more than a screen-sharing-only password would. Every device that passes
  the login check can open the Mac screen without typing a password, so remove a lost
  device from Tailscale: both the device itself and the app's own node, which is listed
  separately as `gome-remote-<computer>`.

## Install the gateway (Ubuntu server)

Requirements: Bun 1.5+, Docker, Tailscale, GNOME Remote Desktop with system
Remote Login enabled for the Ubuntu target.

```sh
git clone https://github.com/WONJUNE-LEE/gome-remote.git ~/remote
cd ~/remote
bun install
bun run build
sudo docker compose -f deploy/compose.yaml up -d
```

The compose file binds `guacd` to **127.0.0.1:4822**, pins the official image, drops all
capabilities and keeps the root filesystem read-only. Never publish guacd: it has no
authentication of its own.

Copy [`deploy/targets.example.json`](deploy/targets.example.json) somewhere private, set
the Mac's Tailscale IP, then create the configuration. Target addresses must be literal
Tailscale IPs or `127.0.0.1`. A target's `protocol` is `rdp`, `vnc` or `agent`; an `agent`
target must have `platform: "mac"`, takes its port from the agent (default 18471) and
needs no other setting. The example file has three targets: the Ubuntu server (`rdp`),
the Mac through its agent (`mac`) and the Mac through Screen Sharing (`mac-vnc`). Without
a config path the command writes `~/.config/gome-remote/gateway.json` (or `$GOME_REMOTE_CONFIG`), the file the service unit
and `set-credential` read.

```sh
bun scripts/init-gateway.mjs \
  --origin https://your-server.your-tailnet.ts.net:8450 \
  --login owner@example.com \
  --targets ~/targets.json
```

Repeat `--login` for each Tailscale login that may use the gateway. The file holds no
secrets. It points at `~/.local/state/gome-remote/gateway.sock` (the socket) and
`~/.config/gome-remote/credentials.json` (the credentials file).

`init-gateway` prints the `set-credential` command each target needs. Store each machine's
credentials with
`bun scripts/set-credential.mjs [<gateway.json>] <target-id>`. The command prompts without echo
and writes the file atomically with mode 600; nothing is passed in arguments or
environment variables. It must run in a real terminal. With one argument the
configuration is `$GOME_REMOTE_CONFIG` or `~/.config/gome-remote/gateway.json`; give the
config path first to use another file.

```sh
bun scripts/set-credential.mjs ubuntu-server        # system Remote Login user name + password
bun scripts/set-credential.mjs mac-vnc              # macOS account name + password (Mac (VNC))
bun scripts/set-credential.mjs <gateway.json> mac --agent-token    # the token the Mac's install.sh showed
```

Always give the config path with `--agent-token`: without it the command writes into the
default configuration's credentials, and during the parallel rollout (section 9 of
[`docs/mac-agent-spec.md`](docs/mac-agent-spec.md)) the file you mean is the candidate's
`gateway.json`, not the running gateway's.

A target without stored credentials shows as 설정 필요. The gateway re-reads the file on
every request, so no restart is needed after `set-credential`. The gateway refuses to
start if the file is not mode 600, is not owned by the gateway user, or is malformed.
Each entry has the shape of its target's method: `{username, password}` for RDP and VNC,
`{agentToken}` for a Mac agent, never a mixture; an entry that does not fit its target
makes the whole file invalid. `--agent-token` is required for agent targets and refused
for the others; the token, like the passwords, is typed at the prompt and never given as an
argument.

### Add and manage devices

There are two ways, and they edit the same files.

- **In the app.** On the list, **기기 추가** takes a name and a kind: a Mac through its
  agent (its Tailscale address and the agent key), another Ubuntu or Linux computer (its
  Tailscale address and its remote login), or the Ubuntu server itself, offered
  only while the list has none. **⋯ → 기기 설정** opens the device page: rename, replace the
  login (password, or agent key) and delete. No restart and no server terminal. Any
  allowed login can do this. The app's writes must carry an Origin equal to the
  gateway's public origin and are refused without one, so a plain `curl` from the server
  terminal gets 403; use the server-terminal path below instead.
- **On the server.** Edit `gateway.json` and restart the gateway, and store the login with
  `scripts/set-credential.mjs`, as above. This keeps working.

What the app does with a login: it sends a password or agent key once and the gateway
stores it in the credentials file. Nothing returns it; the app never shows it, not even
masked, and the list state (켜짐, 설정 필요, ...) is the only feedback. An address cannot
be changed in the app: delete the device and add it again. The last device cannot be
deleted. On every app write the gateway keeps the previous `gateway.json` as
`gateway.json.prev` next to it and logs one line (the action, the target and the login;
never a password or key). A hand edit of `gateway.json` made while the gateway runs is
kept by the next app write. That write, or a restart, makes the gateway use the edited
list of devices; everything else in the file (`allowedLogins` too) needs a restart.
The app does not install the Mac agent (see [The Mac agent](#the-mac-agent)).

Run it as a user service and publish it with Tailscale Serve on a port of its own:

```sh
mkdir -p ~/.config/systemd/user
cp deploy/gome-remote-gateway.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now gome-remote-gateway.service
sudo tailscale serve --bg --https=8450 unix:$HOME/.local/state/gome-remote/gateway.sock
```

Do not use Funnel. Check `tailscale serve status` first and use a free port so existing
routes stay untouched. The socket lives under `~/.local/state`, not `/tmp`, because the
unit sets `PrivateTmp=true`. Enable lingering (`loginctl enable-linger $USER`) if the
service must run without a login session.

If a 0.1.x gateway already runs on this host, do not follow the steps above as written:
the unit name, the configuration path and the Serve port are the ones it uses, and
copying the unit over it would replace the running service. Follow the parallel procedure
in section 8 of [`docs/redesign-spec.md`](docs/redesign-spec.md) instead: a new unit name,
a new configuration path and a new Serve port. Adding the Mac agent to a running gateway
follows section 9 of [`docs/mac-agent-spec.md`](docs/mac-agent-spec.md), which also says
when `publicOrigin` has to change. The unit file hardcodes
`WorkingDirectory=%h/remote` and `Environment=GOME_REMOTE_CONFIG=...`, so a copy for
another checkout or configuration must change both lines.

### The Mac (VNC)

On the Mac, turn on Screen Sharing for the owner's account (System Settings > General >
Sharing > Screen Sharing). macOS then makes `guacd` authenticate with Apple Remote
Desktop credentials, so the credential for a `vnc` Mac target is that macOS account's name
and password. On the server, run `bun scripts/set-credential.mjs mac-vnc` and enter the
macOS account name and password. The separate "VNC viewers may control screen with
password" option is not needed; leave it off. The gateway asks for 16-bit colour from
the Mac to keep a 4K screen responsive, so gradients may show slight banding. This
route measured about 170 to 180 ms from click to picture; it stays as the row for
unlocking the Mac, allowing permissions and as a fallback.

### The Mac agent

A small program in [`agent/mac`](agent/mac) (Rust) that captures the screen with
ScreenCaptureKit, encodes H.264 on the Mac's hardware encoder and sends it over WebRTC;
keyboard and mouse come back on a data channel and are posted as system events. It runs
in the owner's login session, so it exists only while the owner is logged in: after a
reboot, before login, the row says 오프라인. The design and its decisions are in
[`docs/mac-agent-spec.md`](docs/mac-agent-spec.md).

Requirements: macOS 14 or later (the ScreenCaptureKit APIs the agent uses), Rust, the Xcode
command line tools and Tailscale on the Mac (developed and tested on macOS 27). Install and update are the same command, in Terminal on the Mac, as
the logged-in user (not with `sudo`):

```sh
git clone https://github.com/WONJUNE-LEE/gome-remote.git ~/gome-remote   # or update it
cd ~/gome-remote/agent/mac
./install.sh
```

It asks for the Mac's Tailscale address and the gateway server's Tailscale address (first
install only), builds (`cargo build --release --locked`), signs the program with a
certificate it keeps in a keychain of its own (a stable signature is what keeps the macOS
permissions across updates), installs it as root-owned `/usr/local/libexec/gome-remote-agent`
(it asks for the administrator password), writes the root-owned settings
`/usr/local/etc/gome-remote-agent/agent.json` once (the two addresses, port 18471),
creates the token once, loads the LaunchAgent `net.gome.remote-agent`, and checks that the
new program answers within 10 seconds (any HTTP answer of 200, 401 or 403 counts: from the
Mac itself the agent refuses, which proves it is serving). If it does not answer, the
previous program (`gome-remote-agent.prev`) is put back. The installer refuses to run as
root, refuses the environment variables that exist only for its tests, and refuses to
install a program built for development as the operational one.

After the **first** install, two things need a person at the Mac: in System Settings >
Privacy & Security allow `gome-remote-agent` under **Screen & System Audio Recording** and
under **Accessibility**, then restart it with
`launchctl kickstart -k gui/$(id -u)/net.gome.remote-agent` (macOS only applies a new
permission to a program that starts afterwards). On the gateway server run
`bun scripts/set-credential.mjs <gateway.json> mac --agent-token` (the path of the gateway
configuration you are setting up; during the parallel rollout that is the candidate's
`gateway.json`) and paste the token the installer showed (it is shown once; it stays in
`~/Library/Application Support/Gome Remote Agent/token`).

Or add the Mac in the app (**기기 추가**, then the Mac's Tailscale address and the same
token). The agent is still installed on the Mac by hand; the app only takes its address
and key.

The 한/영 key (from a Mac client: Caps Lock) reaches the Mac as Control+Space, the macOS
shortcut "Select the previous input source". It is on by default; keep it on in **System
Settings > Keyboard > Keyboard Shortcuts > Input Sources**.

Good to know:

- **Security.** The agent listens only on the Mac's Tailscale address, answers only the
  gateway's address, and only with the token. Its program and settings are root-owned, it
  takes no argument and no environment variable, and it is signed with the hardened
  runtime. Anyone who controls the gateway server can therefore control the Mac's screen
  and input (as before, when the server held the Mac account password).
  With the desktop app whoever controls the gateway can also read the
  client's clipboard text while the app window is focused, and receives the text that
  clipboard sync sends from the Mac. This is the same trust placed in the gateway for the
  screen and input.
- **The 30-day reconfirmation.** macOS 27 asks the owner every 30 days to confirm that a
  program may record the screen. If the screen goes blank or the row says 권한 필요 (or
  권한 필요(의심)) around then, open Mac (VNC) and click the confirmation window.
- **Updating.** Run `./install.sh` again; the token and settings are kept. The administrator
  password is needed every time, because the program lives in a root-owned folder. If
  the new program does not answer, the old one is restored and the installer says so.
  `./install.sh --dev` installs a separate copy under your home directory for development:
  its own port 18472, label `net.gome.remote-agent-dev`, token, settings and log, and no
  password. Point a separate target at that port to use it.
- **Removing.** `./uninstall.sh` (add `--dev` for the development copy; `--yes` skips the
  question) removes the LaunchAgent, program, settings, token and log. The signing keychain
  is shared by both installs and goes with whichever is removed last, so `--dev` leaves it
  while an operational install exists. Then delete the two entries in System Settings
  yourself; macOS does not let a program do that.
- **Logs.** `~/Library/Logs/gome-remote-agent.log` holds start-up, permission and
  session lines, one statistics line a minute while someone watches, and is
  emptied when it passes 5 MiB.
- **Scope.** The main display only, no sound. Text clipboard sync with the desktop app or a
  browser (see "Using it"), and a typed paste at the lock screen (the held text is typed
  with key codes; nothing else is automated there). Keys: Ctrl stays Control; from a
  device that is not a Mac, Alt is Command and the Windows key is Option, and from a Mac the keys
  are sent as they are. Agent 0.2.0 is the first with clipboard
  sync; installing it needs the owner's `./install.sh` (administrator password), and an older
  agent simply ignores the clipboard messages. With the older agent (0.1.0) the page's paste
  therefore gives no signal at all (no text arrives and no notice appears) until the agent is
  updated.

### Another Ubuntu computer

Any Ubuntu computer on the tailnet can be a target: **기기 추가 → Ubuntu / Linux**, or an `rdp`
entry with its Tailscale address and no `profile`. One without a monitor (tested on Ubuntu
26.04, GNOME 50) runs a desktop session of its own, so there is no login screen in between:

- Install `ubuntu-desktop-minimal` and `gnome-remote-desktop`. On an Ubuntu Server install,
  first mask the sleep targets and pin `renderer: networkd` in a last file of `/etc/netplan`:
  the desktop packages bring a NetworkManager default that would cut the network at the next
  boot.
- `sudo systemctl enable --now gnome-headless-session@<user>`. If gdm refuses it ("The
  connection is closed"), give the unit a drop-in with `DynamicUser=no` and `User=root`.
- As that user: a TLS key and certificate, `grdctl --headless rdp set-tls-key`, `set-tls-cert`,
  `set-credentials` and `enable`, then
  `systemctl --user enable --now gnome-remote-desktop-headless`.
- Let only the gateway's tailnet address reach port 3389 in the firewall.
- Keep the desktop running after updates. Ubuntu's `needrestart` restarts the session unit after a
  library upgrade, and the new session, which meets the old one, ends with exit 0. Add
  `$nrconf{override_rc}{qr(^gnome-headless-session@)} = 0;` in a file under
  `/etc/needrestart/conf.d/`, and `Restart=always` to the unit's drop-in.

### Pasting files into Ubuntu

`guacd` carries text only, so files copied on your device reach an Ubuntu desktop through a
small program there, `agent/linux/gome-remote-files`. The gateway starts it when files are
pasted, over ssh for another computer; it opens no port and does not stay running. It needs
`python3-gi`, which Ubuntu's desktop has, and is tested with GNOME 50 (Ubuntu 26.04). Copy it to
each Ubuntu desktop, owned by the user whose desktop it is:

```sh
install -Dm755 agent/linux/gome-remote-files ~/.local/bin/gome-remote-files
```

Then give the target a `filesCommand` in `gateway.json`, the program and its arguments, and
restart the gateway:

```json
"filesCommand": ["/home/user/.local/bin/gome-remote-files"]
"filesCommand": ["ssh", "-F", "/home/user/.ssh/config", "-oBatchMode=yes", "-oConnectTimeout=10", "my-box", ".local/bin/gome-remote-files"]
```

The second form needs a key that lets the gateway's user in without a question. `-F` leaves out
the system's ssh settings, which ssh refuses inside the service (`PrivateTmp=true` makes their owner
look wrong). A target without `filesCommand` says that it takes no files. The Mac agent takes them by itself from
version 0.2.6.

### Notes

`ignoreCertificate: true` in the Ubuntu target accepts GNOME Remote Desktop's
self-signed certificate, on loopback or over the tailnet, which is encrypted and
authenticated by itself. It is a per-target choice, never global.

## Install the desktop app

Download the installer for your system from the
[latest GitHub Release](https://github.com/WONJUNE-LEE/gome-remote/releases/latest): the
Windows `.exe` (x64, installs for the current user) or the Mac `.dmg` (Apple Silicon,
macOS 14 or later). The app is a [Tauri](https://tauri.app) window around the system's own
WebView (WebView2 on Windows, which the installer adds if it is missing; WebKit on the Mac).
You can also build it yourself: `bun install && bun run dist` on the matching OS, with Rust and
Go installed; the installers land in `desktop/target/release/bundle/`. There is no Linux
app; use a browser.

The device does not need Tailscale: the app brings its own node.

The first install is manual, and neither build is signed by Microsoft or Apple, so confirm
the first-launch prompt (do not disable Gatekeeper or SmartScreen globally):

- Windows: SmartScreen shows "Windows protected your PC". Choose **More info → Run anyway**.
- Mac: the app is signed with a self-signed certificate, which macOS does not trust. On
  macOS 15 and later, try to open the app once, then go to **System Settings → Privacy &
  Security** and choose **Open Anyway** (right-click → Open no longer skips the check there).
  On older macOS, right-click the app and choose **Open**.

Coming from 0.5.x or earlier (the Electron app): it does not update itself to this one, and
the page treats it as a browser. Quit it, on Windows uninstall it, and install the new
version by hand once. The new app uses the same
data directory (`%APPDATA%\gome-remote`, `~/Library/Application Support/gome-remote`), so
the server address and the Tailscale login stay.

After that, updates arrive by themselves. The installed app looks for a new release shortly
after it starts and then every 6 hours, and downloads it in the background. It never
restarts on its own, because you may be in a remote session. The update is installed when
you quit the app, or right away with **다시 시작해서 업데이트** in the settings menu (the
button next to 기기; on the Mac also in the 원격 menu), which appears once a download has
finished. **업데이트 확인** in the same places checks now and tells you the result.
Errors in the background check are only logged. A development run (`bun start`) never
updates itself.

On first launch the app asks for the server address, for example
`your-server.your-tailnet.ts.net:8450`. Then it says **Tailscale 로그인이 필요합니다**:
choose **브라우저에서 로그인** and sign in with an account the gateway allows. The gateway's
own page opens by itself after that. This is needed once per device, and again when
Tailscale expires the device's key (the app then shows the same page). Signed in with the
wrong account? **다른 Tailscale 계정으로 로그인** on the address page signs the app's node out
and asks again. If your tailnet
approves devices by hand, approve `gome-remote-<computer>` in the Tailscale admin console.
On a Mac, allow the **Local Network** prompt: it lets the node connect directly to machines
on the same network instead of through a relay. At later starts the app says **연결 중** for a
moment and opens the list. The window opens at the size it was closed with, never larger than
the screen. Starting the app a second time brings the open window to the front. Change the
address later from **서버 주소 바꾸기** in the settings menu (on the Mac also in the 원격 menu). If the gateway cannot be
reached the app shows the address page again.

Open the same address in a browser for the identical screen. A browser has no node of its
own, so that device must run Tailscale.

## Using it

- Every screen has one 40px bar on top. In a session it shows the machine and the tools:
  붙여넣기 (clipboard paste), 텍스트 입력, the resolution (RDP and the Mac agent; 자동 by
  default), 전체 화면 and **연결 끊기**. The bar sits above the picture, never over it, and hides
  in full screen; F11 toggles full screen locally (on Windows also while the keyboard is
  captured); Escape stays a remote key on a tap.
- **Switching machines.** Click the machine's name in the bar: the others appear as their
  last pictures, and a click goes straight to one. The open session ends first; only one
  machine is connected at a time.
- In the app the bar is the window's title bar: drag it to move the window. On Windows the
  page draws minimise, maximise and close at its right end, and there is no menu bar. On the
  Mac the traffic lights sit over its left end; the **원격** menu (해상도, 텍스트 입력,
  클립보드 붙여넣기, 다시 연결, 연결 끊기) and **View → 전체 화면** stay.
  The bar comes with the gateway page: update the gateway before the app. A 0.6.0 app
  showing an older gateway page has no window buttons on Windows and nothing to drag.
- **기기 추가** (above the list) and each machine's **⋯ → 기기 설정** add, rename, re-key and delete devices;
  see [Add and manage devices](#add-and-manage-devices). The app sends a password or agent
  key once and never shows it again.
- 연결 opens the session screen at once with a card: "<name>에 연결하는 중", a spinner,
  for the Ubuntu login a note that the next screen asks for the Ubuntu password, and 취소,
  which stops the attempt and returns to the list.
- **연결 끊기** (or 연결 끊기 in the Mac menu) ends the session and returns to
  the list, with a short message at the bottom ("<name> 연결을 끊었습니다") and a 다시 연결
  button that opens the same machine again. It goes away after about 6 seconds or when
  another connection starts. Only one machine is connected at a time.
- 한/영 on Ubuntu (RDP): from a Mac, Caps Lock (the Korean Mac's 한/영 key) switches the
  Ubuntu input mode and is no longer sent as Caps Lock; from Windows, the 한/영 key does.
  Both reach Ubuntu as Right Alt, the Hangul key of the Korean 101/104-key layout
  (`kr(kr104)`, the layout ibus-hangul uses), because guacd drops the Hangul keysym.
  Shift+Space also switches (ibus-hangul's default).
- One pointer is drawn over a connected desktop: the remote cursor on the Guacamole paths (RDP
  and VNC), and your own device's pointer in a Mac (agent) session, whose picture has no cursor in it.
- Resolution (Ubuntu, RDP) defaults to **자동 (창 크기)**: the remote desktop follows the window
  size and is resized shortly after the window stops changing. Fixed sizes remain in the picker.
- A Mac (VNC) session uses guacd's local cursor: a normal pointer instead of a dot, moving without round-trip lag.
- A Mac (agent) session shows your own device's pointer over the picture, and the Mac's
  cursor follows it (so hover effects work); the Mac's pointer shapes, such as the text
  cursor, are not shown. Ctrl is Control; from a device that is not a Mac, Alt is Command and the
  Windows key is Option, and from a Mac the keys are sent as they are.
  The text input window types the characters directly and does not touch the Mac's
  clipboard (it is separate from clipboard sync). Opening `#measure` after the address (for example
  `https://your-server.your-tailnet.ts.net:8450/#measure`) shows a small panel that times
  click-to-picture for whichever Mac session is open; without it the page is unchanged.
- Clipboard text (at most 64 KiB of UTF-8; larger text is not sent or cut, and a short
  notice says so). Nothing is pushed when a session starts. Client to remote: the text is
  sent when the remote view gains focus and right before a paste, that is a paste key
  (Cmd+V on a Mac target, Alt+V from a device that is not a Mac; Ctrl+V, Ctrl+Shift+V or Shift+Insert elsewhere) or the
  **붙여넣기** bar button (클립보드 붙여넣기 in the Mac menu). The paste key and every input after it wait up to
  500 ms for the clipboard to be read, so the new text is in place before the V. The Mac menu item
  reads the clipboard even though the native menu took focus from the page, and retries once.
  Remote to client: only while the remote view is focused; a change made while another window
  is in front is dropped. Known limit: a Mac copy made in the last few hundred milliseconds
  before the view loses focus may not arrive; copy again with the view focused. Line endings
  are LF on Mac and Ubuntu and CRLF on Windows. Empty or non-text clipboards are ignored.
  Short notices (4 seconds) appear when text exists but was not sent: too large, the Mac
  refused the read, the bridge refused, or the read timed out. A browser works at best effort
  with the browser's own clipboard permission; a refused permission is silent.
- Files (in the app, from version 0.7.0; Ubuntu and the Mac agent, not Mac (VNC)): copy files or folders in
  Explorer and paste them with the same keys as text. The app sends them first, up to 10 GB at a
  time, with a progress bar and **취소** when it takes a moment, and then presses the paste keys
  on the remote computer. If you clicked or typed something else meanwhile it does not, and
  says to paste once more. Copying alone sends nothing. Whatever was copied last is pasted: after
  something was copied on the remote computer (on Ubuntu, with the keyboard), files copied here
  earlier are left alone until they are copied again or pasted with **붙여넣기**. The files go through the gateway to
  `~/.cache/gome-remote/files` on Ubuntu and `~/Library/Caches/Gome Remote Agent/files` on the
  Mac, where the last paste stays until the next one (earlier ones go after an hour). Links inside
  a folder are left out, and a second file of the same name becomes "name (2)". Files copied on the remote computer do not come back this way.
- Mac (agent) clipboard writes are current-host-only (Universal Clipboard does not carry
  them to other Apple devices). Text the Mac marks as concealed (password managers) is passed on
  with the matching mark where the system allows it, and so is text copied from a password manager
  on the device with the app (Windows and Mac). If Windows Clipboard History still keeps
  Mac-copied text, that is a residual risk: writing the mark on Windows is not yet tested there.
  No clipboard text is logged anywhere; only the reason and the byte length.
- Lock screen (Mac agent): when the Mac is really locked (the console lock, not just a sleeping
  display), Cmd+V (Alt+V from a device that is not a Mac) or **붙여넣기** types the client's text into the password field with key
  codes (characters outside the US layout fall back to Unicode typing). The text is held in the
  agent's memory only and is never written to the Mac pasteboard; it is dropped on unlock and
  at session end. One trailing line break is dropped; text with a line break inside is refused
  with a notice. VNC sessions have no such special case.
- Windows key (desktop app on Windows): while the page has key capture on (a remote view
  with the focus), the app takes these with a low-level keyboard hook before Windows acts on
  them, and hands them to the page: the Windows keys, every key while a Windows key is held,
  Tab, Escape, F4 and Space while Alt is held, and Escape while Ctrl is held. So Win+V, Win+D,
  Alt+Tab and the bare Windows key go to the remote machine (on the Mac the Windows key is
  Option and Alt is Command). Clicking another window releases them. F11 still toggles full
  screen. Win+L and Ctrl+Alt+Del stay with Windows. The Mac app and browsers have no capture.
- Korean text over Mac (VNC): whether macOS Screen Sharing carries Korean and emoji in the
  clipboard is not yet measured (see `docs/verification.md`); until it is, assume Latin-1 text
  only on that path. The Mac agent carries Unicode; Ubuntu (RDP) with Korean is also still to be checked.
- Lost connection: the window says **연결이 끊겼습니다 / 작업은 그대로 남아 있습니다**.
  Choose 다시 연결 or 목록으로. A Mac (agent) session is lost once its connection has been
  down for 3 seconds, and comes back by itself: at once if the window was used in the last 30
  seconds, otherwise when it is next touched (up to ten tries, then the card says why). Ubuntu
  and Mac (VNC) sessions never do, because a repeated failed login can lock an account.
  The list, too, is asked for again every 3 seconds while the gateway cannot be reached. If another device opens the same Mac (agent), the
  older window says **다른 기기에서 연결했습니다** at once; 다시 연결 takes the session
  back. If the page vanishes (browser killed, network lost), the agent lets go of any held
  key or mouse button after 3 seconds of silence.
- If this device's Tailscale account is not in `allowedLogins`, the window says
  **이 기기의 Tailscale 계정으로는 쓸 수 없습니다**.

Not included: audio, copying files back from the remote computer, discovery, several users, per-device allow lists,
Apple/Microsoft code signing (the Mac build uses a self-signed certificate), unattended Mac
login after a FileVault reboot.

## Operations

- **Restart** the gateway after editing `gateway.json` by hand (targets, logins); the app's
  device management needs no restart:
  `systemctl --user restart gome-remote-gateway.service`. Connections drop; the Ubuntu
  session and its windows do not.
- **Add, rename, delete a device or change its login:** in the app (기기 추가, ⋯ → 기기 설정)
  or by hand as above. An address change is delete + add. Every app write logs one line
  (`manage <action> <target> by <login>: ok`, `refused (<status>)` or `failed at ...`) and leaves the previous
  file as `gateway.json.prev`; to undo one, copy it back over `gateway.json` and restart.
- **Change a password:** in the app, or run `set-credential` again for that target. No restart.
- **Stop access:** stop the service and remove only its Serve listener,
  `sudo tailscale serve --https=8450 off`. Never reset all Serve routes.
- **A Mac (agent) row says 오프라인** when the agent does not answer: the Mac is off or
  asleep, nobody is logged in, or the program stopped (`launchctl print
gui/$(id -u)/net.gome.remote-agent` on the Mac). **권한 필요**: allow the two permissions
  (or the 30-day reconfirmation) through Mac (VNC). **잠김** (the screen is locked): the
  row still opens, and the agent shows the lock screen and takes keys, so the Mac is
  unlocked through the agent (spec P1, 2026-10-16); Mac (VNC) stays as the fallback. **권한 필요(의심)**: the screen
  returned only black pictures for a few seconds, or the system stopped the capture while the
  permission still reads as granted and the session could not restart it (the agent restarts
  the capture itself, up to three times a minute, when a display changes its mode); the row
  still opens (the mark clears at the next session), and if the picture stays black the permission is the first thing to check. After a token change on the Mac
  (delete `token` and run `install.sh`), run
  `bun scripts/set-credential.mjs <gateway.json> <id> --agent-token` again, or paste the
  new key on the device page; the
  gateway log says when a token was refused ("did not accept the gateway token").
- **Startup refused?** The log says why (`journalctl --user -u gome-remote-gateway`):
  an empty `allowedLogins`, a legacy `token` field, a credentials file whose mode is not
  600, or a socket directory open to group or others.
- **Stale socket:** a SIGKILL or crash can leave the socket file behind. The next start
  removes it only if it is a socket with nobody listening, and refuses to touch anything
  else.

## Legacy dedicated account

The dedicated-account recovery and rollback tools are in the git tag
`legacy-dedicated-account` (commit `89ab9ec`), for example
`git show legacy-dedicated-account:scripts/setup-remote-login.py`. The old dedicated-account
desktop (`gome-remote-review`) and those tools are gone from this tree. Disabling or
removing that account on a server is a separate, deliberate step that this project does not
perform.

## Development

Bun 1.5+ (CI uses the version in `package.json`). No production credentials are needed.

```sh
bun install
bun run test      # unit and integration tests
bun run check     # TypeScript
bun run build     # UI into dist/
bun run build:tsnet   # the app's Tailscale helper into desktop/binaries (needs Go)
bun start         # the desktop app (needs Rust; builds the helper first)
```

The desktop app is in `desktop/` (Rust, Tauri 2); the helper's source is in `tsnet/`
(`go vet ./...` there). `GO=/path/to/go` names a Go that is not on `PATH`. In `desktop/`,
after `bun run build:tsnet`:

```sh
cargo test --locked                    # on Windows this drives the real keyboard hook
cargo clippy --locked --all-targets -- -D warnings && cargo fmt --check
# The Windows code from Linux (needs cargo-xwin):
bun run --cwd .. build:tsnet x86_64-pc-windows-msvc
cargo xwin clippy --locked --target x86_64-pc-windows-msvc --all-targets -- -D warnings
```

Linux is for development only. It needs `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev
libxdo-dev`. The app does not start the helper for a gateway on `http://127.0.0.1`; on
Linux, restart the app once after entering such an address.

`gome-remote --smoke-test` starts the built app hidden on the address page, with a
throwaway data directory and no network, and exits 0 only if the page and the bridge,
version 8, are as expected. CI runs it on Linux (under `xvfb-run`), Windows and macOS.

### Releasing the desktop app

The page and the app share a contract, the bridge (now version 8: the page can
have copied files sent; since 7 it draws the window's title bar and turns on key capture). When a release changes it, update the gateway
first, then release the app. An app older than version 7 is treated as a browser.

1. Raise `version` in `package.json` and merge it to `main`. The app takes its version from there.
2. Tag the merge commit `vX.Y.Z` and push the tag. `.github/workflows/release.yml` fails unless the
   tag is `v` plus the `package.json` version, builds Windows and Mac, uploads them into one
   draft release, writes `latest.json` (what installed apps read) and publishes the release
   only when `latest.json`, the `.exe`, the `.dmg`, the Mac `.app.tar.gz` and the two `.sig`
   files are all attached. Installed apps never see a half-filled release.
3. Updates are signed with the Tauri updater key, repository secrets
   `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the public half is in
   `desktop/tauri.conf.json`. Installed apps accept no update signed with another key, so
   keep a copy of the private key somewhere safe.
4. The Mac job needs the repository secrets `MAC_SIGN_P12_BASE64` and `MAC_SIGN_P12_PASSWORD`
   (it fails without them rather than ship an unsigned Mac build). Make them once with
   `scripts/make-mac-signing-cert.sh --keep <private directory>`, which prints both values,
   and keep the `.p12` safe. Sign every release with this same certificate (20 years):
   macOS keeps what the user allowed the app (the local network) only for the same signer.

The Mac agent (`agent/mac`) uses macOS frameworks and builds only on a Mac:

```sh
cd agent/mac
cargo test --locked                    # unit tests; most of them also run on Linux
cargo clippy --locked --all-targets -- -D warnings && cargo fmt --check
cargo build --release --locked --features dev-install
```

CI runs the same checks, plus `cargo deny check`, on a macOS runner when `agent/mac` changes
(`.github/workflows/agent-mac.yml`).
`scripts/measure-drive.mjs` drives the `#measure` panel from a headless Chrome for the
verification runs of section 8 of the agent spec.

`bun run test` runs a real gateway on a real unix socket with an independent guacd wire
fixture: login and Origin checks, ticket rules, credential injection, refusal of client
credentials, stale-socket recovery, the credentials file's mode and ownership checks,
`set-credential`'s prompts and atomic write, the UI's API layer, the release workflow, and
that the public tree holds only placeholder identifiers. The desktop shell's origin checks
are `cargo test` in `desktop/`. It does not
control a real Windows or Mac machine; see [`docs/verification.md`](docs/verification.md).

To run everything locally, write a development configuration with a loopback origin and
a `devLogin`, which is allowed only for `http://127.0.0.1:<port>`:

```json
{
  "socketPath": "/tmp/gome-remote-dev/gateway.sock",
  "publicOrigin": "http://127.0.0.1:38991",
  "devLogin": "dev@example.com",
  "allowedLogins": ["dev@example.com"],
  "credentialsFile": "/tmp/gome-remote-dev/credentials.json",
  "targets": [
    {
      "id": "ubuntu-server",
      "name": "Ubuntu 서버",
      "platform": "linux",
      "protocol": "rdp",
      "profile": "gnome-remote-login",
      "hostname": "127.0.0.1",
      "port": 3389,
      "persistent": true
    }
  ]
}
```

```sh
bun run build
GOME_REMOTE_CONFIG=./dev-gateway.json bun server/index.js   # also relays 127.0.0.1:38991
bun scripts/set-credential.mjs ./dev-gateway.json <target-id>
```

Open `http://127.0.0.1:38991/` in a browser, or run `bun start` and enter that address.
`bun run dev` serves the UI alone for layout work; its API calls fail, which shows the
"서버에 연결할 수 없습니다" screen.

## Upstream

Apache Guacamole 1.6.0 provides the RDP/VNC engine and browser client. Its JavaScript is
vendored from the official archive with checksum and licence notices in
[`vendor/`](vendor/README.md). The gateway contains only the authenticated
WebSocket tunnel and the guacd handshake adapter.

- [Guacamole architecture](https://guacamole.apache.org/doc/gug/guacamole-architecture.html)
- [GNOME Remote Desktop configuration](https://github.com/GNOME/gnome-remote-desktop/blob/main/docs/configuration.md)
- [Apple VNC access](https://support.apple.com/en-au/guide/remote-desktop/apde0dd523e/mac)
- [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve)
