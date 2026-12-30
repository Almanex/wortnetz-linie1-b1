import {
  buildAdjacency,
  createInitialProgress,
  getEffectiveCharge,
  getNodeVisualState,
  buildSprint,
  recordAnswer,
  computeChapterStats,
  buildArticleBlitzPool,
  computeCampaignTrophies,
  evaluateTypedAnswer,
  scorePronunciation,
  buildCampaignMixSprint
} from "./matchmaker.js";
import {
  loadState,
  saveState,
  resetProgress,
  exportAllChaptersBackupJSON,
  importAnyBackupJSON,
  encodeBackupCode,
  decodeBackupCode,
  chapterStateKey
} from "./storage.js";
import {
  setMuted,
  isMuted,
  triggerHaptic,
  playClick,
  playCorrect,
  playOverdrive,
  playMastered,
  playWrong,
  playUnlock,
  playTimeBonus,
  playBossStamp,
  playVictory,
  canSpeakGerman,
  getGermanVoices,
  setPreferredVoiceURI,
  onGermanVoicesChanged,
  getLastTtsIssue,
  speakGerman,
  speakGermanWithGap,
  stopGermanSpeech,
  canRecognizeGerman,
  listenGermanSpeech,
  stopGermanRecognition
} from "./audio.js";
import { LexicalGraph, renderMiniConstellation } from "./graph.js";

/* ====== Modern Web Guidance: Dialog exit + Safari light-dismiss fallbacks ====== */
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay();
}

async function closeDialogSmooth(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute("data-closing", "");
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400))
      ]);
    }
    if (!dialog.hasAttribute("data-closing")) return;
    dialog.removeAttribute("data-closing");
  }
  dialog.close();
}

function wireDialogFallbacks(dialog) {
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialogSmooth(dialog);
  });

  if (!("closedBy" in HTMLDialogElement.prototype)) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside =
        rect.top <= event.clientY &&
        event.clientY <= rect.top + rect.height &&
        rect.left <= event.clientX &&
        event.clientX <= rect.left + rect.width;
      if (!inside) closeDialogSmooth(dialog);
    });
  }
}

/* ====== Helpers ====== */
function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function prefersReducedMotion() {
  return Boolean(
    typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function articleBadge(article) {
  if (!article) return "";
  const low = article.toLowerCase();
  if (low === "der") return `<span class="art art-der" lang="de">der</span>`;
  if (low === "die") return `<span class="art art-die" lang="de">die</span>`;
  if (low === "das") return `<span class="art art-das" lang="de">das</span>`;
  if (low === "pl.") return `<span class="art art-pl" lang="de">Pl.</span>`;
  return `<span class="art art-die" lang="de">${esc(article)}</span>`;
}

function shuffleWithAnswer(options, answerIndex) {
  const mapped = options.map((text, idx) => ({ text, isCorrect: idx === answerIndex }));
  for (let i = mapped.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [mapped[i], mapped[j]] = [mapped[j], mapped[i]];
  }
  return {
    options: mapped.map((m) => m.text),
    answerIndex: mapped.findIndex((m) => m.isCorrect)
  };
}

function stateLabelRu(vState) {
  if (vState === "mastered") return "Закреплено";
  if (vState === "fading") return "Пора освежить";
  if (vState === "learning") return "В работе";
  if (vState === "frontier") return "На границе";
  return "В тумане";
}

function modeLabelRu(mode) {
  if (mode === "builder") return "Конструктор слов";
  if (mode === "sniper") return "Контекстный снайпер";
  return "Поиск бага";
}

function bossRankLabel(rank) {
  if (rank === "S") return "Perfekt";
  if (rank === "A") return "Gut";
  if (rank === "B") return "Nicht schlecht";
  return "";
}

function wordsCountRu(n) {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${n} слов`;
  if (mod10 === 1) return `${n} слово`;
  if (mod10 >= 2 && mod10 <= 4) return `${n} слова`;
  return `${n} слов`;
}

function defaultMeta() {
  return {
    bestCombo: 1,
    sprintsDone: 0,
    blitzBest: 0,
    bossBestRank: null,
    bossDone: false,
    muted: false,
    theme: "auto"
  };
}

function defaultDailySpark() {
  return {
    date: todayISO(),
    wordsLit: 0,
    runsDone: 0,
    activeDays: 0
  };
}

function normalizeDailySpark(raw) {
  const today = todayISO();
  const base = defaultDailySpark();
  if (!raw || typeof raw !== "object") return base;
  const activeDays = Number.isFinite(raw.activeDays) && raw.activeDays >= 0 ? Math.round(raw.activeDays) : 0;
  if (raw.date === today) {
    return {
      date: today,
      wordsLit: Number.isFinite(raw.wordsLit) && raw.wordsLit >= 0 ? Math.round(raw.wordsLit) : 0,
      runsDone: Number.isFinite(raw.runsDone) && raw.runsDone >= 0 ? Math.round(raw.runsDone) : 0,
      activeDays
    };
  }
  return { date: today, wordsLit: 0, runsDone: 0, activeDays };
}

function announce(text) {
  const el = document.getElementById("live-announcer");
  if (!el) return;
  el.textContent = "";
  setTimeout(() => {
    el.textContent = text;
  }, 40);
}

/* ====== FX Helpers (floating badges, confetti, map toast, TTS guard) ====== */
let mapToastTimer = null;
function showMapToast(text, durationMs = 3600) {
  const el = document.getElementById("map-toast");
  if (!el) return;
  el.textContent = text;
  el.hidden = false;
  if (mapToastTimer) clearTimeout(mapToastTimer);
  mapToastTimer = setTimeout(() => {
    el.hidden = true;
  }, durationMs);
}

function showTransferStatus(message, kind = "ok") {
  const el = document.getElementById("dict-status");
  if (!el) return;
  el.textContent = message;
  el.className = `transfer-status ${kind}`;
  el.hidden = false;
}

let autoTtsWarningShown = false;

function handleTtsIssue(silentAuto = false) {
  if (getLastTtsIssue() !== "no_de_voice") return;
  if (silentAuto && autoTtsWarningShown) return;
  if (silentAuto) autoTtsWarningShown = true;
  const msg = "В системе не найден немецкий голос (de-DE). Установите немецкий языковой пакет TTS в настройках ОС или выберите голос Chrome.";
  if (state.activeView === "dict") {
    showTransferStatus(msg, "err");
  } else {
    showMapToast("Нужен немецкий голос de-DE в системе", 4200);
  }
  announce(msg);
}

function triggerSpeak(text, options = {}) {
  const { silentAuto = false, ...speechOpts } = options || {};
  const ok = speakGerman(text, speechOpts);
  if (!ok) handleTtsIssue(silentAuto);
  return ok;
}

function triggerSpeakGap(text, options = {}) {
  const { silentAuto = false, ...speechOpts } = options || {};
  const ok = speakGermanWithGap(text, speechOpts);
  if (!ok) handleTtsIssue(silentAuto);
  return ok;
}

function canAutoNarrate() {
  return Boolean(state.prefs.autoSpeak && !isMuted() && canSpeakGerman());
}

function getSprintFullSpeechText(ch) {
  if (!ch) return "";
  if (ch.mode === "bug_hunter") {
    return ch.tokens.map((t, i) => (i === ch.bugTokenIndex ? ch.correction : t)).join(" ");
  }
  if (ch.mode === "builder") {
    const assembled = `${ch.before}${ch.options[ch.answerIndex]}${ch.after}`;
    const primaryNode = state.nodeMap.get(ch.nodeIds?.[0]);
    if (primaryNode?.article && ["der", "die", "das"].includes(primaryNode.article)) {
      return `${primaryNode.article} ${assembled}`;
    }
    return assembled;
  }
  return ch.prompt.replace(/_{2,}/, ch.options[ch.answerIndex]);
}

function getBossFullSpeechText(step) {
  if (!step) return "";
  return step.prompt.replace(/_{2,}/, step.options[step.answerIndex]);
}

function toggleAutoSpeak() {
  state.prefs.autoSpeak = !state.prefs.autoSpeak;
  playClick();
  if (!state.prefs.autoSpeak) stopGermanSpeech();
  document.querySelectorAll("[data-auto-speak-toggle]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.prefs.autoSpeak));
  });
  saveState(state.prefs, "app_prefs");
}

function toggleBlindHoren() {
  state.prefs.blindHoren = !state.prefs.blindHoren;
  playClick();
  if (state.prefs.blindHoren && !state.prefs.autoSpeak) {
    state.prefs.autoSpeak = true;
    document.querySelectorAll("[data-auto-speak-toggle]").forEach((btn) => {
      btn.setAttribute("aria-pressed", "true");
    });
  }
  document.querySelectorAll("[data-blind-horen-toggle]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.prefs.blindHoren));
  });
  saveState(state.prefs, "app_prefs");
}

function toggleTypingMode() {
  state.prefs.typingMode = !state.prefs.typingMode;
  playClick();
  document.querySelectorAll("[data-typing-mode-toggle]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(state.prefs.typingMode));
  });
  saveState(state.prefs, "app_prefs");
}

function runShadowingCheck(targetPhrase, outEl, btnEl, onPassBonus = null) {
  if (!outEl || !btnEl) return;
  if (btnEl.classList.contains("listening")) {
    stopGermanRecognition();
    btnEl.classList.remove("listening");
    btnEl.textContent = "🎤 Повторить";
    return;
  }
  if (state.autoAdvanceTimer) {
    clearTimeout(state.autoAdvanceTimer);
    state.autoAdvanceTimer = null;
  }
  if (state.speechDelayTimer) {
    clearTimeout(state.speechDelayTimer);
    state.speechDelayTimer = null;
  }
  if (state.sprint?.lastFeedback) state.sprint.lastFeedback.waitingForSpeech = false;
  document.querySelectorAll(".auto-bar-fill").forEach((b) => b.classList.remove("running", "speaking"));

  btnEl.classList.add("listening");
  btnEl.textContent = "🎙 Слушаю...";
  outEl.hidden = false;
  outEl.innerHTML = `<span style="color:var(--wn-muted)">Произнесите по-немецки: <strong lang="de">${esc(targetPhrase)}</strong></span>`;

  listenGermanSpeech({
    onResult: (alts) => {
      const score = scorePronunciation(targetPhrase, alts);
      const wordsHtml = score.wordMatches
        .map((w) => `<span class="shadow-word ${w.ok ? "ok" : "miss"}" lang="de">${esc(w.word)}</span>`)
        .join("");
      const passed = score.pct >= 70;
      const bonusNote = passed && typeof onPassBonus === "function" && onPassBonus() ? " · +8% к заряду!" : "";
      outEl.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <strong style="color:${passed ? "var(--wn-success)" : "var(--wn-primary)"}">${passed ? "Отличное произношение!" : "Почти — попробуйте ещё раз"} (${score.pct}%)${bonusNote}</strong>
          <span style="font-size:0.78rem;color:var(--wn-muted)" lang="de">Услышано: «${esc(score.bestTranscript || "—")}»</span>
        </div>
        <div class="shadow-words">${wordsHtml}</div>
      `;
      if (passed) {
        playUnlock();
        triggerHaptic(14);
      } else {
        playClick();
      }
    },
    onError: (code) => {
      const msg =
        code === "not-allowed" || code === "service-not-allowed"
          ? "Доступ к микрофону запрещён в браузере."
          : code === "no-speech"
            ? "Речь не распознана — попробуйте чуть громче."
            : "Не удалось запустить распознавание речи.";
      outEl.innerHTML = `<span style="color:var(--wn-error)">${msg}</span>`;
    },
    onEnd: () => {
      btnEl.classList.remove("listening");
      btnEl.textContent = "🎤 Повторить";
    }
  });
}

function spawnFloatingBadge(text, kind = "ok", anchorEl = null) {
  const layer = document.getElementById("fx-layer");
  if (!layer) return;
  const el = document.createElement("div");
  el.className = `fx-float-badge ${kind}`;
  el.textContent = text;
  let x = window.innerWidth / 2;
  let y = Math.min(window.innerHeight * 0.42, 300);
  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const r = anchorEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      x = Math.max(72, Math.min(window.innerWidth - 72, r.left + r.width / 2));
      y = Math.max(72, Math.min(window.innerHeight - 72, r.top + 8));
    }
  }
  el.style.insetInlineStart = `${x}px`;
  el.style.insetBlockStart = `${y}px`;
  layer.appendChild(el);
  setTimeout(() => el.remove(), prefersReducedMotion() ? 700 : 960);
}

function spawnConfettiBurst(anchorEl = null, count = 20) {
  if (prefersReducedMotion()) return;
  const layer = document.getElementById("fx-layer");
  if (!layer) return;
  let cx = window.innerWidth / 2;
  let cy = window.innerHeight * 0.38;
  if (anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
    const r = anchorEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      cx = r.left + r.width / 2;
      cy = r.top + r.height / 2;
    }
  }
  const palette = ["var(--wn-primary)", "var(--wn-success)", "var(--wn-warning)", "var(--wn-c1)", "var(--wn-c2)", "var(--wn-c7)"];
  for (let i = 0; i < count; i++) {
    const p = document.createElement("span");
    p.className = "fx-confetti";
    const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
    const dist = 56 + Math.random() * 94;
    p.style.insetInlineStart = `${cx}px`;
    p.style.insetBlockStart = `${cy}px`;
    p.style.backgroundColor = palette[i % palette.length];
    p.style.setProperty("--dx", `${Math.round(Math.cos(angle) * dist)}px`);
    p.style.setProperty("--dy", `${Math.round(Math.sin(angle) * dist - 28)}px`);
    p.style.setProperty("--rot", `${Math.round((Math.random() - 0.5) * 520)}deg`);
    layer.appendChild(p);
    setTimeout(() => p.remove(), 900);
  }
}

/* ====== Main App State ====== */
const state = {
  packs: {},
  activeChapterId: "kap_01",
  defaultChapterId: "kap_01",
  pack: null,
  campaign: null,
  nodeMap: new Map(),
  adj: new Map(),
  progress: {},
  meta: defaultMeta(),
  prefs: {
    activeChapterId: "kap_01",
    muted: false,
    theme: "auto",
    autoAdvance: true,
    autoSpeak: true,
    blindHoren: false,
    typingMode: false,
    voiceURI: "",
    globalBlitzBest: 0,
    examBestPct: 0,
    dailySpark: defaultDailySpark()
  },
  activeView: "map",
  sectionFilter: null,
  edgeFilter: "all",
  dictWeakFilter: "all",
  graph: null,
  sprint: null,
  blitz: {
    phase: "ready",
    scope: "chapter",
    pool: [],
    index: 0,
    score: 0,
    streak: 0,
    bestStreak: 0,
    remainingMs: 30000,
    lastTickAt: 0,
    rafId: null,
    advanceTimer: null,
    missed: [],
    answered: false,
    lastPicked: "",
    lastCorrect: false,
    isNewRecord: false,
    spokenIndex: -1
  },
  boss: null,
  pendingReveal: { nodeIds: [], litEdges: [], masteredIds: [] },
  speedRaf: null,
  miniRadarRaf: null,
  autoAdvanceTimer: null,
  speechDelayTimer: null,
  resetConfirmTimer: null
};

function clearSprintTimers() {
  if (state.speedRaf) {
    cancelAnimationFrame(state.speedRaf);
    state.speedRaf = null;
  }
  if (state.miniRadarRaf) {
    cancelAnimationFrame(state.miniRadarRaf);
    state.miniRadarRaf = null;
  }
  if (state.autoAdvanceTimer) {
    clearTimeout(state.autoAdvanceTimer);
    state.autoAdvanceTimer = null;
  }
  if (state.speechDelayTimer) {
    clearTimeout(state.speechDelayTimer);
    state.speechDelayTimer = null;
  }
  stopGermanSpeech();
  stopGermanRecognition();
}

