/**
 * Pure, testable anti-Anki matchmaking & soft-decay engine for WortNetz.
 * Zero overdue debt counters: uses gentle charge decay + 60/25/15 sprint builder.
 */

export function buildAdjacency(pack) {
  const adj = new Map();
  for (const n of pack.nodes) adj.set(n.id, []);
  for (const e of pack.edges) {
    if (adj.has(e.source)) adj.get(e.source).push({ neighbor: e.target, edge: e });
    if (adj.has(e.target)) adj.get(e.target).push({ neighbor: e.source, edge: e });
  }
  return adj;
}

export function createInitialProgress(pack, nowMs = Date.now()) {
  const progress = {};
  for (const node of pack.nodes) {
    if (node.starter) {
      progress[node.id] = {
        nodeId: node.id,
        unlocked: true,
        strength: 25,
        lastSeenAt: nowMs,
        seenCount: 0,
        avgResponseMs: 0,
        mistakes: 0
      };
    } else {
      progress[node.id] = {
        nodeId: node.id,
        unlocked: false,
        strength: 0,
        lastSeenAt: 0,
        seenCount: 0,
        avgResponseMs: 0,
        mistakes: 0
      };
    }
  }
  return progress;
}

export function getEffectiveCharge(entry, nowMs = Date.now()) {
  if (!entry || (!entry.unlocked && entry.seenCount === 0)) return 0;
  if (entry.strength <= 0) return 0;
  if (!entry.lastSeenAt || nowMs <= entry.lastSeenAt) {
    return Math.max(0, Math.min(100, Math.round(entry.strength)));
  }
  const elapsedHours = (nowMs - entry.lastSeenAt) / (1000 * 60 * 60);
  // Strength-scaled half-life: weaker items fade over ~24-48h; strong items stay bright for ~1-2 weeks.
  const halfLifeHours = 18 + (entry.strength / 100) * 150;
  const decayed = entry.strength * Math.pow(0.5, elapsedHours / halfLifeHours);
  const floor = entry.seenCount > 0 || entry.unlocked ? 12 : 0;
  return Math.max(floor, Math.min(100, Math.round(decayed)));
}

export function getNodeVisualState(nodeId, progress, pack, nowMs = Date.now(), adjCache = null) {
  const entry = progress[nodeId];
  const charge = getEffectiveCharge(entry, nowMs);

  if (entry && entry.unlocked) {
    if (charge >= 70) return "mastered";
    if (entry.strength >= 70 && charge < 65) return "fading";
    return "learning";
  }

  const adj = adjCache || buildAdjacency(pack);
  const neighbors = adj.get(nodeId) || [];
  const hasUnlockedNeighbor = neighbors.some(({ neighbor }) => Boolean(progress[neighbor]?.unlocked));
  return hasUnlockedNeighbor ? "frontier" : "fog";
}

function shuffleInPlace(arr, rng = Math.random) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Picks up to `count` (default 10) challenges following the 60 / 25 / 15 rule:
 *   60% learning/fading ("sweet spot" recall)
 *   25% frontier neighbors (discovery & fog-of-war clearing)
 *   15% mastered (quick momentum wins)
 * Alternates challenge modes whenever alternatives exist.
 */
