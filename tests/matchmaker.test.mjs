import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createInitialProgress,
  getEffectiveCharge,
  getNodeVisualState,
  buildSprint,
  recordAnswer,
  computeChapterStats,
  cleanNounLemma,
  buildArticleBlitzPool,
  computeCampaignTrophies,
  evaluateTypedAnswer,
  scorePronunciation,
  buildCampaignMixSprint
} from "../src/matchmaker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pack = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_01.json"), "utf8"));

test("initial progress unlocks 5 starters and marks neighbors as frontier", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  const stats = computeChapterStats(pack, progress, now);

  assert.equal(stats.total, 72);
  assert.equal(stats.unlocked, 5);
  assert.ok(stats.frontier >= 10, `Expected >= 10 frontier nodes, got ${stats.frontier}`);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 72);
  assert.equal(getNodeVisualState("arbeitstag", progress, pack, now), "learning");
  assert.equal(getNodeVisualState("krankenversicherung", progress, pack, now), "frontier");
});

test("soft exponential decay respects strength-scaled half-life and floor", () => {
  const now = 1_700_000_000_000;
  const fresh = { unlocked: true, strength: 80, lastSeenAt: now, seenCount: 4, avgResponseMs: 3000, mistakes: 0 };
  assert.equal(getEffectiveCharge(fresh, now), 80);

  const after1Day = getEffectiveCharge(fresh, now + 24 * 3600 * 1000);
  assert.ok(after1Day < 80 && after1Day > 65, `Expected mild 24h decay, got ${after1Day}`);

  const after1Year = getEffectiveCharge(fresh, now + 365 * 24 * 3600 * 1000);
  assert.equal(after1Year, 12, "Soft floor must never drop learned word to 0 or create debt");
});

test("recordAnswer boosts strength faster on quick answers and unlocks neighbors at >= 45", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  const challenge = pack.challenges.find((c) => c.nodeIds.includes("arbeitstag"));

  const beforeUnlocked = computeChapterStats(pack, progress, now).unlocked;
  const res = recordAnswer(progress, challenge, pack, { correct: true, responseMs: 2500, nowMs: now });

  assert.equal(res.isFast, true);
  assert.equal(progress.arbeitstag.strength, 57); // 25 + 32
  assert.ok(res.newlyUnlockedIds.length >= 1, "Should unlock adjacent fog-of-war nodes");
  const afterUnlocked = computeChapterStats(pack, progress, now).unlocked;
  assert.ok(afterUnlocked > beforeUnlocked);
});

test("wrong answer drops charge mildly without removing unlock status", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  const challenge = pack.challenges.find((c) => c.nodeIds.includes("arbeitstag"));

  recordAnswer(progress, challenge, pack, { correct: false, responseMs: 5000, nowMs: now });
  assert.equal(progress.arbeitstag.unlocked, true);
  assert.equal(progress.arbeitstag.strength, 17); // 25 - 8
  assert.equal(progress.arbeitstag.mistakes, 1);
});

test("buildSprint returns 10 unique items alternating modes and handles section/focus filters", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);

  // Seed deterministic RNG
  let seed = 42;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);

  // Ensure modes vary across sprint
  const modes = new Set(sprint.map((c) => c.mode));
  assert.ok(modes.size >= 2, "Sprint should mix multiple game modes");

  // Section filter
  const s5Sprint = buildSprint(pack, progress, { count: 10, sectionFilter: "s5", nowMs: now, rng });
  assert.equal(s5Sprint.length, 10);
  const nodeMap = new Map(pack.nodes.map((n) => [n.id, n]));
  assert.ok(
    s5Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s5")),
    "Section-filtered sprint must belong to s5"
  );

  // Focus node sprint
  const focusSprint = buildSprint(pack, progress, { count: 6, focusNodeId: "spuelmaschine", nowMs: now, rng });
  assert.equal(focusSprint.length, 6);
  assert.ok(focusSprint.some((c) => c.nodeIds.includes("spuelmaschine")));
});

test("fading visual state triggers when previously mastered word decays below 65", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  progress.arbeitstag = {
    nodeId: "arbeitstag",
    unlocked: true,
    strength: 85,
    lastSeenAt: now - 14 * 24 * 3600 * 1000,
    seenCount: 5,
    avgResponseMs: 2800,
    mistakes: 0
  };
  assert.equal(getNodeVisualState("arbeitstag", progress, pack, now), "fading");
});