function stopBlitzTimers() {
  if (state.blitz.rafId) {
    cancelAnimationFrame(state.blitz.rafId);
    state.blitz.rafId = null;
  }
  if (state.blitz.advanceTimer) {
    clearTimeout(state.blitz.advanceTimer);
    state.blitz.advanceTimer = null;
  }
  stopGermanSpeech();
}

function queueReveal(outcome = {}, fallbackNodeIds = []) {
  for (const id of [...(outcome.newlyUnlockedIds || []), ...fallbackNodeIds]) {
    if (id && !state.pendingReveal.nodeIds.includes(id)) {
      state.pendingReveal.nodeIds.push(id);
    }
  }
  for (const id of outcome.newlyMasteredIds || []) {
    if (id && !state.pendingReveal.masteredIds.includes(id)) {
      state.pendingReveal.masteredIds.push(id);
    }
  }
  for (const e of outcome.litEdges || []) {
    state.pendingReveal.litEdges.push(e);
  }
}

function recordDailySpark({ wordsDelta = 0, runCompleted = false } = {}) {
  const ds = normalizeDailySpark(state.prefs.dailySpark);
  const prevRuns = ds.runsDone;
  if (wordsDelta > 0) ds.wordsLit += wordsDelta;
  if (runCompleted) {
    ds.runsDone += 1;
    if (prevRuns === 0) ds.activeDays += 1;
  }
  state.prefs.dailySpark = ds;
  renderSparkButton();
}

function renderSparkButton() {
  const ds = normalizeDailySpark(state.prefs.dailySpark);
  state.prefs.dailySpark = ds;
  const arc = document.getElementById("spark-arc");
  const label = document.getElementById("spark-label");
  const btn = document.getElementById("btn-spark");
  const ratio = Math.min(1, ds.runsDone >= 1 ? 1 : ds.wordsLit / 10);
  const circumference = 59.69;
  if (arc) {
    arc.setAttribute("stroke-dashoffset", String((circumference * (1 - ratio)).toFixed(2)));
    arc.setAttribute("stroke", ds.runsDone >= 1 ? "var(--wn-success)" : "var(--wn-primary)");
  }
  if (label) {
    label.textContent = ds.runsDone >= 1 ? `★ ${ds.activeDays} д.` : `${ds.activeDays} д.`;
  }
  if (btn) {
    btn.classList.toggle("lit", ds.runsDone >= 1);
    btn.title = ds.runsDone >= 1
      ? `Искра дня зажжена! Активных дней: ${ds.activeDays}`
      : `Искра дня: пройдите 1 забег или Блиц (дней: ${ds.activeDays})`;
  }
}

async function loadData() {
  if (window.__WORTNETZ_EMBEDDED_DATA__) {
    const emb = window.__WORTNETZ_EMBEDDED_DATA__;
    if (emb.packs) {
      return {
        campaign: emb.campaign,
        packs: emb.packs,
        defaultChapterId: emb.defaultChapterId || Object.keys(emb.packs)[0]
      };
    }
    const id = emb.pack?.id || "kap_01";
    return {
      campaign: emb.campaign,
      packs: { [id]: emb.pack },
      defaultChapterId: id
    };
  }

  const campRes = await fetch("./data/campaign.json");
  const campaign = await campRes.json();
  const activeChapters = campaign.chapters.filter((ch) => ch.status === "active" && ch.file);
  const loaded = await Promise.all(
    activeChapters.map(async (ch) => {
      const res = await fetch(`./data/${ch.file}`);
      const pack = await res.json();
      return [ch.id, pack];
    })
  );
  const packs = Object.fromEntries(loaded);
  const defaultChapterId = activeChapters[0]?.id || "kap_01";
  return { campaign, packs, defaultChapterId };
}

async function persist() {
  state.prefs = {
    ...state.prefs,
    activeChapterId: state.activeChapterId,
    muted: Boolean(state.meta.muted),
    theme: state.meta.theme || "auto"
  };
  await Promise.all([
    saveState(
      {
        progress: state.progress,
        meta: state.meta
      },
      chapterStateKey(state.activeChapterId)
    ),
    saveState(state.prefs, "app_prefs")
  ]);
}

function populateVoiceSelector() {
  const wrap = document.getElementById("dict-voice-wrap");
  const select = document.getElementById("dict-voice");
  if (!wrap || !select) return;
  const voices = getGermanVoices();
  if (voices.length === 0) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  select.innerHTML = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "";
  autoOpt.textContent = `Авто (${voices[0].name})`;
  select.appendChild(autoOpt);
  for (const v of voices) {
    const opt = document.createElement("option");
    opt.value = v.voiceURI;
    opt.textContent = `${v.name} (${v.lang})`;
    select.appendChild(opt);
  }
  select.value = voices.some((v) => v.voiceURI === state.prefs.voiceURI) ? state.prefs.voiceURI : "";
}

function updateChapterChrome() {
  const pack = state.pack;
  if (!pack) return;
  const chMeta = state.campaign?.chapters?.find((c) => c.id === pack.id);
  const lwPage = chMeta?.lernwortschatzPage;
  const cleanTitleDe = pack.titleDe.replace(/^\d+\.\s*/, "");

  document.title = `WortNetz · Kapitel ${pack.number}: ${cleanTitleDe} | Linie 1 Beruf B1`;

  const brandSub = document.getElementById("brand-sub");
  if (brandSub) {
    brandSub.innerHTML = `Linie 1 Beruf B1 · Глава ${pack.number}: <span lang="de">${esc(cleanTitleDe)}</span>`;
  }

  const canvas = document.getElementById("graph-canvas");
  if (canvas) {
    canvas.setAttribute(
      "aria-label",
      `Интерактивная карта ${wordsCountRu(pack.nodes.length)} главы ${pack.number}. Используйте вкладку Словарь для табличного просмотра.`
    );
  }

  const bossPanel = document.getElementById("view-boss");
  if (bossPanel) bossPanel.setAttribute("aria-label", `Босс главы ${pack.number}`);

  const dictPanel = document.getElementById("view-dict");
  if (dictPanel) dictPanel.setAttribute("aria-label", `Словарь главы ${pack.number}`);

  const dictTitle = document.getElementById("dict-title");
  if (dictTitle) {
    dictTitle.innerHTML = `Словарь · <span lang="de">Lernwortschatz</span> (${wordsCountRu(pack.nodes.length)})`;
  }

  const dictSub = document.getElementById("dict-sub");
  if (dictSub) {
    const pageText = lwPage ? ` со стр. ${lwPage}` : "";
    dictSub.innerHTML = `Точный список${pageText} учебника <span lang="de">Linie 1 Beruf B1</span> — без счётчиков просроченных долгов.`;
  }

  const secSelect = document.getElementById("dict-section");
  if (secSelect) {
    secSelect.innerHTML = `<option value="">Все разделы (${pack.nodes.length})</option>`;
    for (const s of pack.sections) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.titleRu;
      secSelect.appendChild(opt);
    }
    secSelect.value = "";
  }

  const dictSearch = document.getElementById("dict-search");
  if (dictSearch) {
    const starters = pack.nodes.filter((n) => n.starter);
    const first = starters[0] || pack.nodes[0];
    const second = starters[1] || pack.nodes[1];
    if (first) {
      const firstRu = String(first.ru || "").split(",")[0].trim();
      const hintParts = [first.lemma];
      if (firstRu) hintParts.push(firstRu);
      if (second?.lemma) hintParts.push(second.lemma);
      dictSearch.placeholder = `Например: ${hintParts.join(", ")}...`;
    }
  }
  populateVoiceSelector();
}

async function activateChapter(chapterId, { persistPref = true, resetView = false } = {}) {
  const pack = state.packs[chapterId];
  if (!pack) return;

  clearSprintTimers();
  stopBlitzTimers();
  state.activeChapterId = chapterId;
  state.pack = pack;
  state.nodeMap = new Map(pack.nodes.map((n) => [n.id, n]));
  state.adj = buildAdjacency(pack);

  const saved = await loadState(chapterStateKey(chapterId));
  if (saved && saved.progress) {
    state.progress = { ...createInitialProgress(pack), ...saved.progress };
    state.meta = {
      ...defaultMeta(),
      ...(saved.meta || {}),
      muted: state.prefs.muted,
      theme: state.prefs.theme || "auto"
    };
  } else {
    state.progress = createInitialProgress(pack);
    state.meta = {
      ...defaultMeta(),
      muted: state.prefs.muted,
      theme: state.prefs.theme || "auto"
    };
  }

  if (state.resetConfirmTimer) {
    clearTimeout(state.resetConfirmTimer);
    state.resetConfirmTimer = null;
    const resetBtn = document.getElementById("btn-reset");
    if (resetBtn) resetBtn.textContent = "Сбросить";
  }

  state.sectionFilter = null;
  state.edgeFilter = "all";
  state.sprint = null;
  state.boss = null;
  state.blitz.phase = "ready";
  state.pendingReveal = { nodeIds: [], litEdges: [], masteredIds: [] };

  document.querySelectorAll("[data-edge-filter]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.edgeFilter === "all"));
  });

  const startBtn = document.getElementById("btn-start-sprint");
  if (startBtn) startBtn.textContent = "Начать забег · 10 задач";

  const statusEl = document.getElementById("dict-status");
  if (statusEl) {
    statusEl.hidden = true;
    statusEl.textContent = "";
  }

  const searchInput = document.getElementById("dict-search");
  if (searchInput) searchInput.value = "";

  updateChapterChrome();
  renderSparkButton();

  if (state.graph) {
    state.graph.setPack(state.pack, state.progress);
  }

  if (persistPref) {
    state.prefs = {
      ...state.prefs,
      activeChapterId: state.activeChapterId,
      muted: Boolean(state.meta.muted),
      theme: state.meta.theme || "auto"
    };
    await saveState(state.prefs, "app_prefs");
  }

  if (resetView) {
    switchView("map");
  } else if (state.activeView === "dict") {
    renderMapHud();
    renderDictionary();
  } else if (state.activeView === "sprint") {
    renderMapHud();
    startSprint({});
  } else if (state.activeView === "blitz") {
    renderMapHud();
    renderBlitz();
  } else if (state.activeView === "boss") {
    renderMapHud();
    startBoss();
  } else {
    renderMapHud();
  }
}

function applyTheme(theme) {
  state.meta.theme = theme;
  const root = document.documentElement;
  if (theme === "light") {
    root.setAttribute("data-theme", "light");
    root.setAttribute("data-wn-override", "light");
  } else if (theme === "dark") {
    root.setAttribute("data-theme", "dark");
    root.setAttribute("data-wn-override", "dark");
  } else {
    root.removeAttribute("data-theme");
    root.removeAttribute("data-wn-override");
  }
  const icon = document.getElementById("theme-icon");
  if (icon) icon.textContent = theme === "light" ? "☀" : theme === "dark" ? "☾" : "◐";
  window.dispatchEvent(new Event("themechange"));
}

const ICON_SOUND_ON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const ICON_SOUND_OFF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';

function updateSoundButton() {
  const btn = document.getElementById("btn-sound");
  const icon = document.getElementById("sound-icon");
  if (btn) {
    btn.setAttribute("aria-pressed", String(!isMuted()));
    btn.setAttribute("aria-label", isMuted() ? "Звук выключен" : "Звук включён");
  }
  if (icon) icon.innerHTML = isMuted() ? ICON_SOUND_OFF : ICON_SOUND_ON;
}

function switchView(view) {
  clearSprintTimers();
  stopBlitzTimers();
  state.activeView = view;
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    if (btn.dataset.view === view) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  document.querySelectorAll(".view-panel").forEach((panel) => {
    panel.hidden = panel.id !== `view-${view}`;
  });

  if (view === "map") {
    renderMapHud();
    setTimeout(() => {
      if (state.graph) {
        state.graph.resize();
        state.graph.setState({
          progress: state.progress,
          edgeFilter: state.edgeFilter,
          sectionFilter: state.sectionFilter
        });
        if (state.pendingReveal.nodeIds.length > 0 || state.pendingReveal.litEdges.length > 0) {
          const reveal = { ...state.pendingReveal };
          const litCount = reveal.nodeIds.length;
          const masteredCount = reveal.masteredIds.length;
          state.graph.triggerClusterReveal(reveal);
          state.pendingReveal = { nodeIds: [], litEdges: [], masteredIds: [] };
          const msg = masteredCount > 0
            ? `★ Закреплено: ${masteredCount} · подсвечено узлов: ${litCount}`
            : `✦ Созвездие ожило: +${litCount} узл.`;
          showMapToast(msg);
        }
      }
    }, 30);
  } else if (view === "sprint") {
    if (!state.sprint || state.sprint.done) {
      startSprint({});
    } else {
      renderSprint();
    }
  } else if (view === "blitz") {
    if (state.blitz.phase === "running") {
      state.blitz.phase = "ready";
    }
    renderBlitz();
  } else if (view === "boss") {
    if (!state.boss) {
      startBoss();
    } else {
      renderBoss();
    }
  } else if (view === "dict") {
    populateVoiceSelector();
    renderDictionary();
  }
}

function renderMapHud() {
  const stats = computeChapterStats(state.pack, state.progress);
  document.getElementById("stat-recognition").textContent = `${stats.recognitionPct}%`;
  document.getElementById("stat-unlocked").textContent = `${stats.unlocked} / ${stats.total}`;
  document.getElementById("stat-mastered").textContent = String(stats.mastered);
  document.getElementById("stat-best-combo").textContent = `x${state.meta.bestCombo || 1}`;

  const bossBtn = document.getElementById("btn-open-boss");
  if (bossBtn) {
    bossBtn.textContent = state.meta.bossDone
      ? `Босс · ${bossRankLabel(state.meta.bossBestRank)}`
      : stats.bossRecommended
        ? "Босс готов ★"
        : "Босс главы";
  }

  const biomeBar = document.getElementById("biome-bar");
  const biomeColors = [
    "var(--wn-c1)",
    "var(--wn-c2)",
    "var(--wn-c3)",
    "var(--wn-c4)",
    "var(--wn-c5)",
    "var(--wn-c6)",
    "var(--wn-c7)"
  ];

  const allActive = !state.sectionFilter;
  let html = `<button type="button" class="biome-chip" data-section="" aria-pressed="${allActive}">Все ${state.pack.sections.length} разделов <span class="biome-pct">${stats.recognitionPct}%</span></button>`;
  state.pack.sections.forEach((s, i) => {
    const info = stats.bySection[s.id];
    const active = state.sectionFilter === s.id;
    html += `<button type="button" class="biome-chip" data-section="${s.id}" aria-pressed="${active}">
      <span class="biome-dot" style="background:${biomeColors[i % biomeColors.length]}" aria-hidden="true"></span>
      <span>${esc(s.shortTitle)}</span>
      <span class="biome-pct">${info.pct}%</span>
    </button>`;
  });
  biomeBar.innerHTML = html;

  biomeBar.querySelectorAll(".biome-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      playClick();
      const sid = chip.dataset.section || null;
      state.sectionFilter = state.sectionFilter === sid ? null : sid;
      renderMapHud();
      if (state.graph) {
        state.graph.setState({ sectionFilter: state.sectionFilter });
        state.graph.focusSection(state.sectionFilter);
      }
      const startBtn = document.getElementById("btn-start-sprint");
      if (startBtn) {
        startBtn.textContent = state.sectionFilter
          ? `Забег: ${state.pack.sections.find((x) => x.id === state.sectionFilter)?.shortTitle}`
          : "Начать забег · 10 задач";
      }
    });
  });
}