export function buildSprint(pack, progress, options = {}) {
  const {
    count = 10,
    sectionFilter = null,
    focusNodeId = null,
    mistakesOnly = false,
    nowMs = Date.now(),
    rng = Math.random
  } = options;

  const adj = buildAdjacency(pack);
  const nodeMap = new Map(pack.nodes.map((n) => [n.id, n]));

  let pool = pack.challenges.slice();

  if (sectionFilter) {
    const sectionPool = pool.filter((c) =>
      c.nodeIds.some((nid) => nodeMap.get(nid)?.section === sectionFilter)
    );
    if (sectionPool.length > 0) pool = sectionPool;
  }

  if (focusNodeId) {
    const neighborSet = new Set([focusNodeId, ...(adj.get(focusNodeId) || []).map((x) => x.neighbor)]);
    const direct = pool.filter((c) => c.nodeIds.includes(focusNodeId));
    const nearby = pool.filter(
      (c) => !c.nodeIds.includes(focusNodeId) && c.nodeIds.some((nid) => neighborSet.has(nid))
    );
    const chosen = [];
    const seen = new Set();
    for (const c of [...shuffleInPlace(direct, rng), ...shuffleInPlace(nearby, rng)]) {
      if (chosen.length >= count) break;
      if (!seen.has(c.id)) {
        seen.add(c.id);
        chosen.push(c);
      }
    }
    if (chosen.length < count) {
      for (const c of shuffleInPlace(pool.slice(), rng)) {
        if (chosen.length >= count) break;
        if (!seen.has(c.id)) {
          seen.add(c.id);
          chosen.push(c);
        }
      }
    }
    return orderAlternatingModes(chosen, rng);
  }

  if (mistakesOnly) {
    const mistakePool = pool.filter((c) =>
      c.nodeIds.some((nid) => (progress[nid]?.mistakes || 0) > 0)
    );
    if (mistakePool.length > 0) {
      return orderAlternatingModes(shuffleInPlace(mistakePool, rng).slice(0, count), rng);
    }
  }

  // Classify each challenge into sweetSpot (learning/fading), frontier, or mastered
  const sweetSpot = [];
  const frontier = [];
  const mastered = [];
  const deepFog = [];

  for (const c of pool) {
    const states = c.nodeIds.map((nid) => getNodeVisualState(nid, progress, pack, nowMs, adj));
    if (states.some((s) => s === "learning" || s === "fading")) {
      // Score closer to charge 45 highest (ideal retrieval zone)
      const minCharge = Math.min(...c.nodeIds.map((nid) => getEffectiveCharge(progress[nid], nowMs)));
      const distance = Math.abs(minCharge - 40);
      sweetSpot.push({ c, score: distance + rng() * 14 });
    } else if (states.some((s) => s === "frontier")) {
      frontier.push({ c, score: rng() });
    } else if (states.every((s) => s === "mastered")) {
      const minCharge = Math.min(...c.nodeIds.map((nid) => getEffectiveCharge(progress[nid], nowMs)));
      mastered.push({ c, score: minCharge + rng() * 6 });
    } else {
      deepFog.push({ c, score: rng() });
    }
  }

  sweetSpot.sort((a, b) => a.score - b.score);
  frontier.sort((a, b) => a.score - b.score);
  mastered.sort((a, b) => a.score - b.score);
  deepFog.sort((a, b) => a.score - b.score);

  const targetSweet = Math.round(count * 0.6); // 6
  const targetFrontier = Math.round(count * 0.25); // 2 or 3
  const targetMastered = Math.max(0, count - targetSweet - targetFrontier); // 1 or 2

  const chosen = [];
  const usedIds = new Set();
  const usedPrimaryNodes = new Map();

  const takeFrom = (bucket, limit) => {
    let taken = 0;
    // Pass 1: prefer unique primary nodes so sprint covers wide ground
    for (const item of bucket) {
      if (taken >= limit || chosen.length >= count) break;
      if (usedIds.has(item.c.id)) continue;
      const primary = item.c.nodeIds[0];
      if ((usedPrimaryNodes.get(primary) || 0) >= 1) continue;
      chosen.push(item.c);
      usedIds.add(item.c.id);
      usedPrimaryNodes.set(primary, (usedPrimaryNodes.get(primary) || 0) + 1);
      taken += 1;
    }
    // Pass 2: allow repeats of primary node if bucket is short
    for (const item of bucket) {
      if (taken >= limit || chosen.length >= count) break;
      if (usedIds.has(item.c.id)) continue;
      chosen.push(item.c);
      usedIds.add(item.c.id);
      taken += 1;
    }
    return taken;
  };

  takeFrom(sweetSpot, targetSweet);
  takeFrom(frontier, targetFrontier);
  takeFrom(mastered, targetMastered);

  // Backfill up to `count` from any remaining bucket
  if (chosen.length < count) takeFrom(sweetSpot, count - chosen.length);
  if (chosen.length < count) takeFrom(frontier, count - chosen.length);
  if (chosen.length < count) takeFrom(mastered, count - chosen.length);
  if (chosen.length < count) takeFrom(deepFog, count - chosen.length);

  return orderAlternatingModes(chosen, rng);
}

function orderAlternatingModes(list, rng = Math.random) {
  const remaining = shuffleInPlace(list.slice(), rng);
  const result = [];
  while (remaining.length > 0) {
    const lastMode = result.length > 0 ? result[result.length - 1].mode : null;
    const altIdx = remaining.findIndex((c) => c.mode !== lastMode);
    const pickIdx = altIdx >= 0 ? altIdx : 0;
    result.push(remaining.splice(pickIdx, 1)[0]);
  }
  return result;
}

