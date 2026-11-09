// icons.ts - the loader's own icon.
//
// The mark is the engine bay board from the status page at icon size: three
// rails, one of them filled. That is what the loader is - several engines, one
// holding the hardware - and it uses the page's own colours, so the browser tab
// and the page agree.
//
// It is an SVG rather than a bitmap: the mark is geometry, so the source stays
// readable and no binary asset needs to be kept in step with the palette. Every
// browser that can reach this page renders it.
//
// It is served at a fixed address for the same reason /loader/status is: `/`
// belongs to whichever engine is running, so it cannot be relied on. An engine's
// own page declares its own icon, which takes precedence, so an engine keeps its
// identity while it is the one being shown.

import { palette } from "./palette.ts";

const { panel: PANEL, rule: RULE, amber: AMBER } = palette;

/**
 * Three rails in a 32-unit design space, two empty and one filled. The filled
 * one is the middle, matching the page's arrangement for the engine that holds
 * the GPUs.
 */
const RAILS = [
  { y: 6, filled: false },
  { y: 13.5, filled: true },
  { y: 21, filled: false },
];

export const faviconSvg: string = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">`,
  `  <rect width="32" height="32" rx="7" fill="${PANEL}"/>`,
  ...RAILS.map(
    (rail) =>
      `  <path d="M6 ${rail.y}h20v5H6z" fill="${rail.filled ? AMBER : "none"}" ` +
      `stroke="${rail.filled ? AMBER : RULE}" stroke-width="1.5"/>`,
  ),
  `</svg>`,
].join("\n");
