import {
  buildAdjacency,
  createInitialProgress,
  getEffectiveCharge,
  getNodeVisualState,
  buildSprint,
  recordAnswer,
  computeChapterStats
} from "./matchmaker.js";
import { loadState, saveState, resetProgress, exportBackupJSON, importBackupJSON, chapterStateKey } from "./storage.js";
import {
  setMuted,
  isMuted,
  playClick,
  playCorrect,
  playWrong,
  playUnlock,
  playVictory,
  canSpeakGerman,
  speakGerman
} from "./audio.js";
import { LexicalGraph } from "./graph.js";

// ====== Modern Web Guidance: Dialog exit + Safari light-dismiss fallbacks ======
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

// ====== Helpers ======
function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function stateLabelRu(state) {
  if (state === "mastered") return "Закреплено";
  if (state === "fading") return "Пора освежить";
  if (state === "learning") return "В работе";
  if (state === "frontier") return "На границе";
  return "В тумане";
}

function modeLabelRu(mode) {
  if (mode === "builder") return "Конструктор слов";
  if (mode === "sniper") return "Контекстный снайпер";
  return "Поиск бага";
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
    bossBestRank: null,
    bossDone: false,
    muted: false,
    theme: "auto"
  };
}

function announce(text) {
  const el = document.getElementById("live-announcer");
  if (!el) return;
  el.textContent = "";
  setTimeout(() => {
    el.textContent = text;
  }, 40);
}

// ====== Main App State ======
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
    theme: "auto"
  },
  activeView: "map",
  sectionFilter: null,
  edgeFilter: "all",
  graph: null,
  sprint: null,
  boss: null,
  pendingRipples: [],
  speedRaf: null,
  resetConfirmTimer: null
};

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
}