/* ====== Node Inspector Dialog ====== */
function openNodeDialog(node) {
  playClick();
  const dialog = document.getElementById("dialog-node");
  const body = document.getElementById("dialog-node-body");
  const entry = state.progress[node.id];
  const charge = getEffectiveCharge(entry);
  const vState = getNodeVisualState(node.id, state.progress, state.pack);
  const sec = state.pack.sections.find((s) => s.id === node.section);
  const neighbors = (state.adj.get(node.id) || []).slice(0, 8);
  const ttsOk = canSpeakGerman();

  const linksHtml = neighbors
    .map(({ neighbor, edge }) => {
      const targetNode = state.nodeMap.get(neighbor);
      if (!targetNode) return "";
      const unlocked = Boolean(state.progress[neighbor]?.unlocked);
      return `<button type="button" class="word-chip" data-jump-node="${targetNode.id}">
        <span lang="de">${esc(targetNode.lemma)}</span>
        <span style="color:var(--wn-muted);font-weight:500">· ${esc(edge.label)}${unlocked ? "" : " (туман)"}</span>
      </button>`;
    })
    .join("");

  body.innerHTML = `
    <div class="dialog-head">
      <div style="display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px">
          ${articleBadge(node.article)}
          <span class="status-badge ${vState === "mastered" ? "active" : ""}">${stateLabelRu(vState)} · ${charge}%</span>
        </div>
        <h2 id="dialog-node-title" style="font-size:1.45rem;font-weight:800" lang="de">${esc(node.lemma)}</h2>
        ${node.plural ? `<span style="font-size:0.84rem;color:var(--wn-muted)" lang="de">Форма: ${esc(node.plural)}</span>` : ""}
      </div>
      <button type="button" class="icon-btn" id="btn-close-node" aria-label="Закрыть">✕</button>
    </div>

    <p style="font-size:1.05rem;font-weight:600">${esc(node.ru)}</p>

    <div class="charge-bar" aria-label="Заряд слова ${charge}%">
      <div class="charge-fill ${charge >= 70 ? "mastered" : ""}" style="inline-size:${charge}%"></div>
    </div>

    <div style="padding:12px 14px;border-radius:12px;background:var(--wn-surface2);display:flex;flex-direction:column;gap:4px">
      <span style="font-size:0.76rem;color:var(--wn-muted);font-weight:700">${esc(sec?.titleRu || "")}</span>
      <p style="font-weight:600" lang="de">${esc(node.example)}</p>
      <p style="font-size:0.86rem;color:var(--wn-muted)">${esc(node.exampleRu)}</p>
    </div>

    <div>
      <p style="font-size:0.78rem;color:var(--wn-muted);font-weight:700;margin-block-end:6px">Связи в графе (${neighbors.length})</p>
      <div class="chip-list">${linksHtml}</div>
    </div>

    <div id="node-shadow-out" class="shadow-result" hidden></div>

    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding-block-start:4px">
      <div style="display:flex;flex-wrap:wrap;gap:8px">
        ${ttsOk ? `<button type="button" class="secondary-btn" id="btn-speak-node">${ICON_SOUND_ON} Произнести</button>` : ""}
        ${canRecognizeGerman() ? `<button type="button" class="secondary-btn shadow-btn" id="btn-shadow-node">🎤 Повторить</button>` : ""}
      </div>
      <button type="button" class="primary-btn" id="btn-drill-node">Отработать слово</button>
    </div>
  `;

  const nodePhrase =
    node.article && !["Pl.", "der/die", "die/der"].includes(node.article)
      ? `${node.article} ${node.lemma}`
      : node.lemma;

  body.querySelector("#btn-close-node").addEventListener("click", () => {
    stopGermanRecognition();
    closeDialogSmooth(dialog);
  });
  const speakBtn = body.querySelector("#btn-speak-node");
  if (speakBtn) {
    speakBtn.addEventListener("click", () => triggerSpeak(nodePhrase));
  }
  const shadowBtn = body.querySelector("#btn-shadow-node");
  const shadowOut = body.querySelector("#node-shadow-out");
  if (shadowBtn && shadowOut) {
    let bonusGiven = false;
    shadowBtn.addEventListener("click", () => {
      runShadowingCheck(nodePhrase, shadowOut, shadowBtn, () => {
        if (bonusGiven || !state.progress[node.id]) return false;
        bonusGiven = true;
        const e = state.progress[node.id];
        e.unlocked = true;
        e.strength = Math.min(100, Math.max(getEffectiveCharge(e), e.strength || 0) + 8);
        e.lastSeenAt = Date.now();
        persist();
        renderMapHud();
        return true;
      });
    });
  }
  body.querySelector("#btn-drill-node").addEventListener("click", async () => {
    stopGermanRecognition();
    await closeDialogSmooth(dialog);
    startSprint({ focusNodeId: node.id, count: 6 });
    switchView("sprint");
  });
  body.querySelectorAll("[data-jump-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopGermanRecognition();
      const next = state.nodeMap.get(btn.dataset.jumpNode);
      if (next) openNodeDialog(next);
    });
  });

  if (!dialog.open) dialog.showModal();
}

async function startCampaignMixSprint(mode = "mix") {
  clearSprintTimers();
  const statesByChapter = {};
  await Promise.all(
    Object.keys(state.packs).map(async (chId) => {
      if (chId === state.activeChapterId) {
        statesByChapter[chId] = { progress: state.progress, meta: state.meta };
      } else {
        const saved = await loadState(chapterStateKey(chId));
        statesByChapter[chId] = saved || {
          progress: createInitialProgress(state.packs[chId]),
          meta: defaultMeta()
        };
      }
    })
  );
  const count = mode === "exam" ? 20 : 12;
  const rawList = buildCampaignMixSprint(state.packs, statesByChapter, { count, mode });
  const items = rawList.map((ch) => {
    if (ch.mode === "builder" || ch.mode === "sniper") {
      const sh = shuffleWithAnswer(ch.options, ch.answerIndex);
      return { ...ch, options: sh.options, answerIndex: sh.answerIndex };
    }
    return { ...ch };
  });

  state.sprint = {
    label: mode === "exam" ? "🎓 Экзамен B1 · Главы 1–8" : "🌍 Микс 1–8 · Освежить всё",
    modeKind: mode,
    crossChapter: true,
    chapterStates: statesByChapter,
    items,
    index: 0,
    combo: 0,
    maxCombo: 0,
    correctCount: 0,
    results: [],
    unlockedIds: [],
    masteredIds: [],
    missedNodeIds: [],
    answered: false,
    lastFeedback: null,
    questionStartedAt: performance.now(),
    spokenIndex: -1,
    revealedPrompt: false,
    hintChars: 0,
    forceOptions: false,
    shadowBonusGiven: false,
    done: false
  };
  switchView("sprint");
}

/* ====== Campaign Roadmap & Trophy Hall Dialog ====== */
async function openCampaignDialog() {
  playClick();
  const dialog = document.getElementById("dialog-campaign");
  const body = document.getElementById("dialog-campaign-body");

  const activeReadyCount = state.campaign.chapters.filter((ch) => ch.status === "active").length;
  const statesByChapter = {};
  await Promise.all(
    state.campaign.chapters.map(async (ch) => {
      if (!state.packs[ch.id]) return;
      if (ch.id === state.activeChapterId) {
        statesByChapter[ch.id] = { progress: state.progress, meta: state.meta };
      } else {
        const saved = await loadState(chapterStateKey(ch.id));
        if (saved) statesByChapter[ch.id] = saved;
      }
    })
  );

  const trophies = computeCampaignTrophies(state.campaign, state.packs, statesByChapter);
  const ds = normalizeDailySpark(state.prefs.dailySpark);
  const hasMultiPacks = Object.keys(state.packs).length > 1;

  const rows = state.campaign.chapters.map((ch) => {
    const isActiveStatus = ch.status === "active";
    const isLoaded = Boolean(state.packs[ch.id]);
    const isCurrent = ch.id === state.activeChapterId;
    const chTrophy = trophies.perChapter[ch.id];
    const pct = chTrophy ? chTrophy.stats.recognitionPct : 0;
    const wordCount = chTrophy ? chTrophy.stats.total : ch.wordCount || 0;
    const rankBadge = chTrophy?.bossBestRank
      ? `<span class="rank-pill ${chTrophy.bossBestRank === "S" ? "rank-s" : ""}" lang="de" title="Лучший результат босса">${bossRankLabel(chTrophy.bossBestRank)}</span>`
      : "";
    const biomeNote = chTrophy ? ` · биомы ${chTrophy.litBiomes}/${chTrophy.totalBiomes}` : "";

    let actionHtml = `<span class="status-badge">Скоро</span>`;
    if (isCurrent) {
      actionHtml = `${rankBadge}<span class="status-badge active">Текущая · ${pct}% · ${wordCount} сл.</span>`;
    } else if (isLoaded) {
      actionHtml = `${rankBadge}<button type="button" class="secondary-btn" style="min-block-size:34px;padding:5px 12px;font-size:0.82rem" data-open-chapter="${ch.id}">Открыть · ${pct}%</button>`;
    } else if (isActiveStatus) {
      actionHtml = `<span class="status-badge">Готова · ${wordCount} сл.</span>`;
    }

    return `<div class="campaign-item ${isCurrent ? "active" : ""}">
      <div style="min-inline-size:0">
        <div style="font-weight:800;font-size:0.96rem" lang="de">${esc(ch.titleDe)}</div>
        <div style="font-size:0.84rem;color:var(--wn-muted)">${esc(ch.titleRu)} · S. ${ch.kursbuchPage} (Wortschatz S. ${ch.lernwortschatzPage})${wordCount ? ` · ${wordCount} сл.` : ""}${biomeNote}</div>
      </div>
      <div class="campaign-actions">${actionHtml}</div>
    </div>`;
  });

  const nextUpcoming = state.campaign.chapters.find((c) => c.status !== "active");
  const footerNote = nextUpcoming
    ? `Напишите «Переходим к Kapitel ${nextUpcoming.number}», чтобы добавить <span lang="de">${esc(nextUpcoming.titleDe)}</span> (стр. ${nextUpcoming.lernwortschatzPage}).`
    : "Все 8 глав учебника открыты и готовы к тренировке.";

  body.innerHTML = `
    <div class="dialog-head">
      <div>
        <h2 id="dialog-campaign-title" style="font-size:1.3rem;font-weight:800">Кампания и трофеи · Linie 1 Beruf B1</h2>
        <p style="font-size:0.86rem;color:var(--wn-muted)">8 глав из оглавления учебника. Готово: ${activeReadyCount} из 8. Прогресс каждой главы хранится независимо.</p>
      </div>
      <button type="button" class="icon-btn" id="btn-close-campaign" aria-label="Закрыть">✕</button>
    </div>
    <div class="trophy-grid">
      <div class="trophy-tile">
        <span class="stat-label">Закреплено</span>
        <span class="trophy-val accent">${trophies.masteredWords} / ${trophies.totalWords}</span>
      </div>
      <div class="trophy-tile">
        <span class="stat-label">Печати биомов</span>
        <span class="trophy-val">${trophies.litBiomes} / ${trophies.totalBiomes}</span>
      </div>
      <div class="trophy-tile">
        <span class="stat-label">Боссы</span>
        <span class="trophy-val">${trophies.bossesCleared} / ${activeReadyCount}</span>
      </div>
      <div class="trophy-tile">
        <span class="stat-label">Дней в потоке</span>
        <span class="trophy-val">${ds.activeDays}${ds.runsDone >= 1 ? " ★" : ""}</span>
      </div>
    </div>
    ${hasMultiPacks ? `
      <div class="campaign-mix-row">
        <button type="button" class="primary-btn" id="btn-campaign-mix">🌍 Микс 1–8 · 12 задач</button>
        <button type="button" class="secondary-btn" id="btn-campaign-exam">🎓 Экзамен B1 · 20 задач${state.prefs.examBestPct ? ` (${state.prefs.examBestPct}%)` : ""}</button>
      </div>
    ` : ""}
    <div class="campaign-list">${rows.join("")}</div>
    <p style="font-size:0.82rem;color:var(--wn-muted)">${footerNote} · Рекорд Блица: <strong>${state.prefs.globalBlitzBest || 0}</strong></p>
  `;

  body.querySelector("#btn-close-campaign").addEventListener("click", () => closeDialogSmooth(dialog));
  const mixBtn = body.querySelector("#btn-campaign-mix");
  if (mixBtn) {
    mixBtn.addEventListener("click", async () => {
      playClick();
      await closeDialogSmooth(dialog);
      await startCampaignMixSprint("mix");
    });
  }
  const examBtn = body.querySelector("#btn-campaign-exam");
  if (examBtn) {
    examBtn.addEventListener("click", async () => {
      playClick();
      await closeDialogSmooth(dialog);
      await startCampaignMixSprint("exam");
    });
  }
  body.querySelectorAll("[data-open-chapter]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetId = btn.dataset.openChapter;
      playClick();
      await closeDialogSmooth(dialog);
      await activateChapter(targetId, { persistPref: true, resetView: true });
      announce(`Открыта глава ${state.pack.number}: ${state.pack.titleRu}.`);
    });
  });

  if (!dialog.open) dialog.showModal();
}

/* ====== Sprint Engine ====== */
function getSprintItemContext(ch) {
  const sp = state.sprint;
  if (sp?.crossChapter && ch?._chapterId && state.packs[ch._chapterId]) {
    const chId = ch._chapterId;
    const itemPack = state.packs[chId];
    const chState = sp.chapterStates?.[chId];
    const itemProgress = chId === state.activeChapterId
      ? state.progress
      : (chState?.progress || createInitialProgress(itemPack));
    const itemNodeMap = new Map(itemPack.nodes.map((n) => [n.id, n]));
    return { pack: itemPack, progress: itemProgress, nodeMap: itemNodeMap, chapterId: chId };
  }
  return { pack: state.pack, progress: state.progress, nodeMap: state.nodeMap, chapterId: state.activeChapterId };
}

function getSprintFullSpeechTextFor(ch, nodeMap) {
  if (!ch) return "";
  if (ch.mode === "bug_hunter") {
    return ch.tokens.map((t, i) => (i === ch.bugTokenIndex ? ch.correction : t)).join(" ");
  }
  if (ch.mode === "builder") {
    const assembled = `${ch.before}${ch.options[ch.answerIndex]}${ch.after}`;
    const primaryNode = nodeMap?.get(ch.nodeIds?.[0]);
    if (primaryNode?.article && ["der", "die", "das"].includes(primaryNode.article)) {
      return `${primaryNode.article} ${assembled}`;
    }
    return assembled;
  }
  return ch.prompt.replace(/_{2,}/, ch.options[ch.answerIndex]);
}

function startSprint({ sectionFilter = null, focusNodeId = null, targetNodeIds = null, customLabel = "", mistakesOnly = false, count = 10 }) {
  clearSprintTimers();
  const rawList = buildSprint(state.pack, state.progress, {
    sectionFilter,
    focusNodeId,
    targetNodeIds,
    mistakesOnly,
    count
  });

  const items = rawList.map((ch) => {
    if (ch.mode === "builder" || ch.mode === "sniper") {
      const sh = shuffleWithAnswer(ch.options, ch.answerIndex);
      return { ...ch, options: sh.options, answerIndex: sh.answerIndex };
    }
    return { ...ch };
  });

  const label = customLabel
    ? customLabel
    : focusNodeId
      ? `Фокус: ${state.nodeMap.get(focusNodeId)?.lemma || ""}`
      : sectionFilter
        ? state.pack.sections.find((s) => s.id === sectionFilter)?.titleRu || ""
        : mistakesOnly
          ? "Работа над ошибками"
          : `5-минутный забег · Глава ${state.pack.number}`;

  state.sprint = {
    label,
    modeKind: "sprint",
    crossChapter: false,
    chapterStates: null,
    items,
    index: 0,
    combo: 0,
    maxCombo: 0,
    correctCount: 0,
    results: [],
    unlockedIds: [],
    masteredIds: [],
    missedNodeIds: [],
    answered: false,
    lastFeedback: null,
    questionStartedAt: performance.now(),
    spokenIndex: -1,
    revealedPrompt: false,
    hintChars: 0,
    forceOptions: false,
    shadowBonusGiven: false,
    done: false
  };

  if (state.activeView === "sprint") renderSprint();
}

