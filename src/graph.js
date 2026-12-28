/**
 * Custom HiDPI HTML5 <canvas> Lexical Constellation Map for WortNetz.
 * Zero external libraries: deterministic biome clustering + force relaxation,
 * animated Fog-of-War, pan/zoom/pinch, hover tooltips, click inspection,
 * ripple waves on newly unlocked nodes, and live theme synchronization.
 */

import { buildAdjacency, getEffectiveCharge, getNodeVisualState } from "./matchmaker.js";

function readCssVar(styles, name, fallback) {
  const val = styles.getPropertyValue(name)?.trim();
  return val || fallback;
}

let colorProbeEl = null;
function resolveCanvasColor(cssValue, fallback) {
  if (!cssValue) return fallback;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(cssValue) || /^rgba?\(/i.test(cssValue)) {
    return cssValue;
  }
  try {
    if (!colorProbeEl && typeof document !== "undefined" && document.body) {
      colorProbeEl = document.createElement("span");
      colorProbeEl.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;inline-size:0;block-size:0;";
      document.body.appendChild(colorProbeEl);
    }
    if (colorProbeEl) {
      colorProbeEl.style.color = "";
      colorProbeEl.style.color = cssValue;
      const computed = getComputedStyle(colorProbeEl).color;
      if (computed && (computed.startsWith("rgb") || computed.startsWith("#"))) {
        return computed;
      }
    }
  } catch {
    // Fallback below
  }
  return fallback;
}

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

export class LexicalGraph {
  constructor(canvas, pack, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.pack = pack;
    this.adj = buildAdjacency(pack);
    this.onNodeClick = options.onNodeClick || (() => {});
    this.onHoverChange = options.onHoverChange || (() => {});

    this.progress = {};
    this.edgeFilter = "all";
    this.sectionFilter = null;
    this.hoveredId = null;
    this.selectedId = null;

    // World space layout (centered around 0,0)
    this.positions = new Map();
    this.sectionCenters = new Map();
    this.nodeRadii = new Map();

    // Camera state
    this.camX = 0;
    this.camY = 0;
    this.zoom = 1;
    this.targetCamX = 0;
    this.targetCamY = 0;
    this.targetZoom = 1;

    // Interaction state
    this.pointers = new Map();
    this.isDragging = false;
    this.dragMoved = false;
    this.lastPinchDist = null;
    this.downPoint = null;

    // Effects
    this.ripples = [];
    this.edgePulses = [];
    this.particles = [];
    this.animFrame = null;
    this.reducedMotion = false;

    this.theme = this._readTheme();
    this._computeLayout();
    this._bindEvents();
    this.resize();
    this.fitView(true);
    this._startLoop();
  }

  _readTheme() {
    const cs = getComputedStyle(document.documentElement);
    const override = document.documentElement.getAttribute("data-theme");
    const isLight =
      override === "light"
        ? true
        : override === "dark"
          ? false
          : document.documentElement.classList.contains("light") ||
            (!document.documentElement.classList.contains("dark") &&
              window.matchMedia &&
              !window.matchMedia("(prefers-color-scheme: dark)").matches);

    const rc = (varName, fb) => resolveCanvasColor(readCssVar(cs, varName, fb), fb);

    return {
      isLight,
      bg: rc("--wn-canvas-bg", isLight ? "#F7F5F0" : "#121417"),
      card: rc("--wn-surface", isLight ? "#FFFFFF" : "#1B1E23"),
      fg: rc("--wn-fg", isLight ? "#17191C" : "#F2F0EB"),
      muted: rc("--wn-muted", isLight ? "#5B626E" : "#9AA2AE"),
      border: rc("--wn-border", isLight ? "#DDD8CE" : "#2D323B"),
      primary: rc("--wn-primary", isLight ? "#C86406" : "#F59E0B"),
      success: rc("--wn-success", isLight ? "#0F766E" : "#2DD4BF"),
      warning: rc("--wn-warning", isLight ? "#B45309" : "#FBBF24"),
      error: rc("--wn-error", isLight ? "#BE123C" : "#FB7185"),
      edgeBase: isLight ? "rgba(23,25,28,0.10)" : "rgba(242,240,235,0.12)",
      fogNode: isLight ? "rgba(91,98,110,0.22)" : "rgba(154,162,174,0.22)",
      fogRing: isLight ? "rgba(91,98,110,0.36)" : "rgba(154,162,174,0.34)",
      biomeColors: [
        rc("--wn-c1", isLight ? "#0369A1" : "#38BDF8"),
        rc("--wn-c2", isLight ? "#BE123C" : "#FB7185"),
        rc("--wn-c3", isLight ? "#B45309" : "#FBBF24"),
        rc("--wn-c4", isLight ? "#0F766E" : "#2DD4BF"),
        rc("--wn-c5", isLight ? "#1D4ED8" : "#60A5FA"),
        rc("--wn-c6", isLight ? "#4D7C0F" : "#A3E635"),
        rc("--wn-c7", isLight ? "#7C3AED" : "#C084FC")
      ]
    };
  }

  refreshTheme() {
    this.theme = this._readTheme();
    this.render();
  }

