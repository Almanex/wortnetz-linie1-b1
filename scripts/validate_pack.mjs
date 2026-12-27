#!/usr/bin/env node
/**
 * Strict validator for WortNetz chapter JSON packs.
 * Checks node count, combining stress marks, graph connectivity from starters,
 * minimum degree >= 2, challenge validity, 100% node coverage, and boss raid.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packPath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(__dirname, "../data/kapitel_01.json");

const STRESS_MARK_RE = /[\u0323\u0331\u0332]/;

export function validatePack(pack, expectedNodeCount = null) {
  const errors = [];
  const warnings = [];

  if (!pack || typeof pack !== "object") {
    return { errors: ["Pack must be a JSON object"], warnings, stats: {} };
  }

  // 1. Scan entire JSON for leftover PDF stress marks
  const scanStrings = (val, loc = "$") => {
    if (typeof val === "string") {
      if (STRESS_MARK_RE.test(val.normalize("NFD"))) {
        errors.push(`Leftover stress mark at ${loc}: "${val}"`);
      }
    } else if (Array.isArray(val)) {
      val.forEach((v, i) => scanStrings(v, `${loc}[${i}]`));
    } else if (val && typeof val === "object") {
      for (const [k, v] of Object.entries(val)) {
        scanStrings(v, `${loc}.${k}`);
      }
    }
  };
  scanStrings(pack);

  const sections = pack.sections || [];
  const nodes = pack.nodes || [];
  const edges = pack.edges || [];
  const challenges = pack.challenges || [];
  const boss = pack.boss;

  if (expectedNodeCount) {
    if (nodes.length !== expectedNodeCount) {
      errors.push(`Expected ${expectedNodeCount} nodes, got ${nodes.length}`);
    }
  } else if (nodes.length < 20) {
    errors.push(`Expected at least 20 nodes, got ${nodes.length}`);
  }

  const sectionIds = new Set(sections.map((s) => s.id));
  const nodeMap = new Map();
  const starters = [];

  for (const n of nodes) {
    if (!n.id || nodeMap.has(n.id)) {
      errors.push(`Invalid or duplicate node id: ${n.id}`);
      continue;
    }
    nodeMap.set(n.id, n);
    if (!n.lemma || !n.ru || !n.example || !n.exampleRu) {
      errors.push(`Node ${n.id} missing required text field`);
    }
    if (!sectionIds.has(n.section)) {
      errors.push(`Node ${n.id} references unknown section: ${n.section}`);
    }
    if (!["noun", "verb", "adj", "phrase"].includes(n.pos)) {
      errors.push(`Node ${n.id} has invalid pos: ${n.pos}`);
    }
    if (n.starter) starters.push(n.id);
  }

  if (starters.length < 3) {
    errors.push(`Expected at least 3 starter nodes, got ${starters.length}`);
  }

  // 2. Edges
  const adj = new Map();
  for (const id of nodeMap.keys()) adj.set(id, new Set());
  const edgeKeys = new Set();
  const validEdgeTypes = new Set(["root", "collocation", "confusable", "scene"]);

  for (const [idx, e] of edges.entries()) {
    if (!nodeMap.has(e.source) || !nodeMap.has(e.target)) {
      errors.push(`Edge[${idx}] has unknown endpoint: ${e.source} -> ${e.target}`);
      continue;
    }
    if (e.source === e.target) {
      errors.push(`Edge[${idx}] is a self-loop on ${e.source}`);
      continue;
    }
    if (!validEdgeTypes.has(e.type)) {
      errors.push(`Edge[${idx}] has invalid type: ${e.type}`);
    }
    const pairKey = [e.source, e.target].sort().join("::");
    if (edgeKeys.has(pairKey)) {
      errors.push(`Duplicate edge pair at Edge[${idx}]: ${e.source} <-> ${e.target}`);
      continue;
    }
    edgeKeys.add(pairKey);
    adj.get(e.source).add(e.target);
    adj.get(e.target).add(e.source);
  }

  // Degree >= 2 check
  for (const [id, nbrs] of adj.entries()) {
    if (nbrs.size < 2) {
      errors.push(`Node ${id} has degree ${nbrs.size} (< 2)`);
    }
  }

  // BFS reachability from starters
  const visited = new Set(starters);
  const queue = [...starters];
  while (queue.length > 0) {
    const curr = queue.shift();
    for (const next of adj.get(curr) || []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  const unreachable = [...nodeMap.keys()].filter((id) => !visited.has(id));
  if (unreachable.length > 0) {
    errors.push(`Unreachable nodes from starters (${unreachable.length}): ${unreachable.join(", ")}`);
  }

  // 3. Challenges
  const coveredNodes = new Set();
  const challengeIds = new Set();
  const modeCounts = { builder: 0, sniper: 0, bug_hunter: 0 };

  for (const [idx, c] of challenges.entries()) {
    if (!c.id || challengeIds.has(c.id)) {
      errors.push(`Invalid or duplicate challenge id at [${idx}]: ${c.id}`);
      continue;
    }
    challengeIds.add(c.id);
    if (!["builder", "sniper", "bug_hunter"].includes(c.mode)) {
      errors.push(`Challenge ${c.id} has invalid mode: ${c.mode}`);
      continue;
    }
    modeCounts[c.mode] += 1;

    if (!Array.isArray(c.nodeIds) || c.nodeIds.length === 0) {
      errors.push(`Challenge ${c.id} has empty nodeIds`);
    } else {
      for (const nid of c.nodeIds) {
        if (!nodeMap.has(nid)) {
          errors.push(`Challenge ${c.id} references unknown nodeId: ${nid}`);
        } else {
          coveredNodes.add(nid);
        }
      }
    }

    if (!c.hint || typeof c.hint !== "string") {
      errors.push(`Challenge ${c.id} missing hint`);
    }

    if (c.mode === "builder" || c.mode === "sniper") {
      if (!c.prompt) errors.push(`Challenge ${c.id} missing prompt`);
      if (!Array.isArray(c.options) || c.options.length !== 4) {
        errors.push(`Challenge ${c.id} must have exactly 4 options`);
      } else {
        const uniq = new Set(c.options.map((o) => String(o).trim()));
        if (uniq.size !== 4 || [...uniq].some((x) => !x)) {
          errors.push(`Challenge ${c.id} has empty or duplicate options: ${JSON.stringify(c.options)}`);
        }
      }
      if (!Number.isInteger(c.answerIndex) || c.answerIndex < 0 || c.answerIndex > 3) {
        errors.push(`Challenge ${c.id} has invalid answerIndex: ${c.answerIndex}`);
      }
      if (c.mode === "builder" && (typeof c.before !== "string" || typeof c.after !== "string")) {
        errors.push(`Builder challenge ${c.id} must define string 'before' and 'after'`);
      }
    } else if (c.mode === "bug_hunter") {
      if (!Array.isArray(c.tokens) || c.tokens.length < 3) {
        errors.push(`Bug hunter ${c.id} must have >= 3 tokens`);
      } else if (
        !Number.isInteger(c.bugTokenIndex) ||
        c.bugTokenIndex < 0 ||
        c.bugTokenIndex >= c.tokens.length
      ) {
        errors.push(`Bug hunter ${c.id} has invalid bugTokenIndex: ${c.bugTokenIndex}`);
      } else if (!c.correction || c.correction === c.tokens[c.bugTokenIndex]) {
        errors.push(`Bug hunter ${c.id} has missing or unchanged correction`);
      }
    }
  }

  const uncovered = [...nodeMap.keys()].filter((id) => !coveredNodes.has(id));
  if (uncovered.length > 0) {
    errors.push(`Uncovered nodes in challenges (${uncovered.length}): ${uncovered.join(", ")}`);
  }

  // 4. Boss raid
  let bossSteps = 0;
  if (!boss || !Array.isArray(boss.scenes) || boss.scenes.length !== 4) {
    errors.push("Boss raid must have exactly 4 scenes");
  } else {
    for (const scene of boss.scenes) {
      if (!scene.title || !Array.isArray(scene.steps) || scene.steps.length === 0) {
        errors.push(`Boss scene invalid: ${scene.title}`);
        continue;
      }
      for (const st of scene.steps) {
        bossSteps += 1;
        if (!st.prompt || !Array.isArray(st.options) || st.options.length !== 4) {
          errors.push(`Boss step invalid: ${st.id}`);
        } else if (new Set(st.options.map((o) => String(o).trim())).size !== 4) {
          errors.push(`Boss step has duplicate options: ${st.id}`);
        }
        if (!Number.isInteger(st.answerIndex) || st.answerIndex < 0 || st.answerIndex > 3) {
          errors.push(`Boss step has invalid answerIndex: ${st.id}`);
        }
        for (const nid of st.nodeIds || []) {
          if (!nodeMap.has(nid)) errors.push(`Boss step ${st.id} unknown nodeId: ${nid}`);
        }
      }
    }
    if (bossSteps !== 12) {
      errors.push(`Expected 12 boss steps, got ${bossSteps}`);
    }
  }

  return {
    errors,
    warnings,
    stats: {
      sections: sections.length,
      nodes: nodes.length,
      starters: starters.length,
      edges: edges.length,
      reachable: visited.size,
      coveredNodes: coveredNodes.size,
      challenges: challenges.length,
      modeCounts,
      bossSteps,
    },
  };
}

// Run when invoked directly via CLI
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const pack = JSON.parse(fs.readFileSync(packPath, "utf8"));
  const expectedCount = process.argv[3] ? Number(process.argv[3]) : null;
  const result = validatePack(pack, expectedCount);
  console.log("=== WortNetz Pack Validation ===");
  console.log("Pack:", packPath);
  console.log("Stats:", JSON.stringify(result.stats, null, 2));
  if (result.warnings.length > 0) {
    console.warn("Warnings:", result.warnings);
  }
  if (result.errors.length > 0) {
    console.error(`FAILED with ${result.errors.length} error(s):`);
    for (const err of result.errors) console.error("  -", err);
    process.exit(1);
  }
  console.log("OK: 0 errors, 0 stress-dot remnants, 100% connected, 100% covered.");
}