function startSpeedMeter() {
  if (state.speedRaf) cancelAnimationFrame(state.speedRaf);
  const fill = document.getElementById("speed-fill");
  if (!fill || !state.sprint || state.sprint.answered || state.sprint.done) return;
  const start = state.sprint.questionStartedAt;
  const tick = (now) => {
    if (!state.sprint || state.sprint.answered || state.sprint.done) return;
    const elapsed = now - start;
    const ratio = Math.max(0, 1 - elapsed / 6000);
    fill.style.transform = `scaleX(${ratio})`;
    if (elapsed < 6000) state.speedRaf = requestAnimationFrame(tick);
  };
  state.speedRaf = requestAnimationFrame(tick);
}

function drawSprintMiniRadar(ch, fb = null) {
  const canvas = document.getElementById("sprint-mini-canvas");
  if (!canvas || !ch) return;
  const { pack: itemPack, progress: itemProgress } = getSprintItemContext(ch);
  if (!fb || !fb.correct || prefersReducedMotion()) {
    renderMiniConstellation(canvas, itemPack, itemProgress, ch.nodeIds, fb ? {
      progress01: 1,
      beforeCharges: fb.beforeCharges,
      afterCharges: fb.afterCharges,
      newlyUnlockedSet: new Set(fb.newlyUnlockedIds || []),
      newlyMasteredSet: new Set(fb.newlyMasteredIds || []),
      litEdgeKeys: new Set((fb.litEdges || []).map((e) => `${e.source}->${e.target}`))
    } : null);
    return;
  }

  const start = performance.now();
  const duration = 640;
  const newlyUnlockedSet = new Set(fb.newlyUnlockedIds || []);
  const newlyMasteredSet = new Set(fb.newlyMasteredIds || []);
  const litEdgeKeys = new Set((fb.litEdges || []).map((e) => `${e.source}->${e.target}`));

  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const liveCanvas = document.getElementById("sprint-mini-canvas");
    if (!liveCanvas) return;
    renderMiniConstellation(liveCanvas, itemPack, itemProgress, ch.nodeIds, {
      progress01: t,
      beforeCharges: fb.beforeCharges,
      afterCharges: fb.afterCharges,
      newlyUnlockedSet,
      newlyMasteredSet,
      litEdgeKeys
    });
    if (t < 1) state.miniRadarRaf = requestAnimationFrame(step);
  };
  state.miniRadarRaf = requestAnimationFrame(step);
}

