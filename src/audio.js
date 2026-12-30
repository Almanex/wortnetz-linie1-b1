/**
 * Procedural tactile Web Audio synthesizer + high-quality German (de-DE) TTS + safe mobile haptics.
 * Zero external audio files required; lazy AudioContext init on first user gesture.
 */

let ctx = null;
let masterBus = null;
let muted = false;
let preferredVoiceURI = "";
let germanVoicesCache = [];
let lastTtsIssue = null;
let voiceListenersWired = false;
const voiceChangeSubscribers = [];
let speechToken = 0;
let gapTimerIds = [];

export function setMuted(value) {
  muted = Boolean(value);
}

export function isMuted() {
  return muted;
}

export function triggerHaptic(pattern = 12) {
  if (muted) return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(pattern);
    }
  } catch {
    /* Ignore haptics errors on unsupported devices */
  }
}

function getContextAndBus() {
  if (muted) return null;
  if (typeof window === "undefined") return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!ctx) {
    try {
      ctx = new AudioCtx();
      const gain = ctx.createGain();
      gain.gain.value = 0.85;
      if (typeof ctx.createDynamicsCompressor === "function") {
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -16;
        comp.knee.value = 18;
        comp.ratio.value = 6;
        comp.attack.value = 0.004;
        comp.release.value = 0.12;
        gain.connect(comp);
        comp.connect(ctx.destination);
      } else {
        gain.connect(ctx.destination);
      }
      masterBus = gain;
    } catch {
      return null;
    }
  }
  if (ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  return { c: ctx, dest: masterBus || ctx.destination };
}

function playTone(freq, duration = 0.12, type = "triangle", gainPeak = 0.09, delay = 0, freqEnd = null) {
  const audio = getContextAndBus();
  if (!audio) return;
  const { c, dest } = audio;
  try {
    const start = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    if (freqEnd && freqEnd !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(24, freqEnd), start + duration);
    }
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(gainPeak, start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(start);
    osc.stop(start + duration + 0.025);
  } catch {
    /* Ignore audio scheduling errors in restricted contexts */
  }
}

export function playClick() {
  playTone(760, 0.036, "triangle", 0.06, 0, 230);
  playTone(1520, 0.018, "sine", 0.025, 0, 900);
}

export function playCorrect(combo = 1) {
  const steps = [330, 370, 415.3, 440, 493.88, 554.37, 587.33, 659.25, 739.99, 880];
  const idx = Math.min(steps.length - 1, Math.max(0, combo - 1));
  const base = steps[idx];
  playTone(base, 0.14, "triangle", 0.11, 0);
  playTone(base * 2, 0.19, "sine", 0.055, 0.032);
  if (combo >= 3) {
    playTone(base * 1.25, 0.21, "sine", 0.07, 0.055);
  }
  if (combo >= 5) {
    playTone(base * 1.5, 0.26, "triangle", 0.06, 0.09);
  }
}

export function playOverdrive() {
  const notes = [523.25, 659.25, 783.99, 1046.5];
  notes.forEach((f, i) => {
    playTone(f, 0.18 + i * 0.04, i % 2 === 0 ? "sawtooth" : "triangle", 0.055, i * 0.052);
    playTone(f * 2, 0.14, "sine", 0.035, i * 0.052 + 0.015);
  });
}

export function playMastered() {
  playTone(261.63, 0.34, "triangle", 0.11, 0);
  playTone(523.25, 0.24, "sine", 0.075, 0.04);
  playTone(659.25, 0.26, "sine", 0.07, 0.095);
  playTone(783.99, 0.32, "triangle", 0.075, 0.15);
  playTone(1046.5, 0.44, "sine", 0.08, 0.21);
}

export function playWrong() {
  playTone(215, 0.13, "sawtooth", 0.045, 0, 170);
  playTone(164.81, 0.2, "triangle", 0.075, 0.065, 130);
}

export function playUnlock() {
  playTone(587.33, 0.16, "sine", 0.065, 0);
  playTone(739.99, 0.18, "sine", 0.065, 0.055);
  playTone(880, 0.22, "triangle", 0.07, 0.11);
  playTone(1174.66, 0.3, "sine", 0.06, 0.165);
}

export function playTimeBonus() {
  playTone(880, 0.1, "triangle", 0.08, 0);
  playTone(1318.51, 0.18, "sine", 0.085, 0.07);
}

export function playBossStamp(rank = "S") {
  playTone(125, 0.24, "sine", 0.18, 0, 42);
  playTone(185, 0.18, "triangle", 0.09, 0.01, 70);
  const chord =
    rank === "S"
      ? [392, 523.25, 659.25, 783.99, 1046.5]
      : rank === "A"
        ? [392, 493.88, 587.33, 783.99]
        : [349.23, 440, 523.25];
  chord.forEach((f, idx) => {
    playTone(f, idx === chord.length - 1 ? 0.52 : 0.22, idx % 2 === 0 ? "triangle" : "sine", 0.075, 0.11 + idx * 0.065);
  });
}

