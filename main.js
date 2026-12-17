import {
    Design, bakeDesign, recolorGeom, buildJob, toHPGL, toGCode, toSVG, parseGCode, parseHPGL,
    colorName, colorDistance, luminance, pathsBounds, travelLength, machineTransform,
} from './core.js';
import { SerialManager } from './serial.js';
import { initTrace } from './trace-ui.js';

const $ = (id) => document.getElementById(id);
const fmt = (n, d = 1) => (Math.round(n * 10 ** d) / 10 ** d).toString();
const LINE_ENDINGS = { crlf: '\r\n', lf: '\n', cr: '\r' };

// ═══ Settings ════════════════════════════════════════════════════════════════
const SETTINGS_KEY = 'rabbit-driver-settings-v2';
const DEFAULTS = {
    materialW: 300, materialH: 300, cutMode: 'layers', weedBorder: false, weedMargin: 3, regMarks: false,
    mirror: false, optimize: true, overcutOn: false, overcut: 0.5, protocol: 'hpgl', baudRate: '9600',
    flowControl: 'hardware', lineEnding: 'crlf', rotate90: true, dtr: true, rts: true, throttleOn: false,
    throttleDelay: 50, park: 'start', hpglSpeed: '', hpglForce: '', penPerLayer: false, gFeed: '',
    gPenUp: '', gPenDown: '', gWaitOk: false, svgUnits: 'mm', jogStep: '10', showFill: false,
    showTravel: false, showGrid: true,
};
const S = (() => {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; }
    catch { return { ...DEFAULTS }; }
})();
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(S)); } catch { } };

function jobOpts() {
    const wm = S.weedBorder ? Math.max(0, +S.weedMargin || 0) : 0;
    return {
        materialW: Math.max(1, +S.materialW || 300), materialH: Math.max(1, +S.materialH || 300),
        mirror: S.mirror, rotate90: S.rotate90, optimize: S.optimize,
        overcut: S.overcutOn ? Math.max(0, +S.overcut || 0) : 0,
        weedBorder: S.weedBorder, weedMargin: wm, regMarks: S.regMarks,
        hpglSpeed: S.hpglSpeed, hpglForce: S.hpglForce, penPerLayer: S.penPerLayer, park: S.park,
        gFeed: S.gFeed, gPenUp: S.gPenUp, gPenDown: S.gPenDown, lineEnding: LINE_ENDINGS[S.lineEnding] || '\r\n',
    };
}
/** space the weed border / registration marks need around a design */
function extrasPad() {
    const wm = S.weedBorder ? Math.max(0, +S.weedMargin || 0) : 0;
    return S.regMarks ? wm + 15 : wm + 2;
}

// ═══ State + history ═════════════════════════════════════════════════════════
const state = { designs: [], sel: new Set(), layers: [] };
const history = { past: [], future: [] };
const byId = (id) => state.designs.find(d => d.id === id);
const selected = () => state.designs.filter(d => state.sel.has(d.id));

const snapshot = () => ({ designs: state.designs.map(d => d.snapshot()), layers: state.layers.map(l => ({ ...l })), sel: [...state.sel] });
function pushHistory(snap = snapshot()) {
    history.past.push(snap);
    if (history.past.length > 150) history.past.shift();
    history.future.length = 0;
    updateUndoButtons();
}
function restore(s) {
    state.designs = s.designs.map(Design.fromSnapshot);
    state.layers = s.layers.map(l => ({ ...l }));
    state.sel = new Set(s.sel.filter(id => byId(id)));
    changed();
}
function undo() { if (!history.past.length) return; history.future.push(snapshot()); restore(history.past.pop()); updateUndoButtons(); }
function redo() { if (!history.future.length) return; history.past.push(snapshot()); restore(history.future.pop()); updateUndoButtons(); }
function updateUndoButtons() { $('undoBtn').disabled = !history.past.length; $('redoBtn').disabled = !history.future.length; }

function syncLayers() {
    const seen = new Set(), present = [];
    for (const d of state.designs) for (const c of d.colors) if (!seen.has(c)) { seen.add(c); present.push(c); }
    const kept = state.layers.filter(l => seen.has(l.color));
    for (const c of present) {
        if (kept.some(l => l.color === c)) continue;
        let name = colorName(c), n = 2;
        while (kept.some(l => l.name === name)) name = `${colorName(c)} ${n++}`;
        kept.push({ color: c, name, enabled: true });
    }
    state.layers = kept;
}

/** call after any change to designs / layers */
function changed({ keepJob = false } = {}) {
    syncLayers();
    if (!keepJob) invalidateJob();
    renderObjects();
    renderLayers();
    syncArrange();
    $('emptyState').hidden = state.designs.length > 0;
    requestDraw();
}

// ═══ Job cache (for preview of weed border / marks, stats, travel) ═══════════
let jobCache = null, jobTimer = null;
const totalPoints = () => state.designs.reduce((s, d) => s + d.geom.points, 0);
function invalidateJob() {
    jobCache = null;
    clearTimeout(jobTimer);
    jobTimer = setTimeout(() => { getJob(); updateStats(); renderLayers(); requestDraw(); }, 160);
}
function getJob() {
    if (!jobCache) jobCache = buildJob(state.designs, state.layers, jobOpts());
    return jobCache;
}
function updateStats() {
    const job = jobCache;
    if (!job || !job.layers.length) { $('jobStats').textContent = state.designs.length ? 'All layers hidden' : 'No paths'; $('outsideBadge').hidden = true; return; }
    let travel = 0;
    if (S.cutMode === 'all') travel = travelLength([...job.layers.flatMap(l => l.paths), ...job.extras]);
    else travel = job.layers.reduce((s, l) => s + travelLength([...l.paths, ...job.extras]), 0);
    let txt = `${job.stats.paths.toLocaleString()} paths · cut ${fmt(job.stats.cutLen / 1000, 2)} m · travel ${fmt(travel / 1000, 2)} m`;
    if (+S.hpglSpeed > 0 && S.protocol === 'hpgl') {
        const sec = (job.stats.cutLen + travel) / (+S.hpglSpeed * 10);
        txt += ` · ≈ ${sec < 90 ? Math.ceil(sec) + ' s' : Math.ceil(sec / 60) + ' min'}`;
    }
    if (job.ext) txt += ` · job ${fmt(job.ext.w, 0)} × ${fmt(job.ext.h, 0)} mm`;
    $('jobStats').textContent = txt;
    $('outsideBadge').hidden = !job.outside;
}

// ═══ Canvas / view ═══════════════════════════════════════════════════════════
const canvas = $('previewCanvas');
const ctx = canvas.getContext('2d');
const wrap = $('canvasWrap');
const view = { s: 1, ox: 0, oy: 0, w: 0, h: 0, dpr: 1, fitS: 1 };
const w2s = (x, y) => [view.ox + x * view.s, view.oy - y * view.s];
const s2w = (px, py) => [(px - view.ox) / view.s, (view.oy - py) / view.s];

function fitView() {
    const W = +S.materialW || 300, H = +S.materialH || 300, pad = 46;
    view.s = Math.max(0.05, Math.min((view.w - pad * 2) / W, (view.h - pad * 2 - 20) / H));
    view.fitS = view.s;
    view.ox = (view.w - W * view.s) / 2;
    view.oy = (view.h + H * view.s) / 2 + 4;
    updateZoomLabel();
    requestDraw();
}
function zoomAt(px, py, f) {
    const [wx, wy] = s2w(px, py);
    view.s = Math.min(Math.max(view.s * f, view.fitS * 0.1), view.fitS * 80);
    view.ox = px - wx * view.s; view.oy = py + wy * view.s;
    updateZoomLabel();
    requestDraw();
}
const updateZoomLabel = () => { $('zoomLabel').textContent = Math.round(view.s / view.fitS * 100) + '%'; };