function renderSprint() {
  const root = document.getElementById("sprint-root");
  const sp = state.sprint;
  if (!sp) return;

  if (sp.done) {
    const accuracy = Math.round((sp.correctCount / Math.max(1, sp.items.length)) * 100);
    if (sp.modeKind === "exam") {
      const rank = accuracy >= 90 ? "S" : accuracy >= 70 ? "A" : "B";
      if (accuracy > (state.prefs.examBestPct || 0)) {
        state.prefs.examBestPct = accuracy;
        saveState(state.prefs, "app_prefs");
      }
      root.innerHTML = `
        <div class="challenge-card" style="align-items:center;text-align:center">
          <span class="mode-tag">🎓 Пробный экзамен B1 · Главы 1–8</span>
          <div class="rank-stamp rank-label slam ${rank === "S" ? "rank-s" : ""}" lang="de">${bossRankLabel(rank)}</div>
          <h2 style="font-size:1.5rem;font-weight:800">Результат: ${sp.correctCount} / ${sp.items.length} (${accuracy}%)</h2>
          <p style="color:var(--wn-muted)">Лучший результат экзамена: <strong>${state.prefs.examBestPct || accuracy}%</strong>. Прогресс всех затронутых глав обновлён.</p>
          <div style="display:flex;flex-wrap:wrap;justify-content:center;gap:8px;padding-block-start:6px">
            <button type="button" class="primary-btn" id="btn-sprint-again">Пройти экзамен снова</button>
            <button type="button" class="secondary-btn" id="btn-sprint-map">На карту</button>
          </div>
        </div>
      `;
      root.querySelector("#btn-sprint-map").addEventListener("click", () => {
        playClick();
        switchView("map");
      });
      root.querySelector("#btn-sprint-again").addEventListener("click", () => {
        playClick();
        startCampaignMixSprint("exam");
      });
      if (accuracy >= 70) spawnConfettiBurst(root.querySelector(".rank-stamp"), rank === "S" ? 28 : 18);
      return;
    }

    const stats = computeChapterStats(state.pack, state.progress);
    const uniqueUnlocked = [...new Set(sp.unlockedIds)].filter((id) => state.nodeMap.has(id));
    const uniqueMastered = [...new Set(sp.masteredIds)];
    const unlockedChips = uniqueUnlocked
      .map((id) => {
        const n = state.nodeMap.get(id);
        return `<span class="word-chip">${articleBadge(n.article)} <span lang="de">${esc(n.lemma)}</span> — ${esc(n.ru)}</span>`;
      })
      .join("");

    root.innerHTML = `
      <div class="challenge-card">
        <div class="mode-row">
          <span class="mode-tag">Забег завершён</span>
          <span class="context-tag">${esc(sp.label)}</span>
        </div>
        <h2 style="font-size:1.55rem;font-weight:800;letter-spacing:-0.02em">
          ${accuracy >= 80 ? "Отличный темп! Кластер засветился" : "Хороший разгон — связи закреплены"}
        </h2>
        <div class="summary-grid">
          <div class="summary-tile">
            <span class="stat-label">Точность</span>
            <span class="stat-value accent">${sp.correctCount} / ${sp.items.length} (${accuracy}%)</span>
          </div>
          <div class="summary-tile">
            <span class="stat-label">Макс. комбо</span>
            <span class="stat-value">x${Math.max(1, sp.maxCombo)}${sp.maxCombo >= 5 ? " ⚡" : ""}</span>
          </div>
          <div class="summary-tile">
            <span class="stat-label">Новых закреплено</span>
            <span class="stat-value">+${uniqueMastered.length}</span>
            ${sp.crossChapter ? "" : `<span style="font-size:0.74rem;color:var(--wn-muted)">всего ${stats.mastered} / ${stats.total}</span>`}
          </div>
          <div class="summary-tile">
            <span class="stat-label">${sp.crossChapter ? "Охват" : "Узнавание главы"}</span>
            <span class="stat-value">${sp.crossChapter ? "Главы 1–8" : `${stats.recognitionPct}%`}</span>
          </div>
        </div>

        ${uniqueUnlocked.length > 0
          ? `<div>
              <p style="font-size:0.84rem;font-weight:700;color:var(--wn-success);margin-block-end:8px">Открыты новые узлы из тумана войны (${uniqueUnlocked.length}):</p>
              <div class="chip-list">${unlockedChips}</div>
            </div>`
          : `<p style="font-size:0.9rem;color:var(--wn-muted)">Заряд изученных слов вырос — ещё пара быстрых ответов откроет соседние узлы на карте.</p>`
        }

        <div style="display:flex;flex-wrap:wrap;gap:8px;padding-block-start:6px">
          <button type="button" class="primary-btn" id="btn-sprint-map">Смотреть на карте</button>
          <button type="button" class="secondary-btn" id="btn-sprint-again">${sp.crossChapter ? "Ещё Микс 1–8" : "Ещё забег"}</button>
          ${!sp.crossChapter && sp.missedNodeIds.length > 0 ? `<button type="button" class="secondary-btn" id="btn-sprint-retry">Разобрать ошибки</button>` : ""}
        </div>
      </div>
    `;

    root.querySelector("#btn-sprint-map").addEventListener("click", () => {
      playClick();
      switchView("map");
    });
    root.querySelector("#btn-sprint-again").addEventListener("click", () => {
      playClick();
      if (sp.crossChapter) startCampaignMixSprint(sp.modeKind || "mix");
      else startSprint({});
    });
    const retryBtn = root.querySelector("#btn-sprint-retry");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        playClick();
        startSprint({ mistakesOnly: true, count: 6 });
      });
    }
    if (accuracy >= 70) {
      spawnConfettiBurst(root.querySelector(".challenge-card"), 22);
    }
    return;
  }

  const ch = sp.items[sp.index];
  const { pack: itemPack, progress: itemProgress, nodeMap: itemNodeMap, chapterId: itemChapterId } = getSprintItemContext(ch);
  const pips = sp.items
    .map((_, i) => {
      if (i < sp.results.length) return `<span class="pip ${sp.results[i] ? "ok" : "miss"}"></span>`;
      if (i === sp.index) return `<span class="pip current"></span>`;
      return `<span class="pip"></span>`;
    })
    .join("");

  const mult = Math.max(1, sp.combo);
  const tierClass = sp.combo >= 5 ? "overdrive" : sp.combo >= 3 ? "warm" : "";
  const comboText = sp.combo >= 5 ? `⚡ ОВЕРДРАЙВ x${mult}` : sp.combo >= 3 ? `🔥 Комбо x${mult}` : `Комбо x${mult}`;
  const cardTierClass = sp.combo >= 5 ? "combo-overdrive" : sp.combo >= 3 ? "combo-warm" : "";
  const shakeClass = sp.answered && sp.lastFeedback && !sp.lastFeedback.correct ? "shake-err" : "";

  const isTypingActive = Boolean(state.prefs.typingMode && !sp.forceOptions && (ch.mode === "sniper" || ch.mode === "builder"));
  const expectedWord = ch.mode === "bug_hunter" ? ch.correction : ch.options[ch.answerIndex];
  const isBlindMasked = Boolean(state.prefs.blindHoren && canSpeakGerman() && ch.mode === "sniper" && !sp.answered && !sp.revealedPrompt);

  let bodyHtml = "";
  if (isTypingActive && !sp.answered) {
    const hintPrefix = sp.hintChars > 0 ? expectedWord.slice(0, sp.hintChars) : "";
    const builderHeader = ch.mode === "builder"
      ? `<div class="builder-word" lang="de">
           <span>${esc(ch.before)}</span>
           <span class="builder-slot">${esc(hintPrefix ? `${hintPrefix}…` : "____")}</span>
           <span>${esc(ch.after)}</span>
         </div>`
      : "";
    bodyHtml = `
      ${builderHeader}
      <form class="typing-box" id="sprint-type-form" autocomplete="off">
        <div class="typing-input-row">
          <input id="sprint-type-input" type="text" class="text-input" lang="de" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" value="${esc(hintPrefix)}" placeholder="${ch.mode === "builder" ? "Допишите часть слова..." : "Введите пропущенное слово..."}" />
          <button type="submit" class="primary-btn" id="btn-type-submit">Проверить</button>
        </div>
        <div class="typing-aux-row">
          <div class="umlaut-bar" aria-label="Немецкие буквы">
            ${["ä", "ö", "ü", "ß"].map((sym) => `<button type="button" class="umlaut-btn" data-umlaut="${sym}" lang="de">${sym}</button>`).join("")}
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="secondary-btn" id="btn-type-hint" style="min-block-size:34px;padding:4px 10px;font-size:0.8rem">💡 Буква</button>
            <button type="button" class="secondary-btn" id="btn-type-fallback" style="min-block-size:34px;padding:4px 10px;font-size:0.8rem">Варианты</button>
          </div>
        </div>
      </form>
    `;
  } else if (ch.mode === "builder") {
    const slotText = sp.answered ? ch.options[ch.answerIndex] : "____";
    const slotClass = sp.answered ? "filled-ok" : "";
    bodyHtml = `
      <div class="builder-word" lang="de">
        <span>${esc(ch.before)}</span>
        <span class="builder-slot ${slotClass}">${esc(slotText)}</span>
        <span>${esc(ch.after)}</span>
      </div>
      <div class="options-grid">
        ${ch.options
          .map((opt, idx) => {
            let cls = "";
            if (sp.answered) {
              if (idx === ch.answerIndex) cls = "correct";
              else if (idx === sp.lastFeedback?.pickedIndex) cls = "wrong";
            }
            return `<button type="button" class="option-btn ${cls}" data-opt-idx="${idx}" ${sp.answered ? "disabled" : ""}>
              <span class="key-cap">${idx + 1}</span>
              <span lang="de">${esc(opt)}</span>
            </button>`;
          })
          .join("")}
      </div>
    `;
  } else if (ch.mode === "sniper") {
    bodyHtml = `
      <div class="options-grid">
        ${ch.options
          .map((opt, idx) => {
            let cls = "";
            if (sp.answered) {
              if (idx === ch.answerIndex) cls = "correct";
              else if (idx === sp.lastFeedback?.pickedIndex) cls = "wrong";
            }
            return `<button type="button" class="option-btn ${cls}" data-opt-idx="${idx}" ${sp.answered ? "disabled" : ""}>
              <span class="key-cap">${idx + 1}</span>
              <span lang="de">${esc(opt)}</span>
            </button>`;
          })
          .join("")}
      </div>
    `;
  } else {
    bodyHtml = `
      <p style="font-size:0.88rem;color:var(--wn-muted)">Нажмите на слово с ошибкой (артикль, падеж или глагол):</p>
      <div class="tokens-row" lang="de">
        ${ch.tokens
          .map((tok, idx) => {
            let cls = "";
            let text = tok;
            if (sp.answered) {
              if (idx === ch.bugTokenIndex) {
                cls = "bug-fixed";
                text = ch.correction;
              } else if (idx === sp.lastFeedback?.pickedIndex && idx !== ch.bugTokenIndex) {
                cls = "bug-wrong";
              }
            }
            return `<button type="button" class="token-btn ${cls}" data-tok-idx="${idx}" ${sp.answered ? "disabled" : ""}>${esc(text)}</button>`;
          })
          .join("")}
      </div>
    `;
  }

  let feedbackHtml = "";
  const speakTarget = getSprintFullSpeechTextFor(ch, itemNodeMap);
  if (sp.answered && sp.lastFeedback) {
    const fb = sp.lastFeedback;
    const unlockCount = fb.newlyUnlockedIds.length;
    const chainName = fb.chainLightningId ? itemNodeMap.get(fb.chainLightningId)?.lemma : null;
    const bonusNote = fb.bonusLabel ? ` (${fb.bonusLabel})` : "";
    const gainTitle = fb.correct
      ? fb.nearMiss
        ? `Зачтено с мелкой опечаткой! Верно: ${expectedWord} · +${fb.chargeDelta}%`
        : fb.isOverdrive
          ? `⚡ ОВЕРДРАЙВ! +${fb.chargeDelta}%${bonusNote}`
          : fb.comboTier === "warm"
            ? `🔥 Серия! +${fb.chargeDelta}%${bonusNote}`
            : fb.isFast
              ? `Точно и быстро! +${fb.chargeDelta}%${bonusNote}`
              : `Верно! +${fb.chargeDelta}%${bonusNote}`
      : fb.typedInput
        ? `Не совпало («${esc(fb.typedInput)}») — верно: ${esc(expectedWord)}`
        : "Не страшно — вот правило";
    const willAuto = Boolean(state.prefs.autoAdvance && fb.correct && sp.modeKind !== "exam");
    const barClass = fb.waitingForSpeech ? "speaking" : "running";

    feedbackHtml = `
      <div class="feedback-bar ${fb.correct ? "ok" : "err"}">
        <div class="feedback-head">
          <span class="feedback-title">${gainTitle}</span>
          <span style="font-size:0.82rem;color:var(--wn-muted)">${fb.correct ? comboText : "Комбо сброшено"}</span>
        </div>
        ${willAuto ? `<div class="auto-bar-track" aria-hidden="true"><div class="auto-bar-fill ${barClass}"></div></div>` : ""}
        <p class="feedback-hint">${esc(ch.hint)}</p>
        ${unlockCount > 0 ? `<p class="unlock-note">✦ Открыт${unlockCount > 1 ? "ы" : ""} нов${unlockCount > 1 ? "ые узлы" : "ый узел"}: ${fb.newlyUnlockedIds.map((id) => itemNodeMap.get(id)?.lemma).filter(Boolean).join(", ")}${chainName ? ` (⚡ цепная молния → ${esc(chainName)})` : ""}</p>` : ""}
        <div id="sprint-shadow-out" class="shadow-result" hidden></div>
        <div class="feedback-actions">
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            ${canSpeakGerman() ? `<button type="button" class="secondary-btn" id="btn-speak-fb">${ICON_SOUND_ON} Послушать</button>` : ""}
            ${canRecognizeGerman() ? `<button type="button" class="secondary-btn shadow-btn" id="btn-shadow-fb">🎤 Повторить</button>` : ""}
          </div>
          <button type="button" class="primary-btn" id="btn-next-q">${sp.index + 1 >= sp.items.length ? (sp.modeKind === "exam" ? "Результаты экзамена →" : "Итоги забега →") : "Дальше (Enter) →"}</button>
        </div>
      </div>
    `;
    setTimeout(() => {
      const spk = document.getElementById("btn-speak-fb");
      if (spk) {
        spk.addEventListener("click", () => {
          if (state.autoAdvanceTimer) {
            clearTimeout(state.autoAdvanceTimer);
            state.autoAdvanceTimer = null;
          }
          if (state.speechDelayTimer) {
            clearTimeout(state.speechDelayTimer);
            state.speechDelayTimer = null;
          }
          if (sp.lastFeedback) sp.lastFeedback.waitingForSpeech = false;
          const bar = root.querySelector(".auto-bar-fill");
          if (bar) bar.classList.remove("running", "speaking");
          triggerSpeak(speakTarget);
        });
      }
      const shBtn = document.getElementById("btn-shadow-fb");
      const shOut = document.getElementById("sprint-shadow-out");
      if (shBtn && shOut) {
        shBtn.addEventListener("click", () => {
          runShadowingCheck(speakTarget, shOut, shBtn, () => {
            if (sp.shadowBonusGiven) return false;
            sp.shadowBonusGiven = true;
            const nid = ch.nodeIds?.[0];
            if (nid && itemProgress[nid]) {
              const e = itemProgress[nid];
              e.unlocked = true;
              e.strength = Math.min(100, Math.max(getEffectiveCharge(e), e.strength || 0) + 8);
              e.lastSeenAt = Date.now();
              if (itemChapterId === state.activeChapterId) persist();
              else saveState({ progress: itemProgress, meta: sp.chapterStates?.[itemChapterId]?.meta || defaultMeta() }, chapterStateKey(itemChapterId));
            }
            return true;
          });
        });
      }
      const nxt = document.getElementById("btn-next-q");
      if (nxt) {
        nxt.addEventListener("click", advanceSprint);
        nxt.focus();
      }
    }, 0);
  }

  const promptText =
    ch.mode === "bug_hunter"
      ? "Найдите и исправьте «баг» в предложении:"
      : ch.prompt;
  const showPromptSpeak = canSpeakGerman() && (ch.mode === "sniper" || ch.mode === "bug_hunter");
  const promptSpeakLabel = ch.mode === "bug_hunter" && !sp.answered ? "Проверить на слух" : "Послушать задание";
  const chapterTag = sp.crossChapter && ch._chapterNumber ? `Глава ${ch._chapterNumber} · ` : "";

  root.innerHTML = `
    <div class="arena-top">
      <button type="button" class="secondary-btn" id="btn-quit-sprint">← Карта</button>
      <div class="pip-bar" aria-label="Задача ${sp.index + 1} из ${sp.items.length}">${pips}</div>
      ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-auto-speak" data-auto-speak-toggle aria-pressed="${Boolean(state.prefs.autoSpeak)}" title="Немецкий диктор: озвучка заданий и верных ответов">🎧 Диктор</button>` : ""}
      ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-blind-horen" data-blind-horen-toggle aria-pressed="${Boolean(state.prefs.blindHoren)}" title="Скрывать текст до ответа (+15% к заряду за ответ на слух)">🙈 На слух</button>` : ""}
      <button type="button" class="flow-toggle" id="btn-typing-mode" data-typing-mode-toggle aria-pressed="${Boolean(state.prefs.typingMode)}" title="Ввод ответа с клавиатуры (+15% к заряду за точное написание)">✍️ Ввод</button>
      <button type="button" class="flow-toggle" id="btn-auto-flow" aria-pressed="${Boolean(state.prefs.autoAdvance)}" title="Автоматический переход после верного ответа">⚡ Авто-ритм</button>
      <span class="combo-badge ${tierClass}">${comboText}</span>
    </div>

    <div class="speed-track" aria-hidden="true">
      <div class="speed-fill" id="speed-fill" style="transform:scaleX(${sp.answered ? 0 : 1})"></div>
    </div>

    <article class="challenge-card ${cardTierClass} ${shakeClass}">
      <div class="mode-row">
        <span class="mode-tag">${chapterTag}${modeLabelRu(ch.mode)} · ${sp.index + 1}/${sp.items.length}</span>
        <span class="context-tag">${esc(ch.contextTag || sp.label)}</span>
      </div>
      <div class="sprint-radar-wrap" aria-hidden="true">
        <canvas id="sprint-mini-canvas" class="sprint-radar-canvas"></canvas>
      </div>
      <div class="prompt-row">
        <div class="blind-wrap">
          <h2 class="challenge-prompt ${isBlindMasked ? "blind-masked" : ""}">${esc(promptText)}</h2>
          ${isBlindMasked ? `<button type="button" class="secondary-btn blind-reveal-btn" id="btn-reveal-prompt">👁 Показать текст</button>` : ""}
        </div>
        ${showPromptSpeak ? `<button type="button" class="icon-btn prompt-speak-btn" id="btn-speak-prompt" aria-label="${promptSpeakLabel}" title="${promptSpeakLabel}">${ICON_SOUND_ON}</button>` : ""}
      </div>
      ${bodyHtml}
      ${feedbackHtml}
    </article>
  `;

  root.querySelector("#btn-quit-sprint").addEventListener("click", () => {
    playClick();
    switchView("map");
  });

  const autoSpeakBtn = root.querySelector("#btn-auto-speak");
  if (autoSpeakBtn) {
    autoSpeakBtn.addEventListener("click", () => {
      toggleAutoSpeak();
      if (state.prefs.autoSpeak && !isMuted() && !sp.answered && ch.mode === "sniper") {
        sp.spokenIndex = sp.index;
        triggerSpeakGap(ch.prompt);
      }
    });
  }

  const blindBtn = root.querySelector("#btn-blind-horen");
  if (blindBtn) {
    blindBtn.addEventListener("click", () => {
      toggleBlindHoren();
      if (state.prefs.blindHoren && !sp.answered && ch.mode === "sniper") {
        sp.revealedPrompt = false;
        sp.spokenIndex = sp.index;
        triggerSpeakGap(ch.prompt);
      }
      renderSprint();
    });
  }

  const typingBtn = root.querySelector("#btn-typing-mode");
  if (typingBtn) {
    typingBtn.addEventListener("click", () => {
      toggleTypingMode();
      sp.forceOptions = false;
      renderSprint();
    });
  }

  const revealBtn = root.querySelector("#btn-reveal-prompt");
  if (revealBtn) {
    revealBtn.addEventListener("click", () => {
      playClick();
      sp.revealedPrompt = true;
      renderSprint();
    });
  }

  root.querySelector("#btn-auto-flow").addEventListener("click", () => {
    state.prefs.autoAdvance = !state.prefs.autoAdvance;
    playClick();
    if (!state.prefs.autoAdvance && state.autoAdvanceTimer) {
      clearTimeout(state.autoAdvanceTimer);
      state.autoAdvanceTimer = null;
      const bar = root.querySelector(".auto-bar-fill");
      if (bar) bar.classList.remove("running", "speaking");
    }
    const flowBtn = document.getElementById("btn-auto-flow");
    if (flowBtn) flowBtn.setAttribute("aria-pressed", String(state.prefs.autoAdvance));
    saveState(state.prefs, "app_prefs");
  });

  const speakPromptBtn = root.querySelector("#btn-speak-prompt");
  if (speakPromptBtn) {
    speakPromptBtn.addEventListener("click", () => {
      if (sp.answered) {
        triggerSpeak(speakTarget);
      } else if (ch.mode === "sniper") {
        triggerSpeakGap(ch.prompt);
      } else if (ch.mode === "bug_hunter") {
        triggerSpeak(ch.tokens.join(" "));
      }
    });
  }

  const typeForm = root.querySelector("#sprint-type-form");
  const typeInput = root.querySelector("#sprint-type-input");
  if (typeForm && typeInput) {
    typeForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const val = typeInput.value.trim();
      if (!val) return;
      const ev = evaluateTypedAnswer(val, expectedWord);
      submitSprintAnswer(ev.correct ? ch.answerIndex : -1, { typedEval: { ...ev, input: val } });
    });
    root.querySelectorAll("[data-umlaut]").forEach((ub) => {
      ub.addEventListener("click", () => {
        const chSym = ub.dataset.umlaut;
        const start = typeInput.selectionStart ?? typeInput.value.length;
        const end = typeInput.selectionEnd ?? typeInput.value.length;
        typeInput.value = typeInput.value.slice(0, start) + chSym + typeInput.value.slice(end);
        typeInput.focus();
        typeInput.setSelectionRange(start + chSym.length, start + chSym.length);
      });
    });
    const hintBtn = root.querySelector("#btn-type-hint");
    if (hintBtn) {
      hintBtn.addEventListener("click", () => {
        playClick();
        sp.hintChars = Math.min(expectedWord.length - 1, Math.max(1, sp.hintChars + 1));
        typeInput.value = expectedWord.slice(0, sp.hintChars);
        typeInput.focus();
      });
    }
    const fallbackBtn = root.querySelector("#btn-type-fallback");
    if (fallbackBtn) {
      fallbackBtn.addEventListener("click", () => {
        playClick();
        sp.forceOptions = true;
        renderSprint();
      });
    }
    setTimeout(() => typeInput.focus(), 0);
  }

  root.querySelectorAll("[data-opt-idx]").forEach((btn) => {
    btn.addEventListener("click", () => submitSprintAnswer(Number(btn.dataset.optIdx)));
  });

  root.querySelectorAll("[data-tok-idx]").forEach((btn) => {
    btn.addEventListener("click", () => submitSprintAnswer(Number(btn.dataset.tokIdx)));
  });

  drawSprintMiniRadar(ch, sp.answered ? sp.lastFeedback : null);
  if (!sp.answered) {
    startSpeedMeter();
    if (sp.spokenIndex !== sp.index && ch.mode === "sniper" && (canAutoNarrate() || isBlindMasked)) {
      sp.spokenIndex = sp.index;
      triggerSpeakGap(ch.prompt, { silentAuto: true });
    }
  }
}

function submitSprintAnswer(pickedIndex, { typedEval = null } = {}) {
  const sp = state.sprint;
  if (!sp || sp.answered || sp.done) return;
  clearSprintTimers();

  const ch = sp.items[sp.index];
  const { pack: itemPack, progress: itemProgress, nodeMap: itemNodeMap, chapterId: itemChapterId } = getSprintItemContext(ch);
  const responseMs = performance.now() - sp.questionStartedAt;
  const correct = typedEval
    ? Boolean(typedEval.correct)
    : ch.mode === "bug_hunter"
      ? pickedIndex === ch.bugTokenIndex
      : pickedIndex === ch.answerIndex;
  const nextCombo = correct ? sp.combo + 1 : 1;

  const blindWin = Boolean(correct && state.prefs.blindHoren && ch.mode === "sniper" && !sp.revealedPrompt);
  const typingWin = Boolean(correct && typedEval?.exact);
  let bonusGain = 0;
  const bonusParts = [];
  if (blindWin) {
    bonusGain += 15;
    bonusParts.push("🎧 +15% на слух");
  }
  if (typingWin) {
    bonusGain += 15;
    bonusParts.push("✍️ +15% ввод");
  }
  const bonusLabel = bonusParts.join(" · ");

  const outcome = recordAnswer(itemProgress, ch, itemPack, {
    correct,
    responseMs,
    nowMs: Date.now(),
    combo: nextCombo,
    bonusGain
  });

  const anchorEl = document.querySelector(`[data-opt-idx="${pickedIndex}"], [data-tok-idx="${pickedIndex}"], #sprint-type-input`) ||
    document.querySelector("#view-sprint .challenge-card");

  sp.answered = true;
  sp.results.push(correct);
  if (correct) {
    sp.correctCount += 1;
    sp.combo = nextCombo;
    sp.maxCombo = Math.max(sp.maxCombo, sp.combo);
    state.meta.bestCombo = Math.max(state.meta.bestCombo || 1, sp.combo);
    recordDailySpark({ wordsDelta: 1 });

    if (sp.combo === 5) {
      playOverdrive();
      triggerHaptic([18, 30, 26]);
    } else if (outcome.newlyMasteredIds.length > 0) {
      playMastered();
      triggerHaptic([20, 28, 16]);
    } else {
      playCorrect(sp.combo);
      triggerHaptic(12);
    }
    if (outcome.newlyUnlockedIds.length > 0 && sp.combo !== 5) playUnlock();

    if (outcome.newlyMasteredIds.length > 0) {
      spawnFloatingBadge(`★ ЗАКРЕПЛЕНО! +${outcome.chargeDelta}%`, "mastered", anchorEl);
      spawnConfettiBurst(anchorEl, 18);
    } else if (bonusGain > 0) {
      spawnFloatingBadge(`+${outcome.chargeDelta}% ${blindWin ? "🎧 НА СЛУХ!" : "✍️ ВВОД!"}`, "overdrive", anchorEl);
    } else if (outcome.isOverdrive) {
      spawnFloatingBadge(`+${outcome.chargeDelta}% ⚡ ОВЕРДРАЙВ!`, "overdrive", anchorEl);
    } else if (outcome.isFast) {
      spawnFloatingBadge(`+${outcome.chargeDelta}% ⚡ БЛИЦ!`, "ok", anchorEl);
    } else {
      spawnFloatingBadge(`+${outcome.chargeDelta}%`, "ok", anchorEl);
    }
    announce(`Верно. Комбо ${sp.combo}. ${ch.hint}`);
  } else {
    sp.combo = 0;
    sp.missedNodeIds.push(...ch.nodeIds);
    playWrong();
    triggerHaptic([32, 24, 32]);
    announce(`Неверно. ${ch.hint}`);
  }

  sp.unlockedIds.push(...outcome.newlyUnlockedIds);
  sp.masteredIds.push(...outcome.newlyMasteredIds);
  if (itemChapterId === state.activeChapterId) {
    queueReveal(outcome, ch.nodeIds);
  }
  const willNarratePost = canAutoNarrate();
  const autoAllowed = Boolean(correct && state.prefs.autoAdvance && sp.modeKind !== "exam");
  sp.lastFeedback = {
    correct,
    pickedIndex,
    nearMiss: Boolean(typedEval?.nearMiss),
    typedInput: typedEval?.input || "",
    bonusLabel,
    waitingForSpeech: Boolean(autoAllowed && willNarratePost),
    ...outcome
  };

  if (itemChapterId === state.activeChapterId) {
    persist();
  } else {
    saveState(
      { progress: itemProgress, meta: sp.chapterStates?.[itemChapterId]?.meta || defaultMeta() },
      chapterStateKey(itemChapterId)
    );
    saveState(state.prefs, "app_prefs");
  }
  renderSprint();

  const scheduleFastAdvance = (delayMs = 950) => {
    if (!autoAllowed) return;
    state.autoAdvanceTimer = setTimeout(() => {
      state.autoAdvanceTimer = null;
      if (state.activeView === "sprint" && state.sprint && state.sprint.answered && !state.sprint.done) {
        advanceSprint();
      }
    }, delayMs);
  };

  if (willNarratePost) {
    const targetPhrase = getSprintFullSpeechTextFor(ch, itemNodeMap);
    state.speechDelayTimer = setTimeout(() => {
      state.speechDelayTimer = null;
      if (state.activeView !== "sprint" || !state.sprint || !state.sprint.answered || state.sprint.done) return;
      const started = triggerSpeak(targetPhrase, {
        silentAuto: true,
        onEnd: () => {
          if (autoAllowed && state.sprint?.lastFeedback?.waitingForSpeech) {
            scheduleFastAdvance(360);
          }
        }
      });
      if (!started) {
        if (sp.lastFeedback) sp.lastFeedback.waitingForSpeech = false;
        scheduleFastAdvance(750);
      }
    }, 220);
  } else {
    scheduleFastAdvance(950);
  }
}