async function activateChapter(chapterId, { persistPref = true, resetView = false } = {}) {
  const pack = state.packs[chapterId];
  if (!pack) return;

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
  state.pendingRipples = [];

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

  if (state.graph) {
    state.graph.setPack(state.pack, state.progress);
  }

  if (persistPref) {
    state.prefs = {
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
  if (state.speedRaf) {
    cancelAnimationFrame(state.speedRaf);
    state.speedRaf = null;
  }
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
        if (state.pendingRipples.length > 0) {
          state.graph.triggerRipples(state.pendingRipples);
          state.pendingRipples = [];
        }
      }
    }, 30);
  } else if (view === "sprint") {
    if (!state.sprint || state.sprint.done) {
      startSprint({});
    } else {
      renderSprint();
    }
  } else if (view === "boss") {
    if (!state.boss) {
      startBoss();
    } else {
      renderBoss();
    }
  } else if (view === "dict") {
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
      ? `Босс · Ранг ${state.meta.bossBestRank}`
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

// ====== Node Inspector Dialog ======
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

    <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding-block-start:4px">
      ${ttsOk ? `<button type="button" class="secondary-btn" id="btn-speak-node">${ICON_SOUND_ON} Произнести</button>` : `<span></span>`}
      <button type="button" class="primary-btn" id="btn-drill-node">Отработать слово</button>
    </div>
  `;

  body.querySelector("#btn-close-node").addEventListener("click", () => closeDialogSmooth(dialog));
  const speakBtn = body.querySelector("#btn-speak-node");
  if (speakBtn) {
    speakBtn.addEventListener("click", () => {
      const phrase =
        node.article && !["Pl.", "der/die", "die/der"].includes(node.article)
          ? `${node.article} ${node.lemma}`
          : node.lemma;
      speakGerman(phrase);
    });
  }
  body.querySelector("#btn-drill-node").addEventListener("click", async () => {
    await closeDialogSmooth(dialog);
    startSprint({ focusNodeId: node.id, count: 6 });
    switchView("sprint");
  });
  body.querySelectorAll("[data-jump-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = state.nodeMap.get(btn.dataset.jumpNode);
      if (next) openNodeDialog(next);
    });
  });

  if (!dialog.open) dialog.showModal();
}

// ====== Campaign Dialog ======
async function openCampaignDialog() {
  playClick();
  const dialog = document.getElementById("dialog-campaign");
  const body = document.getElementById("dialog-campaign-body");

  const activeReadyCount = state.campaign.chapters.filter((ch) => ch.status === "active").length;
  const rows = await Promise.all(
    state.campaign.chapters.map(async (ch) => {
      const isActiveStatus = ch.status === "active";
      const isLoaded = Boolean(state.packs[ch.id]);
      const isCurrent = ch.id === state.activeChapterId;
      let pct = 0;
      let wordCount = ch.wordCount || (isLoaded ? state.packs[ch.id].nodes.length : 0);

      if (isCurrent) {
        const st = computeChapterStats(state.pack, state.progress);
        pct = st.recognitionPct;
        wordCount = st.total;
      } else if (isLoaded) {
        const chPack = state.packs[ch.id];
        const saved = await loadState(chapterStateKey(ch.id));
        const merged = saved?.progress
          ? { ...createInitialProgress(chPack), ...saved.progress }
          : createInitialProgress(chPack);
        const st = computeChapterStats(chPack, merged);
        pct = st.recognitionPct;
        wordCount = st.total;
      }

      let actionHtml = `<span class="status-badge">Скоро</span>`;
      if (isCurrent) {
        actionHtml = `<span class="status-badge active">Текущая · ${pct}% · ${wordCount} сл.</span>`;
      } else if (isLoaded) {
        actionHtml = `<button type="button" class="secondary-btn" style="min-block-size:34px;padding:5px 12px;font-size:0.82rem" data-open-chapter="${ch.id}">Открыть · ${pct}%</button>`;
      } else if (isActiveStatus) {
        actionHtml = `<span class="status-badge">Готова · ${wordCount} сл.</span>`;
      }

      return `<div class="campaign-item ${isCurrent ? "active" : ""}">
        <div style="min-inline-size:0">
          <div style="font-weight:800;font-size:0.96rem" lang="de">${esc(ch.titleDe)}</div>
          <div style="font-size:0.84rem;color:var(--wn-muted)">${esc(ch.titleRu)} · S. ${ch.kursbuchPage} (Wortschatz S. ${ch.lernwortschatzPage})${wordCount ? ` · ${wordCount} сл.` : ""}</div>
        </div>
        <div class="campaign-actions">${actionHtml}</div>
      </div>`;
    })
  );

  const nextUpcoming = state.campaign.chapters.find((c) => c.status !== "active");
  const footerNote = nextUpcoming
    ? `Напишите «Переходим к Kapitel ${nextUpcoming.number}», чтобы добавить <span lang="de">${esc(nextUpcoming.titleDe)}</span> (стр. ${nextUpcoming.lernwortschatzPage}).`
    : "Все 8 глав учебника открыты и готовы к тренировке.";

  body.innerHTML = `
    <div class="dialog-head">
      <div>
        <h2 id="dialog-campaign-title" style="font-size:1.3rem;font-weight:800">Кампания · Linie 1 Beruf B1</h2>
        <p style="font-size:0.86rem;color:var(--wn-muted)">8 глав из оглавления учебника. Готово: ${activeReadyCount} из 8. Прогресс каждой главы хранится независимо.</p>
      </div>
      <button type="button" class="icon-btn" id="btn-close-campaign" aria-label="Закрыть">✕</button>
    </div>
    <div class="campaign-list">${rows.join("")}</div>
    <p style="font-size:0.82rem;color:var(--wn-muted)">${footerNote}</p>
  `;

  body.querySelector("#btn-close-campaign").addEventListener("click", () => closeDialogSmooth(dialog));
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

// ====== Sprint Engine ======
function startSprint({ sectionFilter = null, focusNodeId = null, mistakesOnly = false, count = 10 }) {
  const rawList = buildSprint(state.pack, state.progress, {
    sectionFilter,
    focusNodeId,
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

  const label = focusNodeId
    ? `Фокус: ${state.nodeMap.get(focusNodeId)?.lemma || ""}`
    : sectionFilter
      ? state.pack.sections.find((s) => s.id === sectionFilter)?.titleRu || ""
      : mistakesOnly
        ? "Работа над ошибками"
        : `5-минутный забег · Глава ${state.pack.number}`;

  state.sprint = {
    label,
    items,
    index: 0,
    combo: 0,
    maxCombo: 0,
    correctCount: 0,
    results: [],
    unlockedIds: [],
    missedNodeIds: [],
    answered: false,
    lastFeedback: null,
    questionStartedAt: performance.now(),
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

function renderSprint() {
  const root = document.getElementById("sprint-root");
  const sp = state.sprint;
  if (!sp) return;

  if (sp.done) {
    const accuracy = Math.round((sp.correctCount / Math.max(1, sp.items.length)) * 100);
    const stats = computeChapterStats(state.pack, state.progress);
    const uniqueUnlocked = [...new Set(sp.unlockedIds)].filter((id) => state.nodeMap.has(id));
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
            <span class="stat-value">x${Math.max(1, sp.maxCombo)}</span>
          </div>
          <div class="summary-tile">
            <span class="stat-label">Узнавание главы</span>
            <span class="stat-value">${stats.recognitionPct}%</span>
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
          <button type="button" class="secondary-btn" id="btn-sprint-again">Ещё забег</button>
          ${sp.missedNodeIds.length > 0 ? `<button type="button" class="secondary-btn" id="btn-sprint-retry">Разобрать ошибки</button>` : ""}
        </div>
      </div>
    `;

    root.querySelector("#btn-sprint-map").addEventListener("click", () => {
      playClick();
      switchView("map");
    });
    root.querySelector("#btn-sprint-again").addEventListener("click", () => {
      playClick();
      startSprint({});
    });
    const retryBtn = root.querySelector("#btn-sprint-retry");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => {
        playClick();
        startSprint({ mistakesOnly: true, count: 6 });
      });
    }
    return;
  }

  const ch = sp.items[sp.index];
  const pips = sp.items
    .map((_, i) => {
      if (i < sp.results.length) return `<span class="pip ${sp.results[i] ? "ok" : "miss"}"></span>`;
      if (i === sp.index) return `<span class="pip current"></span>`;
      return `<span class="pip"></span>`;
    })
    .join("");

  const mult = Math.min(5, Math.max(1, sp.combo));

  let bodyHtml = "";
  if (ch.mode === "builder") {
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
  if (sp.answered && sp.lastFeedback) {
    const fb = sp.lastFeedback;
    const speakTarget =
      ch.mode === "bug_hunter"
        ? ch.tokens.map((t, i) => (i === ch.bugTokenIndex ? ch.correction : t)).join(" ")
        : ch.mode === "builder"
          ? `${ch.before}${ch.options[ch.answerIndex]}${ch.after}`
          : ch.prompt.replace("___", ch.options[ch.answerIndex]);
    const unlockCount = fb.newlyUnlockedIds.length;
    feedbackHtml = `
      <div class="feedback-bar ${fb.correct ? "ok" : "err"}">
        <div class="feedback-head">
          <span class="feedback-title">${fb.correct ? (fb.isFast ? "Точно и быстро! +32%" : "Верно! +24%") : "Не страшно — вот правило"}</span>
          <span style="font-size:0.82rem;color:var(--wn-muted)">${fb.correct ? `Комбо x${mult}` : "Комбо сброшено"}</span>
        </div>
        <p class="feedback-hint">${esc(ch.hint)}</p>
        ${unlockCount > 0 ? `<p class="unlock-note">✦ Открыт${unlockCount > 1 ? "ы" : ""} нов${unlockCount > 1 ? "ые узлы" : "ый узел"}: ${fb.newlyUnlockedIds.map((id) => state.nodeMap.get(id)?.lemma).filter(Boolean).join(", ")}</p>` : ""}
        <div class="feedback-actions">
          ${canSpeakGerman() ? `<button type="button" class="secondary-btn" id="btn-speak-fb">${ICON_SOUND_ON} Послушать</button>` : `<span></span>`}
          <button type="button" class="primary-btn" id="btn-next-q">${sp.index + 1 >= sp.items.length ? "Итоги забега →" : "Дальше (Enter) →"}</button>
        </div>
      </div>
    `;
    setTimeout(() => {
      const spk = document.getElementById("btn-speak-fb");
      if (spk) spk.addEventListener("click", () => speakGerman(speakTarget));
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

  root.innerHTML = `
    <div class="arena-top">
      <button type="button" class="secondary-btn" id="btn-quit-sprint">← Карта</button>
      <div class="pip-bar" aria-label="Задача ${sp.index + 1} из ${sp.items.length}">${pips}</div>
      <span class="combo-badge ${mult >= 2 ? "hot" : ""}">Комбо x${mult}</span>
    </div>

    <div class="speed-track" aria-hidden="true">
      <div class="speed-fill" id="speed-fill" style="transform:scaleX(${sp.answered ? 0 : 1})"></div>
    </div>

    <article class="challenge-card">
      <div class="mode-row">
        <span class="mode-tag">${modeLabelRu(ch.mode)} · ${sp.index + 1}/${sp.items.length}</span>
        <span class="context-tag">${esc(ch.contextTag || sp.label)}</span>
      </div>
      <h2 class="challenge-prompt">${esc(promptText)}</h2>
      ${bodyHtml}
      ${feedbackHtml}
    </article>
  `;

  root.querySelector("#btn-quit-sprint").addEventListener("click", () => {
    playClick();
    switchView("map");
  });

  root.querySelectorAll("[data-opt-idx]").forEach((btn) => {
    btn.addEventListener("click", () => submitSprintAnswer(Number(btn.dataset.optIdx)));
  });

  root.querySelectorAll("[data-tok-idx]").forEach((btn) => {
    btn.addEventListener("click", () => submitSprintAnswer(Number(btn.dataset.tokIdx)));
  });

  if (!sp.answered) startSpeedMeter();
}

function submitSprintAnswer(pickedIndex) {
  const sp = state.sprint;
  if (!sp || sp.answered || sp.done) return;
  if (state.speedRaf) {
    cancelAnimationFrame(state.speedRaf);
    state.speedRaf = null;
  }

  const ch = sp.items[sp.index];
  const responseMs = performance.now() - sp.questionStartedAt;
  const correct =
    ch.mode === "bug_hunter" ? pickedIndex === ch.bugTokenIndex : pickedIndex === ch.answerIndex;

  const outcome = recordAnswer(state.progress, ch, state.pack, {
    correct,
    responseMs,
    nowMs: Date.now()
  });

  sp.answered = true;
  sp.results.push(correct);
  if (correct) {
    sp.correctCount += 1;
    sp.combo += 1;
    sp.maxCombo = Math.max(sp.maxCombo, sp.combo);
    state.meta.bestCombo = Math.max(state.meta.bestCombo || 1, sp.combo);
    playCorrect(Math.min(5, sp.combo));
    if (outcome.newlyUnlockedIds.length > 0) playUnlock();
    announce(`Верно. Комбо ${sp.combo}. ${ch.hint}`);
  } else {
    sp.combo = 0;
    sp.missedNodeIds.push(...ch.nodeIds);
    playWrong();
    announce(`Неверно. ${ch.hint}`);
  }

  sp.unlockedIds.push(...outcome.newlyUnlockedIds);
  state.pendingRipples.push(...outcome.newlyUnlockedIds, ...ch.nodeIds);
  sp.lastFeedback = { correct, pickedIndex, ...outcome };

  persist();
  renderSprint();
}

function advanceSprint() {
  const sp = state.sprint;
  if (!sp || sp.done) return;
  playClick();
  if (sp.index + 1 >= sp.items.length) {
    sp.done = true;
    state.meta.sprintsDone = (state.meta.sprintsDone || 0) + 1;
    persist();
    playVictory();
    announce(`Забег завершён. Верно ${sp.correctCount} из ${sp.items.length}.`);
  } else {
    sp.index += 1;
    sp.answered = false;
    sp.lastFeedback = null;
    sp.questionStartedAt = performance.now();
  }
  renderSprint();
}

// ====== Boss Raid Engine ======
function startBoss() {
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
    persist();

    const victoryTitle = state.pack.boss.victoryTitle || `Глава ${state.pack.number} пройдена!`;
    const victorySummary =
      state.pack.boss.victorySummary ||
      `Все ключевые диалоги и грамматические ловушки главы ${state.pack.number} пройдены.`;

    root.innerHTML = `
      <div class="challenge-card" style="align-items:center;text-align:center">
        <span class="mode-tag">Босс главы ${state.pack.number} пройден</span>
        <div class="rank-stamp" aria-label="Ранг ${rank}">${rank}</div>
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

  root.innerHTML = `
    <div>
      <h2 style="font-size:1.3rem;font-weight:800">Босс главы: ${esc(state.pack.boss.title)}</h2>
      <p style="font-size:0.88rem;color:var(--wn-muted)">${esc(state.pack.boss.subtitle)}</p>
    </div>

    <div class="boss-scenes-row">${scenesHtml}</div>

    <article class="challenge-card">
      <div class="mode-row">
        <span class="mode-tag">${esc(step.sceneTitle)} · Шаг ${bs.index + 1}/${bs.steps.length}</span>
        <span class="context-tag">${esc(step.speaker)}</span>
      </div>
      <p style="font-size:0.84rem;color:var(--wn-muted)">📍 ${esc(step.setting)}</p>
      <h3 class="challenge-prompt" lang="de">${esc(step.prompt)}</h3>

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
            <div class="feedback-actions">
              <span></span>
              <button type="button" class="primary-btn" id="btn-boss-next">${bs.index + 1 >= bs.steps.length ? "Получить ранг →" : "Следующая реплика →"}</button>
            </div>
          </div>`
        : ""
      }
    </article>
  `;

  root.querySelectorAll("[data-boss-opt]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.bossOpt);
      const correct = idx === step.answerIndex;
      bs.answered = true;
      bs.lastCorrect = correct;
      bs.lastPicked = idx;
      bs.results.push(correct);
      if (correct) {
        bs.correctCount += 1;
        playCorrect(4);
      } else {
        playWrong();
      }
      recordAnswer(state.progress, { nodeIds: step.nodeIds || [] }, state.pack, {
        correct,
        responseMs: 3800,
        nowMs: Date.now()
      });
      state.pendingRipples.push(...(step.nodeIds || []));
      persist();
      renderBoss();
    });
  });

  const nxt = root.querySelector("#btn-boss-next");
  if (nxt) {
    nxt.addEventListener("click", () => {
      if (bs.index + 1 >= bs.steps.length) {
        bs.done = true;
        playVictory();
      } else {
        bs.index += 1;
        bs.answered = false;
      }
      renderBoss();
    });
    nxt.focus();
  }
}

