import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInitialProgress } from "../src/matchmaker.js";
import {
  exportBackupJSON,
  importBackupJSON,
  exportAllChaptersBackupJSON,
  importAnyBackupJSON,
  encodeBackupCode,
  decodeBackupCode
} from "../src/storage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pack = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_01.json"), "utf8"));
const pack2 = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../data/kapitel_02.json"), "utf8"));
const validIds = pack.nodes.map((n) => n.id);

test("exportBackupJSON and importBackupJSON round-trip preserves progress, meta, and chapterId", () => {
  const now = 1_700_000_000_000;
  const progress = createInitialProgress(pack, now);
  progress.arbeitstag.strength = 78;
  progress.arbeitstag.seenCount = 4;
  progress.krankenversicherung.unlocked = true;
  progress.krankenversicherung.strength = 42;

  const meta = {
    bestCombo: 4,
    sprintsDone: 3,
    bossDone: true,
    bossBestRank: "A",
    muted: true,
    theme: "dark"
  };

  const json = exportBackupJSON({ progress, meta }, pack.id);
  const parsedEnvelope = JSON.parse(json);
  assert.equal(parsedEnvelope.app, "WortNetz");
  assert.equal(parsedEnvelope.chapterId, "kap_01");

  const restored = importBackupJSON(json, {
    validNodeIds: validIds,
    expectedChapterId: pack.id
  });

  assert.equal(restored.importedCount, 72);
  assert.equal(restored.progress.arbeitstag.strength, 78);
  assert.equal(restored.progress.arbeitstag.seenCount, 4);
  assert.equal(restored.progress.krankenversicherung.unlocked, true);
  assert.equal(restored.progress.krankenversicherung.strength, 42);
  assert.deepEqual(restored.meta, meta);
});

test("importBackupJSON rejects malformed JSON, wrong app, missing progress, and wrong chapter", () => {
  assert.throws(() => importBackupJSON("{broken"), /корректным JSON/i);
  assert.throws(() => importBackupJSON("[]"), /Неверный формат/);
  assert.throws(() => importBackupJSON(JSON.stringify({ app: "OtherApp", state: { progress: {} } })), /не является резервной копией WortNetz/);
  assert.throws(() => importBackupJSON(JSON.stringify({ app: "WortNetz", state: {} })), /отсутствует прогресс/);
  assert.throws(
    () =>
      importBackupJSON(
        JSON.stringify({ app: "WortNetz", chapterId: "kap_02", state: { progress: {} } }),
        { expectedChapterId: "kap_01" }
      ),
    /другой главе/
  );
  assert.throws(
    () =>
      importBackupJSON(
        JSON.stringify({
          app: "WortNetz",
          chapterId: "kap_01",
          state: { progress: { unknown_word: { unlocked: true, strength: 50 } } }
        }),
        { validNodeIds: validIds, expectedChapterId: "kap_01" }
      ),
    /не найдено подходящих слов/
  );
});

test("importBackupJSON sanitizes numeric bounds, unknown keys, prototype keys, and invalid meta", () => {
  const maliciousJson = JSON.stringify({
    app: "WortNetz",
    version: 1,
    chapterId: "kap_01",
    state: {
      progress: {
        arbeitstag: {
          unlocked: 1,
          strength: 250,
          lastSeenAt: -50,
          seenCount: -3,
          avgResponseMs: 999999,
          mistakes: "bad"
        },
        pausenraum: {
          unlocked: true,
          strength: -10,
          lastSeenAt: 1234.6,
          seenCount: 2.4,
          avgResponseMs: 2500.2,
          mistakes: 1.9
        },
        not_in_pack: {
          unlocked: true,
          strength: 80
        },
        ["__proto__"]: {
          unlocked: true,
          strength: 99
        },
        constructor: {
          unlocked: true,
          strength: 99
        }
      },
      meta: {
        bestCombo: 0,
        sprintsDone: -5,
        bossDone: "yes",
        bossBestRank: "Z",
        muted: "nope",
        theme: "neon"
      }
    }
  });

  const restored = importBackupJSON(maliciousJson, {
    validNodeIds: validIds,
    expectedChapterId: "kap_01"
  });

  assert.equal(restored.importedCount, 2);
  assert.deepEqual(Object.keys(restored.progress).sort(), ["arbeitstag", "pausenraum"]);
  assert.deepEqual(restored.progress.arbeitstag, {
    nodeId: "arbeitstag",
    unlocked: true,
    strength: 100,
    lastSeenAt: 0,
    seenCount: 0,
    avgResponseMs: 60000,
    mistakes: 0
  });
  assert.deepEqual(restored.progress.pausenraum, {
    nodeId: "pausenraum",
    unlocked: true,
    strength: 0,
    lastSeenAt: 1235,
    seenCount: 2,
    avgResponseMs: 2500,
    mistakes: 2
  });
  assert.deepEqual(restored.meta, { bestCombo: 1 });
});

test("partial progress backup merges cleanly over createInitialProgress and accepts bare progress object", () => {
  const bare = JSON.stringify({
    progress: {
      personalbogen: {
        unlocked: true,
        strength: 90,
        lastSeenAt: 1_700_000_000_000,
        seenCount: 6,
        avgResponseMs: 2100,
        mistakes: 0
      }
    }
  });

  const imported = importBackupJSON(bare, { validNodeIds: validIds, expectedChapterId: "kap_01" });
  const merged = { ...createInitialProgress(pack, 1_700_000_000_000), ...imported.progress };
  assert.equal(Object.keys(merged).length, 72);
  assert.equal(merged.personalbogen.strength, 90);
  assert.equal(merged.arbeitstag.unlocked, true);
  assert.equal(merged.arbeitstag.strength, 25);
});