let fitted = false;
new ResizeObserver(() => {
    const r = wrap.getBoundingClientRect();
    view.dpr = window.devicePixelRatio || 1;
    const oldW = view.w, oldH = view.h;
    view.w = r.width; view.h = r.height;
    canvas.width = Math.round(r.width * view.dpr); canvas.height = Math.round(r.height * view.dpr);
    if (!fitted && r.width > 0) { fitted = true; fitView(); }
    else { view.ox += (view.w - oldW) / 2; view.oy += (view.h - oldH) / 2; requestDraw(); }
}).observe(wrap);

let drawQueued = false;
function requestDraw() { if (!drawQueued) { drawQueued = true; requestAnimationFrame(() => { drawQueued = false; draw(); }); } }

const SHEET = '#f4f3ef', ACCENT = '#ff6a3d', MARK = '#1d8cf8';

function niceStep(minPx) {
    for (const st of [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000]) if (st * view.s >= minPx) return st;
    return 1000;
}

function draw() {
    const { dpr, w, h } = view;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const W = +S.materialW || 300, H = +S.materialH || 300;
    const [sx0, sy0] = w2s(0, H);
    const sw = W * view.s, sh = H * view.s;

    // sheet
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 24; ctx.shadowOffsetY = 6;
    ctx.fillStyle = SHEET; ctx.fillRect(sx0, sy0, sw, sh);
    ctx.restore();

    // grid + rulers
    const minor = niceStep(9), major = niceStep(60);
    if (S.showGrid) {
        ctx.save();
        ctx.beginPath(); ctx.rect(sx0, sy0, sw, sh); ctx.clip();
        for (const [step, col] of [[minor, 'rgba(20,30,50,.06)'], [major, 'rgba(20,30,50,.14)']]) {
            ctx.beginPath();
            for (let x = 0; x <= W; x += step) { const px = Math.round(view.ox + x * view.s) + .5; ctx.moveTo(px, sy0); ctx.lineTo(px, sy0 + sh); }
            for (let y = 0; y <= H; y += step) { const py = Math.round(view.oy - y * view.s) + .5; ctx.moveTo(sx0, py); ctx.lineTo(sx0 + sw, py); }
            ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.stroke();
        }
        ctx.restore();
    }
    ctx.fillStyle = '#6b7280'; ctx.font = '10px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (let x = 0; x <= W + 1e-6; x += major) ctx.fillText(String(x), view.ox + x * view.s, sy0 + sh + 6);
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let y = 0; y <= H + 1e-6; y += major) ctx.fillText(String(y), sx0 - 6, view.oy - y * view.s);

    // designs
    const layerMap = new Map(state.layers.map(l => [l.color, l]));
    for (const d of state.designs) drawDesign(d, layerMap);

    // weed border / registration marks / travel (from job preview)
    const job = totalPoints() < 80000 ? getJob() : jobCache;
    if (job) {
        const mt = job.transform;
        const trace = (p) => {
            const a = p.pts;
            for (let k = 0; k < a.length; k += 2) {
                const [x, y] = mt.from(a[k], a[k + 1]);
                const [px, py] = w2s(x, y);
                k === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
            }
        };
        if (job.extras.length) {
            ctx.beginPath(); job.extras.forEach(trace);
            ctx.strokeStyle = MARK; ctx.lineWidth = 1.2; ctx.setLineDash([5, 3]); ctx.stroke(); ctx.setLineDash([]);
        }
        if (S.showTravel) drawTravel(job);
    }

    // machine origin marker
    const mt = machineTransform(jobOpts());
    const [hx, hy] = mt.from(0, 0);
    const [hpx, hpy] = w2s(hx, hy);
    ctx.strokeStyle = ACCENT; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(hpx, hpy, 5, 0, Math.PI * 2); ctx.moveTo(hpx - 9, hpy); ctx.lineTo(hpx + 9, hpy); ctx.moveTo(hpx, hpy - 9); ctx.lineTo(hpx, hpy + 9); ctx.stroke();

    // selection
    const sel = selected();
    for (const d of sel) {
        const b = d.bounds();
        const [x0, y0] = w2s(b.minX, b.maxY), [x1, y1] = w2s(b.maxX, b.minY);
        ctx.strokeStyle = ACCENT; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.round(x0) + .5, Math.round(y0) + .5, Math.round(x1 - x0), Math.round(y1 - y0));
        ctx.setLineDash([]);
    }
    if (sel.length === 1) {
        for (const [px, py] of handlePoints(sel[0])) {
            ctx.fillStyle = '#fff'; ctx.strokeStyle = ACCENT; ctx.lineWidth = 1.5;
            ctx.fillRect(px - 4.5, py - 4.5, 9, 9); ctx.strokeRect(px - 4.5, py - 4.5, 9, 9);
        }
        const d = sel[0], b = d.bounds();
        const [lx, ly] = w2s(b.minX, b.maxY);
        const label = `${fmt(d.W)} × ${fmt(d.H)} mm`;
        ctx.font = '11px ui-sans-serif, system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = ACCENT; roundRect(lx, ly - 22, tw + 12, 17, 4); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.fillText(label, lx + 6, ly - 7);
    }

    // marquee
    if (drag && drag.type === 'marquee') {
        const { x0, y0, x1, y1 } = drag;
        ctx.fillStyle = 'rgba(255,106,61,.08)'; ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        ctx.strokeStyle = ACCENT; ctx.lineWidth = 1; ctx.setLineDash([4, 3]); ctx.strokeRect(x0 + .5, y0 + .5, x1 - x0, y1 - y0); ctx.setLineDash([]);
    }
}

function roundRect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

function drawDesign(d, layerMap) {
    const b = d.bounds();
    const [bx0, by0] = w2s(b.minX, b.maxY), [bx1, by1] = w2s(b.maxX, b.minY);
    if (bx1 < -20 || by1 < -20 || bx0 > view.w + 20 || by0 > view.h + 20) return;
    const m = d.matrix(), s = view.s, dpr = view.dpr;
    const M = [s * m[0], -s * m[1], s * m[2], -s * m[3], view.ox + s * m[4], view.oy - s * m[5]];
    const pxPerUnit = Math.sqrt(Math.abs(M[0] * M[3] - M[1] * M[2])) || 1;
    const lod = 0.5 / pxPerUnit, lod2 = lod * lod;
    const paths = d.geom.paths;

    for (const [color, idxs] of d.geom.groups) {
        const layer = layerMap.get(color);
        const on = !layer || layer.enabled;
        ctx.beginPath();
        ctx.setTransform(M[0] * dpr, M[1] * dpr, M[2] * dpr, M[3] * dpr, M[4] * dpr, M[5] * dpr);
        for (const i of idxs) {
            const a = paths[i].pts, n = a.length;
            let lx = a[0], ly = a[1];
            ctx.moveTo(lx, ly);
            for (let k = 2; k < n; k += 2) {
                const x = a[k], y = a[k + 1];
                if (k < n - 2 && (x - lx) * (x - lx) + (y - ly) * (y - ly) < lod2) continue;
                ctx.lineTo(x, y); lx = x; ly = y;
            }
            if (paths[i].closed) ctx.closePath();
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (!on) {
            ctx.strokeStyle = 'rgba(30,40,60,.16)'; ctx.lineWidth = 1; ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);
            continue;
        }
        const light = luminance(color) > 0.8;
        if (d.penWidth > 0) {
            // pen-plotter fill: show the real ink width when the fill preview is on
            ctx.lineCap = 'round'; ctx.lineJoin = 'round';
            ctx.strokeStyle = color; ctx.lineWidth = S.showFill ? Math.max(1, d.penWidth * view.s) : 1;
            ctx.stroke();
            ctx.lineCap = 'butt'; ctx.lineJoin = 'miter';
            continue;
        }
        if (S.showFill) { ctx.fillStyle = color; ctx.fill('evenodd'); }
        if (light) { ctx.strokeStyle = 'rgba(40,45,55,.55)'; ctx.lineWidth = 2.4; ctx.stroke(); }
        ctx.strokeStyle = color; ctx.lineWidth = S.showFill ? 1 : 1.4; ctx.stroke();
    }
}