export function recordAnswer(progress, challenge, pack, { correct, responseMs = 4500, nowMs = Date.now(), combo = 1 }) {
  const adj = buildAdjacency(pack);
  const newlyUnlockedIds = [];
  const newlyMasteredIds = [];
  const litEdges = [];
  const beforeCharges = {};
  const afterCharges = {};
  let chainLightningId = null;
  let maxDelta = 0;

  const isFast = correct && responseMs < 6000;
  const comboTier = combo >= 5 ? "overdrive" : combo >= 3 ? "warm" : "normal";
  const isOverdrive = comboTier === "overdrive";
  const gain = isOverdrive
    ? (isFast ? 48 : 38)
    : comboTier === "warm"
      ? (isFast ? 38 : 30)
      : (isFast ? 32 : 24);
  const maxNeighbors = isOverdrive ? 3 : 2;
  const unlockStrength = isOverdrive ? 22 : 18;

  for (const nodeId of challenge.nodeIds || []) {
    const prev = progress[nodeId] || {
      nodeId,
      unlocked: false,
      strength: 0,
      lastSeenAt: 0,
      seenCount: 0,
      avgResponseMs: 0,
      mistakes: 0
    };

    const wasUnlocked = Boolean(prev.unlocked);
    const beforeCharge = getEffectiveCharge(prev, nowMs);
    const nextSeen = prev.seenCount + 1;
    const clampedMs = Math.max(400, Math.min(30000, responseMs || 4500));
    const nextAvg =
      prev.seenCount === 0
        ? Math.round(clampedMs)
        : Math.round((prev.avgResponseMs * prev.seenCount + clampedMs) / nextSeen);

    let nextStrength;
    let nextMistakes = prev.mistakes;
    let nextUnlocked = wasUnlocked || correct;

    if (correct) {
      nextStrength = Math.min(100, Math.max(beforeCharge, prev.strength > 0 ? beforeCharge : 0) + gain);
    } else {
      nextMistakes += 1;
      nextStrength = wasUnlocked ? Math.max(10, beforeCharge - 8) : Math.max(10, beforeCharge);
      nextUnlocked = true; // Encountering a word brings it out of pure fog into active learning
    }

    beforeCharges[nodeId] = beforeCharge;
    afterCharges[nodeId] = nextStrength;

    const delta = nextStrength - beforeCharge;
    if (Math.abs(delta) >= Math.abs(maxDelta)) maxDelta = delta;

    progress[nodeId] = {
      nodeId,
      unlocked: nextUnlocked,
      strength: nextStrength,
      lastSeenAt: nowMs,
      seenCount: nextSeen,
      avgResponseMs: nextAvg,
      mistakes: nextMistakes
    };

    if (!wasUnlocked && nextUnlocked && !newlyUnlockedIds.includes(nodeId)) {
      newlyUnlockedIds.push(nodeId);
    }
    if (correct && beforeCharge < 70 && nextStrength >= 70 && !newlyMasteredIds.includes(nodeId)) {
      newlyMasteredIds.push(nodeId);
    }

    // Unlock up to maxNeighbors graph neighbors when a node becomes solidly familiar (>= 45)
    if (correct && nextStrength >= 45) {
      const neighbors = adj.get(nodeId) || [];
      let unlockedCount = 0;
      for (const { neighbor, edge } of neighbors) {
        if (!progress[neighbor]?.unlocked && unlockedCount < maxNeighbors) {
          progress[neighbor] = {
            ...(progress[neighbor] || {
              nodeId: neighbor,
              seenCount: 0,
              avgResponseMs: 0,
              mistakes: 0
            }),
            nodeId: neighbor,
            unlocked: true,
            strength: unlockStrength,
            lastSeenAt: nowMs
          };
          newlyUnlockedIds.push(neighbor);
          litEdges.push({ source: edge.source, target: edge.target });
          unlockedCount += 1;
        } else if (progress[neighbor]?.unlocked) {
          litEdges.push({ source: edge.source, target: edge.target });
        }
      }

      // Chain Lightning during Overdrive (combo >= 5): jump 1 hop deeper into fog
      if (isOverdrive && !chainLightningId) {
        for (const { neighbor } of neighbors) {
          if (!progress[neighbor]?.unlocked) continue;
          const hop2List = adj.get(neighbor) || [];
          const targetHop2 = hop2List.find(
            (h) => h.neighbor !== nodeId && !progress[h.neighbor]?.unlocked
          );
          if (targetHop2) {
            const hop2Id = targetHop2.neighbor;
            progress[hop2Id] = {
              ...(progress[hop2Id] || {
                nodeId: hop2Id,
                seenCount: 0,
                avgResponseMs: 0,
                mistakes: 0
              }),
              nodeId: hop2Id,
              unlocked: true,
              strength: 22,
              lastSeenAt: nowMs
            };
            newlyUnlockedIds.push(hop2Id);
            litEdges.push({ source: targetHop2.edge.source, target: targetHop2.edge.target });
            chainLightningId = hop2Id;
            break;
          }
        }
      }
    }
  }

  return {
    newlyUnlockedIds,
    newlyMasteredIds,
    litEdges,
    chargeDelta: maxDelta,
    isFast,
    isOverdrive,
    comboTier,
    chainLightningId,
    beforeCharges,
    afterCharges
  };
}

export function cleanNounLemma(lemma) {
  return String(lemma || "")
    .split(" / ")[0]
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .trim();
}

