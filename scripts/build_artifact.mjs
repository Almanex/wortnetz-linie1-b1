#!/usr/bin/env node
/**
 * Compiles modular WortNetz sources + Kapitel 1 data into a single self-contained
 * standalone HTML file mapped to Antigravity generative_ui host semantic tokens.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
const rawCss = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
const packJson = JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, "data/kapitel_01.json"), "utf8")));
const campaignJson = JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, "data/campaign.json"), "utf8")));

function stripModuleSyntax(code) {
  return code
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']\.\/[^"']+["'];\s*/gm, "")
    .replace(/^export\s+class\s+/gm, "class ")
    .replace(/^export\s+async\s+function\s+/gm, "async function ")
    .replace(/^export\s+function\s+/gm, "function ");
}

const jsBundle = [
  stripModuleSyntax(fs.readFileSync(path.join(root, "src/storage.js"), "utf8")),
  stripModuleSyntax(fs.readFileSync(path.join(root, "src/matchmaker.js"), "utf8")),
  stripModuleSyntax(fs.readFileSync(path.join(root, "src/audio.js"), "utf8")),
  stripModuleSyntax(fs.readFileSync(path.join(root, "src/graph.js"), "utf8")),
  stripModuleSyntax(fs.readFileSync(path.join(root, "src/app.js"), "utf8"))
].join("\n\n");

// Adapt CSS so artifact uses host-injected generative_ui semantic tokens with NO local color fallbacks on :root
const bodyCss = rawCss.slice(rawCss.indexOf("*,"));
const artifactCss = `/* WortNetz Standalone Artifact — mapped directly to host semantic tokens */
:root {
  --wn-bg: var(--background);
  --wn-canvas-bg: var(--background);
  --wn-surface: var(--card);
  --wn-surface2: var(--content);
  --wn-fg: var(--foreground);
  --wn-muted: var(--muted-foreground);
  --wn-border: var(--border);
  --wn-primary: var(--primary);
  --wn-primary-fg: var(--primary-foreground);
  --wn-success: var(--success);
  --wn-warning: var(--warning);
  --wn-error: var(--error);
  --wn-c1: var(--chart-1);
  --wn-c2: var(--chart-2);
  --wn-c3: var(--chart-3);
  --wn-c4: var(--chart-4);
  --wn-c5: var(--chart-5);
  --wn-c6: var(--chart-6);
  --wn-radius-sm: 10px;
  --wn-radius-md: 14px;
  --wn-radius-lg: 20px;
  --wn-shadow: 0 2px 10px color-mix(in srgb, var(--foreground) 6%, transparent);
  --wn-shadow-lg: 0 16px 42px color-mix(in srgb, var(--foreground) 18%, transparent);
  scrollbar-color: var(--muted-foreground) var(--content);
}
#btn-theme { display: none; }
${bodyCss}
`;

// Also ensure canvas tooltip/font sizes respect >= 12px and theme toggle supports host light/dark class
const headMatch = indexHtml.match(/<body[^>]*>([\s\S]*)<\/body>/);
if (!headMatch) throw new Error("Could not extract body from index.html");
let bodyHtml = headMatch[1]
  .replace(/<script\s+type="module"\s+src="\.\/src\/app\.js"><\/script>/, "")
  .trim();

const safeDataScript = `window.__WORTNETZ_EMBEDDED_DATA__ = { pack: ${packJson.replace(/</g, "\\u003c")}, campaign: ${campaignJson.replace(/</g, "\\u003c")} };`;

const outHtml = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>WortNetz · Kapitel 1: Neu am Arbeitsplatz | Linie 1 Beruf B1</title>
  <style>
${artifactCss}
  </style>
</head>
<body>
${bodyHtml}
<script>
${safeDataScript}
</script>
<script>
(function(){
"use strict";
${jsBundle}
})();
</script>
</body>
</html>
`;

const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });
const outFile = path.join(distDir, "wortnetz_kapitel_1.html");
fs.writeFileSync(outFile, outHtml, "utf8");
console.log(`Built ${outFile} (${(Buffer.byteLength(outHtml) / 1024).toFixed(1)} KB)`);