  _computeLayout() {
    this.positions.clear();
    this.sectionCenters.clear();
    this.nodeRadii.clear();

    const sections = this.pack.sections;
    const secIdxMap = new Map(sections.map((s, i) => [s.id, i]));
    const secNodes = new Map(sections.map((s) => [s.id, []]));
    for (const n of this.pack.nodes) {
      secNodes.get(n.section)?.push(n);
    }

    // Place biomes in an airy constellation ring scaled to node/section count
    const ringRadius = sections.length > 6 || this.pack.nodes.length > 80 ? 540 : 440;
    sections.forEach((s, i) => {
      const list = secNodes.get(s.id) || [];
      const angle = (i / sections.length) * Math.PI * 2 - Math.PI * 0.68;
      const dist = list.length >= 18 ? ringRadius * 1.14 : list.length <= 6 ? ringRadius * 0.86 : ringRadius * 0.98;
      const cx = Math.cos(angle) * dist;
      const cy = Math.sin(angle) * dist * 0.74;
      this.sectionCenters.set(s.id, {
        x: cx,
        y: cy,
        minY: cy - 90,
        radius: 130,
        colorIdx: i % this.theme.biomeColors.length,
        title: s.shortTitle
      });

      list.forEach((node, j) => {
        const subAngle = (j / Math.max(1, list.length)) * Math.PI * 2 + i * 0.45;
        const shell = node.starter ? 14 : list.length > 14 ? (j % 2 === 0 ? 96 : 162) : 78 + (j % 2) * 44;
        const jitterX = (hashStr(node.id + "x") - 0.5) * 30;
        const jitterY = (hashStr(node.id + "y") - 0.5) * 30;
        this.positions.set(node.id, {
          x: cx + Math.cos(subAngle) * shell + jitterX,
          y: cy + Math.sin(subAngle) * shell + jitterY,
          vx: 0,
          vy: 0,
          secIdx: secIdxMap.get(s.id) ?? 0
        });
        const deg = (this.adj.get(node.id) || []).length;
        this.nodeRadii.set(node.id, node.starter ? 15 : 9.5 + Math.min(4.5, deg * 0.8));
      });
    });

    // Deterministic force relaxation (110 iterations) for clean non-overlapping constellations
    const nodes = this.pack.nodes;
    const edges = this.pack.edges;

    for (let iter = 0; iter < 110; iter++) {
      const temp = 1 - iter / 120;

      for (let i = 0; i < nodes.length; i++) {
        const a = this.positions.get(nodes[i].id);
        for (let j = i + 1; j < nodes.length; j++) {
          const b = this.positions.get(nodes[j].id);
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distSq = dx * dx + dy * dy + 0.01;
          const dist = Math.sqrt(distSq);
          const sameSec = nodes[i].section === nodes[j].section;
          const minDist = sameSec ? 82 : 112;
          if (dist < 220) {
            const force = ((minDist * minDist) / distSq) * 0.82;
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            a.vx -= fx;
            a.vy -= fy;
            b.vx += fx;
            b.vy += fy;
          }
        }
      }

      for (const e of edges) {
        const a = this.positions.get(e.source);
        const b = this.positions.get(e.target);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const sameSec = a.secIdx === b.secIdx;
        const targetLen = sameSec ? 92 : 260;
        const k = sameSec ? 0.04 : 0.006;
        const pull = (dist - targetLen) * k;
        const fx = (dx / dist) * pull;
        const fy = (dy / dist) * pull;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      for (const n of nodes) {
        const p = this.positions.get(n.id);
        const c = this.sectionCenters.get(n.section);
        p.vx += (c.x - p.x) * 0.025;
        p.vy += (c.y - p.y) * 0.025;

        const maxStep = 14 * temp + 1.5;
        const speed = Math.sqrt(p.vx * p.vx + p.vy * p.vy);
        if (speed > maxStep) {
          p.vx = (p.vx / speed) * maxStep;
          p.vy = (p.vy / speed) * maxStep;
        }
        p.x += p.vx;
        p.y += p.vy;
        p.vx *= 0.62;
        p.vy *= 0.62;
      }
    }

    // Recompute biome visual centroids, top edge, and halo radius
    for (const s of sections) {
      const members = nodes.filter((n) => n.section === s.id);
      let sx = 0, sy = 0, minY = Infinity;
      for (const m of members) {
        const p = this.positions.get(m.id);
        sx += p.x;
        sy += p.y;
        if (p.y < minY) minY = p.y;
      }
      const cx = sx / Math.max(1, members.length);
      const cy = sy / Math.max(1, members.length);
      let maxR = 80;
      for (const m of members) {
        const p = this.positions.get(m.id);
        maxR = Math.max(maxR, Math.hypot(p.x - cx, p.y - cy) + 34);
      }
      const prev = this.sectionCenters.get(s.id);
      prev.x = cx;
      prev.y = cy;
      prev.minY = minY;
      prev.radius = maxR;
    }
  }

  setState({ progress, edgeFilter, sectionFilter, selectedId }) {
    if (progress) this.progress = progress;
    if (edgeFilter !== undefined) this.edgeFilter = edgeFilter;
    if (sectionFilter !== undefined) this.sectionFilter = sectionFilter;
    if (selectedId !== undefined) this.selectedId = selectedId;
    this.render();
  }

  setPack(pack, progress = {}) {
    this.pack = pack;
    this.adj = buildAdjacency(pack);
    this.progress = progress;
    this.edgeFilter = "all";
    this.sectionFilter = null;
    this.hoveredId = null;
    this.selectedId = null;
    this.ripples = [];
    this.edgePulses = [];
    this.particles = [];
    this._computeLayout();
    this.fitView(true);
    this.render();
  }

  triggerRipples(nodeIds) {
    const now = performance.now();
    for (const id of nodeIds || []) {
      const pos = this.positions.get(id);
      if (pos) {
        this.ripples.push({ x: pos.x, y: pos.y, start: now, duration: 1500 });
      }
    }
  }

  focusNodes(nodeIds) {
    const targetIds = new Set();
    const unique = [...new Set(nodeIds || [])].filter((id) => this.positions.has(id));
    if (unique.length === 0) return;
    for (const id of unique) targetIds.add(id);
    if (unique.length <= 2) {
      for (const id of unique) {
        for (const { neighbor } of this.adj.get(id) || []) {
          if (this.positions.has(neighbor)) targetIds.add(neighbor);
        }
      }
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const id of targetIds) {
      const p = this.positions.get(id);
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    const w = this.width || 800;
    const h = this.height || 520;
    const pad = 170;
    const zx = w / Math.max(240, maxX - minX + pad);
    const zy = h / Math.max(240, maxY - minY + pad);
    this.targetZoom = Math.max(0.62, Math.min(1.32, Math.min(zx, zy)));
    this.targetCamX = (minX + maxX) / 2;
    this.targetCamY = (minY + maxY) / 2;
  }

  triggerClusterReveal({ nodeIds = [], litEdges = [], masteredIds = [] } = {}) {
    const uniqueNodes = [...new Set(nodeIds)].filter((id) => this.positions.has(id));
    const masteredSet = new Set(masteredIds || []);
    const now = performance.now();

    this.triggerRipples(uniqueNodes);
    if (this.reducedMotion) return;

    if (uniqueNodes.length > 0) {
      this.focusNodes(uniqueNodes);
    }

    const seenEdgeKeys = new Set();
    let pulseIdx = 0;
    for (const e of litEdges || []) {
      const key = `${e.source}->${e.target}`;
      if (seenEdgeKeys.has(key)) continue;
      if (!this.positions.has(e.source) || !this.positions.has(e.target)) continue;
      seenEdgeKeys.add(key);
      this.edgePulses.push({
        source: e.source,
        target: e.target,
        start: now + Math.min(9, pulseIdx) * 90,
        duration: 850
      });
      pulseIdx += 1;
    }

    for (const id of uniqueNodes.slice(0, 12)) {
      const pos = this.positions.get(id);
      const isMastered = masteredSet.has(id);
      const color = isMastered ? this.theme.warning : this.theme.success;
      const count = isMastered ? 18 : 12;
      for (let i = 0; i < count; i++) {
        const ang = (Math.PI * 2 * i) / count + (hashStr(id + i) - 0.5) * 0.35;
        const speed = (isMastered ? 2.1 : 1.5) + hashStr(id + "s" + i) * 1.9;
        this.particles.push({
          x: pos.x,
          y: pos.y,
          vx: Math.cos(ang) * speed,
          vy: Math.sin(ang) * speed,
          size: isMastered ? 3.2 : 2.5,
          color,
          start: now + hashStr(id + "d" + i) * 140,
          duration: 780 + hashStr(id + "t" + i) * 420
        });
      }
    }
  }

  focusSection(sectionId) {
    if (!sectionId) {
      this.fitView(false);
      return;
    }
    const members = this.pack.nodes.filter((n) => n.section === sectionId);
    if (members.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const m of members) {
      const p = this.positions.get(m.id);
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    const w = this.width || 600;
    const h = this.height || 450;
    const pad = 120;
    const zx = w / Math.max(180, maxX - minX + pad);
    const zy = h / Math.max(180, maxY - minY + pad);
    this.targetZoom = Math.max(0.55, Math.min(1.6, Math.min(zx, zy)));
    this.targetCamX = (minX + maxX) / 2;
    this.targetCamY = (minY + maxY) / 2;
  }

  fitView(immediate = false) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of this.positions.values()) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }
    for (const c of this.sectionCenters.values()) {
      minY = Math.min(minY, (c.minY ?? c.y) - 68);
    }
    const w = this.width || 800;
    const h = this.height || 520;
    const padX = w < 520 ? 96 : 160;
    const padY = w < 520 ? 110 : 120;
    const zx = w / Math.max(300, maxX - minX + padX);
    const zy = h / Math.max(300, maxY - minY + padY);
    this.targetZoom = Math.max(0.32, Math.min(1.25, Math.min(zx, zy)));
    this.targetCamX = (minX + maxX) / 2;
    this.targetCamY = (minY + maxY) / 2;
    if (immediate) {
      this.zoom = this.targetZoom;
      this.camX = this.targetCamX;
      this.camY = this.targetCamY;
    }
  }

