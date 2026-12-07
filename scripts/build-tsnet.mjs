// Builds the app's Tailscale helper (tsnet/) for this machine into tsnet/bin, together with
// the licence texts of the Go code in it. electron-builder copies both into the app's
// resources. Needs Go on PATH, or its path in the environment variable GO.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../tsnet/", import.meta.url));
const output = join(source, "bin");
const program =
  process.platform === "win32" ? "gome-remote-tsnet.exe" : "gome-remote-tsnet";
const go = (args) =>
  execFileSync(process.env.GO || "go", args, {
    cwd: source,
    env: { ...process.env, CGO_ENABLED: "0" },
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
