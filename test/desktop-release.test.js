import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFile } from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";
import { latestJson } from "../scripts/latest-json.mjs";

// Windows checks files out with CRLF; every pattern below is written for LF.
const read = async (name) =>
  (await readFile(new URL(`../${name}`, import.meta.url), "utf8")).replace(
    /\r\n/g,
    "\n",
  );
const pkg = JSON.parse(await read("package.json"));
const lock = JSON.parse(await read("package-lock.json"));
const conf = JSON.parse(await read("desktop/tauri.conf.json"));
const releaseText = await read(".github/workflows/release.yml");
const release = yaml.load(releaseText);

// ---- versions and the updater ----

test("the app's version is package.json's, and the lock file agrees", () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.equal(conf.version, "../package.json");
});

test("the app asks this repository's latest release for updates, with the release key", () => {
  assert.deepEqual(conf.plugins.updater.endpoints, [
    "https://github.com/WONJUNE-LEE/gome-remote/releases/latest/download/latest.json",
  ]);
  assert.match(
    Buffer.from(conf.plugins.updater.pubkey, "base64").toString(),
    /minisign public key/,
  );
});

test("latest.json names both platforms' signed files and refuses a missing signature", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gome-latest-"));
  try {
    const exe = "Gome-Remote-9.9.9-x64-setup.exe";
    const app = "Gome-Remote-9.9.9-arm64.app.tar.gz";
    writeFileSync(path.join(dir, `${exe}.sig`), "windows-signature\n");
    assert.throws(() => latestJson(dir, "v9.9.9", "owner/repo"));
    writeFileSync(path.join(dir, `${app}.sig`), "");
    assert.throws(() => latestJson(dir, "v9.9.9", "owner/repo"), /is empty/);
    writeFileSync(path.join(dir, `${app}.sig`), "mac-signature");
    const url = "https://github.com/owner/repo/releases/download/v9.9.9/";
    assert.deepEqual(latestJson(dir, "v9.9.9", "owner/repo", new Date(0)), {
      version: "9.9.9",
      pub_date: "1970-01-01T00:00:00.000Z",
      platforms: {
        "windows-x86_64": {
          signature: "windows-signature",
          url: url + exe,
        },
        "darwin-aarch64": { signature: "mac-signature", url: url + app },
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- .github/workflows/release.yml (parsed, not pattern-matched) ----

const jobs = release.jobs;
const steps = (job) => jobs[job].steps;
const stepNamed = (job, name) => {
  const found = steps(job).filter((step) => step.name === name);
  assert.equal(found.length, 1, `exactly one step "${name}" in ${job}`);
  return found[0];
};
const indexOfStep = (job, name) =>
  steps(job).findIndex((step) => step.name === name);
const MAC = "runner.os == 'macOS'";
const IMPORT = "Import the Mac signing certificate";
const BUILD = "Build and sign";
const UPLOAD = "Upload into the draft release";
const SIGNED = "Check the Mac app inside the update file";
const KEYCHAIN = "Delete the signing keychain";
const PUBLISH_STEP = "Check that every file is attached, then publish";
// `needs` is a string or a list in a workflow
const needs = (job) => [jobs[job].needs ?? []].flat();

test("the release runs on v* tags and its jobs form one chain", () => {
  assert.deepEqual(release.on, { push: { tags: ["v*"] } });
  assert.deepEqual(Object.keys(jobs), [
    "verify-version",
    "draft",
    "build",
    "publish",
  ]);
  assert.deepEqual(needs("verify-version"), []);
  assert.deepEqual(needs("draft"), ["verify-version"]);
  assert.deepEqual(needs("build"), ["draft"]);
  assert.deepEqual(needs("publish"), ["build"]);
});

test("only the jobs that write to the release have write rights", () => {
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.equal(jobs["verify-version"].permissions, undefined);
  for (const job of ["draft", "build", "publish"])
    assert.deepEqual(jobs[job].permissions, { contents: "write" }, job);
});

test("the version job refuses a tag that is not v plus the package version, in that step", () => {
  const checks = steps("verify-version").filter((step) =>
    step.run?.includes("GITHUB_REF_NAME"),
  );
  assert.equal(checks.length, 1);
  const run = checks[0].run;
  assert.match(
    run,
    /expected="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/,
  );
  const compare = run.indexOf('"$GITHUB_REF_NAME" != "$expected"');
  assert.ok(compare >= 0, "compares the tag with the expectation");
  assert.ok(
    run.indexOf("exit 1", compare) > compare,
    "and fails in the same step",
  );
});

test("one job creates the draft release and the platform jobs upload into it", () => {
  const creates = Object.entries(jobs).flatMap(([name, job]) =>
    job.steps
      .filter((s) => s.run?.includes("gh release create"))
      .map(() => name),
  );
  assert.deepEqual(creates, ["draft"], "created in one place only");
  const create = steps("draft")
    .map((step) => step.run)
    .join("\n");
  assert.match(create, /gh release create[\s\S]*--draft/);
  assert.match(create, /isDraft/, "a published release is refused");
  assert.deepEqual([...jobs.build.strategy.matrix.os].sort(), [
    "macos-latest",
    "windows-latest",
  ]);
  assert.equal(jobs.build.strategy["fail-fast"], false);
  const runs = steps("build").map((step) => step.run);
  for (const command of [
    "npm ci",
    "npm test",
    "npm run check",
    "npm run build",
  ])
    assert.ok(runs.includes(command), command);
  assert.ok(runs.indexOf("npm test") < runs.indexOf("npm run build"));
  const build = stepNamed("build", BUILD);
  assert.match(build.run, /tauri build .*createUpdaterArtifacts":true/);
  assert.equal(
    build.env.TAURI_SIGNING_PRIVATE_KEY,
    "${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}",
  );
  const upload = stepNamed("build", UPLOAD);
  assert.match(upload.run, /gh release upload/);
  assert.equal(upload.env.GH_TOKEN, "${{ secrets.GITHUB_TOKEN }}");
});

test("a missing Mac signing secret fails the Mac job before anything is built", () => {
  const step = stepNamed("build", IMPORT);
  assert.equal(step.if, MAC);
  assert.equal(
    step.env.MAC_SIGN_P12_BASE64,
    "${{ secrets.MAC_SIGN_P12_BASE64 }}",
  );
  assert.equal(
    step.env.MAC_SIGN_P12_PASSWORD,
    "${{ secrets.MAC_SIGN_P12_PASSWORD }}",
  );
  const missing = step.run.indexOf('[ -z "$MAC_SIGN_P12_BASE64" ]');
  assert.ok(missing >= 0);
  assert.ok(step.run.indexOf("::error::", missing) > missing);
  assert.ok(step.run.indexOf("exit 1", missing) > missing);
  assert.ok(
    step.run.indexOf("exit 1", missing) <
      step.run.indexOf("security create-keychain"),
    "fails before a keychain is made",
  );
  assert.match(step.run, /security import[^\n]*-T \/usr\/bin\/codesign/);
  assert.match(step.run, /security set-key-partition-list/);
  const partition = step.run.indexOf("security set-key-partition-list");
  const searchList = step.run.indexOf("security list-keychains -d user -s");
  const exportKeychain = step.run.indexOf("GOME_MAC_SIGN_KEYCHAIN=");
  assert.ok(
    searchList > partition && searchList < exportKeychain,
    "the keychain joins the user search list after the key partition list and before the env export (--keychain alone left codesign with no identity on the runner)",
  );
  assert.ok(
    searchList < step.run.indexOf("APPLE_SIGNING_IDENTITY="),
    "the search list is set before the identity is exported",
  );
  assert.match(step.run, /GOME_MAC_SIGN_KEYCHAIN=[^\n]*GITHUB_ENV/);
  assert.match(step.run, /APPLE_SIGNING_IDENTITY=[^\n]*GITHUB_ENV/);
  assert.ok(indexOfStep("build", IMPORT) < indexOfStep("build", BUILD));
});

// The search-list block is cut out of the real workflow text by its markers and run with
// bash against a fake `security`, so the test breaks if the block itself breaks.
// Like the other bash tests here, skipped on Windows: the block only runs on the macOS
// runner, and a Windows `bash` (Git Bash or the WSL launcher) ignores the fake's mode bits.
const posix = process.platform !== "win32";
const bashAvailable = posix && spawnSync("bash", ["-c", "true"]).status === 0;

const searchListBlock = () => {
  const lines = stepNamed("build", IMPORT).run.split("\n");
  // From the first of the listing capture or the array start, so a change of how the
  // listing is read stays inside the block that is run.
  const from = lines.findIndex(
    (l) => l.includes("listing=") || l.includes("existing=()"),
  );
  const to = lines.findIndex((l) =>
    l.includes("security list-keychains -d user -s"),
  );
  assert.ok(from >= 0 && to > from, "the search-list block has its markers");
  return lines.slice(from, to + 1).join("\n");
};

// listing: text the fake prints for `list-keychains -d user`, or null to make it exit 1.
const runSearchList = (listing) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gome-searchlist-"));
  try {
    const record = path.join(dir, "set-args");
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, "security"),
      [
        "#!/bin/bash",
        'if [ "$1 $2 $3" = "list-keychains -d user" ] && [ "$#" -eq 3 ]; then',
        listing === null
          ? "  exit 1"
          : "  printf '%s' \"$FAKE_LISTING\"; exit 0",
        "fi",
        'if [ "$4" = "-s" ]; then printf \'%s\\n\' "$@" > "$FAKE_RECORD"; exit 0; fi',
        "exit 2",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const keychain = path.join(dir, "gome-sign.keychain-db");
    const res = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", searchListBlock()],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          FAKE_LISTING: listing ?? "",
          FAKE_RECORD: record,
          keychain,
        },
      },
    );
    const recorded = existsSync(record)
      ? readFileSync(record, "utf8").split("\n").slice(0, -1)
      : null;
    return { status: res.status, recorded, keychain };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const LOGIN = "/Users/user/Library/Keychains/login.keychain-db";
const SPACED = "/Users/user/Library/Keychains/my keys.keychain-db";

test(
  "the search-list block keeps the existing keychains, spaces included, behind the signing keychain",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    const r = runSearchList(`    "${LOGIN}"\n    "${SPACED}"\n`);
    assert.equal(r.status, 0);
    assert.deepEqual(r.recorded, [
      "list-keychains",
      "-d",
      "user",
      "-s",
      r.keychain,
      LOGIN,
      SPACED,
    ]);
  },
);

test(
  "the search-list block with no existing keychains sets only the signing keychain",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    const r = runSearchList("");
    assert.equal(r.status, 0);
    assert.deepEqual(r.recorded, [
      "list-keychains",
      "-d",
      "user",
      "-s",
      r.keychain,
    ]);
  },
);

test(
  "a failing keychain listing fails the step before the search list is set",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    const r = runSearchList(null);
    assert.notEqual(r.status, 0);
    assert.equal(r.recorded, null);
  },
);

test("the Mac update file is checked before the upload, and the keychain is always deleted", () => {
  const check = stepNamed("build", SIGNED);
  assert.equal(check.if, MAC);
  assert.ok(indexOfStep("build", SIGNED) > indexOfStep("build", BUILD));
  assert.ok(indexOfStep("build", SIGNED) < indexOfStep("build", UPLOAD));
  assert.match(check.run, /codesign --verify --deep --strict/);
  assert.match(check.run, /Contents\/MacOS\/gome-remote-tsnet/);
  assert.match(check.run, /Authority=\$GOME_MAC_SIGN_NAME/);
  assert.match(check.run, /exit 1/);
  assert.equal(release.env.GOME_MAC_SIGN_NAME, "Gome Remote Desktop Signing");
  const clean = stepNamed("build", KEYCHAIN);
  assert.ok(clean.if.includes("always()"));
  assert.ok(clean.if.includes(MAC));
  assert.match(clean.run, /security delete-keychain/);
  assert.equal(indexOfStep("build", KEYCHAIN), steps("build").length - 1);
});

test("the publish step un-drafts in one place, after writing latest.json", () => {
  const all = steps("publish").map((step) => step.run ?? "");
  const written = all.findIndex((run) => run.includes("latest-json.mjs"));
  assert.ok(written >= 0);
  assert.ok(written < all.indexOf(stepNamed("publish", PUBLISH_STEP).run));
  assert.equal(releaseText.match(/--draft=false/g).length, 1);
});

// The publish step's real `run` text, run the way GitHub runs it (bash -e -o pipefail)
// against a fake `gh`. view prints the asset names from a fixture (null makes it fail);
// edit records its arguments, one call per line.
const runPublish = (assetNames) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gome-publish-"));
  try {
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    const assets = path.join(dir, "assets");
    const record = path.join(dir, "edit-calls");
    if (assetNames !== null)
      writeFileSync(assets, assetNames.join("\n") + "\n");
    writeFileSync(
      path.join(bin, "gh"),
      [
        "#!/bin/bash",
        'if [ "$1 $2" = "release view" ]; then cat "$FAKE_ASSETS"; exit $?; fi',
        'if [ "$1 $2" = "release edit" ]; then echo "$*" >> "$FAKE_RECORD"; exit 0; fi',
        "exit 2",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const res = spawnSync(
      "bash",
      ["-e", "-o", "pipefail", "-c", stepNamed("publish", PUBLISH_STEP).run],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          GITHUB_REF_NAME: "v9.9.9",
          GITHUB_REPOSITORY: "owner/repo",
          FAKE_ASSETS: assets,
          FAKE_RECORD: record,
        },
      },
    );
    const calls = existsSync(record)
      ? readFileSync(record, "utf8").split("\n").slice(0, -1)
      : [];
    return {
      status: res.status,
      stderr: res.stderr,
      stdout: res.stdout,
      calls,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const ALL_ASSETS = [
  "latest.json",
  "Gome-Remote-9.9.9-x64-setup.exe",
  "Gome-Remote-9.9.9-x64-setup.exe.sig",
  "Gome-Remote-9.9.9-arm64.dmg",
  "Gome-Remote-9.9.9-arm64.app.tar.gz",
  "Gome-Remote-9.9.9-arm64.app.tar.gz.sig",
];
const PUBLISH_CALL =
  "release edit v9.9.9 --repo owner/repo --draft=false --latest";

test(
  "publish: with every file attached the release is un-drafted once, extra assets are ignored",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    const r = runPublish([...ALL_ASSETS, "notes.txt", "debug.log"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, [PUBLISH_CALL]);
    assert.doesNotMatch(r.stdout, /Missing/);
  },
);

test(
  "publish: any one missing or misnamed file stops the release from being un-drafted",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    for (const name of ALL_ASSETS) {
      // GitHub turns a space of an uploaded name into a dot.
      const dotted = name.replace("Gome-Remote", "Gome.Remote");
      const assets = ALL_ASSETS.flatMap((n) =>
        n !== name ? [n] : dotted === name ? [] : [dotted],
      );
      const r = runPublish(assets);
      assert.notEqual(r.status, 0, name);
      assert.deepEqual(r.calls, [], name);
      assert.match(r.stdout, new RegExp(`Missing ${name}`));
    }
  },
);

test(
  "publish: when the asset list cannot be read nothing is un-drafted",
  { skip: !bashAvailable && "needs bash on a POSIX system" },
  () => {
    const r = runPublish(null);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.calls, []);
  },
);

test("no step prints a secret, directly or through its environment variable", () => {
  const secretNames = new Set();
  const envs = [release.env ?? {}];
  for (const job of Object.values(jobs)) {
    envs.push(job.env ?? {});
    for (const step of job.steps) envs.push(step.env ?? {});
  }
  for (const env of envs)
    for (const [name, value] of Object.entries(env))
      if (String(value).includes("secrets.")) secretNames.add(name);
  assert.ok(secretNames.has("MAC_SIGN_P12_PASSWORD"));
  assert.ok(secretNames.has("TAURI_SIGNING_PRIVATE_KEY"));
  assert.ok(secretNames.has("TAURI_SIGNING_PRIVATE_KEY_PASSWORD"));
  assert.ok(secretNames.has("GH_TOKEN"));
  for (const job of Object.values(jobs))
    for (const step of job.steps) {
      const run = step.run ?? "";
      assert.equal(/\bset -[a-z]*x/.test(run), false, "no shell tracing");
      assert.equal(run.includes("secrets."), false, "secrets only via env");
      for (const line of run.split("\n")) {
        for (const name of secretNames) {
          if (!new RegExp(`\\$\\{?${name}\\b`).test(line)) continue;
          // The one allowed use of printing: the p12 piped into the decoder.
          const decoded =
            /^printf '%s' "\$MAC_SIGN_P12_BASE64" \| openssl base64 -d /.test(
              line,
            );
          assert.ok(
            decoded || !/\b(echo|printf|cat|env|printenv)\b/.test(line),
            `${step.name ?? run}: ${line}`,
          );
        }
      }
    }
});

test("pull request and push builds stay publish-free", async () => {
  const build = await read(".github/workflows/build.yml");
  assert.match(build, /tauri build/);
  assert.equal(build.includes("gh release"), false);
  assert.equal(build.includes("secrets."), false);
});

// ---- scripts/make-mac-signing-cert.sh ----

test("the certificate script makes a 20-year code-signing certificate macOS can import", async () => {
  const script = await read("scripts/make-mac-signing-cert.sh");
  assert.match(script, /CN="Gome Remote Desktop Signing"/);
  assert.match(script, /extendedKeyUsage = critical,codeSigning/);
  assert.match(script, /keyUsage = critical,digitalSignature/);
  assert.match(script, /-days 7305/);
  assert.match(
    script,
    /-keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1/,
  );
  assert.equal(script.includes("BEGIN"), false, "no key material in the file");
  // The workflow looks for the very name the script gives the certificate.
  assert.match(
    releaseText,
    /GOME_MAC_SIGN_NAME: Gome Remote Desktop Signing\n/,
  );
});