function drawTravel(job) {
    const mt = job.transform;
    const seqs = S.cutMode === 'all' ? [[...job.layers.flatMap(l => l.paths), ...job.extras]] : job.layers.map(l => [...l.paths, ...job.extras]);
    ctx.save();
    ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255,106,61,.75)'; ctx.setLineDash([3, 3]);
    ctx.beginPath();
    let dots = [];
    for (const seq of seqs) {
        let [px, py] = w2s(...mt.from(0, 0));
        for (const p of seq) {
            const [sx, sy] = w2s(...mt.from(p.pts[0], p.pts[1]));
            ctx.moveTo(px, py); ctx.lineTo(sx, sy);
            if (dots.length < 3000) dots.push(sx, sy);
            [px, py] = w2s(...mt.from(p.pts[p.pts.length - 2], p.pts[p.pts.length - 1]));
        }
    }
    ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = ACCENT;
    for (let k = 0; k < dots.length; k += 2) { ctx.beginPath(); ctx.arc(dots[k], dots[k + 1], 2.2, 0, Math.PI * 2); ctx.fill(); }
    ctx.restore();
}

function handlePoints(d) {
    const b = d.bounds();
    return [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]].map(([x, y]) => w2s(x, y));
}

// ═══ Pointer interaction ═════════════════════════════════════════════════════
let drag = null, spaceDown = false;

function hitDesign(px, py) {
    const [wx, wy] = s2w(px, py), tol = 4 / view.s;
    for (let i = state.designs.length - 1; i >= 0; i--) {
        const b = state.designs[i].bounds();
        if (wx >= b.minX - tol && wx <= b.maxX + tol && wy >= b.minY - tol && wy <= b.maxY + tol) return state.designs[i];
    }
    return null;
}

canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
    const r = canvas.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    canvas.setPointerCapture(e.pointerId);
    if (e.button === 1 || e.button === 2 || spaceDown) {
        drag = { type: 'pan', lx: px, ly: py };
        canvas.style.cursor = 'grabbing';
        return;
    }
    if (e.button !== 0) return;
    const sel = selected();
    if (sel.length === 1) {
        const hs = handlePoints(sel[0]);
        const hi = hs.findIndex(([hx, hy]) => Math.abs(hx - px) < 8 && Math.abs(hy - py) < 8);
        if (hi >= 0) {
            const d = sel[0], b = d.bounds();
            const corners = [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]];
            drag = { type: 'scale', d, before: snapshot(), handle: corners[hi], anchor: corners[(hi + 2) % 4], anchorIdx: (hi + 2) % 4, sx0: d.sx, sy0: d.sy };
            return;
        }
    }
    const hit = hitDesign(px, py);
    if (hit) {
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
            state.sel.has(hit.id) ? state.sel.delete(hit.id) : state.sel.add(hit.id);
        } else if (!state.sel.has(hit.id)) {
            state.sel = new Set([hit.id]);
        }
        const [wx, wy] = s2w(px, py);
        drag = { type: 'move', lx: wx, ly: wy, before: snapshot(), moved: false };
        renderObjects(); syncArrange(); requestDraw();
        return;
    }
    if (!(e.shiftKey || e.ctrlKey || e.metaKey)) state.sel.clear();
    drag = { type: 'marquee', x0: px, y0: py, x1: px, y1: py, sx: px, sy: py };
    renderObjects(); syncArrange(); requestDraw();
});

canvas.addEventListener('pointermove', (e) => {
    const r = canvas.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    const [wx, wy] = s2w(px, py);
    $('cursorPos').textContent = `X ${fmt(wx)}  Y ${fmt(wy)} mm`;
    if (!drag) {
        let cur = spaceDown ? 'grab' : 'default';
        const sel = selected();
        if (sel.length === 1) {
            const hi = handlePoints(sel[0]).findIndex(([hx, hy]) => Math.abs(hx - px) < 8 && Math.abs(hy - py) < 8);
            if (hi >= 0) cur = hi % 2 === 0 ? 'nesw-resize' : 'nwse-resize';
        }
        if (cur === 'default' && hitDesign(px, py)) cur = 'move';
        canvas.style.cursor = cur;
        return;
    }
    if (drag.type === 'pan') {
        view.ox += px - drag.lx; view.oy += py - drag.ly; drag.lx = px; drag.ly = py; requestDraw();
    } else if (drag.type === 'move') {
        let dx = wx - drag.lx, dy = wy - drag.ly;
        if (dx || dy) {
            selected().forEach(d => d.moveBy(dx, dy));
            drag.lx = wx; drag.ly = wy; drag.moved = true;
            invalidateJob(); syncArrange(); requestDraw();
        }
    } else if (drag.type === 'scale') {
        const { d, anchor: A, handle: Hd } = drag;
        const vx = Hd[0] - A[0], vy = Hd[1] - A[1];
        const lock = $('lockAspect').classList.contains('on') || (d.rot % 360) !== 0 || e.shiftKey;
        if (lock) {
            const k = Math.max(0.01, ((wx - A[0]) * vx + (wy - A[1]) * vy) / (vx * vx + vy * vy));
            d.sx = drag.sx0 * k; d.sy = drag.sy0 * k;
        } else {
            const kx = Math.max(0.01, Math.abs(vx) > 1e-9 ? (wx - A[0]) / vx : 1);
            const ky = Math.max(0.01, Math.abs(vy) > 1e-9 ? (wy - A[1]) / vy : 1);
            d.sx = drag.sx0 * kx; d.sy = drag.sy0 * ky;
        }
        const b = d.bounds();
        const c = [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]][drag.anchorIdx];
        d.moveBy(A[0] - c[0], A[1] - c[1]);
        invalidateJob(); syncArrange(); requestDraw();
    } else if (drag.type === 'marquee') {
        drag.x0 = Math.min(drag.sx, px); drag.x1 = Math.max(drag.sx, px);
        drag.y0 = Math.min(drag.sy, py); drag.y1 = Math.max(drag.sy, py);
        requestDraw();
    }
});

function endDrag() {
    if (!drag) return;
    if (drag.type === 'move' && drag.moved) { pushHistory(drag.before); changed(); }
    else if (drag.type === 'scale') { pushHistory(drag.before); changed(); }
    else if (drag.type === 'marquee') {
        const [ax, ay] = s2w(drag.x0, drag.y1), [bx, by] = s2w(drag.x1, drag.y0);
        if (drag.x1 - drag.x0 > 2 || drag.y1 - drag.y0 > 2) {
            for (const d of state.designs) {
                const b = d.bounds();
                if (!(b.minX > bx || b.maxX < ax || b.minY > by || b.maxY < ay)) state.sel.add(d.id);
            }
        }
        renderObjects(); syncArrange();
    }
    drag = null;
    canvas.style.cursor = spaceDown ? 'grab' : 'default';
    requestDraw();
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('pointerleave', () => { if (!drag) $('cursorPos').textContent = 'X — Y —'; });

canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-dy * 0.0016));
}, { passive: false });

$('zoomIn').onclick = () => zoomAt(view.w / 2, view.h / 2, 1.25);
$('zoomOut').onclick = () => zoomAt(view.w / 2, view.h / 2, 0.8);
$('zoomFit').onclick = fitView;
$('zoomLabel').onclick = fitView;