export function playVictory() {
  const notes = [392, 523.25, 659.25, 783.99, 1046.5];
  notes.forEach((f, idx) => {
    playTone(f, idx === notes.length - 1 ? 0.48 : 0.17, idx % 2 === 0 ? "triangle" : "sine", 0.085, idx * 0.075);
  });
}

export function playGapBeep() {
  playTone(540, 0.11, "sine", 0.065, 0, 660);
}

/* ====== High-Quality German (de-DE) Web Speech TTS ====== */
function isGermanVoice(voice) {
  if (!voice) return false;
  const lang = String(voice.lang || "").trim();
  const name = String(voice.name || "").trim();
  if (/^ru([-_]|$)/i.test(lang)) return false;
  return /^de([-_]|$)/i.test(lang) || /\b(deutsch|german)\b/i.test(name);
}

function rankGermanVoice(voice) {
  let score = 0;
  const lang = String(voice.lang || "").toLowerCase();
  const name = String(voice.name || "").toLowerCase();
  if (/natural|online|google deutsch|premium|enhanced|siri/.test(name)) score += 50;
  if (lang === "de-de" || lang === "de_de") score += 30;
  else if (lang.startsWith("de")) score += 18;
  if (/katja|conrad|amala|killian|anna|helena|petra|stefan|markus|vicki/.test(name)) score += 15;
  if (voice.localService === false && /google|microsoft/.test(name)) score += 8;
  return score;
}

function refreshGermanVoices() {
  if (!canSpeakGerman()) {
    germanVoicesCache = [];
    return germanVoicesCache;
  }
  try {
    const all = window.speechSynthesis.getVoices?.() || [];
    germanVoicesCache = all.filter(isGermanVoice).sort((a, b) => rankGermanVoice(b) - rankGermanVoice(a));
  } catch {
    germanVoicesCache = [];
  }
  return germanVoicesCache;
}

function ensureVoiceListener() {
  if (voiceListenersWired || !canSpeakGerman()) return;
  voiceListenersWired = true;
  refreshGermanVoices();
  const handler = () => {
    const list = refreshGermanVoices();
    for (const fn of voiceChangeSubscribers) {
      try {
        fn(list);
      } catch {
        /* Ignore listener errors */
      }
    }
  };
  try {
    if (typeof window.speechSynthesis.addEventListener === "function") {
      window.speechSynthesis.addEventListener("voiceschanged", handler);
    } else if ("onvoiceschanged" in window.speechSynthesis) {
      window.speechSynthesis.onvoiceschanged = handler;
    }
  } catch {
    /* Ignore restricted environments */
  }
}