test("kapitel_02 pack initializes 6 starters across 7 sections and builds mixed sprints", () => {
  const pack2 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_02.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack2, now);
  const stats = computeChapterStats(pack2, progress, now);

  assert.equal(pack2.sections.length, 7);
  assert.equal(stats.total, 89);
  assert.equal(stats.unlocked, 6);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 89);

  let seed = 101;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack2, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const s4Sprint = buildSprint(pack2, progress, { count: 10, sectionFilter: "s4", nowMs: now, rng });
  const nodeMap = new Map(pack2.nodes.map((n) => [n.id, n]));
  assert.equal(s4Sprint.length, 10);
  assert.ok(s4Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s4")));

  const ch = pack2.challenges.find((c) => c.nodeIds.includes("barbershop"));
  const res = recordAnswer(progress, ch, pack2, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_03 pack initializes 6 starters across 7 sections and handles large and small section filters", () => {
  const pack3 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_03.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack3, now);
  const stats = computeChapterStats(pack3, progress, now);

  assert.equal(pack3.sections.length, 7);
  assert.equal(stats.total, 73);
  assert.equal(stats.unlocked, 6);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 73);

  let seed = 202;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack3, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack3.nodes.map((n) => [n.id, n]));
  const s4Sprint = buildSprint(pack3, progress, { count: 10, sectionFilter: "s4", nowMs: now, rng });
  assert.equal(s4Sprint.length, 10);
  assert.ok(s4Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s4")));

  const s7Sprint = buildSprint(pack3, progress, { count: 5, sectionFilter: "s7", nowMs: now, rng });
  assert.equal(s7Sprint.length, 5);
  assert.ok(s7Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s7")));

  const ch = pack3.challenges.find((c) => c.nodeIds.includes("arbeitsvertrag"));
  const res = recordAnswer(progress, ch, pack3, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_04 pack initializes 6 starters across 6 sections and handles s2, s5, s6 filters", () => {
  const pack4 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_04.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack4, now);
  const stats = computeChapterStats(pack4, progress, now);

  assert.equal(pack4.sections.length, 6);
  assert.equal(stats.total, 55);
  assert.equal(stats.unlocked, 6);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 55);

  let seed = 303;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack4, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack4.nodes.map((n) => [n.id, n]));
  const s2Sprint = buildSprint(pack4, progress, { count: 10, sectionFilter: "s2", nowMs: now, rng });
  assert.equal(s2Sprint.length, 10);
  assert.ok(s2Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s2")));

  const s5Sprint = buildSprint(pack4, progress, { count: 6, sectionFilter: "s5", nowMs: now, rng });
  assert.equal(s5Sprint.length, 6);
  assert.ok(s5Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s5")));

  const s6Sprint = buildSprint(pack4, progress, { count: 6, sectionFilter: "s6", nowMs: now, rng });
  assert.equal(s6Sprint.length, 6);
  assert.ok(s6Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s6")));

  const ch = pack4.challenges.find((c) => c.nodeIds.includes("praktikant"));
  const res = recordAnswer(progress, ch, pack4, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_05 pack initializes 7 starters across 7 sections and handles s1, s2, s3, s7 filters", () => {
  const pack5 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_05.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack5, now);
  const stats = computeChapterStats(pack5, progress, now);

  assert.equal(pack5.sections.length, 7);
  assert.equal(stats.total, 80);
  assert.equal(stats.unlocked, 7);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 80);

  let seed = 404;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack5, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack5.nodes.map((n) => [n.id, n]));
  const s1Sprint = buildSprint(pack5, progress, { count: 10, sectionFilter: "s1", nowMs: now, rng });
  assert.equal(s1Sprint.length, 10);
  assert.ok(s1Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s1")));

  const s2Sprint = buildSprint(pack5, progress, { count: 5, sectionFilter: "s2", nowMs: now, rng });
  assert.equal(s2Sprint.length, 5);
  assert.ok(s2Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s2")));

  const s3Sprint = buildSprint(pack5, progress, { count: 5, sectionFilter: "s3", nowMs: now, rng });
  assert.equal(s3Sprint.length, 5);
  assert.ok(s3Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s3")));

  const s7Sprint = buildSprint(pack5, progress, { count: 6, sectionFilter: "s7", nowMs: now, rng });
  assert.equal(s7Sprint.length, 6);
  assert.ok(s7Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s7")));

  const ch = pack5.challenges.find((c) => c.nodeIds.includes("pflege"));
  const res = recordAnswer(progress, ch, pack5, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_06 pack initializes 7 starters across 7 sections and handles s3, s4, s7 filters", () => {
  const pack6 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_06.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack6, now);
  const stats = computeChapterStats(pack6, progress, now);

  assert.equal(pack6.sections.length, 7);
  assert.equal(stats.total, 63);
  assert.equal(stats.unlocked, 7);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 63);

  let seed = 505;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack6, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack6.nodes.map((n) => [n.id, n]));
  const s3Sprint = buildSprint(pack6, progress, { count: 5, sectionFilter: "s3", nowMs: now, rng });
  assert.equal(s3Sprint.length, 5);
  assert.ok(s3Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s3")));

  const s4Sprint = buildSprint(pack6, progress, { count: 10, sectionFilter: "s4", nowMs: now, rng });
  assert.equal(s4Sprint.length, 10);
  assert.ok(s4Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s4")));

  const s7Sprint = buildSprint(pack6, progress, { count: 10, sectionFilter: "s7", nowMs: now, rng });
  assert.equal(s7Sprint.length, 10);
  assert.ok(s7Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s7")));

  const ch = pack6.challenges.find((c) => c.nodeIds.includes("maler"));
  const res = recordAnswer(progress, ch, pack6, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_07 pack initializes 7 starters across 7 sections and handles s2, s4, s7 filters", () => {
  const pack7 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_07.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack7, now);
  const stats = computeChapterStats(pack7, progress, now);

  assert.equal(pack7.sections.length, 7);
  assert.equal(stats.total, 67);
  assert.equal(stats.unlocked, 7);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 67);

  let seed = 606;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack7, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack7.nodes.map((n) => [n.id, n]));
  const s2Sprint = buildSprint(pack7, progress, { count: 5, sectionFilter: "s2", nowMs: now, rng });
  assert.equal(s2Sprint.length, 5);
  assert.ok(s2Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s2")));

  const s4Sprint = buildSprint(pack7, progress, { count: 10, sectionFilter: "s4", nowMs: now, rng });
  assert.equal(s4Sprint.length, 10);
  assert.ok(s4Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s4")));

  const s7Sprint = buildSprint(pack7, progress, { count: 5, sectionFilter: "s7", nowMs: now, rng });
  assert.equal(s7Sprint.length, 5);
  assert.ok(s7Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s7")));

  const ch = pack7.challenges.find((c) => c.nodeIds.includes("hotelmanager"));
  const res = recordAnswer(progress, ch, pack7, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("kapitel_08 pack initializes 7 starters across 7 sections and handles s4, s5, s6 filters", () => {
  const pack8 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_08.json"), "utf8"));
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack8, now);
  const stats = computeChapterStats(pack8, progress, now);

  assert.equal(pack8.sections.length, 7);
  assert.equal(stats.total, 73);
  assert.equal(stats.unlocked, 7);
  assert.equal(stats.unlocked + stats.frontier + stats.fog, 73);

  let seed = 707;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const sprint = buildSprint(pack8, progress, { count: 10, nowMs: now, rng });
  assert.equal(sprint.length, 10);
  assert.equal(new Set(sprint.map((c) => c.id)).size, 10);
  assert.ok(new Set(sprint.map((c) => c.mode)).size >= 2);

  const nodeMap = new Map(pack8.nodes.map((n) => [n.id, n]));
  const s4Sprint = buildSprint(pack8, progress, { count: 10, sectionFilter: "s4", nowMs: now, rng });
  assert.equal(s4Sprint.length, 10);
  assert.ok(s4Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s4")));

  const s5Sprint = buildSprint(pack8, progress, { count: 3, sectionFilter: "s5", nowMs: now, rng });
  assert.equal(s5Sprint.length, 3);
  assert.ok(s5Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s5")));

  const s6Sprint = buildSprint(pack8, progress, { count: 10, sectionFilter: "s6", nowMs: now, rng });
  assert.equal(s6Sprint.length, 10);
  assert.ok(s6Sprint.every((c) => c.nodeIds.some((nid) => nodeMap.get(nid).section === "s6")));

  const ch = pack8.challenges.find((c) => c.nodeIds.includes("tagesmutter"));
  const res = recordAnswer(progress, ch, pack8, { correct: true, responseMs: 2400, nowMs: now });
  assert.ok(res.newlyUnlockedIds.length >= 1);
});

test("recordAnswer overdrive (combo >= 5) hits one-shot mastery and triggers chain lightning", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  const ch = pack.challenges.find((c) => c.nodeIds.includes("arbeitstag"));
  const res = recordAnswer(progress, ch, pack, { correct: true, responseMs: 2100, nowMs: now, combo: 5 });

  assert.equal(res.isOverdrive, true);
  assert.equal(res.comboTier, "overdrive");
  assert.equal(progress.arbeitstag.strength, 73); // 25 + 48 one-shot mastery!
  assert.ok(res.newlyMasteredIds.includes("arbeitstag"));
  assert.ok(res.newlyUnlockedIds.length >= 2);
  assert.equal(res.beforeCharges.arbeitstag, 25);
  assert.equal(res.afterCharges.arbeitstag, 73);
});

test("buildArticleBlitzPool filters out (Pl.) and dual-gender nouns and cleans parentheticals", () => {
  const pack7 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_07.json"), "utf8"));
  const pack8 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_08.json"), "utf8"));
  assert.equal(cleanNounLemma("Verfügung (jdm. etw. zur Verfügung stellen)"), "Verfügung");
  assert.equal(cleanNounLemma("Erzieher / Erzieherin"), "Erzieher");

  let seed = 99;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const pool = buildArticleBlitzPool([pack7, pack8], {}, { rng });
  const ids = new Set(pool.map((x) => x.nodeId));
  assert.ok(!ids.has("kosten"));
  assert.ok(!ids.has("hundehaare"));
  assert.ok(!ids.has("soziale_netzwerke"));
  assert.ok(!ids.has("erzieher"));
  assert.ok(ids.has("hotelmanager") === false); // der/die
  assert.ok(pool.every((x) => ["der", "die", "das"].includes(x.article)));
  assert.ok(pool.length >= 65);
});

test("computeCampaignTrophies aggregates all 8 chapters (572 words, 54 biomes)", () => {
  const campaign = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/campaign.json"), "utf8"));
  const packsById = {};
  for (const ch of campaign.chapters) {
    packsById[ch.id] = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data", ch.file), "utf8"));
  }
  const now = 1_700_000_000_000;
  const p1 = createInitialProgress(packsById.kap_01, now);
  const s1Sec = packsById.kap_01.sections[0].id;
  for (const n of packsById.kap_01.nodes) {
    if (n.section === s1Sec) {
      p1[n.id].unlocked = true;
      p1[n.id].strength = 85;
      p1[n.id].seenCount = 3;
    }
  }

  const trophies = computeCampaignTrophies(
    campaign,
    packsById,
    { kap_01: { progress: p1, meta: { bossDone: true, bossBestRank: "S", blitzBest: 15 } } },
    now
  );
  assert.equal(trophies.totalWords, 572);
  assert.equal(trophies.totalBiomes, 54);
  assert.ok(trophies.litBiomes >= 1);
  assert.equal(trophies.bossesCleared, 1);
  assert.equal(trophies.sRanks, 1);
  assert.equal(trophies.perChapter.kap_01.blitzBest, 15);
});

test("buildSprint prioritizes lowest-charge mastered words when all words are mastered", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  for (const n of pack.nodes) {
    progress[n.id].unlocked = true;
    progress[n.id].strength = 100;
    progress[n.id].lastSeenAt = now;
    progress[n.id].seenCount = 3;
  }
  const targetId = pack.nodes[0].id;
  progress[targetId].strength = 72; // lowest charge among all mastered words

  const sprint = buildSprint(pack, progress, { count: 5, nowMs: now, rng: () => 0.5 });
  assert.ok(
    sprint.some((c) => c.nodeIds.includes(targetId)),
    `Expected lowest-charge mastered node "${targetId}" to be prioritized in sprint`
  );
});

test("evaluateTypedAnswer handles exact matches, umlaut fallbacks, 1-char typos, and mismatches", () => {
  const exact = evaluateTypedAnswer("  Krankenversicherung  ", "Krankenversicherung");
  assert.equal(exact.correct, true);
  assert.equal(exact.exact, true);
  assert.equal(exact.nearMiss, false);

  const umlautAscii = evaluateTypedAnswer("Spuelmaschine", "Spülmaschine");
  assert.equal(umlautAscii.correct, true);
  assert.equal(umlautAscii.exact, true);

  const eszettAscii = evaluateTypedAnswer("Strasse", "Straße");
  assert.equal(eszettAscii.correct, true);
  assert.equal(eszettAscii.exact, true);

  const typo = evaluateTypedAnswer("Arbeitstog", "Arbeitstag");
  assert.equal(typo.correct, true);
  assert.equal(typo.exact, false);
  assert.equal(typo.nearMiss, true);

  const shortTypo = evaluateTypedAnswer("dem", "der");
  assert.equal(shortTypo.correct, false);

  const wrong = evaluateTypedAnswer("Urlaub", "Arbeitstag");
  assert.equal(wrong.correct, false);
});

test("scorePronunciation compares spoken German phrase word-by-word and returns percentage", () => {
  const perfect = scorePronunciation("Ich beginne meinen Arbeitstag um acht Uhr.", [
    "ich beginne meinen arbeitstag um acht uhr"
  ]);
  assert.equal(perfect.pct, 100);
  assert.equal(perfect.matchedCount, 7);
  assert.equal(perfect.wordMatches.every((w) => w.ok), true);

  const partial = scorePronunciation("Die Spülmaschine ist leider kaputt.", [
    "die spuelmaschine ist heute fertig"
  ]);
  assert.equal(partial.matchedCount, 3);
  assert.equal(partial.totalCount, 5);
  assert.equal(partial.pct, 60);

  const empty = scorePronunciation("Guten Tag", []);
  assert.equal(empty.pct, 0);
});

test("buildSprint supports targetNodeIds filter and recordAnswer applies bonusGain", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  const targets = ["arbeitstag", "pausenraum"];
  const sprint = buildSprint(pack, progress, { count: 4, targetNodeIds: targets, nowMs: now, rng: () => 0.4 });
  assert.ok(sprint.length >= 2);
  assert.ok(
    sprint.every((c) => c.nodeIds.some((nid) => targets.includes(nid))),
    "All targeted sprint challenges should touch targetNodeIds"
  );

  const ch = pack.challenges.find((c) => c.nodeIds.includes("arbeitstag"));
  recordAnswer(progress, ch, pack, {
    correct: true,
    responseMs: 2500,
    nowMs: now,
    bonusGain: 15
  });
  assert.equal(progress.arbeitstag.strength, 72); // 25 + 32 (fast) + 15 (bonus)
});

test("buildCampaignMixSprint builds cross-chapter mix prioritizing mistakes/fading and 20-item B1 exam", () => {
  const campaign = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/campaign.json"), "utf8"));
  const packsById = {};
  const statesByChapter = {};
  const now = 1_700_000_000_000;
  for (const ch of campaign.chapters) {
    const p = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data", ch.file), "utf8"));
    packsById[ch.id] = p;
    statesByChapter[ch.id] = { progress: createInitialProgress(p, now), meta: {} };
  }
  // Mark a fading word with mistakes in kap_01
  statesByChapter.kap_01.progress.arbeitstag.strength = 80;
  statesByChapter.kap_01.progress.arbeitstag.lastSeenAt = now - 20 * 24 * 3600 * 1000;
  statesByChapter.kap_01.progress.arbeitstag.mistakes = 3;

  let seed = 777;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const mix = buildCampaignMixSprint(packsById, statesByChapter, { count: 12, mode: "mix", nowMs: now, rng });
  assert.equal(mix.length, 12);
  assert.ok(mix.every((c) => typeof c._chapterId === "string" && c._chapterNumber >= 1));
  assert.ok(new Set(mix.map((c) => c._chapterId)).size >= 4, "Mix should span multiple chapters");
  assert.ok(mix.some((c) => c._chapterId === "kap_01" && c.nodeIds.includes("arbeitstag")));

  const exam = buildCampaignMixSprint(packsById, statesByChapter, { count: 20, mode: "exam", nowMs: now, rng });
  assert.equal(exam.length, 20);
  assert.ok(new Set(exam.map((c) => c._chapterId)).size >= 6, "Exam should draw broadly across chapters");
});