function advanceSprint() {
  const sp = state.sprint;
  if (!sp || sp.done) return;
  clearSprintTimers();
  playClick();
  if (sp.index + 1 >= sp.items.length) {
    sp.done = true;
    state.meta.sprintsDone = (state.meta.sprintsDone || 0) + 1;
    recordDailySpark({ runCompleted: true });
    persist();
    if (sp.modeKind === "exam") {
      const accuracy = Math.round((sp.correctCount / Math.max(1, sp.items.length)) * 100);
      playBossStamp(accuracy >= 90 ? "S" : accuracy >= 70 ? "A" : "B");
    } else {
      playVictory();
    }
    announce(`Забег завершён. Верно ${sp.correctCount} из ${sp.items.length}.`);
  } else {
    sp.index += 1;
    sp.answered = false;
    sp.lastFeedback = null;
    sp.questionStartedAt = performance.now();
    sp.revealedPrompt = false;
    sp.hintChars = 0;
    sp.forceOptions = false;
    sp.shadowBonusGiven = false;
  }
  renderSprint();
}

/* ====== 30-Second Article Blitz Mode ====== */
function startBlitz(scope = state.blitz.scope) {
  stopBlitzTimers();
  const packsList = scope === "all" && Object.keys(state.packs).length > 1
    ? Object.values(state.packs)
    : [state.pack];
  const progressByCh = { [state.activeChapterId]: state.progress };
  const pool = buildArticleBlitzPool(packsList, progressByCh);

  state.blitz = {
    phase: "running",
    scope,
    pool,
    index: 0,
    score: 0,
    streak: 0,
    bestStreak: 0,
    remainingMs: 30000,
    lastTickAt: performance.now(),
    rafId: null,
    advanceTimer: null,
    missed: [],
    answered: false,
    lastPicked: "",
    lastCorrect: false,
    isNewRecord: false,
    spokenIndex: -1
  };
  renderBlitz();
  tickBlitzTimer();
}

function tickBlitzTimer() {
  const bl = state.blitz;
  if (bl.phase !== "running") return;
  const now = performance.now();
  const dt = Math.min(200, Math.max(0, now - bl.lastTickAt));
  bl.lastTickAt = now;
  bl.remainingMs = Math.max(0, bl.remainingMs - dt);

  const timerEl = document.getElementById("blitz-timer");
  const fillEl = document.getElementById("blitz-time-fill");
  if (timerEl) {
    timerEl.textContent = `${(bl.remainingMs / 1000).toFixed(1)}с`;
    timerEl.classList.toggle("urgent", bl.remainingMs <= 5500);
  }
  if (fillEl) {
    fillEl.style.transform = `scaleX(${Math.max(0, Math.min(1, bl.remainingMs / 30000))})`;
  }

  if (bl.remainingMs <= 0) {
    finishBlitz();
    return;
  }
  bl.rafId = requestAnimationFrame(tickBlitzTimer);
}

function finishBlitz() {
  stopBlitzTimers();
  const bl = state.blitz;
  bl.phase = "done";
  const prevBest = state.prefs.globalBlitzBest || 0;
  bl.isNewRecord = bl.score > 0 && bl.score > prevBest;
  if (bl.score > (state.meta.blitzBest || 0)) {
    state.meta.blitzBest = bl.score;
  }
  if (bl.score > prevBest) {
    state.prefs.globalBlitzBest = bl.score;
  }
  recordDailySpark({ runCompleted: bl.score > 0 });
  persist();
  playVictory();
  announce(`Блиц завершён. Счёт ${bl.score}.`);
  renderBlitz();
}

function submitBlitzAnswer(article) {
  const bl = state.blitz;
  if (bl.phase !== "running" || bl.answered || bl.pool.length === 0) return;
  const item = bl.pool[bl.index % bl.pool.length];
  const correct = article === item.article;
  bl.answered = true;
  bl.lastPicked = article;
  bl.lastCorrect = correct;

  const btnEl = document.querySelector(`[data-blitz-art="${article}"]`);

  if (correct) {
    bl.score += 1;
    bl.streak += 1;
    bl.bestStreak = Math.max(bl.bestStreak, bl.streak);
    if (bl.streak % 5 === 0) {
      bl.remainingMs = Math.min(35000, bl.remainingMs + 2000);
      playTimeBonus();
      spawnFloatingBadge("+2.0с ⚡ СЕРИЯ!", "overdrive", btnEl);
    } else {
      playCorrect(bl.streak);
    }
    triggerHaptic(10);
    recordDailySpark({ wordsDelta: 1 });

    // Mild real charge boost for nouns inside the active chapter
    if (item.chapterId === state.activeChapterId && state.progress[item.nodeId]) {
      const entry = state.progress[item.nodeId];
      const before = getEffectiveCharge(entry);
      const next = Math.min(100, Math.max(before, entry.strength || 0) + 12);
      entry.unlocked = true;
      entry.strength = next;
      entry.lastSeenAt = Date.now();
      entry.seenCount = (entry.seenCount || 0) + 1;
      queueReveal({
        newlyUnlockedIds: before === 0 ? [item.nodeId] : [],
        newlyMasteredIds: before < 70 && next >= 70 ? [item.nodeId] : [],
        litEdges: []
      }, [item.nodeId]);
    }
  } else {
    bl.streak = 0;
    bl.missed.push(item);
    playWrong();
    triggerHaptic([28, 22, 28]);
    if (canAutoNarrate()) {
      triggerSpeak(`${item.article} ${item.cleanLemma}`, { rate: 1.05, silentAuto: true });
    }
  }

  renderBlitz();
  const missDelay = canAutoNarrate() ? 680 : 440;
  bl.advanceTimer = setTimeout(() => {
    bl.advanceTimer = null;
    if (bl.phase !== "running") return;
    bl.index += 1;
    bl.answered = false;
    bl.lastPicked = "";
    renderBlitz();
  }, correct ? 130 : missDelay);
}