// ====== Dictionary View ======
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
  const grid = document.getElementById("dict-grid");
  const ttsOk = canSpeakGerman();

  const matches = state.pack.nodes.filter((n) => {
    if (secFilter && n.section !== secFilter) return false;
    if (!query) return true;
    return (
      n.lemma.toLowerCase().includes(query) ||
      n.ru.toLowerCase().includes(query) ||
      (n.root || "").toLowerCase().includes(query) ||
      n.example.toLowerCase().includes(query)
    );
  });

  if (matches.length === 0) {
    grid.innerHTML = `<p class="empty-state" style="grid-column:1/-1">Ничего не найдено по запросу «${esc(query)}».</p>`;
    return;
  }

  grid.innerHTML = matches
    .map((n) => {
      const charge = getEffectiveCharge(state.progress[n.id]);
      const vState = getNodeVisualState(n.id, state.progress, state.pack);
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
          <span style="font-size:0.78rem;color:var(--wn-muted)">${stateLabelRu(vState)}</span>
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
        speakGerman(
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

// ====== Bootstrap ======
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
      theme: ["auto", "light", "dark"].includes(savedPrefs.theme) ? savedPrefs.theme : "auto"
    };
  } else {
    state.prefs = { activeChapterId: defaultChapterId, muted: false, theme: "auto" };
  }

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

  // Wire native dialogs
  const nodeDialog = document.getElementById("dialog-node");
  const campDialog = document.getElementById("dialog-campaign");
  wireDialogFallbacks(nodeDialog);
  wireDialogFallbacks(campDialog);

  // Navigation
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      playClick();
      switchView(btn.dataset.view);
    });
  });

  document.getElementById("btn-campaign").addEventListener("click", openCampaignDialog);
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

  // Live OS theme change listener
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      window.dispatchEvent(new Event("themechange"));
    });
  }
  window.addEventListener("themechange", () => {
    if (state.graph) state.graph.refreshTheme();
  });

  // Edge filters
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

  // Dictionary controls
  document.getElementById("dict-search").addEventListener("input", renderDictionary);
  document.getElementById("dict-section").addEventListener("change", renderDictionary);

  function showTransferStatus(message, kind = "ok") {
    const el = document.getElementById("dict-status");
    if (!el) return;
    el.textContent = message;
    el.className = `transfer-status ${kind}`;
    el.hidden = false;
  }

  document.getElementById("btn-export").addEventListener("click", () => {
    const json = exportBackupJSON({ progress: state.progress, meta: state.meta }, state.pack.id);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wortnetz-kapitel-${state.pack.number}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showTransferStatus("Резервная копия JSON сохранена. Её можно загрузить на другом устройстве.", "ok");
    announce("Резервная копия прогресса экспортирована.");
  });

  const resetBtn = document.getElementById("btn-reset");
  const importInput = document.getElementById("input-import");
  document.getElementById("btn-import").addEventListener("click", () => {
    playClick();
    importInput.click();
  });

  importInput.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) {
        throw new Error("Файл слишком большой для резервной копии WortNetz (максимум 2 МБ).");
      }
      const text = await file.text();
      const imported = importBackupJSON(text, {
        validNodeIds: state.nodeMap.keys(),
        expectedChapterId: state.pack.id
      });

      if (state.resetConfirmTimer) {
        clearTimeout(state.resetConfirmTimer);
        state.resetConfirmTimer = null;
        resetBtn.textContent = "Сбросить";
      }

      state.progress = { ...createInitialProgress(state.pack), ...imported.progress };
      state.meta = {
        bestCombo: 1,
        sprintsDone: 0,
        bossBestRank: null,
        bossDone: false,
        muted: state.meta.muted,
        theme: state.meta.theme,
        ...imported.meta
      };

      setMuted(Boolean(state.meta.muted));
      updateSoundButton();
      applyTheme(state.meta.theme || "auto");

      state.sprint = null;
      state.boss = null;
      state.pendingRipples = [];

      await persist();
      if (state.graph) state.graph.setState({ progress: state.progress });
      renderMapHud();
      renderDictionary();

      const stats = computeChapterStats(state.pack, state.progress);
      const msg = `Прогресс восстановлен: открыто ${stats.unlocked} из ${stats.total} слов, узнавание ${stats.recognitionPct}%.`;
      playUnlock();
      showTransferStatus(msg, "ok");
      announce(msg);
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

  // Init Canvas Graph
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

  // Global keyboard shortcuts for Sprint / Boss
  window.addEventListener("keydown", (e) => {
    if (nodeDialog.open || campDialog.open) return;
    if (e.target && ["INPUT", "TEXTAREA", "SELECT"].includes(e.target.tagName)) return;

    if (state.activeView === "sprint" && state.sprint && !state.sprint.done) {
      const ch = state.sprint.items[state.sprint.index];
      if (!state.sprint.answered && ch.mode !== "bug_hunter" && ["1", "2", "3", "4"].includes(e.key)) {
        e.preventDefault();
        submitSprintAnswer(Number(e.key) - 1);
      } else if (state.sprint.answered && e.key === "Enter") {
        e.preventDefault();
        advanceSprint();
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

  // Register SW when served over HTTP(S) (ignore in file/artifact contexts)
  if ("serviceWorker" in navigator && !window.__WORTNETZ_EMBEDDED_DATA__ && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

init().catch((err) => {
  console.error("WortNetz init error:", err);
});