export function canSpeakGerman() {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

export function getGermanVoices() {
  ensureVoiceListener();
  return refreshGermanVoices().slice();
}

export function getPreferredVoiceURI() {
  return preferredVoiceURI;
}

export function setPreferredVoiceURI(uri) {
  preferredVoiceURI = typeof uri === "string" ? uri : "";
}

export function onGermanVoicesChanged(fn) {
  if (typeof fn !== "function") return;
  ensureVoiceListener();
  voiceChangeSubscribers.push(fn);
}

export function getLastTtsIssue() {
  return lastTtsIssue;
}

export function cleanGermanSpeechText(text) {
  return String(text || "")
    .replace(/[„“"]/g, "")
    .replace(/\((?:Sg\.|Pl\.|¨|¨e|¨er|–|-e|-en|-n|-s)\)/gi, "")
    .replace(/\s*\/\s*/g, ", ")
    .replace(/\bjdm\./gi, "jemandem")
    .replace(/\betw\./gi, "etwas")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function clearGapTimers() {
  for (const id of gapTimerIds) clearTimeout(id);
  gapTimerIds = [];
}

export function stopGermanSpeech() {
  speechToken += 1;
  clearGapTimers();
  if (!canSpeakGerman()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* Ignore restricted environments */
  }
}

function selectGermanVoice() {
  const allVoices = window.speechSynthesis.getVoices?.() || [];
  const deVoices = refreshGermanVoices();
  if (allVoices.length > 0 && deVoices.length === 0) {
    lastTtsIssue = "no_de_voice";
    return { blocked: true, voice: null };
  }
  const voice =
    (preferredVoiceURI && deVoices.find((v) => v.voiceURI === preferredVoiceURI)) ||
    deVoices[0] ||
    null;
  return { blocked: false, voice };
}

function speakSegment(cleaned, { voice, rate = 0.95, token, onDone = null }) {
  const utter = new SpeechSynthesisUtterance(cleaned);
  utter.lang = voice?.lang || "de-DE";
  utter.rate = rate;
  if (voice) utter.voice = voice;

  let finished = false;
  const estMs = Math.max(1800, Math.min(9000, cleaned.length * 105 + 1100));
  let fallbackId = null;
  const done = () => {
    if (finished) return;
    finished = true;
    if (fallbackId) clearTimeout(fallbackId);
    if (token === speechToken && typeof onDone === "function") {
      onDone();
    }
  };
  utter.onend = done;
  utter.onerror = done;
  fallbackId = setTimeout(done, estMs);
  gapTimerIds.push(fallbackId);
  window.speechSynthesis.speak(utter);
}

export function speakGerman(text, options = {}) {
  const { rate = 0.95, onEnd = null } = options || {};
  if (!canSpeakGerman() || !text) {
    lastTtsIssue = "unavailable";
    return false;
  }
  ensureVoiceListener();
  const cleaned = cleanGermanSpeechText(text);
  if (!cleaned) return false;
  try {
    const { blocked, voice } = selectGermanVoice();
    if (blocked) return false;
    stopGermanSpeech();
    const token = speechToken;
    lastTtsIssue = null;
    speakSegment(cleaned, { voice, rate, token, onDone: onEnd });
    return true;
  } catch {
    lastTtsIssue = "error";
    return false;
  }
}

export function speakGermanWithGap(sentence, options = {}) {
  const { rate = 0.95, onEnd = null } = options || {};
  if (!canSpeakGerman() || !sentence) {
    lastTtsIssue = "unavailable";
    return false;
  }
  if (!/_{2,}/.test(sentence)) {
    return speakGerman(sentence, options);
  }
  ensureVoiceListener();
  const parts = String(sentence).split(/_{2,}/);
  const before = cleanGermanSpeechText(parts[0] || "");
  const after = cleanGermanSpeechText(parts.slice(1).join(" "));
  if (!before && !after) return false;

  try {
    const { blocked, voice } = selectGermanVoice();
    if (blocked) return false;
    stopGermanSpeech();
    const token = speechToken;
    lastTtsIssue = null;

    const finishAfterBeep = () => {
      if (token !== speechToken) return;
      playGapBeep();
      const tAfter = setTimeout(() => {
        if (token !== speechToken) return;
        if (after) {
          speakSegment(after, { voice, rate, token, onDone: onEnd });
        } else if (typeof onEnd === "function") {
          onEnd();
        }
      }, 230);
      gapTimerIds.push(tAfter);
    };

    if (before) {
      speakSegment(before, {
        voice,
        rate,
        token,
        onDone: () => {
          const tPre = setTimeout(finishAfterBeep, 110);
          gapTimerIds.push(tPre);
        }
      });
    } else {
      finishAfterBeep();
    }
    return true;
  } catch {
    lastTtsIssue = "error";
    return false;
  }
}

if (typeof window !== "undefined") {
  ensureVoiceListener();
}

/* ====== German Speech Recognition (Shadowing / Sprechen) ====== */
let activeRecognition = null;

export function canRecognizeGerman() {
  return typeof window !== "undefined" && Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
}

export function stopGermanRecognition() {
  if (!activeRecognition) return;
  const rec = activeRecognition;
  activeRecognition = null;
  try {
    rec.abort();
  } catch {
    try {
      rec.stop();
    } catch {
      /* Ignore stop errors */
    }
  }
}

export function listenGermanSpeech({ onResult, onEnd, onError } = {}) {
  if (!canRecognizeGerman()) {
    if (typeof onError === "function") onError("unsupported");
    return false;
  }
  stopGermanSpeech();
  stopGermanRecognition();
  try {
    const RecCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new RecCtor();
    rec.lang = "de-DE";
    rec.interimResults = false;
    rec.maxAlternatives = 3;
    rec.continuous = false;
    activeRecognition = rec;
    let settled = false;

    rec.onresult = (event) => {
      if (settled) return;
      settled = true;
      const alts = [];
      const res0 = event.results?.[0];
      if (res0) {
        for (let i = 0; i < res0.length; i++) {
          const t = String(res0[i]?.transcript || "").trim();
          if (t) alts.push(t);
        }
      }
      if (typeof onResult === "function") onResult(alts);
    };
    rec.onerror = (event) => {
      if (settled) return;
      settled = true;
      const code = event?.error || "error";
      if (typeof onError === "function") onError(code);
    };
    rec.onend = () => {
      if (activeRecognition === rec) activeRecognition = null;
      if (typeof onEnd === "function") onEnd(settled);
    };
    rec.start();
    return true;
  } catch {
    activeRecognition = null;
    if (typeof onError === "function") onError("error");
    return false;
  }
}