// ═══ Objects list ════════════════════════════════════════════════════════════
function renderObjects() {
    const ul = $('objectList');
    ul.innerHTML = '';
    $('objEmpty').hidden = state.designs.length > 0;
    for (let i = state.designs.length - 1; i >= 0; i--) {
        const d = state.designs[i];
        const li = document.createElement('li');
        li.className = 'obj' + (state.sel.has(d.id) ? ' sel' : '');
        const dots = document.createElement('div'); dots.className = 'obj-dots';
        d.colors.slice(0, 5).forEach(c => { const dot = document.createElement('i'); dot.style.background = c; dots.appendChild(dot); });
        const main = document.createElement('div'); main.className = 'obj-main';
        const name = document.createElement('div'); name.className = 'obj-name'; name.textContent = d.name; name.title = d.name + ' — double-click to rename';
        const meta = document.createElement('div'); meta.className = 'obj-meta';
        meta.textContent = `${fmt(d.W)} × ${fmt(d.H)} mm · ${d.geom.paths.length} path${d.geom.paths.length === 1 ? '' : 's'}`;
        main.append(name, meta);
        const del = iconButton('i-trash', 'Delete');
        del.onclick = (e) => { e.stopPropagation(); pushHistory(); state.designs = state.designs.filter(x => x !== d); state.sel.delete(d.id); changed(); };
        li.append(dots, main, del);
        li.onclick = (e) => {
            if (e.shiftKey || e.ctrlKey || e.metaKey) state.sel.has(d.id) ? state.sel.delete(d.id) : state.sel.add(d.id);
            else state.sel = new Set([d.id]);
            renderObjects(); syncArrange(); requestDraw();
        };
        name.ondblclick = (e) => {
            e.stopPropagation();
            const inp = document.createElement('input'); inp.value = d.name;
            name.replaceChildren(inp); inp.focus(); inp.select();
            const done = (save) => { if (save && inp.value.trim()) { pushHistory(); d.name = inp.value.trim(); } renderObjects(); };
            inp.onkeydown = (ev) => { if (ev.key === 'Enter') done(true); if (ev.key === 'Escape') done(false); ev.stopPropagation(); };
            inp.onblur = () => done(true);
        };
        ul.appendChild(li);
    }
}

function iconButton(icon, title, cls = 'icon-btn') {
    const b = document.createElement('button');
    b.className = cls; b.title = title; b.type = 'button';
    b.innerHTML = `<svg class="i"><use href="#${icon}"/></svg>`;
    return b;
}

// ═══ Arrange panel ═══════════════════════════════════════════════════════════
function unionBounds(ds) { return pathsBounds(ds.map(d => { const b = d.bounds(); return { pts: [b.minX, b.minY, b.maxX, b.maxY] }; })); }

function syncArrange() {
    const sel = selected();
    const panel = $('arrangePanel');
    panel.classList.toggle('disabled', !sel.length);
    const set = (id, v, dis = false) => { const el = $(id); if (document.activeElement !== el) el.value = v; el.disabled = dis; };
    if (!sel.length) {
        $('selInfo').textContent = 'No selection';
        ['posX', 'posY', 'sizeW', 'sizeH', 'rotation'].forEach(id => set(id, ''));
        return;
    }
    const u = unionBounds(sel);
    set('posX', fmt(u.minX, 2)); set('posY', fmt(u.minY, 2));
    if (sel.length === 1) {
        const d = sel[0];
        $('selInfo').textContent = d.name.length > 22 ? d.name.slice(0, 21) + '…' : d.name;
        set('sizeW', fmt(d.W, 2)); set('sizeH', fmt(d.H, 2)); set('rotation', fmt(d.rot, 1));
    } else {
        $('selInfo').textContent = `${sel.length} objects`;
        set('sizeW', fmt(u.w, 2)); set('sizeH', fmt(u.h, 2)); set('rotation', '', true);
    }
    $('groupBtn').disabled = sel.length < 2;
    $('ungroupBtn').disabled = !sel.some(d => d.geom.paths.length > 1);
    $('splitColorsBtn').disabled = !sel.some(d => d.geom.groups.size > 1);
    $('fillBtn').disabled = !sel.length;
}

function edit(fn) {
    const sel = selected();
    if (!sel.length) return;
    pushHistory();
    fn(sel);
    changed();
}

function scaleSelection(kx, ky) {
    edit(sel => {
        const u = unionBounds(sel);
        for (const d of sel) {
            const b0 = d.bounds();
            d.sx *= kx; d.sy *= ky;
            const b1 = d.bounds();
            d.moveBy(u.minX + (b0.minX - u.minX) * kx - b1.minX, u.minY + (b0.minY - u.minY) * ky - b1.minY);
        }
    });
}

$('posX').addEventListener('change', e => { const v = parseFloat(e.target.value); if (!isFinite(v)) return syncArrange(); edit(sel => { const u = unionBounds(sel); sel.forEach(d => d.moveBy(v - u.minX, 0)); }); });
$('posY').addEventListener('change', e => { const v = parseFloat(e.target.value); if (!isFinite(v)) return syncArrange(); edit(sel => { const u = unionBounds(sel); sel.forEach(d => d.moveBy(0, v - u.minY)); }); });
const lockOn = () => $('lockAspect').classList.contains('on');
for (const [id, axis] of [['sizeW', 'x'], ['sizeH', 'y']]) {
    $(id).addEventListener('change', e => {
        const v = parseFloat(e.target.value);
        const sel = selected();
        if (!(v > 0) || !sel.length) return syncArrange();
        if (sel.length === 1) {
            const d = sel[0];
            const cur = axis === 'x' ? d.W : d.H;
            if (!(cur > 0)) return syncArrange();
            const k = v / cur;
            edit(() => d.preserveCorner(() => {
                if (axis === 'x' || lockOn()) d.sx *= k;
                if (axis === 'y' || lockOn()) d.sy *= k;
            }));
        } else {
            const u = unionBounds(sel);
            const k = v / (axis === 'x' ? u.w : u.h);
            if (!isFinite(k) || k <= 0) return syncArrange();
            lockOn() ? scaleSelection(k, k) : scaleSelection(axis === 'x' ? k : 1, axis === 'y' ? k : 1);
        }
    });
}
$('lockAspect').onclick = () => {
    const b = $('lockAspect'); b.classList.toggle('on');
    b.querySelector('use').setAttribute('href', b.classList.contains('on') ? '#i-lock' : '#i-unlock');
};
$('rotation').addEventListener('change', e => {
    const v = parseFloat(e.target.value);
    if (!isFinite(v)) return syncArrange();
    edit(sel => sel.forEach(d => d.preserveCorner(() => { d.rot = ((v % 360) + 360) % 360; }, 'center')));
});
const rotateBy = (deg) => edit(sel => sel.forEach(d => d.preserveCorner(() => { d.rot = (((d.rot + deg) % 360) + 360) % 360; }, 'center')));
$('rotCCW').onclick = () => rotateBy(90);
$('rotCW').onclick = () => rotateBy(-90);
$('flipH').onclick = () => edit(sel => sel.forEach(d => d.preserveCorner(() => { d.flipX = !d.flipX; d.rot = (360 - d.rot) % 360; }, 'center')));
$('flipV').onclick = () => edit(sel => sel.forEach(d => d.preserveCorner(() => { d.flipY = !d.flipY; d.rot = (360 - d.rot) % 360; }, 'center')));
$('alignOrigin').onclick = () => edit(sel => { const u = unionBounds(sel), p = extrasPad(); sel.forEach(d => d.moveBy(p - u.minX, p - u.minY)); });
$('alignCenter').onclick = () => edit(sel => {
    const u = unionBounds(sel), o = jobOpts();
    sel.forEach(d => d.moveBy((o.materialW - u.w) / 2 - u.minX, (o.materialH - u.h) / 2 - u.minY));
});
$('fitMaterial').onclick = () => {
    const sel = selected(); if (!sel.length) return;
    const u = unionBounds(sel), o = jobOpts(), p = extrasPad();
    const k = Math.min((o.materialW - 2 * p) / u.w, (o.materialH - 2 * p) / u.h);
    if (!(k > 0) || !isFinite(k)) return;
    scaleSelection(k, k);
    const u2 = unionBounds(selected());
    selected().forEach(d => d.moveBy(p - u2.minX, p - u2.minY));
    changed();
};

