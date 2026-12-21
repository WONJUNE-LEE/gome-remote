// Writes latest.json, the file installed apps ask for updates, from the .sig files of a
// release: node scripts/latest-json.mjs <directory with the .sig files> <tag> <owner/repo>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function latestJson(directory, tag, repository, date = new Date()) {
  const version = tag.replace(/^v/, "");
  const platforms = {};
  for (const [platform, file] of [
    ["windows-x86_64", `Gome-Remote-${version}-x64-setup.exe`],
    ["darwin-aarch64", `Gome-Remote-${version}-arm64.app.tar.gz`],
  ]) {
    const signature = readFileSync(join(directory, `${file}.sig`), "utf8");
    if (!signature.trim()) throw new Error(`${file}.sig is empty`);
    platforms[platform] = {
      signature: signature.trim(),
      url: `https://github.com/${repository}/releases/download/${tag}/${file}`,
    };
  }
  return { version, pub_date: date.toISOString(), platforms };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [directory, tag, repository] = process.argv.slice(2);
  writeFileSync(
    join(directory, "latest.json"),
    `${JSON.stringify(latestJson(directory, tag, repository), null, 2)}\n`,
  );
}