function renderBlitz() {
  const root = document.getElementById("blitz-root");
  if (!root) return;
  const bl = state.blitz;
  const hasMultiplePacks = Object.keys(state.packs).length > 1;

  if (bl.phase === "ready") {
    const chCount = buildArticleBlitzPool([state.pack]).length;
    const allCount = hasMultiplePacks ? buildArticleBlitzPool(Object.values(state.packs)).length : chCount;
    root.innerHTML = `
      <div class="challenge-card blitz-noun-card">
        <span class="mode-tag">Аркадный режим · 30 секунд</span>
        <h2 style="font-size:1.75rem;font-weight:900;letter-spacing:-0.025em">Der · Die · Das Блиц</h2>
        <p style="color:var(--wn-muted);max-inline-size:480px">
          Быстрый рефлекс на артикли: клавиши <strong>1 (der)</strong>, <strong>2 (die)</strong>, <strong>3 (das)</strong>.
          За каждые 5 подряд — <strong>+2.0с ⚡</strong>. Лучший результат: <strong>${state.prefs.globalBlitzBest || 0}</strong>.
        </p>
        ${hasMultiplePacks ? `
          <div class="blitz-scope-row" role="group" aria-label="Выбор слов для Блица">
            <button type="button" class="filter-pill" data-blitz-scope="chapter" aria-pressed="${bl.scope === "chapter"}">Глава ${state.pack.number} (${chCount} сл.)</button>
            <button type="button" class="filter-pill" data-blitz-scope="all" aria-pressed="${bl.scope === "all"}">Весь учебник 1–8 (${allCount} сл.)</button>
          </div>
        ` : ""}
        <div style="display:flex;flex-wrap:wrap;justify-content:center;gap:10px;align-items:center">
          <button type="button" class="primary-btn" id="btn-blitz-start" style="min-inline-size:210px">Поехали · 30.0с ⚡</button>
          ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-blitz-auto-speak" data-auto-speak-toggle aria-pressed="${Boolean(state.prefs.autoSpeak)}" title="Произносить существительное без артикля во время Блица">🎧 Диктор</button>` : ""}
        </div>
      </div>
    `;
    root.querySelectorAll("[data-blitz-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        bl.scope = btn.dataset.blitzScope;
        playClick();
        renderBlitz();
      });
    });
    const blitzSpeakBtn = root.querySelector("#btn-blitz-auto-speak");
    if (blitzSpeakBtn) blitzSpeakBtn.addEventListener("click", toggleAutoSpeak);
    root.querySelector("#btn-blitz-start").addEventListener("click", () => {
      playClick();
      startBlitz(bl.scope);
    });
    return;
  }

  if (bl.phase === "done") {
    const uniqueMissed = [...new Map(bl.missed.map((m) => [m.id, m])).values()];
    const missedHtml = uniqueMissed.slice(0, 12).map((m) => `
      <button type="button" class="word-chip" data-blitz-speak="${esc(m.article)} ${esc(m.cleanLemma)}">
        ${articleBadge(m.article)} <span lang="de">${esc(m.cleanLemma)}</span>
      </button>
    `).join("");

    root.innerHTML = `
      <div class="challenge-card" style="align-items:center;text-align:center">
        <span class="mode-tag">${bl.isNewRecord ? "🏆 НОВЫЙ РЕКОРД!" : "Блиц завершён"}</span>
        <div class="rank-stamp slam" style="border-color:var(--wn-primary);color:var(--wn-primary)">${bl.score}</div>
        <div class="summary-grid" style="inline-size:100%">
          <div class="summary-tile">
            <span class="stat-label">Верно</span>
            <span class="stat-value accent">${bl.score}</span>
          </div>
          <div class="summary-tile">
            <span class="stat-label">Макс. серия</span>
            <span class="stat-value">x${Math.max(1, bl.bestStreak)}</span>
          </div>
          <div class="summary-tile">
            <span class="stat-label">Рекорд</span>
            <span class="stat-value">${state.prefs.globalBlitzBest || 0}</span>
          </div>
        </div>
        ${uniqueMissed.length > 0 ? `
          <div style="inline-size:100%;text-align:start">
            <p style="font-size:0.84rem;font-weight:700;color:var(--wn-muted);margin-block-end:8px">Освежить артикли (нажмите, чтобы послушать):</p>
            <div class="chip-list">${missedHtml}</div>
          </div>
        ` : `<p style="color:var(--wn-success);font-weight:700">Ни одного промаха! Чистая серия!</p>`}
        <div style="display:flex;flex-wrap:wrap;justify-content:center;gap:8px">
          <button type="button" class="primary-btn" id="btn-blitz-again">Ещё 30 секунд ⚡</button>
          <button type="button" class="secondary-btn" id="btn-blitz-map">На карту</button>
        </div>
      </div>
    `;
    root.querySelector("#btn-blitz-again").addEventListener("click", () => {
      playClick();
      startBlitz(bl.scope);
    });
    root.querySelector("#btn-blitz-map").addEventListener("click", () => {
      playClick();
      switchView("map");
    });
    root.querySelectorAll("[data-blitz-speak]").forEach((btn) => {
      btn.addEventListener("click", () => triggerSpeak(btn.dataset.blitzSpeak));
    });
    if (bl.isNewRecord) {
      spawnConfettiBurst(root.querySelector(".rank-stamp"), 24);
    }
    return;
  }

  const item = bl.pool[bl.index % bl.pool.length];
  const shakeClass = bl.answered && !bl.lastCorrect ? "shake-err" : "";
  const tierClass = bl.streak >= 5 ? "overdrive" : bl.streak >= 3 ? "warm" : "";

  root.innerHTML = `
    <div class="blitz-top">
      <button type="button" class="secondary-btn" id="btn-blitz-stop">← Стоп</button>
      <span class="combo-badge ${tierClass}">Счёт ${bl.score} · x${Math.max(1, bl.streak)}</span>
      ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-blitz-auto-speak" data-auto-speak-toggle aria-pressed="${Boolean(state.prefs.autoSpeak)}" title="Произносить существительное без артикля">🎧 Диктор</button>` : ""}
      <span class="blitz-timer ${bl.remainingMs <= 5500 ? "urgent" : ""}" id="blitz-timer">${(bl.remainingMs / 1000).toFixed(1)}с</span>
    </div>
    <div class="speed-track" aria-hidden="true">
      <div class="speed-fill" id="blitz-time-fill" style="transform:scaleX(${Math.max(0, Math.min(1, bl.remainingMs / 30000))})"></div>
    </div>
    <article class="challenge-card blitz-noun-card ${shakeClass}">
      <span class="context-tag">Глава ${item.chapterNumber} · ${bl.answered && !bl.lastCorrect ? `Верно: ${item.article} ${item.cleanLemma}` : "Выберите артикль"}</span>
      <div class="blitz-lemma" lang="de">${esc(item.cleanLemma)}</div>
      <div class="blitz-ru">${esc(item.ru)}</div>
      <div class="blitz-keys">
        ${["der", "die", "das"].map((art, idx) => {
          let cls = "";
          if (bl.answered) {
            if (art === item.article) cls = "flash-ok";
            else if (art === bl.lastPicked) cls = "flash-err";
          }
          return `<button type="button" class="blitz-key-btn blitz-key-${art} ${cls}" data-blitz-art="${art}" ${bl.answered ? "disabled" : ""}>
            <span lang="de">${art}</span>
            <span class="blitz-key-sub">[${idx + 1}]</span>
          </button>`;
        }).join("")}
      </div>
    </article>
  `;

  root.querySelector("#btn-blitz-stop").addEventListener("click", () => {
    stopBlitzTimers();
    bl.phase = "ready";
    renderBlitz();
  });
  const blitzSpeakBtn = root.querySelector("#btn-blitz-auto-speak");
  if (blitzSpeakBtn) blitzSpeakBtn.addEventListener("click", toggleAutoSpeak);
  root.querySelectorAll("[data-blitz-art]").forEach((btn) => {
    btn.addEventListener("click", () => submitBlitzAnswer(btn.dataset.blitzArt));
  });

  if (!bl.answered && bl.spokenIndex !== bl.index && canAutoNarrate()) {
    bl.spokenIndex = bl.index;
    triggerSpeak(item.cleanLemma, { rate: 1.05, silentAuto: true });
  }
}

/* ====== Boss Raid Engine ====== */
function startBoss() {
  stopGermanSpeech();
  const flatSteps = [];
  state.pack.boss.scenes.forEach((sc, scIdx) => {
    sc.steps.forEach((st) => {
      const sh = shuffleWithAnswer(st.options, st.answerIndex);
      flatSteps.push({
        ...st,
        options: sh.options,
        answerIndex: sh.answerIndex,
        sceneIdx: scIdx,
        sceneTitle: sc.title,
        setting: sc.setting
      });
    });
  });
  state.boss = {
    steps: flatSteps,
    index: 0,
    correctCount: 0,
    answered: false,
    lastCorrect: false,
    lastPicked: -1,
    results: [],
    spokenIndex: -1,
    done: false
  };
  if (state.activeView === "boss") renderBoss();
}

function renderBoss() {
  const root = document.getElementById("boss-root");
  const bs = state.boss;
  if (!bs) return;

  if (bs.done) {
    const pct = Math.round((bs.correctCount / bs.steps.length) * 100);
    const rank = pct >= 90 ? "S" : pct >= 70 ? "A" : "B";
    const rankOrder = { B: 1, A: 2, S: 3 };
    state.meta.bossDone = true;
    if (!state.meta.bossBestRank || rankOrder[rank] > (rankOrder[state.meta.bossBestRank] || 0)) {
      state.meta.bossBestRank = rank;
    }
    recordDailySpark({ runCompleted: true });
    persist();

    const victoryTitle = state.pack.boss.victoryTitle || `Глава ${state.pack.number} пройдена!`;
    const victorySummary =
      state.pack.boss.victorySummary ||
      `Все ключевые диалоги и грамматические ловушки главы ${state.pack.number} пройдены.`;

    root.innerHTML = `
      <div class="challenge-card" style="align-items:center;text-align:center">
        <span class="mode-tag">Босс главы ${state.pack.number} пройден</span>
        <div class="rank-stamp rank-label slam ${rank === "S" ? "rank-s" : ""}" lang="de" aria-label="Результат ${bossRankLabel(rank)}">${bossRankLabel(rank)}</div>
        <h2 style="font-size:1.5rem;font-weight:800">${esc(victoryTitle)}</h2>
        <p style="color:var(--wn-muted)">Верных ответов: <strong>${bs.correctCount} / ${bs.steps.length}</strong> (${pct}%). ${esc(victorySummary)}</p>
        <div style="display:flex;flex-wrap:wrap;justify-content:center;gap:8px;padding-block-start:8px">
          <button type="button" class="primary-btn" id="btn-boss-map">На карту главы</button>
          <button type="button" class="secondary-btn" id="btn-boss-restart">Пройти снова</button>
          <button type="button" class="secondary-btn" id="btn-boss-campaign">Открыть план глав 1–8</button>
        </div>
      </div>
    `;
    root.querySelector("#btn-boss-map").addEventListener("click", () => switchView("map"));
    root.querySelector("#btn-boss-restart").addEventListener("click", () => {
      startBoss();
      renderBoss();
    });
    root.querySelector("#btn-boss-campaign").addEventListener("click", openCampaignDialog);
    if (rank === "S" || rank === "A") {
      spawnConfettiBurst(root.querySelector(".rank-stamp"), rank === "S" ? 28 : 16);
    }
    return;
  }

  const step = bs.steps[bs.index];
  const scenesHtml = state.pack.boss.scenes
    .map((sc, idx) => {
      const cls = idx < step.sceneIdx ? "done" : idx === step.sceneIdx ? "active" : "";
      return `<div class="scene-pill ${cls}">
        <span style="font-weight:800">Сцена ${idx + 1}</span>
        <span style="color:var(--wn-muted)">${esc(sc.title.split("·")[1]?.trim() || sc.title)}</span>
      </div>`;
    })
    .join("");

  const shakeClass = bs.answered && !bs.lastCorrect ? "shake-err" : "";
  const isBossBlind = Boolean(state.prefs.blindHoren && canSpeakGerman() && !bs.answered && !bs.revealedPrompt);

  root.innerHTML = `
    <div style="display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:10px">
      <div style="min-inline-size:0;flex:1">
        <h2 style="font-size:1.3rem;font-weight:800">Босс главы: ${esc(state.pack.boss.title)}</h2>
        <p style="font-size:0.88rem;color:var(--wn-muted)">${esc(state.pack.boss.subtitle)}</p>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px">
        ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-boss-auto-speak" data-auto-speak-toggle aria-pressed="${Boolean(state.prefs.autoSpeak)}" title="Немецкий диктор: озвучка реплик (с сигналом на месте пропуска) и верных ответов">🎧 Диктор</button>` : ""}
        ${canSpeakGerman() ? `<button type="button" class="flow-toggle" id="btn-boss-blind" data-blind-horen-toggle aria-pressed="${Boolean(state.prefs.blindHoren)}" title="Скрывать текст реплики до ответа">🙈 На слух</button>` : ""}
      </div>
    </div>

    <div class="boss-scenes-row">${scenesHtml}</div>

    <article class="challenge-card ${shakeClass}">
      <div class="mode-row">
        <span class="mode-tag">${esc(step.sceneTitle)} · Шаг ${bs.index + 1}/${bs.steps.length}</span>
        <span class="context-tag">${esc(step.speaker)}</span>
      </div>
      <p style="font-size:0.84rem;color:var(--wn-muted)">📍 ${esc(step.setting)}</p>
      <div class="prompt-row">
        <div class="blind-wrap">
          <h3 class="challenge-prompt ${isBossBlind ? "blind-masked" : ""}" lang="de">${esc(step.prompt)}</h3>
          ${isBossBlind ? `<button type="button" class="secondary-btn blind-reveal-btn" id="btn-boss-reveal">👁 Показать текст</button>` : ""}
        </div>
        ${canSpeakGerman() ? `<button type="button" class="icon-btn prompt-speak-btn" id="btn-speak-boss-prompt" aria-label="Послушать реплику" title="Послушать реплику">${ICON_SOUND_ON}</button>` : ""}
      </div>

      <div class="options-grid">
        ${step.options
          .map((opt, idx) => {
            let cls = "";
            if (bs.answered) {
              if (idx === step.answerIndex) cls = "correct";
              else if (idx === bs.lastPicked) cls = "wrong";
            }
            return `<button type="button" class="option-btn ${cls}" data-boss-opt="${idx}" ${bs.answered ? "disabled" : ""}>
              <span class="key-cap">${idx + 1}</span>
              <span lang="de">${esc(opt)}</span>
            </button>`;
          })
          .join("")}
      </div>

      ${bs.answered
        ? `<div class="feedback-bar ${bs.lastCorrect ? "ok" : "err"}">
            <span class="feedback-title">${bs.lastCorrect ? "Отличная реакция!" : "Стоп — запомните этот нюанс"}</span>
            <p class="feedback-hint">${esc(step.hint)}</p>
            <div id="boss-shadow-out" class="shadow-result" hidden></div>
            <div class="feedback-actions">
              <div style="display:flex;flex-wrap:wrap;gap:6px">
                ${canSpeakGerman() ? `<button type="button" class="secondary-btn" id="btn-boss-speak-fb">${ICON_SOUND_ON} Послушать</button>` : ""}
                ${canRecognizeGerman() ? `<button type="button" class="secondary-btn shadow-btn" id="btn-boss-shadow-fb">🎤 Повторить</button>` : ""}
              </div>
              <button type="button" class="primary-btn" id="btn-boss-next">${bs.index + 1 >= bs.steps.length ? "Узнать результат →" : "Следующая реплика →"}</button>
            </div>
          </div>`
        : ""
      }
    </article>
  `;

  const bossAutoSpeak = root.querySelector("#btn-boss-auto-speak");
  if (bossAutoSpeak) {
    bossAutoSpeak.addEventListener("click", () => {
      toggleAutoSpeak();
      if (state.prefs.autoSpeak && !isMuted() && !bs.answered) {
        bs.spokenIndex = bs.index;
        triggerSpeakGap(step.prompt);
      }
    });
  }

  const bossBlindBtn = root.querySelector("#btn-boss-blind");
  if (bossBlindBtn) {
    bossBlindBtn.addEventListener("click", () => {
      toggleBlindHoren();
      if (state.prefs.blindHoren && !bs.answered) {
        bs.revealedPrompt = false;
        bs.spokenIndex = bs.index;
        triggerSpeakGap(step.prompt);
      }
      renderBoss();
    });
  }

  const bossRevealBtn = root.querySelector("#btn-boss-reveal");
  if (bossRevealBtn) {
    bossRevealBtn.addEventListener("click", () => {
      playClick();
      bs.revealedPrompt = true;
      renderBoss();
    });
  }

  const bossPromptSpk = root.querySelector("#btn-speak-boss-prompt");
  if (bossPromptSpk) {
    bossPromptSpk.addEventListener("click", () => {
      if (bs.answered) {
        triggerSpeak(getBossFullSpeechText(step));
      } else {
        triggerSpeakGap(step.prompt);
      }
    });
  }

  const bossFbSpk = root.querySelector("#btn-boss-speak-fb");
  if (bossFbSpk) {
    bossFbSpk.addEventListener("click", () => triggerSpeak(getBossFullSpeechText(step)));
  }

  const bossShadowBtn = root.querySelector("#btn-boss-shadow-fb");
  const bossShadowOut = root.querySelector("#boss-shadow-out");
  if (bossShadowBtn && bossShadowOut) {
    bossShadowBtn.addEventListener("click", () => {
      runShadowingCheck(getBossFullSpeechText(step), bossShadowOut, bossShadowBtn);
    });
  }

  root.querySelectorAll("[data-boss-opt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      stopGermanSpeech();
      stopGermanRecognition();
      const idx = Number(btn.dataset.bossOpt);
      const correct = idx === step.answerIndex;
      const blindWin = Boolean(correct && state.prefs.blindHoren && !bs.revealedPrompt);
      bs.answered = true;
      bs.lastCorrect = correct;
      bs.lastPicked = idx;
      bs.results.push(correct);
      if (correct) {
        bs.correctCount += 1;
        playCorrect(4);
        triggerHaptic(14);
      } else {
        playWrong();
        triggerHaptic([28, 22, 28]);
      }
      const outcome = recordAnswer(state.progress, { nodeIds: step.nodeIds || [] }, state.pack, {
        correct,
        responseMs: 3800,
        nowMs: Date.now(),
        combo: correct ? 3 : 1,
        bonusGain: blindWin ? 15 : 0
      });
      queueReveal(outcome, step.nodeIds || []);
      persist();
      renderBoss();
      if (canAutoNarrate()) {
        const fullPhrase = getBossFullSpeechText(step);
        state.speechDelayTimer = setTimeout(() => {
          state.speechDelayTimer = null;
          if (state.activeView === "boss" && state.boss && state.boss.answered && !state.boss.done) {
            triggerSpeak(fullPhrase, { silentAuto: true });
          }
        }, 240);
      }
    });
  });

  const nxt = root.querySelector("#btn-boss-next");
  if (nxt) {
    nxt.addEventListener("click", () => {
      stopGermanSpeech();
      stopGermanRecognition();
      if (bs.index + 1 >= bs.steps.length) {
        bs.done = true;
        const pct = Math.round((bs.correctCount / bs.steps.length) * 100);
        const rank = pct >= 90 ? "S" : pct >= 70 ? "A" : "B";
        playBossStamp(rank);
        triggerHaptic([30, 40, 50]);
      } else {
        bs.index += 1;
        bs.answered = false;
        bs.revealedPrompt = false;
      }
      renderBoss();
    });
    nxt.focus();
  }

  if (!bs.answered && bs.spokenIndex !== bs.index && (canAutoNarrate() || isBossBlind)) {
    bs.spokenIndex = bs.index;
    triggerSpeakGap(step.prompt, { silentAuto: true });
  }
}

/* ====== Dictionary View ====== */
function renderDictionary() {
  const secSelect = document.getElementById("dict-section");
  if (secSelect.options.length === 1) {
    for (const s of state.pack.sections) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.titleRu;
      secSelect.appendChild(opt);
    }
  }

  const query = (document.getElementById("dict-search").value || "").trim().toLowerCase();
  const secFilter = secSelect.value;
  const weakFilter = state.dictWeakFilter || "all";
  const grid = document.getElementById("dict-grid");
  const ttsOk = canSpeakGerman();

  const matches = state.pack.nodes.filter((n) => {
    if (secFilter && n.section !== secFilter) return false;
    const entry = state.progress[n.id];
    const charge = getEffectiveCharge(entry);
    const vState = getNodeVisualState(n.id, state.progress, state.pack);
    if (weakFilter === "mistakes" && !(entry && entry.mistakes > 0)) return false;
    if (weakFilter === "fading" && vState !== "fading") return false;
    if (weakFilter === "weak" && charge >= 70) return false;
    if (!query) return true;
    return (
      n.lemma.toLowerCase().includes(query) ||
      n.ru.toLowerCase().includes(query) ||
      (n.root || "").toLowerCase().includes(query) ||
      n.example.toLowerCase().includes(query)
    );
  });

  state.lastFilteredDictIds = matches.map((n) => n.id);
  const drillFilteredBtn = document.getElementById("btn-drill-filtered");
  if (drillFilteredBtn) {
    const isFiltered = weakFilter !== "all" || Boolean(secFilter) || Boolean(query);
    drillFilteredBtn.hidden = !(isFiltered && matches.length > 0);
    drillFilteredBtn.textContent = `🎯 Тренировать (${matches.length})`;
  }

  if (matches.length === 0) {
    const emptyMsg = query
      ? `Ничего не найдено по запросу «${esc(query)}».`
      : "По этому фильтру слов нет — отличный результат!";
    grid.innerHTML = `<p class="empty-state" style="grid-column:1/-1">${emptyMsg}</p>`;
    return;
  }

  grid.innerHTML = matches
    .map((n) => {
      const charge = getEffectiveCharge(state.progress[n.id]);
      const vState = getNodeVisualState(n.id, state.progress, state.pack);
      const mistakes = state.progress[n.id]?.mistakes || 0;
      return `<article class="dict-card">
        <div class="dict-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            ${articleBadge(n.article)}
            <span class="dict-lemma" lang="de">${esc(n.lemma)}</span>
          </div>
          <span class="status-badge ${vState === "mastered" ? "active" : ""}">${charge}%</span>
        </div>
        <p class="dict-ru">${esc(n.ru)}</p>
        <p class="dict-example" lang="de">${esc(n.example)}</p>
        <div class="charge-bar"><div class="charge-fill ${charge >= 70 ? "mastered" : ""}" style="inline-size:${charge}%"></div></div>
        <div class="dict-footer">
          <span style="font-size:0.78rem;color:var(--wn-muted)">${stateLabelRu(vState)}${mistakes > 0 ? ` · ошибок: ${mistakes}` : ""}</span>
          <div style="display:flex;gap:6px">
            ${ttsOk ? `<button type="button" class="icon-btn" data-dict-speak="${n.id}" aria-label="Произнести ${esc(n.lemma)}">${ICON_SOUND_ON}</button>` : ""}
            <button type="button" class="secondary-btn" style="min-block-size:34px;padding:4px 10px;font-size:0.8rem" data-dict-drill="${n.id}">Тренировать</button>
          </div>
        </div>
      </article>`;
    })
    .join("");

  grid.querySelectorAll("[data-dict-speak]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const n = state.nodeMap.get(btn.dataset.dictSpeak);
      if (n) {
        triggerSpeak(
          n.article && !["Pl.", "der/die", "die/der"].includes(n.article)
            ? `${n.article} ${n.lemma}`
            : n.lemma
        );
      }
    });
  });

  grid.querySelectorAll("[data-dict-drill]").forEach((btn) => {
    btn.addEventListener("click", () => {
      startSprint({ focusNodeId: btn.dataset.dictDrill, count: 6 });
      switchView("sprint");
    });
  });
}

/* ====== Bootstrap ====== */
async function init() {
  const { campaign, packs, defaultChapterId } = await loadData();
  state.campaign = campaign;
  state.packs = packs;
  state.defaultChapterId = defaultChapterId;

  const savedPrefs = await loadState("app_prefs");
  if (savedPrefs && typeof savedPrefs === "object") {
    state.prefs = {
      activeChapterId: savedPrefs.activeChapterId || defaultChapterId,
      muted: Boolean(savedPrefs.muted),
      theme: ["auto", "light", "dark"].includes(savedPrefs.theme) ? savedPrefs.theme : "auto",
      autoAdvance: typeof savedPrefs.autoAdvance === "boolean" ? savedPrefs.autoAdvance : true,
      autoSpeak: typeof savedPrefs.autoSpeak === "boolean" ? savedPrefs.autoSpeak : true,
      blindHoren: typeof savedPrefs.blindHoren === "boolean" ? savedPrefs.blindHoren : false,
      typingMode: typeof savedPrefs.typingMode === "boolean" ? savedPrefs.typingMode : false,
      voiceURI: typeof savedPrefs.voiceURI === "string" ? savedPrefs.voiceURI : "",
      globalBlitzBest: Number.isFinite(savedPrefs.globalBlitzBest) ? savedPrefs.globalBlitzBest : 0,
      examBestPct: Number.isFinite(savedPrefs.examBestPct) ? savedPrefs.examBestPct : 0,
      dailySpark: normalizeDailySpark(savedPrefs.dailySpark)
    };
  } else {
    state.prefs = {
      activeChapterId: defaultChapterId,
      muted: false,
      theme: "auto",
      autoAdvance: true,
      autoSpeak: true,
      blindHoren: false,
      typingMode: false,
      voiceURI: "",
      globalBlitzBest: 0,
      examBestPct: 0,
      dailySpark: defaultDailySpark()
    };
  }
  setPreferredVoiceURI(state.prefs.voiceURI);

  const urlChapter =
    typeof location !== "undefined" ? new URLSearchParams(location.search).get("chapter") : null;
  const initialChapterId =
    urlChapter && packs[urlChapter]
      ? urlChapter
      : packs[state.prefs.activeChapterId]
        ? state.prefs.activeChapterId
        : defaultChapterId;

  await activateChapter(initialChapterId, { persistPref: false, resetView: false });

  setMuted(Boolean(state.meta.muted));
  updateSoundButton();
  applyTheme(state.meta.theme || "auto");
  renderSparkButton();

  onGermanVoicesChanged(() => populateVoiceSelector());

  const nodeDialog = document.getElementById("dialog-node");
  const campDialog = document.getElementById("dialog-campaign");
  wireDialogFallbacks(nodeDialog);
  wireDialogFallbacks(campDialog);

  /* Navigation */
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      playClick();
      switchView(btn.dataset.view);
    });
  });

  document.getElementById("btn-spark").addEventListener("click", openCampaignDialog);
  document.getElementById("btn-campaign").addEventListener("click", openCampaignDialog);
  document.getElementById("btn-open-blitz").addEventListener("click", () => {
    playClick();
    switchView("blitz");
  });
  document.getElementById("btn-open-boss").addEventListener("click", () => {
    playClick();
    switchView("boss");
  });
  document.getElementById("btn-start-sprint").addEventListener("click", () => {
    playClick();
    startSprint({ sectionFilter: state.sectionFilter, count: 10 });
    switchView("sprint");
  });

  document.getElementById("btn-sound").addEventListener("click", () => {
    setMuted(!isMuted());
    state.meta.muted = isMuted();
    if (isMuted()) stopGermanSpeech();
    updateSoundButton();
    if (!isMuted()) playClick();
    persist();
  });

  document.getElementById("btn-theme").addEventListener("click", () => {
    const order = ["auto", "light", "dark"];
    const next = order[(order.indexOf(state.meta.theme || "auto") + 1) % order.length];
    applyTheme(next);
    persist();
  });

  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      window.dispatchEvent(new Event("themechange"));
    });
  }
  window.addEventListener("themechange", () => {
    if (state.graph) state.graph.refreshTheme();
  });

  /* Edge filters */
  document.querySelectorAll("[data-edge-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      playClick();
      state.edgeFilter = btn.dataset.edgeFilter;
      document.querySelectorAll("[data-edge-filter]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      if (state.graph) state.graph.setState({ edgeFilter: state.edgeFilter });
    });
  });

  /* Dictionary, Weak-Word Filters & TTS Voice Controls */
  document.getElementById("dict-search").addEventListener("input", renderDictionary);
  document.getElementById("dict-section").addEventListener("change", renderDictionary);
  document.querySelectorAll("[data-dict-weak]").forEach((btn) => {
    btn.addEventListener("click", () => {
      playClick();
      state.dictWeakFilter = btn.dataset.dictWeak || "all";
      document.querySelectorAll("[data-dict-weak]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      renderDictionary();
    });
  });
  const drillFilteredBtn = document.getElementById("btn-drill-filtered");
  if (drillFilteredBtn) {
    drillFilteredBtn.addEventListener("click", () => {
      playClick();
      const ids = state.lastFilteredDictIds || [];
      if (ids.length === 0) return;
      startSprint({
        targetNodeIds: ids,
        customLabel: `Слабые места · Глава ${state.pack.number}`,
        count: Math.min(10, Math.max(4, ids.length))
      });
      switchView("sprint");
    });
  }
  const voiceSelect = document.getElementById("dict-voice");
  if (voiceSelect) {
    voiceSelect.addEventListener("change", () => {
      state.prefs.voiceURI = voiceSelect.value;
      setPreferredVoiceURI(state.prefs.voiceURI);
      saveState(state.prefs, "app_prefs");
      triggerSpeak("Guten Tag! Das ist die deutsche Stimme.");
    });
  }

  /* Unified All-Chapters Export / Import JSON + Clipboard Code */
  async function buildAllChaptersBackup() {
    const allChapters = {};
    const packIds = Object.keys(state.packs);
    await Promise.all(
      packIds.map(async (id) => {
        if (id === state.activeChapterId) {
          allChapters[id] = { progress: state.progress, meta: state.meta };
        } else {
          const saved = await loadState(chapterStateKey(id));
          allChapters[id] = {
            progress: saved?.progress || createInitialProgress(state.packs[id]),
            meta: { ...defaultMeta(), ...(saved?.meta || {}) }
          };
        }
      })
    );
    return { json: exportAllChaptersBackupJSON(allChapters, state.prefs), packCount: packIds.length };
  }

  const resetBtn = document.getElementById("btn-reset");

  async function applyImportedBackupText(text) {
    const imported = importAnyBackupJSON(text, {
      packsById: state.packs,
      expectedChapterId: state.pack.id
    });

    if (state.resetConfirmTimer) {
      clearTimeout(state.resetConfirmTimer);
      state.resetConfirmTimer = null;
      resetBtn.textContent = "Сбросить";
    }

    if (imported.scope === "all") {
      await Promise.all(
        Object.entries(imported.chapters).map(([chId, chData]) =>
          saveState(chData, chapterStateKey(chId))
        )
      );
      if (imported.prefs && Object.keys(imported.prefs).length > 0) {
        state.prefs = {
          ...state.prefs,
          ...imported.prefs,
          dailySpark: imported.prefs.dailySpark
            ? normalizeDailySpark(imported.prefs.dailySpark)
            : state.prefs.dailySpark
        };
        setPreferredVoiceURI(state.prefs.voiceURI || "");
        await saveState(state.prefs, "app_prefs");
      }
      const currentCh = imported.chapters[state.activeChapterId];
      if (currentCh) {
        state.progress = { ...createInitialProgress(state.pack), ...currentCh.progress };
        state.meta = {
          ...defaultMeta(),
          ...currentCh.meta,
          muted: state.prefs.muted,
          theme: state.prefs.theme || "auto"
        };
      }
      setMuted(Boolean(state.meta.muted));
      updateSoundButton();
      applyTheme(state.meta.theme || "auto");
      renderSparkButton();
      populateVoiceSelector();
      state.sprint = null;
      state.boss = null;
      state.pendingReveal = { nodeIds: [], litEdges: [], masteredIds: [] };
      if (state.graph) state.graph.setState({ progress: state.progress });
      renderMapHud();
      renderDictionary();
      const msg = `Прогресс восстановлен: ${imported.chapterCount} глав (${wordsCountRu(imported.importedWords)}).`;
      playUnlock();
      showTransferStatus(msg, "ok");
      announce(msg);
    } else {
      const targetId = imported.chapterId || state.activeChapterId;
      const targetPack = state.packs[targetId] || state.pack;
      const mergedProgress = { ...createInitialProgress(targetPack), ...imported.progress };
      const mergedMeta = {
        ...defaultMeta(),
        muted: state.prefs.muted,
        theme: state.prefs.theme || "auto",
        ...imported.meta
      };
      await saveState({ progress: mergedProgress, meta: mergedMeta }, chapterStateKey(targetId));

      if (targetId === state.activeChapterId) {
        state.progress = mergedProgress;
        state.meta = mergedMeta;
        setMuted(Boolean(state.meta.muted));
        updateSoundButton();
        applyTheme(state.meta.theme || "auto");
        state.sprint = null;
        state.boss = null;
        state.pendingReveal = { nodeIds: [], litEdges: [], masteredIds: [] };
        if (state.graph) state.graph.setState({ progress: state.progress });
        renderMapHud();
        renderDictionary();
      }
      const stats = computeChapterStats(targetPack, mergedProgress);
      const msg = `Прогресс восстановлен (глава ${targetPack.number}): открыто ${stats.unlocked} из ${stats.total} слов, узнавание ${stats.recognitionPct}%.`;
      playUnlock();
      showTransferStatus(msg, "ok");
      announce(msg);
    }
  }

  document.getElementById("btn-export").addEventListener("click", async () => {
    const { json, packCount } = await buildAllChaptersBackup();
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wortnetz-backup-${todayISO()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const msg = `Резервная копия всех глав (${packCount}) сохранена. Загрузите этот файл на другом устройстве.`;
    showTransferStatus(msg, "ok");
    announce("Резервная копия всех глав экспортирована.");
  });

  const backupCodeBox = document.getElementById("backup-code-box");
  const backupCodeInput = document.getElementById("backup-code-input");
  const copyBackupBtn = document.getElementById("btn-copy-backup");
  if (copyBackupBtn) {
    copyBackupBtn.addEventListener("click", async () => {
      playClick();
      try {
        const { json, packCount } = await buildAllChaptersBackup();
        const code = await encodeBackupCode(json);
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(code);
          showTransferStatus(`Код бэкапа (${packCount} глав, ${code.length} симв.) скопирован в буфер! Отправьте его себе в Telegram/WhatsApp.`, "ok");
        } else {
          if (backupCodeBox && backupCodeInput) {
            backupCodeInput.value = code;
            backupCodeBox.hidden = false;
            backupCodeInput.select();
          }
          showTransferStatus("Скопируйте код из поля ниже.", "ok");
        }
      } catch {
        showTransferStatus("Не удалось скопировать код — используйте Экспорт JSON.", "err");
      }
    });
  }

  const pasteBackupBtn = document.getElementById("btn-paste-backup");
  if (pasteBackupBtn && backupCodeBox && backupCodeInput) {
    pasteBackupBtn.addEventListener("click", () => {
      playClick();
      backupCodeBox.hidden = !backupCodeBox.hidden;
      if (!backupCodeBox.hidden) {
        backupCodeInput.value = "";
        backupCodeInput.focus();
      }
    });
  }
  const cancelCodeBtn = document.getElementById("btn-cancel-backup-code");
  if (cancelCodeBtn && backupCodeBox) {
    cancelCodeBtn.addEventListener("click", () => {
      backupCodeBox.hidden = true;
    });
  }
  const applyCodeBtn = document.getElementById("btn-apply-backup-code");
  if (applyCodeBtn && backupCodeInput && backupCodeBox) {
    applyCodeBtn.addEventListener("click", async () => {
      try {
        const decodedJson = await decodeBackupCode(backupCodeInput.value);
        await applyImportedBackupText(decodedJson);
        backupCodeBox.hidden = true;
        backupCodeInput.value = "";
      } catch (err) {
        const msg = err?.message || "Не удалось прочитать код резервной копии.";
        playWrong();
        showTransferStatus(msg, "err");
        announce(msg);
      }
    });
  }

  const importInput = document.getElementById("input-import");
  document.getElementById("btn-import").addEventListener("click", () => {
    playClick();
    importInput.click();
  });

  importInput.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 4 * 1024 * 1024) {
        throw new Error("Файл слишком большой для резервной копии WortNetz (максимум 4 МБ).");
      }
      const text = await file.text();
      await applyImportedBackupText(text);
    } catch (err) {
      const msg = err?.message || "Не удалось прочитать файл резервной копии.";
      playWrong();
      showTransferStatus(msg, "err");
      announce(msg);
    } finally {
      event.target.value = "";
    }
  });

  resetBtn.addEventListener("click", async () => {
    if (!state.resetConfirmTimer) {
      resetBtn.textContent = "Нажмите ещё раз!";
      state.resetConfirmTimer = setTimeout(() => {
        resetBtn.textContent = "Сбросить";
        state.resetConfirmTimer = null;
      }, 3500);
      return;
    }
    clearTimeout(state.resetConfirmTimer);
    state.resetConfirmTimer = null;
    resetBtn.textContent = "Сбросить";
    await resetProgress(chapterStateKey(state.activeChapterId));
    state.progress = createInitialProgress(state.pack);
    state.meta.bestCombo = 1;
    state.meta.sprintsDone = 0;
    state.meta.blitzBest = 0;
    state.meta.bossDone = false;
    state.meta.bossBestRank = null;
    state.sprint = null;
    state.boss = null;
    if (state.graph) state.graph.setState({ progress: state.progress });
    renderMapHud();
    renderDictionary();
    showTransferStatus("Прогресс главы сброшен.", "ok");
    announce("Прогресс главы сброшен.");
  });

  /* Init Canvas Graph */
  const canvas = document.getElementById("graph-canvas");
  const tooltip = document.getElementById("graph-tooltip");
  state.graph = new LexicalGraph(canvas, state.pack, {
    onNodeClick: (node) => openNodeDialog(node),
    onHoverChange: (node, pt) => {
      if (!node) {
        tooltip.hidden = true;
        return;
      }
      const charge = getEffectiveCharge(state.progress[node.id]);
      const vState = getNodeVisualState(node.id, state.progress, state.pack);
      tooltip.innerHTML = `
        <div style="display:flex;align-items:center;gap:6px;margin-block-end:2px">
          ${articleBadge(node.article)}
          <strong lang="de">${esc(node.lemma)}</strong>
        </div>
        <div style="color:var(--wn-muted)">${esc(node.ru)}</div>
        <div style="font-size:0.74rem;margin-block-start:3px;color:var(--wn-primary)">${stateLabelRu(vState)} · ${charge}%</div>
      `;
      const stage = document.getElementById("canvas-stage").getBoundingClientRect();
      const tx = Math.min(stage.width - 250, Math.max(10, pt.x + 14));
      const ty = Math.min(stage.height - 96, Math.max(10, pt.y + 14));
      tooltip.style.insetInlineStart = `${tx}px`;
      tooltip.style.insetBlockStart = `${ty}px`;
      tooltip.hidden = false;
    }
  });
  state.graph.setState({ progress: state.progress });

  document.getElementById("btn-zoom-in").addEventListener("click", () => state.graph.zoomBy(1.22));
  document.getElementById("btn-zoom-out").addEventListener("click", () => state.graph.zoomBy(0.82));
  document.getElementById("btn-zoom-fit").addEventListener("click", () => {
    state.sectionFilter = null;
    renderMapHud();
    state.graph.setState({ sectionFilter: null });
    state.graph.fitView(false);
  });

  /* Global keyboard shortcuts for Sprint / Blitz / Boss */
  window.addEventListener("keydown", (e) => {
    if (nodeDialog.open || campDialog.open) return;
    if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;

    if (state.activeView === "sprint" && state.sprint && !state.sprint.done) {
      const ch = state.sprint.items[state.sprint.index];
      const typingActive = state.prefs.typingMode && !state.sprint.showTypingFallback && (ch.mode === "sniper" || ch.mode === "builder");
      if (!state.sprint.answered && !typingActive && ch.mode !== "bug_hunter" && ["1", "2", "3", "4"].includes(e.key)) {
        e.preventDefault();
        submitSprintAnswer(Number(e.key) - 1);
      } else if (state.sprint.answered && e.key === "Enter") {
        e.preventDefault();
        advanceSprint();
      }
    } else if (state.activeView === "blitz") {
      if (state.blitz.phase === "running" && !state.blitz.answered && ["1", "2", "3"].includes(e.key)) {
        e.preventDefault();
        submitBlitzAnswer(["der", "die", "das"][Number(e.key) - 1]);
      } else if ((state.blitz.phase === "ready" || state.blitz.phase === "done") && e.key === "Enter") {
        e.preventDefault();
        startBlitz(state.blitz.scope);
      }
    } else if (state.activeView === "boss" && state.boss && !state.boss.done) {
      if (!state.boss.answered && ["1", "2", "3", "4"].includes(e.key)) {
        e.preventDefault();
        const btn = document.querySelector(`[data-boss-opt="${Number(e.key) - 1}"]`);
        if (btn) btn.click();
      } else if (state.boss.answered && e.key === "Enter") {
        e.preventDefault();
        const nxt = document.getElementById("btn-boss-next");
        if (nxt) nxt.click();
      }
    }
  });

  renderMapHud();

  if ("serviceWorker" in navigator && !window.__WORTNETZ_EMBEDDED_DATA__ && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

init().catch((err) => {
  console.error("WortNetz init error:", err);
});
