// test/icons.test.ts - the loader's icon and the page's link to it.
import { test } from "node:test";
import assert from "node:assert/strict";

import { faviconSvg } from "../src/icons.ts";

test("the icon is a self-contained SVG document", () => {
  assert.match(faviconSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.ok(faviconSvg.trimEnd().endsWith("</svg>"));
  // No external references: an icon that fetches anything can fail to appear.
  assert.ok(!faviconSvg.includes("href="), "no linked resources");
  assert.ok(!faviconSvg.includes("<script"), "no script");
});

test("the icon shows three rails with exactly one filled", () => {
  const paths = faviconSvg.match(/<path d="M6 [\d.]+h20v5H6z"/g) ?? [];
  assert.equal(paths.length, 3, "three engine bays");
  const filled = faviconSvg.match(/fill="#E8A33D"/g) ?? [];
  assert.equal(filled.length, 1, "one bay marked occupied");
});

test("the page and the icon are built from one palette", async () => {
  // Both surfaces import the same constants, so a colour change lands in both.
  // The test asserts the wiring rather than repeating the values.
  const [{ palette }, page] = await Promise.all([import("../src/palette.ts"), import("../src/status-page.ts")]);
  const html = (page as { statusPage: (...a: unknown[]) => string }).statusPage(
    { status: () => ({ resident: null, homeEngine: null, homeStopRequested: false, engines: [], models: [], aliases: {} }) },
    [],
  );
  for (const colour of Object.values(palette)) {
    assert.ok(html.includes(colour), `the page does not use ${colour}`);
    assert.ok(faviconSvg.includes(colour), `the icon does not use ${colour}`);
  }
});

test("the loader's page links its icon at a fixed address", async () => {
  const [{ palette }, page] = await Promise.all([import("../src/palette.ts"), import("../src/status-page.ts")]);
  void palette;
  const html = (page as { statusPage: (...a: unknown[]) => string }).statusPage(
    { status: () => ({ resident: null, homeEngine: null, homeStopRequested: false, engines: [], models: [], aliases: {} }) },
    [],
  );
  assert.match(html, /<link rel="icon" href="\/loader\/icon\.svg"/);
});