export function buildArticleBlitzPool(packsInput, progressByChapter = {}, options = {}) {
  const { rng = Math.random } = options;
  const packs = Array.isArray(packsInput) ? packsInput : [packsInput];
  const pool = [];

  for (const pack of packs) {
    if (!pack || !Array.isArray(pack.nodes)) continue;
    const chProgress = progressByChapter[pack.id] || {};
    for (const n of pack.nodes) {
      if (!["der", "die", "das"].includes(n.article)) continue;
      if (String(n.plural || "").trim() === "(Pl.)") continue;
      const unlocked = Boolean(chProgress[n.id]?.unlocked);
      pool.push({
        id: `${pack.id}:${n.id}`,
        chapterId: pack.id,
        chapterNumber: pack.number,
        nodeId: n.id,
        lemma: n.lemma,
        cleanLemma: cleanNounLemma(n.lemma),
        article: n.article,
        ru: n.ru,
        section: n.section,
        _score: (unlocked ? 0 : 0.35) + rng()
      });
    }
  }

  pool.sort((a, b) => a._score - b._score);
  return pool.map(({ _score, ...item }) => item);
}

export function computeCampaignTrophies(campaign, packsById, statesByChapter = {}, nowMs = Date.now()) {
  let totalWords = 0;
  let unlockedWords = 0;
  let masteredWords = 0;
  let totalBiomes = 0;
  let litBiomes = 0;
  let bossesCleared = 0;
  let sRanks = 0;
  const perChapter = {};

  for (const ch of campaign?.chapters || []) {
    const pack = packsById?.[ch.id];
    if (!pack) continue;
    const chState = statesByChapter?.[ch.id] || {};
    const mergedProgress = chState.progress
      ? { ...createInitialProgress(pack, nowMs), ...chState.progress }
      : createInitialProgress(pack, nowMs);
    const meta = chState.meta || {};
    const stats = computeChapterStats(pack, mergedProgress, nowMs);

    let chLitBiomes = 0;
    for (const sec of Object.values(stats.bySection)) {
      if (sec.pct >= 70 || (sec.total > 0 && sec.unlocked === sec.total)) {
        chLitBiomes += 1;
      }
    }

    totalWords += stats.total;
    unlockedWords += stats.unlocked;
    masteredWords += stats.mastered;
    totalBiomes += pack.sections.length;
    litBiomes += chLitBiomes;
    if (meta.bossDone) bossesCleared += 1;
    if (meta.bossBestRank === "S") sRanks += 1;

    perChapter[ch.id] = {
      stats,
      litBiomes: chLitBiomes,
      totalBiomes: pack.sections.length,
      bossDone: Boolean(meta.bossDone),
      bossBestRank: meta.bossBestRank || null,
      blitzBest: Number.isFinite(meta.blitzBest) ? meta.blitzBest : 0
    };
  }

  return {
    totalWords,
    unlockedWords,
    masteredWords,
    totalBiomes,
    litBiomes,
    bossesCleared,
    sRanks,
    perChapter
  };
}

export function computeChapterStats(pack, progress, nowMs = Date.now()) {
  const adj = buildAdjacency(pack);
  let unlocked = 0;
  let mastered = 0;
  let learning = 0;
  let fading = 0;
  let frontier = 0;
  let fog = 0;
  let totalCharge = 0;

  const bySection = {};
  for (const s of pack.sections) {
    bySection[s.id] = { id: s.id, total: 0, unlocked: 0, mastered: 0, chargeSum: 0, pct: 0 };
  }

  for (const node of pack.nodes) {
    const state = getNodeVisualState(node.id, progress, pack, nowMs, adj);
    const charge = getEffectiveCharge(progress[node.id], nowMs);
    const sec = bySection[node.section];
    sec.total += 1;
    sec.chargeSum += charge;

    if (state === "mastered") {
      unlocked += 1;
      mastered += 1;
      sec.unlocked += 1;
      sec.mastered += 1;
    } else if (state === "learning") {
      unlocked += 1;
      learning += 1;
      sec.unlocked += 1;
    } else if (state === "fading") {
      unlocked += 1;
      fading += 1;
      sec.unlocked += 1;
    } else if (state === "frontier") {
      frontier += 1;
    } else {
      fog += 1;
    }
    totalCharge += charge;
  }

  const total = pack.nodes.length;
  const recognitionPct = total > 0 ? Math.round(totalCharge / total) : 0;

  for (const s of Object.values(bySection)) {
    s.pct = s.total > 0 ? Math.round(s.chargeSum / s.total) : 0;
  }

  return {
    total,
    unlocked,
    mastered,
    learning,
    fading,
    frontier,
    fog,
    recognitionPct,
    bossRecommended: recognitionPct >= 60,
    bySection
  };
}