function duplicate() {
    edit(sel => {
        const clones = sel.map(d => { const c = d.clone(); c.name = d.name + ' copy'; c.moveBy(5, -5); return c; });
        state.designs.push(...clones);
        state.sel = new Set(clones.map(c => c.id));
    });
}
function groupSel() {
    const sel = selected(); if (sel.length < 2) return;
    edit(() => {
        const g = bakeDesign(sel.map(d => d.name.replace(/\.[^.]+$/, '')).slice(0, 2).join(' + ') + (sel.length > 2 ? ' …' : ''), sel.flatMap(d => d.worldPaths()));
        const idx = Math.max(...sel.map(d => state.designs.indexOf(d)));
        state.designs.splice(idx + 1, 0, g);
        state.designs = state.designs.filter(d => !state.sel.has(d.id));
        state.sel = new Set([g.id]);
    });
}
/** split into shapes: each outer outline keeps the holes/parts inside it */
function ungroupSel() {
    const sel = selected().filter(d => d.geom.paths.length > 1);
    if (!sel.length) return;
    const plans = [];
    for (const d of sel) {
        const wp = d.worldPaths();
        if (wp.length > 4000) { toast(`“${d.name}” has ${wp.length.toLocaleString()} paths — too many to ungroup. Try “Split colours”.`, 'warn'); return; }
        const items = wp.map(p => ({ p, b: pathsBounds([p]) })).map(it => ({ ...it, area: it.b.w * it.b.h }));
        items.sort((a, b) => b.area - a.area);
        const roots = [];
        for (const it of items) {
            let parent = null;
            for (const r of roots) {
                if (!r.p.closed) continue;
                const a = r.b, c = it.b;
                if (c.minX >= a.minX && c.maxX <= a.maxX && c.minY >= a.minY && c.maxY <= a.maxY && (!parent || r.area < parent.area)) parent = r;
            }
            if (parent) parent.kids.push(it.p); else roots.push({ ...it, kids: [it.p] });
        }
        if (roots.length > 1) plans.push({ d, roots });
    }
    if (!plans.length) { toast('Nothing to ungroup — each selected object is a single shape.', 'info'); return; }
    edit(() => {
        const newSel = [];
        for (const { d, roots } of plans) {
            const parts = roots.map((r, i) => bakeDesign(`${d.name.replace(/\.[^.]+$/, '')} ${i + 1}`, r.kids));
            state.designs.splice(state.designs.indexOf(d), 1, ...parts);
            newSel.push(...parts.map(p => p.id));
        }
        state.sel = new Set(newSel);
    });
}
function splitColors() {
    const sel = selected().filter(d => d.geom.groups.size > 1);
    if (!sel.length) return;
    edit(() => {
        const newSel = [];
        for (const d of sel) {
            const parts = d.colors.map(c => bakeDesign(`${d.name.replace(/\.[^.]+$/, '')} — ${state.layers.find(l => l.color === c)?.name || c}`, d.worldPaths(c)));
            state.designs.splice(state.designs.indexOf(d), 1, ...parts);
            newSel.push(...parts.map(p => p.id));
        }
        state.sel = new Set(newSel);
    });
}
function deleteSel() {
    if (!state.sel.size) return;
    edit(() => { state.designs = state.designs.filter(d => !state.sel.has(d.id)); state.sel.clear(); });
}
$('duplicateBtn').onclick = duplicate;
$('groupBtn').onclick = groupSel;
$('ungroupBtn').onclick = ungroupSel;
$('splitColorsBtn').onclick = splitColors;
$('deleteBtn').onclick = deleteSel;
$('selectAllBtn').onclick = () => { state.sel = new Set(state.designs.map(d => d.id)); renderObjects(); syncArrange(); requestDraw(); };

// ═══ Colour layers ═══════════════════════════════════════════════════════════
function recolor(from, to) {
    if (from === to) return;
    pushHistory();
    for (const d of state.designs) if (d.geom.groups.has(from)) d.geom = recolorGeom(d.geom, from, to);
    const fromL = state.layers.find(l => l.color === from);
    const toL = state.layers.find(l => l.color === to);
    if (toL) state.layers = state.layers.filter(l => l !== fromL);
    else if (fromL) { if (fromL.name.startsWith(colorName(from))) fromL.name = colorName(to); fromL.color = to; }
    changed();
}

function renderLayers() {
    const ul = $('layerList');
    if (document.activeElement && ul.contains(document.activeElement) && document.activeElement.classList.contains('layer-name')) return;
    ul.innerHTML = '';
    $('layerEmpty').hidden = state.layers.length > 0;
    const job = jobCache;
    state.layers.forEach((l, i) => {
        const li = document.createElement('li');
        li.className = 'layer' + (l.enabled ? '' : ' off');

        const left = document.createElement('div'); left.className = 'layer-left';
        const order = document.createElement('div'); order.className = 'layer-order';
        const up = iconButton('i-up', 'Cut earlier'), down = iconButton('i-down', 'Cut later');
        up.disabled = i === 0; down.disabled = i === state.layers.length - 1;
        up.onclick = () => { pushHistory(); [state.layers[i - 1], state.layers[i]] = [state.layers[i], state.layers[i - 1]]; changed(); };
        down.onclick = () => { pushHistory(); [state.layers[i + 1], state.layers[i]] = [state.layers[i], state.layers[i + 1]]; changed(); };
        order.append(up, down);
        const sw = document.createElement('label'); sw.className = 'swatch'; sw.style.background = l.color; 
        const ci = document.createElement('input'); ci.type = 'color'; ci.value = /^#[0-9a-f]{6}$/i.test(l.color) ? l.color : '#000000';
        ci.oninput = () => { sw.style.background = ci.value; };
        ci.onchange = () => recolor(l.color, ci.value.toLowerCase());
        sw.appendChild(ci);
        left.append(order, sw);

        const main = document.createElement('div'); main.className = 'layer-main';
        const name = document.createElement('input'); name.className = 'layer-name'; name.value = l.name; name.spellcheck = false;
        name.onchange = () => { l.name = name.value.trim() || colorName(l.color); };
        name.onkeydown = (e) => { if (e.key === 'Enter') name.blur(); e.stopPropagation(); };
        const meta = document.createElement('div'); meta.className = 'layer-meta';
        const jl = job && job.layers.find(x => x.color === l.color);
        const count = state.designs.reduce((s, d) => s + (d.geom.groups.get(l.color)?.length || 0), 0);
        meta.innerHTML = `<b>#${i + 1}</b> · ${count} path${count === 1 ? '' : 's'}` + (jl ? ` · ${fmt(jl.length / 1000, 2)} m` : (l.enabled ? '' : ' · skipped'));
        sw.title = `${l.color} — click to change colour; pick another layer’s colour to merge`;
        main.append(name, meta);

        const acts = document.createElement('div'); acts.className = 'layer-actions';
        const eye = iconButton(l.enabled ? 'i-eye' : 'i-eye-off', l.enabled ? 'Included — click to skip this colour' : 'Skipped — click to include');
        eye.onclick = () => { pushHistory(); l.enabled = !l.enabled; changed(); };
        const cut = iconButton('i-scissors', 'Cut only this colour');
        cut.onclick = () => startCut([l.color]);
        const exp = iconButton('i-download', 'Export only this colour');
        exp.onclick = () => exportFiles('all', S.protocol === 'hpgl' ? 'plt' : 'gcode', [l.color]);
        acts.append(eye, cut, exp);

        li.append(left, main, acts);
        ul.appendChild(li);
    });
    updateCutButton();
}

