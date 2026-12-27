#!/usr/bin/env node
/**
 * Compiles modular WortNetz sources + a selected chapter pack into a single
 * self-contained standalone HTML file mapped to Antigravity generative_ui host tokens.
 *
 * Usage: node scripts/build_artifact.mjs [kap_01|kap_02|...]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const targetChapter = process.argv[2] || "kap_07";
const campaign = JSON.parse(fs.readFileSync(path.join(root, "data/campaign.json"), "utf8"));
const chMeta = campaign.chapters.find((c) => c.id === targetChapter);
if (!chMeta || !chMeta.file) {
  throw new Error(`Chapter ${targetChapter} is not active or missing file in campaign.json`);
}

const indexHtml = fs.readFileSync(path.join(root, "index.html"), "utf8");
const rawCss = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
const pack = JSON.parse(fs.readFileSync(path.join(root, "data", chMeta.file), "utf8"));
const packJson = JSON.stringify(pack);
const campaignJson = JSON.stringify(campaign);

function stripModuleSyntax(code) {
  return code
    .replace(/^import\s+\{[\s\S]*?\}\s+from\s+["']\.\/[^"']+["'];\s*/gm, "")
    .replace(/^export\s+class\s+/gm, "class ")
    .replace(/^export\s+async\s+function\s+/gm, "async function ")
    .replace(/^export\s+function\s+/gm, "function ");
}

function compactLines(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"))
    .join("\n");
}

const jsBundle = compactLines(
  [
    stripModuleSyntax(fs.readFileSync(path.join(root, "src/storage.js"), "utf8")),
    stripModuleSyntax(fs.readFileSync(path.join(root, "src/matchmaker.js"), "utf8")),
    stripModuleSyntax(fs.readFileSync(path.join(root, "src/audio.js"), "utf8")),
    stripModuleSyntax(fs.readFileSync(path.join(root, "src/graph.js"), "utf8")),
    stripModuleSyntax(fs.readFileSync(path.join(root, "src/app.js"), "utf8"))
  ].join("\n")
);

// Adapt CSS so artifact uses host-injected generative_ui semantic tokens with NO local color fallbacks on :root
const bodyCss = rawCss.slice(rawCss.indexOf("*,"));
const artifactCss = compactLines(`:root {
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
  --wn-c7: var(--primary);
  --wn-radius-sm: 10px;
  --wn-radius-md: 14px;
  --wn-radius-lg: 20px;
  --wn-shadow: 0 2px 10px color-mix(in srgb, var(--foreground) 6%, transparent);
  --wn-shadow-lg: 0 16px 42px color-mix(in srgb, var(--foreground) 18%, transparent);
  scrollbar-color: var(--muted-foreground) var(--content);
}
#btn-theme { display: none; }
${bodyCss}`);

const headMatch = indexHtml.match(/<body[^>]*>([\s\S]*)<\/body>/);
if (!headMatch) throw new Error("Could not extract body from index.html");
let bodyHtml = headMatch[1]
  .replace(/<script\s+type="module"\s+src="\.\/src\/app\.js"><\/script>/, "")
  .trim();

const safeDataScript = `window.__WORTNETZ_EMBEDDED_DATA__ = { campaign: ${campaignJson.replace(/</g, "\\u003c")}, packs: { ${JSON.stringify(targetChapter)}: ${packJson.replace(/</g, "\\u003c")} }, defaultChapterId: ${JSON.stringify(targetChapter)} };`;

const outHtml = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>WortNetz · Kapitel ${chMeta.number}: ${pack.titleDe.replace(/^\d+\.\s*/, "")} | Linie 1 Beruf B1</title>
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
const outFile = path.join(distDir, `wortnetz_kapitel_${chMeta.number}.html`);
fs.writeFileSync(outFile, outHtml, "utf8");
console.log(`Built ${outFile} (${(Buffer.byteLength(outHtml) / 1024).toFixed(1)} KB)`);
