import * as esbuild from "esbuild";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const distDir = path.join(__dirname, "dist");

mkdirSync(distDir, { recursive: true });

// 1. Bundle browser UI into a single strict-CSP HTML file (zero external assets).
const uiBuild = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "ui.ts")],
  bundle: true,
  format: "esm",
  minify: true,
  write: false,
  target: ["es2022"],
});

const uiJs = uiBuild.outputFiles[0].text;

const paneHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Orbtile</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    background: var(--color-background-primary, #111114);
    color: var(--color-text-primary, #f5f5f7);
    font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, sans-serif);
    min-height: 100%;
    user-select: none;
    -webkit-user-select: none;
  }
  body { padding: 10px; }
  .shell {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
    max-width: 608px;
    margin: 0 auto;
    position: relative;
  }
  .shell.ff-portrait,
  .shell.ff-list { max-width: 410px; }
  .pad { display: flex; flex-direction: column; gap: 6px; width: 100%; }
  .grid { display: grid; gap: 6px; width: 100%; }
  .grid-list { grid-template-columns: minmax(0, 1fr); }
  .grid-portrait { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .grid-keypad { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .grid-landscape { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .tile {
    background: var(--color-background-secondary, #1a1a21);
    border: 1px solid var(--color-border-primary, rgba(255, 255, 255, 0.06));
    padding: 0;
    cursor: pointer;
    border-radius: 10px;
    overflow: hidden;
    display: block;
    width: 100%;
    transition: transform 80ms ease, filter 120ms ease;
    touch-action: manipulation;
  }
  .tile.empty {
    min-height: 54px;
    opacity: 0.25;
    cursor: default;
  }
  .tile.pressed { transform: scale(0.965); }
  .tile.long-pulse { filter: brightness(1.22); }
  .tile:focus-visible,
  .bar-btn:focus-visible,
  .primary:focus-visible,
  .hitbox:focus-visible,
  .pager-nav-btn:focus-visible,
  .pager-thumb:focus-visible,
  .pager-device-half:focus-visible,
  .pager-more:focus-visible,
  .pager-menu-item:focus-visible {
    outline: 2px solid #e07a5f;
    outline-offset: 2px;
  }
  .tile img { display: block; width: 100%; height: auto; pointer-events: none; }
  .focus-bar {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 8px;
  }
  .pager-bar {
    position: relative;
    width: 100%;
    height: 40px;
    padding: 0 5px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(max-content, 1fr);
    align-items: center;
    gap: 5px;
    background: #0b0b0a;
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 9px 9px 13px 13px;
  }
  .pager-left {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 5px;
  }
  .pager-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 5px;
  }
  .pager-nav {
    height: 30px;
    background: #1f1a12;
    border: 1px solid #8a6a36;
    border-radius: 4px 6.67px 6.67px 8px;
    overflow: hidden;
    display: inline-flex;
    align-items: center;
    transition: opacity 220ms ease;
  }
  .pager-nav.is-hidden {
    opacity: 0;
    pointer-events: none;
  }
  @media (max-width: 280px) {
    .pager-nav.is-hidden {
      display: none;
    }
  }
  .pager-nav-btn {
    width: 30px;
    height: 30px;
    padding: 0;
    border: none;
    background: transparent;
    color: #f2ead8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 120ms ease;
  }
  .pager-nav-btn:hover:not(:disabled) {
    background: rgba(242, 234, 216, 0.08);
  }
  .pager-nav-btn:disabled {
    cursor: default;
  }
  .pager-nav-btn:disabled svg {
    opacity: 0.3;
  }
  .pager-nav-sep {
    width: 1px;
    height: 26px;
    background: #4a3c26;
    flex-shrink: 0;
  }
  .pager-minimap {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .pager-thumb {
    width: 46px;
    height: 31px;
    padding: 2.5px;
    border-radius: 6px;
    background: #0b0b0a;
    border: 1px solid transparent;
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    grid-template-rows: repeat(3, 1fr);
    gap: 1.5px;
    cursor: default;
  }
  .pager-thumb.is-current {
    border-color: #c9b48a;
  }
  .pager-thumb.is-clickable {
    cursor: pointer;
  }
  .pager-thumb.is-clickable:hover {
    border-color: rgba(201, 180, 138, 0.45);
  }
  .pager-cell {
    border-radius: 2.5px;
    background: #0b0b0a;
    position: relative;
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .pager-orb {
    width: 9.2px;
    height: 9.2px;
    flex-shrink: 0;
    border-radius: 50%;
    opacity: 0;
    transition: opacity 180ms ease;
  }
  .pager-orb.is-lit {
    opacity: 1;
  }
  .pager-device {
    display: inline-flex;
    align-items: stretch;
    height: 30px;
    overflow: hidden;
  }
  .pager-device-half {
    width: 30px;
    height: 30px;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: transform 120ms ease, background-color 140ms ease, border-color 140ms ease;
  }
  .pager-device-half:active {
    transform: scale(0.94);
  }
  .half-keypad {
    border-radius: 6.67px 0 0 6.67px;
    border-top: 1px solid;
    border-bottom: 1px solid;
    border-left: 1px solid;
    border-right: none;
  }
  .half-phone {
    border-radius: 0;
    border-top: 1px solid;
    border-bottom: 1px solid;
    border-left: none;
    border-right: none;
  }
  .half-check-setup {
    border-radius: 0 6.67px 6.67px 0;
    border-top: 1px solid;
    border-bottom: 1px solid;
    border-right: 1px solid;
    border-left: none;
  }
  .pager-device-half.is-off {
    background: #24150c;
    border-color: #9a5530;
  }
  .pager-device-half.is-off:hover {
    background: #2e1b0f;
    border-color: #e07b3a;
  }
  .pager-device-half.is-off:active {
    background: #1a0f08;
    border-color: #e07b3a;
  }
  .pager-device-half.is-released,
  .pager-device-half.is-warning {
    background: #231d0b;
    border-color: #a68222;
    color: #f2c94c;
  }
  .pager-device-half.is-released:hover,
  .pager-device-half.is-warning:hover {
    background: #2d250e;
    border-color: #eab308;
    color: #fde047;
  }
  .pager-device-half.is-released:active,
  .pager-device-half.is-warning:active {
    background: #191508;
    border-color: #eab308;
    color: #fde047;
  }
  .pager-device-half.is-on {
    background: #122019;
    border-color: #3e8c66;
  }
  .pager-device-half.is-on:hover {
    background: #162a20;
    border-color: #6ee7b7;
  }
  .pager-device-half.is-on:active {
    background: #0e1914;
    border-color: #6ee7b7;
  }
  .pager-device-half.is-disabled {
    background: #161615;
    border-color: #45433e;
  }
  .pager-device-half.is-disabled:hover {
    background: #1e1e1c;
    border-color: #6b6861;
  }
  .pager-device-sep {
    width: 1px;
    flex-shrink: 0;
    align-self: stretch;
    background: rgba(242, 234, 216, 0.16);
  }
  .pager-more {
    width: 30px;
    height: 30px;
    padding: 0;
    border-radius: 6.67px 4px 8px 6.67px;
    background: transparent;
    border: 1.25px solid #f2ead8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2.5px;
    cursor: pointer;
    transition: background-color 120ms ease;
  }
  .pager-more:hover {
    background: rgba(242, 234, 216, 0.1);
  }
  .pager-more-dot {
    width: 2.5px;
    height: 2.5px;
    border-radius: 50%;
    background: #f2ead8;
  }
  .pager-menu {
    position: absolute;
    right: 5px;
    bottom: 46px;
    z-index: 20;
    min-width: 196px;
    padding: 5px;
    background: #181716;
    border: 1px solid rgba(242, 234, 216, 0.16);
    border-radius: 10px;
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .pager-menu[hidden] {
    display: none;
  }
  .pager-menu-item {
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 6px;
    padding: 7px 10px;
    font-size: 12.5px;
    color: #f2ead8;
    cursor: pointer;
  }
  .pager-menu-item:hover {
    background: rgba(242, 234, 216, 0.1);
  }
  .menu-sep {
    border: none;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    margin: 3px 4px;
  }
  .bar-btn {
    background: var(--color-background-secondary, #1d1d24);
    color: var(--color-text-primary, #f5f5f7);
    border: 1px solid var(--color-border-primary, #32323c);
    border-radius: 8px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .bar-btn:disabled { opacity: 0.4; cursor: default; }
  .focus-stage {
    position: relative;
    width: 100%;
    border-radius: 12px;
    overflow: hidden;
    cursor: pointer;
  }
  .focus-img { display: block; width: 100%; height: auto; }
  .focus-hitboxes {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .hitbox {
    position: absolute;
    background: transparent;
    border: none;
    border-radius: 10px;
    cursor: pointer;
    pointer-events: auto;
  }
  .hitbox:hover { background: rgba(255, 255, 255, 0.08); }
  .card {
    background: var(--color-background-secondary, #1b1b22);
    border: 1px solid var(--color-border-primary, #2e2e38);
    border-radius: 12px;
    padding: 18px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .card h2 { font-size: 15px; font-weight: 600; }
  .card p {
    font-size: 13px;
    line-height: 1.45;
    color: var(--color-text-secondary, #a1a1aa);
  }
  .card .note { font-size: 12px; color: var(--color-text-primary, #e4e4e7); }
  .primary {
    align-self: flex-start;
    border: none;
    border-radius: 8px;
    padding: 8px 14px;
    background: #e07a5f;
    color: #111114;
    font-weight: 600;
    font-size: 13px;
    cursor: pointer;
  }
  .primary:hover { filter: brightness(1.06); }
</style>
</head>
<body>
<div id="root"></div>
<script type="module">${uiJs}</script>
</body>
</html>
`;

const htmlPath = path.join(distDir, "pane.html");
writeFileSync(htmlPath, paneHtml, "utf8");

// 2. Bundle MCP server into a standalone zero-runtime-dependency ESM file.
const serverPath = path.join(distDir, "server.mjs");
await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "server.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  minify: true,
  target: ["node20"],
  outfile: serverPath,
  banner: {
    js: 'import { createRequire as __orbtileCreateRequire } from "node:module"; const require = __orbtileCreateRequire(import.meta.url);',
  },
});

// 3. Copy standalone dist artifacts into all 4 host plugin packages.
const hostDistDirs = [
  path.join(repoRoot, "antigravity", "orbtile", "dist"),
  path.join(repoRoot, "zcode", "orbtile", "dist"),
  path.join(repoRoot, "claude", "orbtile", "dist"),
  path.join(repoRoot, "codex", "orbtile", "dist"),
];

for (const dir of hostDistDirs) {
  mkdirSync(dir, { recursive: true });
  copyFileSync(htmlPath, path.join(dir, "pane.html"));
  copyFileSync(serverPath, path.join(dir, "server.mjs"));
}

console.log(
  `Built pane.html (${Buffer.byteLength(paneHtml, "utf8")} bytes) + standalone server.mjs -> synced to ${hostDistDirs.length} host plugins`,
);