$('mergeSimilarBtn').onclick = () => {
    const TH = 60;
    const keep = [], merges = [];
    for (const l of state.layers) {
        const target = keep.find(k => /^#[0-9a-f]{6}$/i.test(k.color) && /^#[0-9a-f]{6}$/i.test(l.color) && colorDistance(k.color, l.color) < TH);
        if (target) merges.push([l.color, target.color]); else keep.push(l);
    }
    if (!merges.length) { toast('No near-duplicate colours found.', 'info'); return; }
    pushHistory();
    for (const [from, to] of merges) for (const d of state.designs) if (d.geom.groups.has(from)) d.geom = recolorGeom(d.geom, from, to);
    state.layers = state.layers.filter(l => !merges.some(([f]) => f === l.color));
    changed();
    toast(`Merged ${merges.length} similar colour${merges.length === 1 ? '' : 's'}. Undo with Ctrl+Z.`, 'ok');
};

// ═══ Cutting ═════════════════════════════════════════════════════════════════
const serial = new SerialManager();
let running = false, cancelRun = false;

function layersFor(colors) {
    if (!colors) return state.layers;
    return state.layers.filter(l => colors.includes(l.color)).map(l => ({ ...l, enabled: true }));
}

function updateCutButton() {
    const n = state.layers.filter(l => l.enabled).length;
    const layersMode = S.cutMode === 'layers';
    $('cutBtnLabel').textContent = !serial.isConnected ? 'Connect & cut' : (layersMode && n > 1 ? `Cut ${n} colours` : 'Cut');
    $('cutBtn').disabled = running || !state.designs.length;
    $('cutModeHint').textContent = layersMode
        ? 'Cuts one colour at a time and pauses so you can load the next vinyl.'
        : 'Sends every colour in a single job (one sheet, or a pen plotter).';
}

function payloadFor(groups, opts) {
    return S.protocol === 'hpgl' ? toHPGL(groups, opts) : toGCode(groups, opts);
}

function stepsFor(job, mode) {
    const extras = job.extras.length ? job.extras : null;
    if (mode === 'all') {
        const groups = job.layers.map((l, i) => ({ paths: l.paths, color: l.color, pen: i + 1 }));
        if (extras) groups.push({ paths: extras, color: '#000000', pen: 1 });
        return [{ label: job.layers.length > 1 ? `${job.layers.length} colours` : job.layers[0].name, color: null, groups }];
    }
    return job.layers.map((l, i) => ({
        label: l.name, color: l.color,
        groups: [{ paths: l.paths, color: l.color, pen: i + 1 }, ...(extras ? [{ paths: extras, color: l.color, pen: i + 1 }] : [])],
    }));
}

async function startCut(onlyColors) {
    if (running) return;
    if (!serial.supported) { toast('This browser can’t connect to the cutter. Use Chrome or Edge, or export a file instead.', 'error'); return; }
    if (!serial.isConnected) { const ok = await connect(); if (!ok) return; }
    const opts = jobOpts();
    const job = buildJob(state.designs, layersFor(onlyColors), opts);
    if (!job.layers.length) { toast('Nothing to cut — all colours are skipped or empty.', 'warn'); return; }
    if (job.outside) {
        const ok = await confirmDialog('Design goes past the material', 'Some paths (or the weed border / registration marks) are outside the material area. The blade may run off the vinyl. Cut anyway?', 'Cut anyway');
        if (!ok) return;
    }
    const mode = onlyColors ? 'layers' : S.cutMode;
    const steps = stepsFor(job, mode);
    const prompt = mode === 'layers' && steps.length > 1;

    setRunning(true);
    cancelRun = false;
    let completed = 0, aborted = false;
    try {
        for (let i = 0; i < steps.length; i++) {
            if (cancelRun) { aborted = true; break; }
            const st = steps[i];
            if (prompt) {
                const choice = await layerPrompt(i, steps.length, st);
                if (choice === 'skip') continue;
                if (choice !== 'cut') { aborted = true; break; }
            }
            const payload = payloadFor(st.groups, opts);
            const label = steps.length > 1 ? `${i + 1}/${steps.length} · ${st.label}` : st.label;
            setProgress(0, label);
            serial.log(`Sending ${label} (${(payload.length / 1024).toFixed(1)} KB)…`);
            const res = await serial.runJob(payload, {
                protocol: S.protocol,
                waitOk: S.protocol === 'gcode' && S.gWaitOk,
                throttleMs: S.throttleOn ? Math.max(0, +S.throttleDelay || 0) : 0,
                penUp: S.gPenUp, penDown: S.gPenDown,
                onProgress: (f) => setProgress(f, label),
            });
            if (res === 'aborted') { aborted = true; break; }
            completed++;
            serial.log(`${label}: sent. The cutter runs from its own buffer now.`, 'info');
        }
    } catch (err) {
        aborted = true;
        toast(`Cut failed: ${err.message}`, 'error');
        serial.log(`Job error: ${err.message}`, 'error');
    }
    setRunning(false);
    if (!aborted && completed) toast(completed > 1 ? `All ${completed} colours sent to the cutter.` : 'Job sent to the cutter.', 'ok');
    else if (aborted && completed) toast(`Stopped after ${completed} colour${completed === 1 ? '' : 's'}.`, 'warn');
}

function setRunning(on) {
    running = on;
    $('runControls').hidden = !on;
    $('progressBox').hidden = !on;
    $('cutBtn').hidden = on;
    $('connPill').classList.toggle('busy', on);
    $('connText').textContent = on ? 'Cutting…' : (serial.isConnected ? 'Connected' : 'Not connected');
    setPauseLabel(false);
    updateCutButton();
}
function setProgress(f, label) {
    $('progressFill').style.width = (f * 100).toFixed(1) + '%';
    $('progressText').textContent = `${label} — ${Math.round(f * 100)}% sent`;
}
function setPauseLabel(paused) {
    const b = $('pauseBtn');
    b.querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
    b.querySelector('span').textContent = paused ? 'Resume' : 'Pause';
}
serial.on('pause', setPauseLabel);
$('pauseBtn').onclick = () => serial.paused ? serial.resume() : serial.pause();
$('stopBtn').onclick = async () => {
    cancelRun = true;
    serial.abort();
    try {
        if (S.protocol === 'hpgl') { await serial.writeRaw('PU;\n'); await serial.writeRaw('PU0,0;\n'); }
        else {
            const le = LINE_ENDINGS[S.lineEnding] || '\r\n';
            if (S.gPenUp) await serial.writeRaw(S.gPenUp + le);
            await serial.writeRaw('G0 X0 Y0' + le);
        }
        serial.log('Stopped: blade lifted, returning to origin after the buffered moves.', 'warn');
    } catch { }
};
$('cutBtn').onclick = () => startCut();

function layerPrompt(i, n, st) {
    return new Promise(resolve => {
        const dlg = $('layerDialog');
        $('ldStep').textContent = `Colour ${i + 1} of ${n}`;
        $('ldSwatch').style.background = st.color || '#888';
        $('ldTitle').textContent = `Load ${st.label.toLowerCase()} vinyl`;
        $('ldText').textContent = i === 0
            ? 'Put this colour’s vinyl in the cutter and set the origin, then press Cut.'
            : 'Wait for the previous colour to finish cutting, swap in this colour’s vinyl at the same origin, then press Cut.';
        dlg.returnValue = '';
        dlg.onclose = () => resolve(dlg.returnValue || 'cancel');
        dlg.showModal();
    });
}
function confirmDialog(title, text, yes = 'Continue') {
    return new Promise(resolve => {
        const dlg = $('confirmDialog');
        $('cdTitle').textContent = title; $('cdText').textContent = text; $('cdYes').textContent = yes;
        dlg.returnValue = '';
        dlg.onclose = () => resolve(dlg.returnValue === 'yes');
        dlg.showModal();
    });
}

// ═══ Connection ══════════════════════════════════════════════════════════════
async function connect() {
    const btn = $('connectBtn');
    btn.disabled = true;
    try {
        serial.lineEnding = LINE_ENDINGS[S.lineEnding] || '\r\n';
        return await serial.connect({ baudRate: +S.baudRate, flowControl: S.flowControl, dtr: S.dtr, rts: S.rts });
    } catch (err) {
        toast(`Couldn’t connect: ${err.message}`, 'error');
        return false;
    } finally { btn.disabled = false; }
}
serial.on('state', (on) => {
    $('connPill').className = 'pill ' + (on ? 'on' : 'off');
    $('connText').textContent = on ? 'Connected' : 'Not connected';
    $('connectBtn').querySelector('span').textContent = on ? 'Disconnect' : 'Connect cutter';
    $('connectBtn').classList.toggle('primary', !on);
    if (!on && running) toast('Cutter disconnected during the job.', 'error');
    updateCutButton();
});
$('connectBtn').onclick = async () => {
    if (serial.isConnected) {
        if (running && !(await confirmDialog('Disconnect while cutting?', 'The job will stop sending. The cutter may finish what is already in its buffer.', 'Disconnect'))) return;
        cancelRun = true;
        await serial.disconnect();
    } else await connect();
};

// console
const logEl = $('terminalLog');
const termMode = () => document.querySelector('input[name=termMode]:checked').value;
serial.on('log', (msg, type, bytes) => {
    const div = document.createElement('div');
    div.className = 'l-' + type;
    let text = msg;
    if (termMode() === 'hex' && bytes) text = Array.from(bytes).map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
    if (type === 'sent' && text.length > 400) text = text.slice(0, 400) + '…';
    div.textContent = (type === 'sent' ? '→ ' : type === 'received' ? '← ' : '• ') + text;
    logEl.appendChild(div);
    while (logEl.childElementCount > 500) logEl.firstChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
});
$('clearLog').onclick = () => { logEl.innerHTML = ''; };
$('manualCommand').addEventListener('keydown', async (e) => {
    e.stopPropagation();
    if (e.key !== 'Enter' || !e.target.value.trim()) return;
    if (!serial.isConnected) { toast('Not connected.', 'warn'); return; }
    try { serial.lineEnding = LINE_ENDINGS[S.lineEnding]; await serial.sendLine(e.target.value.trim()); e.target.value = ''; }
    catch (err) { toast(err.message, 'error'); }
});

// jog / test
async function sendRaw(text) {
    if (!serial.isConnected) { toast('Connect the cutter first.', 'warn'); return false; }
    if (running) { toast('Wait for the current job to finish.', 'warn'); return false; }
    try { await serial.writeRaw(text); return true; } catch (err) { toast(err.message, 'error'); return false; }
}
document.querySelectorAll('[data-jog]').forEach(b => b.onclick = () => {
    const [dx, dy] = b.dataset.jog.split(',').map(Number), st = +S.jogStep || 10;
    const le = LINE_ENDINGS[S.lineEnding] || '\r\n';
    sendRaw(S.protocol === 'hpgl' ? `PU;PR${dx * st * 40},${dy * st * 40};PA;\n` : `G91${le}G0 X${dx * st} Y${dy * st}${le}G90${le}`);
});
$('jogHome').onclick = () => sendRaw(S.protocol === 'hpgl' ? 'PU0,0;\n' : `G0 X0 Y0${LINE_ENDINGS[S.lineEnding] || '\r\n'}`);
$('testCircleBtn').onclick = async () => {
    if (!serial.isConnected) { toast('Connect the cutter first.', 'warn'); return; }
    if (running) return;
    const pts = new Float64Array(2 * 73);
    for (let i = 0; i <= 72; i++) { const t = i / 72 * Math.PI * 2; pts[i * 2] = 20 + 10 * Math.cos(t); pts[i * 2 + 1] = 20 + 10 * Math.sin(t); }
    const payload = payloadFor([{ paths: [{ closed: true, pts }], color: '#000000' }], { ...jobOpts(), park: 'origin' });
    setRunning(true);
    try { await serial.runJob(payload, { protocol: S.protocol, waitOk: S.protocol === 'gcode' && S.gWaitOk, onProgress: f => setProgress(f, 'Test circle (20 mm)') }); }
    catch (err) { toast(err.message, 'error'); }
    setRunning(false);
};

// ═══ Export ══════════════════════════════════════════════════════════════════
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'layer';
function baseName() {
    if (!state.designs.length) return 'cut-job';
    const n = state.designs[0].name.replace(/\.[^.]+$/, '');
    return slug(n) + (state.designs.length > 1 ? '-and-more' : '');
}
function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/octet-stream' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}
async function exportFiles(scope, f, onlyColors) {
    const opts = jobOpts();
    if (f === 'svg') opts.overcut = 0;
    const job = buildJob(state.designs, layersFor(onlyColors), opts);
    if (!job.layers.length) { toast('Nothing to export — all colours are skipped or empty.', 'warn'); return; }
    const files = [];
    const base = baseName();
    const one = onlyColors && job.layers.length === 1;
    if (f === 'svg') {
        if (scope === 'all') files.push([`${base}${one ? '-' + slug(job.layers[0].name) : ''}.svg`, toSVG(job.layers, job.extras, opts)]);
        else job.layers.forEach((l, i) => files.push([`${base}-${i + 1}-${slug(l.name)}.svg`, toSVG([l], job.extras, opts)]));
    } else {
        const build = f === 'plt' ? toHPGL : toGCode;
        if (scope === 'all' && !one) files.push([`${base}.${f}`, build(stepsFor(job, 'all')[0].groups, opts)]);
        else stepsFor(job, 'layers').forEach((st, i) => files.push([`${base}${one ? '' : '-' + (i + 1)}-${slug(st.label)}.${f}`, build(st.groups, opts)]));
    }
    for (let i = 0; i < files.length; i++) {
        download(...files[i]);
        if (i < files.length - 1) await new Promise(r => setTimeout(r, 300));
    }
    toast(files.length > 1 ? `Exported ${files.length} files (one per colour).` : `Exported ${files[0][0]}`, 'ok');
}
$('exportBtn').onclick = (e) => { e.stopPropagation(); $('exportMenu').hidden = !$('exportMenu').hidden; };
document.addEventListener('click', (e) => { if (!$('exportMenu').contains(e.target)) $('exportMenu').hidden = true; });
document.querySelectorAll('[data-export]').forEach(b => b.onclick = () => {
    $('exportMenu').hidden = true;
    if (!state.designs.length) { toast('Open a design first.', 'warn'); return; }
    exportFiles(b.dataset.export, b.dataset.fmt);
});

// ═══ Import ══════════════════════════════════════════════════════════════════
let worker = null, workerSeq = 0;
const workerJobs = new Map();
function svgToPaths(text) {
    if (!worker) {
        worker = new Worker('./svg-worker.js');
        worker.onmessage = (e) => { const j = workerJobs.get(e.data.id); if (j) { workerJobs.delete(e.data.id); e.data.type === 'done' ? j.resolve(e.data) : j.reject(new Error(e.data.error)); } };
        worker.onerror = (e) => { workerJobs.forEach(j => j.reject(new Error(e.message || 'SVG worker crashed'))); workerJobs.clear(); worker = null; };
    }
    const id = ++workerSeq;
    return new Promise((resolve, reject) => { workerJobs.set(id, { resolve, reject }); worker.postMessage({ id, svgText: text, units: S.svgUnits }); });
}

async function importFiles(fileList) {
    for (const file of Array.from(fileList)) {
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        const item = document.createElement('div');
        item.className = 'loading-item';
        item.innerHTML = '<span class="spinner"></span><span></span>';
        item.lastChild.textContent = `Reading ${file.name}…`;
        $('loadingList').appendChild(item);
        try {
            if (/^(png|jpe?g|webp|bmp|gif)$/.test(ext) || (file.type || '').startsWith('image/') && ext !== 'svg') {
                await trace.openImage(file);
                continue;
            }
            const text = await file.text();
            let paths, warnings = null;
            if (ext === 'svg' || /^\s*(<\?xml|<svg)/i.test(text.slice(0, 200))) {
                const res = await svgToPaths(text);
                paths = res.paths; warnings = res.warnings;
            } else if (['plt', 'hpgl', 'hpg'].includes(ext) || /^\s*IN;/i.test(text)) paths = parseHPGL(text);
            else paths = parseGCode(text);
            if (!paths.length) { toast(`${file.name}: no cuttable paths found.`, 'error'); continue; }
            addDesign(file.name, paths);
            if (warnings) {
                const w = [];
                if (warnings.text) w.push(`${warnings.text} text object${warnings.text > 1 ? 's' : ''} skipped — convert text to paths/outlines first`);
                if (warnings.images) w.push(`${warnings.images} embedded image${warnings.images > 1 ? 's' : ''} ignored`);
                if (warnings.unknownColors?.length) w.push(`unrecognised colour ${warnings.unknownColors.slice(0, 2).join(', ')} treated as black`);
                if (w.length) toast(`${file.name}: ${w.join('; ')}.`, 'warn', 8000);
            }
        } catch (err) {
            toast(`${file.name}: ${err.message}`, 'error', 7000);
        } finally { item.remove(); }
    }
}

function addDesign(name, paths) {
    pushHistory();
    const d = new Design(name, paths);
    const pad = extrasPad(), o = jobOpts();
    let x = pad, y = pad;
    if (state.designs.length) {
        const u = unionBounds(state.designs);
        if (u.maxX + 5 + d.W <= o.materialW) { x = u.maxX + 5 + (S.weedBorder || S.regMarks ? pad : 0); y = pad; }
        else if (u.maxY + 5 + d.H <= o.materialH) { x = pad; y = u.maxY + 5 + (S.weedBorder || S.regMarks ? pad : 0); }
    }
    d.x = x; d.y = y;
    state.designs.push(d);
    state.sel = new Set([d.id]);
    changed();
    if (d.W + pad > o.materialW || d.H + pad > o.materialH) {
        toast(`${name} is ${fmt(d.W)} × ${fmt(d.H)} mm — bigger than the material. Use “Fit” or set W/H in Arrange.`, 'warn', 8000);
    }
}

// ═══ Trace & Fill ════════════════════════════════════════════════════════════
const trace = initTrace({
    toast,
    addTraced(name, paths, { penWidth = 0, world = false, replace = null } = {}) {
        if (!paths.length) return;
        if (world) {
            pushHistory();
            const d = bakeDesign(name, paths);
            d.penWidth = penWidth;
            if (replace) {
                const idx = Math.min(...replace.map(r => state.designs.indexOf(r)).filter(i => i >= 0));
                state.designs = state.designs.filter(x => !replace.includes(x));
                state.designs.splice(Math.max(0, Math.min(idx, state.designs.length)), 0, d);
            } else state.designs.push(d);
            state.sel = new Set([d.id]);
            changed();
        } else {
            addDesign(name, paths);
            const d = state.designs[state.designs.length - 1];
            d.penWidth = penWidth;
            requestDraw();
        }
        toast(`${penWidth ? 'Contour fill' : 'Trace'} added: ${paths.length.toLocaleString()} paths.`, 'ok');
    },
});
$('fillBtn').onclick = () => trace.openSelection(selected(), state.layers);
$('traceBtn').onclick = () => { $('fileInput').accept = '.png,.jpg,.jpeg,.webp,.bmp,.gif'; $('fileInput').click(); setTimeout(() => { $('fileInput').accept = FILE_ACCEPT; }, 1000); };
const FILE_ACCEPT = $('fileInput').accept;

$('openBtn').onclick = () => $('fileInput').click();
$('emptyOpenBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => { importFiles(e.target.files); e.target.value = ''; };

let dragDepth = 0;
window.addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragDepth++; $('dropOverlay').classList.add('active'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropOverlay').classList.remove('active'); } });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('dropOverlay').classList.remove('active');
    if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
});

// ═══ Settings wiring ═════════════════════════════════════════════════════════
function applySettingsToDom() {
    document.querySelectorAll('[data-setting]').forEach(el => {
        const k = el.dataset.setting, v = S[k];
        if (el.type === 'checkbox') el.checked = !!v;
        else if (el.type === 'radio') el.checked = el.value === v;
        else if (el.tagName === 'BUTTON') el.classList.toggle('on', !!v);
        else el.value = v ?? '';
    });
    refreshSettingUi();
}
function refreshSettingUi() {
    document.querySelectorAll('[data-show-for]').forEach(el => { el.hidden = el.dataset.showFor !== S.protocol; });
    document.querySelectorAll('.opt').forEach(opt => {
        const cb = opt.querySelector('input[type=checkbox]'), extra = opt.querySelector('.opt-extra');
        if (cb && extra) opt.classList.toggle('off', !cb.checked);
    });
    $('mirrorBadge').hidden = !S.mirror;
    const mt = machineTransform(jobOpts());
    const [hx, hy] = mt.from(0, 0), o = jobOpts();
    const pos = `${hy > o.materialH / 2 ? 'top' : 'bottom'}-${hx > o.materialW / 2 ? 'right' : 'left'}`;
    $('homeHint').textContent = `Machine 0,0 at ${pos} (orange target)`;
    updateCutButton();
}
document.querySelectorAll('[data-setting]').forEach(el => {
    const k = el.dataset.setting;
    const handler = () => {
        if (el.type === 'checkbox') S[k] = el.checked;
        else if (el.type === 'radio') { if (!el.checked) return; S[k] = el.value; }
        else if (el.tagName === 'BUTTON') { el.classList.toggle('on'); S[k] = el.classList.contains('on'); }
        else S[k] = el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
        saveSettings();
        refreshSettingUi();
        if (k === 'materialW' || k === 'materialH') fitView();
        if (k === 'lineEnding') serial.lineEnding = LINE_ENDINGS[S.lineEnding];
        if ((k === 'dtr' || k === 'rts') && serial.isConnected) serial.setSignals({ dataTerminalReady: S.dtr, requestToSend: S.rts });
        invalidateJob();
        requestDraw();
    };
    el.addEventListener(el.tagName === 'BUTTON' ? 'click' : 'change', handler);
});

// ═══ Keyboard ════════════════════════════════════════════════════════════════
const typing = () => { const a = document.activeElement; return a && (a.tagName === 'INPUT' || a.tagName === 'SELECT' || a.tagName === 'TEXTAREA'); };
window.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); $('fileInput').click(); return; }
    if (typing()) return;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); redo(); return; }
    if (mod && k === 'd') { e.preventDefault(); duplicate(); return; }
    if (mod && k === 'g') { e.preventDefault(); e.shiftKey ? ungroupSel() : groupSel(); return; }
    if (mod && k === 'a') { e.preventDefault(); $('selectAllBtn').click(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSel(); return; }
    if (e.key === 'Escape') { state.sel.clear(); $('exportMenu').hidden = true; renderObjects(); syncArrange(); requestDraw(); return; }
    if (e.key.startsWith('Arrow') && state.sel.size) {
        e.preventDefault();
        const st = e.shiftKey ? 10 : (e.altKey ? 0.1 : 1);
        const dx = e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0;
        const dy = e.key === 'ArrowDown' ? -st : e.key === 'ArrowUp' ? st : 0;
        edit(sel => sel.forEach(d => d.moveBy(dx, dy)));
        return;
    }
    if (!mod && k === 'f') { fitView(); return; }
    if (!mod && (k === '=' || k === '+')) { zoomAt(view.w / 2, view.h / 2, 1.25); return; }
    if (!mod && k === '-') { zoomAt(view.w / 2, view.h / 2, 0.8); return; }
    if (e.code === 'Space' && !spaceDown) { e.preventDefault(); spaceDown = true; if (!drag) canvas.style.cursor = 'grab'; }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') { spaceDown = false; if (!drag) canvas.style.cursor = 'default'; } });
window.addEventListener('beforeunload', (e) => { if (running) { e.preventDefault(); e.returnValue = ''; } });

$('undoBtn').onclick = undo;
$('redoBtn').onclick = redo;

// ═══ Toasts ══════════════════════════════════════════════════════════════════
function toast(msg, type = 'info', ms = 4500) {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('toasts').appendChild(el);
    while ($('toasts').childElementCount > 4) $('toasts').firstChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 250); }, ms);
}

// ═══ Boot ════════════════════════════════════════════════════════════════════
if (!serial.supported) $('serialWarning').hidden = false;
applySettingsToDom();
updateUndoButtons();
changed();

// handy for debugging from the console
window.rabbit = { state, S, getJob, importFiles, serial };
