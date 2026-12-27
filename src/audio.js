/**
 * Procedural tactile Web Audio synthesizer + safe Web Speech German TTS.
 * Zero external audio files required; lazy AudioContext init on first user gesture.
 */

let ctx = null;
let muted = false;

export function setMuted(value) {
  muted = Boolean(value);
}

export function isMuted() {
  return muted;
}

function getContext() {
  if (muted) return null;
  if (typeof window === "undefined") return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!ctx) {
    try {
      ctx = new AudioCtx();
    } catch {
      return null;
    }
  }
  if (ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }
  return ctx;
}

function playTone(freq, duration = 0.11, type = "triangle", gainPeak = 0.09, delay = 0) {
  const c = getContext();
  if (!c) return;
  try {
    const start = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, start);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(gainPeak, start + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(start);
    osc.stop(start + duration + 0.02);
  } catch {
    // Ignore audio scheduling errors in restricted contexts
  }
}

export function playClick() {
  playTone(520, 0.045, "sine", 0.04);
}

export function playCorrect(combo = 1) {
  // Pentatonic scale ascending with combo multiplier
  const roots = [392, 440, 493.88, 587.33, 659.25];
  const base = roots[Math.min(roots.length - 1, Math.max(0, combo - 1))];
  playTone(base, 0.12, "triangle", 0.085, 0);
  playTone(base * 1.25, 0.18, "sine", 0.075, 0.055);
  if (combo >= 3) {
    playTone(base * 1.5, 0.22, "sine", 0.065, 0.11);
  }
}

export function playWrong() {
  playTone(210, 0.13, "sine", 0.07, 0);
  playTone(175, 0.16, "triangle", 0.055, 0.06);
}

export function playUnlock() {
  playTone(523.25, 0.15, "sine", 0.06, 0);
  playTone(659.25, 0.15, "sine", 0.06, 0.065);
  playTone(783.99, 0.25, "triangle", 0.065, 0.13);
}

export function playVictory() {
  const notes = [392, 523.25, 659.25, 783.99, 1046.5];
  notes.forEach((f, idx) => {
    playTone(f, idx === notes.length - 1 ? 0.42 : 0.16, idx % 2 === 0 ? "triangle" : "sine", 0.08, idx * 0.08);
  });
}

export function canSpeakGerman() {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";
}

export function speakGerman(text) {
  if (!canSpeakGerman() || !text) return false;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = "de-DE";
    utter.rate = 0.94;
    const voices = window.speechSynthesis.getVoices?.() || [];
    const deVoice = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith("de"));
    if (deVoice) utter.voice = deVoice;
    window.speechSynthesis.speak(utter);
    return true;
  } catch {
    return false;
  }
}