test("exportAllChaptersBackupJSON and importAnyBackupJSON handle multi-chapter v2 backups and prefs sanitization", () => {
  const now = 1_700_000_000_000;
  const p1 = createInitialProgress(pack, now);
  p1.arbeitstag.strength = 84;
  p1.arbeitstag.seenCount = 5;
  const p2 = createInitialProgress(pack2, now);
  p2.barbershop.strength = 60;
  p2.barbershop.seenCount = 3;

  const json = exportAllChaptersBackupJSON(
    {
      kap_01: { progress: p1, meta: { bestCombo: 6, sprintsDone: 2, blitzBest: 19, bossDone: true, bossBestRank: "S" } },
      kap_02: { progress: p2, meta: { bestCombo: 3, sprintsDone: 1, blitzBest: 12, bossDone: false, bossBestRank: null } }
    },
    {
      activeChapterId: "kap_02",
      muted: false,
      theme: "dark",
      autoAdvance: true,
      autoSpeak: false,
      voiceURI: "Google Deutsch",
      globalBlitzBest: 19,
      dailySpark: { date: "2026-12-28", wordsLit: 12, runsDone: 2, activeDays: 4 }
    }
  );

  const restored = importAnyBackupJSON(json, {
    packsById: { kap_01: pack, kap_02: pack2 },
    expectedChapterId: "kap_01"
  });
  assert.equal(restored.scope, "all");
  assert.equal(restored.chapterCount, 2);
  assert.equal(restored.chapters.kap_01.progress.arbeitstag.strength, 84);
  assert.equal(restored.chapters.kap_01.meta.blitzBest, 19);
  assert.equal(restored.chapters.kap_02.progress.barbershop.strength, 60);
  assert.deepEqual(restored.prefs.dailySpark, { date: "2026-12-28", wordsLit: 12, runsDone: 2, activeDays: 4 });
  assert.equal(restored.prefs.autoSpeak, false);
  assert.equal(restored.prefs.voiceURI, "Google Deutsch");
  assert.equal(restored.prefs.globalBlitzBest, 19);

  // Malicious prefs / prototype keys get sanitized cleanly
  const badPrefsJson = JSON.stringify({
    app: "WortNetz",
    version: 2,
    prefs: { activeChapterId: "bad/id!", globalBlitzBest: 99999, dailySpark: { date: "not-a-date", wordsLit: -4, runsDone: 1, activeDays: 2 } },
    chapters: {
      __proto__: { progress: {} },
      kap_01: { progress: { arbeitstag: { unlocked: true, strength: 55 } }, meta: { blitzBest: -3 } }
    }
  });
  const sanitized = importAnyBackupJSON(badPrefsJson, { packsById: { kap_01: pack } });
  assert.equal(sanitized.chapterCount, 1);
  assert.equal(sanitized.chapters.kap_01.meta.blitzBest, 0);
  assert.equal(sanitized.prefs.activeChapterId, undefined);
  assert.equal(sanitized.prefs.globalBlitzBest, 999);
  assert.equal(sanitized.prefs.dailySpark.date, "");
  assert.equal(sanitized.prefs.dailySpark.wordsLit, 0);
});

test("importAnyBackupJSON routes legacy v1 backup to matching loaded chapter or rejects when unavailable", () => {
  const now = 1_700_000_000_000;
  const p2 = createInitialProgress(pack2, now);
  p2.barbershop.strength = 77;
  const v1Kap2 = exportBackupJSON({ progress: p2, meta: { bestCombo: 5 } }, "kap_02");

  const routed = importAnyBackupJSON(v1Kap2, {
    packsById: { kap_01: pack, kap_02: pack2 },
    expectedChapterId: "kap_01"
  });
  assert.equal(routed.scope, "chapter");
  assert.equal(routed.chapterId, "kap_02");
  assert.equal(routed.progress.barbershop.strength, 77);

  assert.throws(
    () => importAnyBackupJSON(v1Kap2, { packsById: { kap_01: pack }, expectedChapterId: "kap_01" }),
    /другой главе/
  );
});

test("encodeBackupCode and decodeBackupCode round-trip v2 backup with new prefs", async () => {
  const now = 1_700_000_000_000;
  const p1 = createInitialProgress(pack, now);
  p1.arbeitstag.strength = 91;
  const json = exportAllChaptersBackupJSON(
    { kap_01: { progress: p1, meta: { bestCombo: 5, sprintsDone: 2, bossDone: true, bossBestRank: "S" } } },
    {
      activeChapterId: "kap_01",
      blindHoren: true,
      typingMode: true,
      examBestPct: 95
    }
  );

  const code = await encodeBackupCode(json);
  assert.ok(code.startsWith("WN2:") || code.startsWith("WN1:"), `Unexpected backup code prefix: ${code.slice(0, 8)}`);

  const decodedJson = await decodeBackupCode(`  ${code}\n`);
  const restored = importAnyBackupJSON(decodedJson, { packsById: { kap_01: pack }, expectedChapterId: "kap_01" });
  assert.equal(restored.scope, "all");
  assert.equal(restored.chapters.kap_01.progress.arbeitstag.strength, 91);
  assert.equal(restored.prefs.blindHoren, true);
  assert.equal(restored.prefs.typingMode, true);
  assert.equal(restored.prefs.examBestPct, 95);

  // Raw JSON passthrough also works
  const rawPass = await decodeBackupCode(json);
  assert.equal(rawPass, json);

  await assert.rejects(() => decodeBackupCode(""), /Вставьте код/);
  await assert.rejects(() => decodeBackupCode("WN2:!!!invalid!!!"), /повреждён или обрезан/);
});


