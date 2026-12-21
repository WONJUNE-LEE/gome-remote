import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Rules only a real browser could show: they are read from the stylesheet.
const css = (
  await readFile(new URL("../src/style.css", import.meta.url), "utf8")
).replace(/\s+/g, " ");
const body = (selector) => {
  const start = css.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `rule ${selector}`);
  return css.slice(start, css.indexOf("}", start));
};

test("only the remote cursor shows over a connected desktop", () => {
  assert.match(
    css,
    /\.remote-surface\.remote-connected, \.remote-surface\.remote-connected \* \{ cursor: none !important; \}/,
  );
  assert.match(body(".remote-cursor"), /visibility: hidden/);
  assert.match(
    body(".remote-connected.remote-pointer-active .remote-cursor"),
    /visibility: visible/,
  );
});

test("the top bar takes its own room and never covers the remote picture", () => {
  assert.match(body(".topbar"), /flex-shrink: 0/);
  assert.doesNotMatch(body(".topbar"), /position: (absolute|fixed)/);
});

// WCAG relative luminance contrast of two #rrggbb colours.
const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("words stay readable (AA 4.5:1) in light and dark, also on a device that cannot open", () => {
  const light = css.match(/:root \{[^}]*\}/)[0];
  const dark = css.match(/prefers-color-scheme: dark\) \{ :root \{[^}]*\}/)[0];
  const value = (block, name) =>
    (block.match(new RegExp(`${name}: (#[0-9a-f]{6})`, "i")) ??
      light.match(new RegExp(`${name}: (#[0-9a-f]{6})`, "i")))[1];
  for (const block of [light, dark]) {
    for (const ink of ["--ink", "--muted", "--danger-ink", "--accent-text"])
      for (const paper of ["--bg", "--surface"])
        assert.ok(
          contrast(value(block, ink), value(block, paper)) >= 4.5,
          `${ink} on ${paper}`,
        );
    assert.ok(contrast("#ffffff", value(block, "--accent")) >= 4.5);
    assert.ok(contrast(value(block, "--warn"), value(block, "--bg")) >= 4.5);
  }
  // Only the picture is dimmed.
  assert.doesNotMatch(body(".device"), /opacity/);
  assert.match(body(".device-connect:disabled"), /opacity: 1/);
});
