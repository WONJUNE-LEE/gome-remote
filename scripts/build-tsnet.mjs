// Builds the app's Tailscale helper (tsnet/) into desktop/binaries, together with the
// licence texts of the Go code in it. Tauri puts both into the app. Needs Go on PATH, or its
// path in the environment variable GO. The argument is the Rust target triple to build for;
// without one it is this machine's.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../tsnet/", import.meta.url));
const output = fileURLToPath(new URL("../desktop/binaries/", import.meta.url));
const targets = {
  "x86_64-pc-windows-msvc": ["windows", "amd64"],
  "aarch64-apple-darwin": ["darwin", "arm64"],
  "x86_64-unknown-linux-gnu": ["linux", "amd64"],
};
const triple =
  process.argv[2] ||
  {
    win32: "x86_64-pc-windows-msvc",
    darwin: "aarch64-apple-darwin",
    linux: "x86_64-unknown-linux-gnu",
  }[process.platform];
if (!targets[triple]) throw new Error(`build-tsnet: unknown target ${triple}`);
const [GOOS, GOARCH] = targets[triple];
const program = `gome-remote-tsnet-${triple}${GOOS === "windows" ? ".exe" : ""}`;
const go = (args) =>
  execFileSync(process.env.GO || "go", args, {
    cwd: source,
    env: { ...process.env, CGO_ENABLED: "0", GOOS, GOARCH },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });

mkdirSync(output, { recursive: true });
go([
  "build",
  "-trimpath",
  "-ldflags",
  "-s -w",
  "-o",
  join(output, program),
  ".",
]);

const modules = new Map([
  ["Go standard library", go(["env", "GOROOT"]).trim()],
]);
for (const line of go([
  "list",
  "-deps",
  "-f",
  "{{with .Module}}{{if .Version}}{{.Path}} {{.Version}}\t{{.Dir}}{{end}}{{end}}",
  ".",
]).split(/\r?\n/)) {
  const [name, directory] = line.split("\t");
  if (directory) modules.set(name, directory);
}
const notices = [];
for (const [name, directory] of modules)
  for (const file of readdirSync(directory, { withFileTypes: true }))
    if (
      file.isFile() &&
      /^(licen[cs]e|copying|notice|patents)/i.test(file.name)
    )
      notices.push(
        `==== ${name}: ${file.name} ====\n\n${readFileSync(join(directory, file.name), "utf8")}`,
      );
writeFileSync(
  join(output, "gome-remote-tsnet-licenses.txt"),
  notices.join("\n\n"),
);
console.log(`build-tsnet: ${program} and ${modules.size} modules' licences`);