  zoomBy(factor) {
    this.targetZoom = Math.max(0.28, Math.min(2.6, this.targetZoom * factor));
  }

  resize() {
    const rect = this.canvas.parentElement?.getBoundingClientRect();
    const w = Math.max(260, Math.floor(rect?.width || window.innerWidth));
    const h = Math.max(300, Math.floor(rect?.height || 460));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.width = w;
    this.height = h;
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.render();
  }

  screenToWorld(sx, sy) {
    return {
      x: (sx - this.width / 2) / this.zoom + this.camX,
      y: (sy - this.height / 2) / this.zoom + this.camY
    };
  }

  hitTest(sx, sy) {
    const pt = this.screenToWorld(sx, sy);
    let best = null;
    let bestDist = Infinity;
    for (const n of this.pack.nodes) {
      const p = this.positions.get(n.id);
      const r = (this.nodeRadii.get(n.id) || 10) + 12 / Math.max(0.6, this.zoom);
      const d = Math.hypot(pt.x - p.x, pt.y - p.y);
      if (d <= r && d < bestDist) {
        best = n;
        bestDist = d;
      }
    }
    return best;
  }

  _bindEvents() {
    this.ro = new ResizeObserver(() => this.resize());
    if (this.canvas.parentElement) this.ro.observe(this.canvas.parentElement);

    this.onReducedMotion = () => {
      this.reducedMotion = Boolean(
        window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    };
    this.onReducedMotion();

    this.canvas.addEventListener("pointerdown", (e) => {
      this.canvas.setPointerCapture(e.pointerId);
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      this.pointers.set(e.pointerId, { x, y });
      if (this.pointers.size === 1) {
        this.isDragging = true;
        this.dragMoved = false;
        this.downPoint = { x, y };
      } else if (this.pointers.size === 2) {
        const pts = [...this.pointers.values()];
        this.lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      }
    });

    this.canvas.addEventListener("pointermove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      if (this.pointers.has(e.pointerId)) {
        const prev = this.pointers.get(e.pointerId);
        this.pointers.set(e.pointerId, { x, y });

        if (this.pointers.size === 2) {
          const pts = [...this.pointers.values()];
          const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
          if (this.lastPinchDist && dist > 10) {
            const ratio = dist / this.lastPinchDist;
            this.targetZoom = Math.max(0.35, Math.min(2.6, this.targetZoom * ratio));
            this.zoom = this.targetZoom;
          }
          this.lastPinchDist = dist;
          this.dragMoved = true;
          return;
        }

        if (this.isDragging) {
          const dx = x - prev.x;
          const dy = y - prev.y;
          if (this.downPoint && Math.hypot(x - this.downPoint.x, y - this.downPoint.y) > 5) {
            this.dragMoved = true;
          }
          this.camX -= dx / this.zoom;
          this.camY -= dy / this.zoom;
          this.targetCamX = this.camX;
          this.targetCamY = this.camY;
          return;
        }
      }

      const hit = this.hitTest(x, y);
      const nextHover = hit ? hit.id : null;
      if (nextHover !== this.hoveredId) {
        this.hoveredId = nextHover;
        this.canvas.style.cursor = hit ? "pointer" : "grab";
        this.onHoverChange(hit, { x, y });
      } else if (hit) {
        this.onHoverChange(hit, { x, y });
      }
    });

    const endPointer = (e) => {
      if (this.pointers.has(e.pointerId)) {
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        this.pointers.delete(e.pointerId);
        if (this.pointers.size < 2) this.lastPinchDist = null;
        if (this.pointers.size === 0) {
          if (this.isDragging && !this.dragMoved) {
            const hit = this.hitTest(x, y);
            if (hit) this.onNodeClick(hit);
          }
          this.isDragging = false;
        }
      }
    };

    this.canvas.addEventListener("pointerup", endPointer);
    this.canvas.addEventListener("pointercancel", endPointer);
    this.canvas.addEventListener("pointerleave", () => {
      this.hoveredId = null;
      this.onHoverChange(null, { x: 0, y: 0 });
    });

    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const before = this.screenToWorld(mx, my);
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        this.targetZoom = Math.max(0.35, Math.min(2.6, this.targetZoom * factor));
        this.zoom = this.targetZoom;
        const after = this.screenToWorld(mx, my);
        this.camX += before.x - after.x;
        this.camY += before.y - after.y;
        this.targetCamX = this.camX;
        this.targetCamY = this.camY;
      },
      { passive: false }
    );
  }

  _startLoop() {
    const tick = (now) => {
      const lerp = this.reducedMotion ? 1 : 0.16;
      this.camX += (this.targetCamX - this.camX) * lerp;
      this.camY += (this.targetCamY - this.camY) * lerp;
      this.zoom += (this.targetZoom - this.zoom) * lerp;
      this.render(now);
      this.animFrame = requestAnimationFrame(tick);
    };
    this.animFrame = requestAnimationFrame(tick);
  }

  destroy() {
    if (this.animFrame) cancelAnimationFrame(this.animFrame);
    if (this.ro) this.ro.disconnect();
  }

  render(now = performance.now()) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (!w || !h) return;

    const theme = this.theme;
    const nowMs = Date.now();
    const pulse = this.reducedMotion ? 0.5 : (Math.sin(now / 520) + 1) / 2;

    // 1. Clean tinted background (radial soft glow, no grid/mesh)
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2, h / 2);
    ctx.scale(this.zoom, this.zoom);
    ctx.translate(-this.camX, -this.camY);

    // Compute node visual states once per frame
    const stateMap = new Map();
    const chargeMap = new Map();
    for (const n of this.pack.nodes) {
      stateMap.set(n.id, getNodeVisualState(n.id, this.progress, this.pack, nowMs, this.adj));
      chargeMap.set(n.id, getEffectiveCharge(this.progress[n.id], nowMs));
    }

    // 2. Soft biome halos
    const secCounts = new Map();
    this.pack.sections.forEach((s, idx) => {
      const center = this.sectionCenters.get(s.id);
      const dimmed = this.sectionFilter && this.sectionFilter !== s.id;
      const col = theme.biomeColors[idx % theme.biomeColors.length];
      const haloR = Math.max(130, center.radius || 160);
      ctx.save();
      ctx.globalAlpha = dimmed ? 0.04 : 0.09;
      const grad = ctx.createRadialGradient(center.x, center.y, 18, center.x, center.y, haloR);
      grad.addColorStop(0, col);
      grad.addColorStop(1, "transparent");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(center.x, center.y, haloR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      secCounts.set(s.id, { x: center.x, minY: center.minY, title: s.shortTitle, col, dimmed });
    });

    // 3. Edges
    const activeFocusId = this.hoveredId || this.selectedId;
    for (const e of this.pack.edges) {
      if (this.edgeFilter !== "all" && e.type !== this.edgeFilter) continue;

      const a = this.positions.get(e.source);
      const b = this.positions.get(e.target);
      const sa = stateMap.get(e.source);
      const sb = stateMap.get(e.target);
      const aUnlocked = sa === "mastered" || sa === "learning" || sa === "fading";
      const bUnlocked = sb === "mastered" || sb === "learning" || sb === "fading";
      const touchesHover = activeFocusId && (e.source === activeFocusId || e.target === activeFocusId);

      const nodeA = this.pack.nodes.find((x) => x.id === e.source);
      const nodeB = this.pack.nodes.find((x) => x.id === e.target);
      const secDim =
        this.sectionFilter &&
        nodeA?.section !== this.sectionFilter &&
        nodeB?.section !== this.sectionFilter;

      ctx.save();
      if (touchesHover) {
        ctx.strokeStyle =
          e.type === "root"
            ? theme.primary
            : e.type === "collocation"
              ? theme.success
              : e.type === "confusable"
                ? theme.error
                : theme.fg;
        ctx.lineWidth = 2.4;
        ctx.globalAlpha = 0.92;
      } else if (aUnlocked && bUnlocked) {
        ctx.strokeStyle =
          e.type === "root"
            ? theme.primary
            : e.type === "collocation"
              ? theme.success
              : e.type === "confusable"
                ? theme.error
                : theme.muted;
        ctx.lineWidth = 1.65;
        ctx.globalAlpha = secDim ? 0.14 : 0.62;
      } else if (aUnlocked || bUnlocked) {
        ctx.strokeStyle = theme.muted;
        ctx.setLineDash([4, 4]);
        ctx.lineWidth = 1.1;
        ctx.globalAlpha = secDim ? 0.08 : 0.34;
      } else {
        ctx.strokeStyle = theme.edgeBase;
        ctx.lineWidth = 0.9;
        ctx.globalAlpha = secDim ? 0.05 : 0.38;
      }

      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.restore();
    }

    // 4. Ripple animations, edge energy comets & burst particles for newly unlocked nodes
    this.ripples = this.ripples.filter((r) => now - r.start < r.duration);
    for (const r of this.ripples) {
      const t = (now - r.start) / r.duration;
      const rad = 14 + t * 58;
      ctx.save();
      ctx.strokeStyle = theme.success;
      ctx.lineWidth = 2.5 * (1 - t);
      ctx.globalAlpha = (1 - t) * 0.85;
      ctx.beginPath();
      ctx.arc(r.x, r.y, rad, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    this.edgePulses = this.edgePulses.filter((ep) => now - ep.start < ep.duration);
    for (const ep of this.edgePulses) {
      if (now < ep.start) continue;
      const a = this.positions.get(ep.source);
      const b = this.positions.get(ep.target);
      if (!a || !b) continue;
      const t = Math.min(1, (now - ep.start) / ep.duration);
      const px = a.x + (b.x - a.x) * t;
      const py = a.y + (b.y - a.y) * t;
      ctx.save();
      ctx.strokeStyle = theme.primary;
      ctx.lineWidth = 3 * (1 - t * 0.5);
      ctx.globalAlpha = (1 - t * 0.65) * 0.85;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(px, py);
      ctx.stroke();
      ctx.fillStyle = theme.warning;
      ctx.globalAlpha = (1 - t * 0.4) * 0.95;
      ctx.beginPath();
      ctx.arc(px, py, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    this.particles = this.particles.filter((pt) => now - pt.start < pt.duration);
    for (const pt of this.particles) {
      if (now < pt.start) continue;
      const t = Math.min(1, (now - pt.start) / pt.duration);
      const ease = 1 - Math.pow(1 - t, 2.2);
      const dist = ease * 36;
      const px = pt.x + pt.vx * dist;
      const py = pt.y + pt.vy * dist;
      ctx.save();
      ctx.fillStyle = pt.color;
      ctx.globalAlpha = (1 - t) * 0.9;
      ctx.beginPath();
      ctx.arc(px, py, pt.size * (1 - t * 0.45), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 5. Nodes (circles & rings first so labels sit cleanly above)
    const nodeSecIndex = new Map(this.pack.sections.map((s, i) => [s.id, i]));
    const labelCandidates = [];

    for (const n of this.pack.nodes) {
      const p = this.positions.get(n.id);
      const r = this.nodeRadii.get(n.id) || 10;
      const state = stateMap.get(n.id);
      const charge = chargeMap.get(n.id);
      const secCol = theme.biomeColors[(nodeSecIndex.get(n.section) || 0) % theme.biomeColors.length];
      const secDim = this.sectionFilter && n.section !== this.sectionFilter;
      const isHovered = this.hoveredId === n.id || this.selectedId === n.id;

      ctx.save();
      ctx.globalAlpha = secDim && !isHovered ? 0.2 : 1;

      if (state === "fog") {
        ctx.fillStyle = theme.fogNode;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 0.72, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = theme.fogRing;
        ctx.lineWidth = 1;
        ctx.stroke();
      } else if (state === "frontier") {
        ctx.strokeStyle = secCol;
        ctx.globalAlpha *= 0.28 + pulse * 0.26;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 4 + pulse * 2.5, 0, Math.PI * 2);
        ctx.stroke();

        ctx.globalAlpha = secDim && !isHovered ? 0.2 : 0.92;
        ctx.fillStyle = theme.card;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r * 0.92, 0, Math.PI * 2);
        ctx.fill();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = secCol;
        ctx.lineWidth = 1.75;
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (state === "learning" || state === "fading") {
        const ringColor = state === "fading" ? theme.warning : theme.primary;
        if (state === "fading") {
          ctx.strokeStyle = theme.warning;
          ctx.globalAlpha *= 0.22 + pulse * 0.3;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(p.x, p.y, r + 6 + pulse * 2, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.globalAlpha = secDim && !isHovered ? 0.2 : 1;
        ctx.fillStyle = theme.card;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = theme.border;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.stroke();

        const endAngle = -Math.PI / 2 + (Math.max(8, charge) / 100) * Math.PI * 2;
        ctx.strokeStyle = ringColor;
        ctx.lineWidth = 3.2;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, -Math.PI / 2, endAngle);
        ctx.stroke();

        ctx.fillStyle = ringColor;
        ctx.beginPath();
        ctx.arc(p.x, p.y, Math.max(3.5, r * 0.36), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = theme.success;
        ctx.globalAlpha *= 0.2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 6, 0, Math.PI * 2);
        ctx.fill();

        ctx.globalAlpha = secDim && !isHovered ? 0.25 : 1;
        ctx.fillStyle = theme.success;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = theme.card;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      if (isHovered) {
        ctx.strokeStyle = theme.fg;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 5, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();

      const isStarter = Boolean(n.starter);
      const priority = isHovered
        ? 4
        : isStarter
          ? 3
          : state === "mastered" || state === "learning" || state === "fading"
            ? 2
            : state === "frontier" && (this.zoom >= 0.72 || this.sectionFilter === n.section)
              ? 1
              : 0;

      if (priority > 0 && !secDim) {
        labelCandidates.push({ n, p, r, state, isHovered, isStarter, priority });
      }
    }

    // 6. Placed biome titles (reserved boxes so node labels never overlap them)
    const placedBoxes = [];
    const biomeTitleFontPx = Math.max(12, Math.round(13 / Math.max(0.7, this.zoom)));

    for (const info of secCounts.values()) {
      ctx.save();
      ctx.font = `700 ${biomeTitleFontPx}px system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      const label = info.title.toUpperCase();
      const tw = ctx.measureText(label).width;
      const boxH = biomeTitleFontPx + 8;
      const by = info.minY - 30;
      const bx1 = info.x - tw / 2 - 9;
      const by1 = by - boxH;
      const bx2 = info.x + tw / 2 + 9;
      const by2 = by;

      placedBoxes.push({ x1: bx1 - 4, y1: by1 - 4, x2: bx2 + 4, y2: by2 + 6 });

      ctx.globalAlpha = info.dimmed ? 0.28 : 0.96;
      ctx.fillStyle = theme.bg;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(bx1, by1, bx2 - bx1, boxH, 6) : ctx.rect(bx1, by1, bx2 - bx1, boxH);
      ctx.fill();
      ctx.fillStyle = info.col;
      ctx.fillText(label, info.x, by - 3);
      ctx.restore();
    }

    // 7. Node labels with bounding-box collision suppression
    labelCandidates.sort((a, b) => b.priority - a.priority);
    const labelFontPx = Math.max(12, Math.round(12 / Math.max(0.85, this.zoom)));

    for (const item of labelCandidates) {
      const { n, p, r, state, isHovered, isStarter, priority } = item;
      const displayLabel = n.lemma.includes(" / ") ? n.lemma.split(" / ")[1] : n.lemma;
      const shortText = displayLabel.length > 18 ? displayLabel.slice(0, 17) + "…" : displayLabel;

      ctx.font = `${isHovered || isStarter ? "700" : "500"} ${labelFontPx}px system-ui, -apple-system, sans-serif`;
      const tw = ctx.measureText(shortText).width;
      const padX = 6;
      const boxH = labelFontPx + 6;
      const yTop = p.y + r + 5;
      const box = {
        x1: p.x - tw / 2 - padX,
        y1: yTop,
        x2: p.x + tw / 2 + padX,
        y2: yTop + boxH
      };

      const collides =
        priority < 4 &&
        placedBoxes.some(
          (o) => !(box.x2 < o.x1 || box.x1 > o.x2 || box.y2 < o.y1 || box.y1 > o.y2)
        );
      if (collides) continue;

      placedBoxes.push(box);
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = theme.bg;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(box.x1, box.y1, box.x2 - box.x1, boxH, 5) : ctx.rect(box.x1, box.y1, box.x2 - box.x1, boxH);
      ctx.fill();
      ctx.globalAlpha = state === "fog" ? 0.5 : 0.96;
      ctx.fillStyle = theme.fg;
      ctx.fillText(shortText, p.x, yTop + 3);
      ctx.restore();
    }

    ctx.restore();
  }
}

export function renderMiniConstellation(canvas, pack, progress, focusNodeIds = [], anim = null) {
  if (!canvas || !pack) return;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(240, Math.floor(rect.width || canvas.parentElement?.clientWidth || 560));
  const h = Math.max(92, Math.floor(rect.height || 104));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cs = getComputedStyle(document.documentElement);
  const override = document.documentElement.getAttribute("data-theme");
  const isLight =
    override === "light"
      ? true
      : override === "dark"
        ? false
        : document.documentElement.classList.contains("light") ||
          (!document.documentElement.classList.contains("dark") &&
            window.matchMedia &&
            !window.matchMedia("(prefers-color-scheme: dark)").matches);
  const rc = (varName, fb) => resolveCanvasColor(readCssVar(cs, varName, fb), fb);
  const surface2 = rc("--wn-surface2", isLight ? "#EEEBE4" : "#23272E");
  const card = rc("--wn-surface", isLight ? "#FFFFFF" : "#1B1E23");
  const fg = rc("--wn-fg", isLight ? "#17191C" : "#F2F0EB");
  const muted = rc("--wn-muted", isLight ? "#5B626E" : "#9AA2AE");
  const border = rc("--wn-border", isLight ? "#DED9CF" : "#2E333C");
  const primary = rc("--wn-primary", isLight ? "#C86406" : "#F59E0B");
  const success = rc("--wn-success", isLight ? "#0F766E" : "#2DD4BF");
  const warning = rc("--wn-warning", isLight ? "#B45309" : "#FBBF24");

  ctx.fillStyle = surface2;
  ctx.fillRect(0, 0, w, h);

  const primaryId = focusNodeIds[0];
  const nodeMap = new Map(pack.nodes.map((n) => [n.id, n]));
  const centerNode = nodeMap.get(primaryId);
  if (!centerNode) return;

  const adj = buildAdjacency(pack);
  const rawNeighbors = (adj.get(primaryId) || []).slice(0, 6);
  const cx = w / 2;
  const cy = Math.round(h / 2) - 4;
  const rx = Math.min(w * 0.38, 224);
  const ry = Math.min(h * 0.27, 29);

  const nowMs = Date.now();
  const t = anim ? Math.max(0, Math.min(1, anim.progress01 ?? 1)) : 1;
  const beforeCharge = anim?.beforeCharges?.[primaryId] ?? getEffectiveCharge(progress[primaryId], nowMs);
  const afterCharge = anim?.afterCharges?.[primaryId] ?? getEffectiveCharge(progress[primaryId], nowMs);
  const shownCharge = Math.round(beforeCharge + (afterCharge - beforeCharge) * t);
  const newlyUnlocked = anim?.newlyUnlockedSet || new Set();
  const newlyMastered = anim?.newlyMasteredSet || new Set();
  const litEdgeKeys = anim?.litEdgeKeys || new Set();

  const WING_SLOTS = {
    1: [[0.82, 0]],
    2: [[-0.84, 0], [0.84, 0]],
    3: [[-0.86, 0], [0.80, -0.58], [0.80, 0.58]],
    4: [[-0.82, -0.58], [0.82, -0.58], [0.82, 0.58], [-0.82, 0.58]],
    5: [[-0.92, -0.60], [-0.56, -0.05], [-0.92, 0.62], [0.88, -0.56], [0.88, 0.56]],
    6: [[-0.92, -0.60], [-0.56, -0.05], [-0.92, 0.62], [0.92, -0.60], [0.56, -0.05], [0.92, 0.62]]
  };
  const slots = WING_SLOTS[rawNeighbors.length] || WING_SLOTS[6];

  const placedNeighbors = rawNeighbors.map((item, idx) => {
    const [sx, sy] = slots[idx] || [0.84, 0];
    const nx = cx + sx * rx;
    const ny = Math.max(24, Math.min(h - 24, cy + sy * ry));
    return {
      id: item.neighbor,
      edge: item.edge,
      node: nodeMap.get(item.neighbor),
      x: nx,
      y: ny,
      labelAbove: sy < 0
    };
  });

  // Edges + animated lightning comets
  for (const nb of placedNeighbors) {
    if (!nb.node) continue;
    const eKey1 = `${nb.edge.source}->${nb.edge.target}`;
    const eKey2 = `${nb.edge.target}->${nb.edge.source}`;
    const isLit = litEdgeKeys.has(eKey1) || litEdgeKeys.has(eKey2);
    const isNbUnlocked = Boolean(progress[nb.id]?.unlocked);

    ctx.save();
    if (isLit) {
      ctx.strokeStyle = success;
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.72;
    } else if (isNbUnlocked) {
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.4;
      ctx.globalAlpha = 0.45;
    } else {
      ctx.strokeStyle = muted;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.1;
      ctx.globalAlpha = 0.35;
    }
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(nb.x, nb.y);
    ctx.stroke();

    if (anim && isLit && t < 1) {
      const px = cx + (nb.x - cx) * t;
      const py = cy + (nb.y - cy) * t;
      ctx.setLineDash([]);
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2.6;
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(px, py);
      ctx.stroke();
      ctx.fillStyle = warning;
      ctx.beginPath();
      ctx.arc(px, py, 3.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Neighbor nodes
  for (const nb of placedNeighbors) {
    if (!nb.node) continue;
    const isNew = newlyUnlocked.has(nb.id);
    const isUnlocked = Boolean(progress[nb.id]?.unlocked);
    const nbCharge = getEffectiveCharge(progress[nb.id], nowMs);
    const nbMastered = isUnlocked && nbCharge >= 70;
    const nr = isNew ? 7.5 + (1 - Math.abs(t - 0.5) * 2) * 3.5 : 7;

    ctx.save();
    if (isNew && t > 0.25) {
      ctx.strokeStyle = success;
      ctx.lineWidth = 2;
      ctx.globalAlpha = (1 - t) * 0.85;
      ctx.beginPath();
      ctx.arc(nb.x, nb.y, nr + 4 + t * 12, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (nbMastered) {
      ctx.fillStyle = success;
      ctx.beginPath();
      ctx.arc(nb.x, nb.y, nr, 0, Math.PI * 2);
      ctx.fill();
    } else if (isUnlocked) {
      ctx.fillStyle = card;
      ctx.beginPath();
      ctx.arc(nb.x, nb.y, nr, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = isNew ? success : primary;
      ctx.lineWidth = 2;
      ctx.stroke();
    } else {
      ctx.fillStyle = isLight ? "rgba(91,98,110,0.20)" : "rgba(154,162,174,0.20)";
      ctx.beginPath();
      ctx.arc(nb.x, nb.y, nr * 0.85, 0, Math.PI * 2);
      ctx.fill();
      ctx.setLineDash([2.5, 2.5]);
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.restore();

    if (isUnlocked || w >= 420) {
      const shortNb = nb.node.lemma.split(" / ")[0].replace(/\s*\([^)]*\)\s*$/g, "").trim();
      const label = shortNb.length > 14 ? shortNb.slice(0, 13) + "…" : shortNb;
      ctx.save();
      ctx.font = `${isNew ? "700" : "500"} 11px system-ui, -apple-system, sans-serif`;
      const tw = ctx.measureText(label).width;
      const lx = Math.max(tw / 2 + 8, Math.min(w - tw / 2 - 8, nb.x));
      ctx.textAlign = "center";
      ctx.textBaseline = nb.labelAbove ? "bottom" : "top";
      const ly = nb.labelAbove ? Math.max(15, nb.y - nr - 3) : Math.min(h - 15, nb.y + nr + 3);
      ctx.fillStyle = isNew ? success : isUnlocked ? fg : muted;
      ctx.globalAlpha = isUnlocked ? 0.92 : 0.62;
      ctx.fillText(label, lx, ly);
      ctx.restore();
    }
  }

  // Center active node with animated charge arc
  const cRad = 18;
  const isCenterMastered = shownCharge >= 70;
  const isNewMastered = newlyMastered.has(primaryId);
  const ringCol = isCenterMastered ? success : primary;

  ctx.save();
  if (isNewMastered || (anim && t < 1 && afterCharge > beforeCharge)) {
    ctx.strokeStyle = isNewMastered ? warning : ringCol;
    ctx.lineWidth = 2.5;
    ctx.globalAlpha = (1 - t) * 0.72;
    ctx.beginPath();
    ctx.arc(cx, cy, cRad + 4 + t * 18, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = card;
  ctx.beginPath();
  ctx.arc(cx, cy, cRad, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = border;
  ctx.lineWidth = 3.5;
  ctx.beginPath();
  ctx.arc(cx, cy, cRad, 0, Math.PI * 2);
  ctx.stroke();

  if (shownCharge > 0) {
    const endAng = -Math.PI / 2 + (Math.min(100, Math.max(4, shownCharge)) / 100) * Math.PI * 2;
    ctx.strokeStyle = ringCol;
    ctx.lineWidth = 4;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.arc(cx, cy, cRad, -Math.PI / 2, endAng);
    ctx.stroke();
  }

  ctx.fillStyle = isCenterMastered ? success : fg;
  ctx.font = "800 11px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(isNewMastered ? "★" : `${shownCharge}%`, cx, cy + 0.5);

  const mainLabel = centerNode.lemma.split(" / ")[0].replace(/\s*\([^)]*\)\s*$/g, "").trim();
  const shortMain = mainLabel.length > 20 ? mainLabel.slice(0, 19) + "…" : mainLabel;
  ctx.font = "700 11px system-ui, -apple-system, sans-serif";
  ctx.fillStyle = fg;
  ctx.textBaseline = "top";
  ctx.fillText(shortMain, cx, cy + cRad + 4);
  ctx.restore();
}

