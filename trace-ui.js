/**
 * trace-ui.js — "Trace & Fill" dialog (features from PlotterFill)
 *
 *  - Trace PNG/JPG images into cut outlines, in one colour (threshold) or several
 *    (k-means colour detection → one colour layer per detected colour).
 *  - Contour-fill images or selected shapes with concentric pen lines, with pen
 *    profiles (tip size + line spacing) and centre lines for thin areas.
 *  - Smoothing / simplification / minimum length cleanup, live preview.
 */
import { colorName } from './core.js';

const $ = (id) => document.getElementById(id);
const OPTS_KEY = 'rabbit-trace-v1';
const PROFILES_KEY = 'rabbit-pen-profiles';
const BUILTIN_PROFILES = [
    { name: '0.3 mm fineliner', penMM: 0.3, spacingMM: 0.3 },
    { name: '0.5 mm ballpoint', penMM: 0.5, spacingMM: 0.5 },
    { name: '0.8 mm felt-tip', penMM: 0.8, spacingMM: 0.8 },
    { name: '1.0 mm marker', penMM: 1.0, spacingMM: 1.0 },
];
const DEFAULT_OPTS = {
    colorMode: 'multi', threshold: 128, invert: false, numColors: 0, widthMM: 100, detail: 8,
    penMM: 0.5, spacingMM: 0.5, thinAreas: true, replace: true, smoothing: 2, simplifyMM: 0.05, minLengthMM: 1, despeckle: true,
    showOriginal: true,
};
const MAX_PIXELS = 3_500_000;

const hex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** k-means on RGB, furthest-point initialisation (deterministic) */
function kmeans(px, k) {
    const valid = [];
    for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 30) valid.push(px[i], px[i + 1], px[i + 2]);
    const n = valid.length / 3;
    if (!n) return [];
    k = Math.min(k, n);
    let mr = 0, mg = 0, mb = 0;
    for (let i = 0; i < n; i++) { mr += valid[i * 3]; mg += valid[i * 3 + 1]; mb += valid[i * 3 + 2]; }
    const cents = [];
    const d2 = (i, c) => (valid[i * 3] - c[0]) ** 2 + (valid[i * 3 + 1] - c[1]) ** 2 + (valid[i * 3 + 2] - c[2]) ** 2;
    // first: pixel furthest from mean colour, then furthest from chosen ones
    let seed = [mr / n, mg / n, mb / n];
    for (let c = 0; c < k; c++) {
        let best = 0, bd = -1;
        for (let i = 0; i < n; i++) {
            let md = c === 0 ? d2(i, seed) : Infinity;
            for (const ct of cents) md = Math.min(md, d2(i, ct));
            if (md > bd) { bd = md; best = i; }
        }
        if (bd <= 0 && c > 0) break;
        cents.push([valid[best * 3], valid[best * 3 + 1], valid[best * 3 + 2]]);
    }
    const asg = new Int32Array(n);
    for (let it = 0; it < 20; it++) {
        for (let i = 0; i < n; i++) {
            let bc = 0, bd = Infinity;
            for (let c = 0; c < cents.length; c++) { const d = d2(i, cents[c]); if (d < bd) { bd = d; bc = c; } }
            asg[i] = bc;
        }
        const sums = cents.map(() => [0, 0, 0, 0]);
        for (let i = 0; i < n; i++) { const s = sums[asg[i]]; s[0] += valid[i * 3]; s[1] += valid[i * 3 + 1]; s[2] += valid[i * 3 + 2]; s[3]++; }
        let moved = false;
        sums.forEach((s, c) => {
            if (!s[3]) return;
            const nc = [s[0] / s[3], s[1] / s[3], s[2] / s[3]];
            if (Math.abs(nc[0] - cents[c][0]) + Math.abs(nc[1] - cents[c][1]) + Math.abs(nc[2] - cents[c][2]) > 0.5) moved = true;
            cents[c] = nc;
        });
        if (!moved) break;
    }
    const counts = new Array(cents.length).fill(0);
    for (let i = 0; i < n; i++) counts[asg[i]]++;
    return cents.map((c, i) => ({ rgb: c.map(Math.round), color: hex(...c), share: counts[i] / n }))
        .filter(c => c.share > 0).sort((a, b) => b.share - a.share);
}

export function initTrace(api) {
    const dlg = $('traceDialog');
    const cv = $('trCanvas'), cx = cv.getContext('2d');
    let O = { ...DEFAULT_OPTS };
    try { O = { ...O, ...JSON.parse(localStorage.getItem(OPTS_KEY) || '{}') }; } catch { }
    const saveOpts = () => { try { localStorage.setItem(OPTS_KEY, JSON.stringify(O)); } catch { } };

    let src = null;      // {kind:'image', img, name} | {kind:'vector', designs, bounds, colors}
    let mode = 'outline';
    let clusters = [];   // [{color, rgb, share, enabled}]
    let result = null;   // {paths, mode}
    let lastMasks = null;
    let seq = 0, timer = null;

    const worker = new Worker('./trace-worker.js');
    const pending = new Map();
    worker.onmessage = (e) => {
        const job = pending.get(e.data.id);
        if (!job) return;
        if (e.data.type === 'progress') { job.progress(e.data.value); return; }
        pending.delete(e.data.id);
        e.data.type === 'done' ? job.resolve(e.data.paths) : job.reject(new Error(e.data.error));
    };
    const runWorker = (msg, progress) => new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject, progress });
        worker.postMessage({ ...msg, id }, msg.masks.map(m => m.data.buffer));
    });

    // ── profiles ──
    const customProfiles = () => { try { return JSON.parse(localStorage.getItem(PROFILES_KEY)) || []; } catch { return []; } };
    function renderProfiles() {
        const sel = $('trProfile');
        sel.innerHTML = '<option value="">Custom</option>';
        const add = (p, key) => { const o = document.createElement('option'); o.value = key; o.textContent = p.name; sel.appendChild(o); };
        BUILTIN_PROFILES.forEach((p, i) => add(p, 'b' + i));
        customProfiles().forEach((p, i) => add(p, 'c' + i));
        const all = [...BUILTIN_PROFILES.map((p, i) => ['b' + i, p]), ...customProfiles().map((p, i) => ['c' + i, p])];
        const match = all.find(([, p]) => p.penMM === +O.penMM && p.spacingMM === +O.spacingMM);
        sel.value = match ? match[0] : '';
        $('trProfileDel').disabled = !sel.value.startsWith('c');
    }
    $('trProfile').onchange = () => {
        const v = $('trProfile').value;
        const p = v.startsWith('b') ? BUILTIN_PROFILES[+v.slice(1)] : v.startsWith('c') ? customProfiles()[+v.slice(1)] : null;
        if (p) { O.penMM = p.penMM; O.spacingMM = p.spacingMM; syncControls(); changed(); }
        $('trProfileDel').disabled = !v.startsWith('c');
    };
    $('trProfileSave').onclick = () => {
        const name = prompt('Name for this pen profile:', `${O.penMM} mm pen`);
        if (!name) return;
        const list = customProfiles().filter(p => p.name !== name);
        list.push({ name, penMM: +O.penMM, spacingMM: +O.spacingMM });
        localStorage.setItem(PROFILES_KEY, JSON.stringify(list));
        renderProfiles();
    };
    $('trProfileDel').onclick = () => {
        const v = $('trProfile').value;
        if (!v.startsWith('c')) return;
        const list = customProfiles(); list.splice(+v.slice(1), 1);
        localStorage.setItem(PROFILES_KEY, JSON.stringify(list));
        renderProfiles();
    };

    // ── controls ──
    const controls = {
        trThreshold: 'threshold', trInvert: 'invert', trNumColors: 'numColors', trWidth: 'widthMM', trDetail: 'detail',
        trPen: 'penMM', trSpacing: 'spacingMM', trThin: 'thinAreas', trReplace: 'replace', trSmooth: 'smoothing',
        trSimplify: 'simplifyMM', trMinLen: 'minLengthMM', trShowOrig: 'showOriginal', trDespeckle: 'despeckle',
    };
    function syncControls() {
        for (const [id, k] of Object.entries(controls)) {
            const el = $(id);
            if (el.type === 'checkbox') el.checked = !!O[k]; else el.value = O[k];
            const out = $(id + 'Val'); if (out) out.textContent = (k === 'numColors' && !O[k]) ? 'Auto' : O[k];
        }
        document.querySelectorAll('input[name=trColorMode]').forEach(r => r.checked = r.value === O.colorMode);
        document.querySelectorAll('input[name=trMode]').forEach(r => r.checked = r.value === mode);
        renderProfiles();
        refreshVisibility();
    }
    for (const [id, k] of Object.entries(controls)) {
        const el = $(id);
        el.addEventListener('input', () => {
            O[k] = el.type === 'checkbox' ? el.checked : (el.type === 'range' || el.type === 'number' ? +el.value : el.value);
            const out = $(id + 'Val'); if (out) out.textContent = (k === 'numColors' && !O[k]) ? 'Auto' : O[k];
            if (k === 'penMM' || k === 'spacingMM') renderProfiles();
            if (k === 'showOriginal') { drawPreview(); saveOpts(); return; }
            if (k === 'replace') { saveOpts(); return; }
            if (k === 'numColors') { detectColors(); }
            changed();
        });
    }
    document.querySelectorAll('input[name=trColorMode]').forEach(r => r.onchange = () => { O.colorMode = r.value; if (O.colorMode === 'multi' && !clusters.length) detectColors(); refreshVisibility(); changed(); });
    document.querySelectorAll('input[name=trMode]').forEach(r => r.onchange = () => { mode = r.value; refreshVisibility(); changed(); });

    function refreshVisibility() {
        const img = src?.kind === 'image';
        $('trOutlineOpt').classList.toggle('disabled', !img);
        $('trOutlineOpt').querySelector('input').disabled = !img;
        $('trImageColors').hidden = !img;
        $('trVectorColors').hidden = img;
        $('trSingle').hidden = !img || O.colorMode !== 'single';
        $('trMulti').hidden = !img || O.colorMode !== 'multi';
        $('trSizeSec').hidden = !img;
        $('trPenSec').hidden = mode !== 'fill';
        $('trReplaceRow').hidden = img;
        $('trModeHint').textContent = mode === 'outline'
            ? 'Traces the edge of each colour region — ready to cut in vinyl.'
            : 'Fills each shape with concentric pen lines spaced by the pen width — for pen plotters.';
        $('trApply').textContent = img ? 'Add to canvas' : (O.replace ? 'Replace with fill' : 'Add fill');
    }

    function renderSwatches() {
        const box = $('trSwatches');
        box.innerHTML = '';
        clusters.forEach((c) => {
            const row = document.createElement('label'); row.className = 'tr-swatch' + (c.enabled ? '' : ' off');
            const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = c.enabled;
            cb.onchange = () => { c.enabled = cb.checked; row.classList.toggle('off', !c.enabled); changed(); };
            const sw = document.createElement('i'); sw.style.background = c.color;
            const name = document.createElement('span'); name.textContent = `${colorName(c.color)} ${c.color}`;
            const share = document.createElement('em'); share.textContent = c.share != null ? Math.round(c.share * 100) + '%' : '';
            row.append(cb, sw, name, share);
            box.appendChild(row);
        });
    }

    // ── colour detection on a thumbnail ──
    function detectColors() {
        if (src?.kind !== 'image') return;
        const img = src.img, s = Math.min(1, 240 / Math.max(img.naturalWidth, img.naturalHeight));
        const tw = Math.max(1, Math.round(img.naturalWidth * s)), th = Math.max(1, Math.round(img.naturalHeight * s));
        const c = document.createElement('canvas'); c.width = tw; c.height = th;
        const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingEnabled = false; g.drawImage(img, 0, 0, tw, th);
        const px = g.getImageData(0, 0, tw, th).data;
        let found;
        if (+O.numColors > 0) found = kmeans(px, +O.numColors);
        else {
            // Auto: over-segment, then merge look-alike colours and drop anti-aliasing specks
            found = kmeans(px, 12);
            const dist = (a, b) => Math.hypot(a.rgb[0] - b.rgb[0], a.rgb[1] - b.rgb[1], a.rgb[2] - b.rgb[2]);
            let merged = true;
            while (merged && found.length > 1) {
                merged = false;
                let bi = -1, bj = -1, bd = Infinity;
                for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) {
                    const small = Math.min(found[i].share, found[j].share) < 0.004;
                    const d = dist(found[i], found[j]) * (small ? 0.3 : 1);
                    if (d < bd) { bd = d; bi = i; bj = j; }
                }
                if (bd < 48) {
                    const a = found[bi], b = found[bj], big = a.share >= b.share ? a : b, tot = a.share + b.share;
                    const keep = { rgb: big.rgb, color: big.color, share: tot };
                    found.splice(bj, 1); found.splice(bi, 1, keep);
                    merged = true;
                }
            }
            // small clusters lying between two bigger colours are anti-aliased edges → drop them
            const segDist = (p, a, b) => {
                const ab = [0, 1, 2].map(i => b.rgb[i] - a.rgb[i]), ap = [0, 1, 2].map(i => p.rgb[i] - a.rgb[i]);
                const l2 = ab.reduce((s, v) => s + v * v, 0) || 1;
                const t = Math.max(0, Math.min(1, ab.reduce((s, v, i) => s + v * ap[i], 0) / l2));
                return Math.hypot(...[0, 1, 2].map(i => ap[i] - t * ab[i]));
            };
            for (let i = found.length - 1; i >= 0; i--) {
                const p = found[i];
                if (p.share >= 0.05) continue;
                const bigger = found.filter(f => f !== p && f.share > p.share * 2);
                let isBlend = false;
                for (let a = 0; a < bigger.length && !isBlend; a++) for (let b = a + 1; b < bigger.length; b++) {
                    if (segDist(p, bigger[a], bigger[b]) < 22) { isBlend = true; break; }
                }
                if (isBlend) { found.splice(i, 1); }
            }
            // anything still tiny joins its nearest neighbour
            for (let i = found.length - 1; i >= 0 && found.length > 1; i--) {
                if (found[i].share >= 0.004) continue;
                const f = found.splice(i, 1)[0];
                let ni = 0, nd = Infinity;
                found.forEach((g, k) => { const d = dist(f, g); if (d < nd) { nd = d; ni = k; } });
                found[ni].share += f.share;
            }
            found.sort((a, b) => b.share - a.share);
        }
        // the colour that covers most of the border is probably the background → off by default
        const border = new Array(found.length).fill(0); let nb = 0;
        const near = (r, gg, b) => { let bi = 0, bd = Infinity; found.forEach((f, i) => { const d = (r - f.rgb[0]) ** 2 + (gg - f.rgb[1]) ** 2 + (b - f.rgb[2]) ** 2; if (d < bd) { bd = d; bi = i; } }); return bi; };
        for (let x = 0; x < tw; x++) for (const y of [0, th - 1]) { const i = (y * tw + x) * 4; if (px[i + 3] > 30) { border[near(px[i], px[i + 1], px[i + 2])]++; nb++; } }
        for (let y = 0; y < th; y++) for (const x of [0, tw - 1]) { const i = (y * tw + x) * 4; if (px[i + 3] > 30) { border[near(px[i], px[i + 1], px[i + 2])]++; nb++; } }
        const bg = nb ? border.indexOf(Math.max(...border)) : -1;
        clusters = found.map((f, i) => ({ ...f, enabled: !(i === bg && border[bg] / nb > 0.5) }));
        renderSwatches();
    }

    // ── masks ──
    function buildMasks() {
        if (src.kind === 'image') {
            const img = src.img, aspect = img.naturalHeight / img.naturalWidth;
            const widthMM = Math.max(1, +O.widthMM || 100);
            let ppm = Math.max(1, +O.detail || 8);
            while (widthMM * ppm * widthMM * aspect * ppm > MAX_PIXELS && ppm > 1) ppm *= 0.85;
            const w = Math.max(2, Math.round(widthMM * ppm)), h = Math.max(2, Math.round(widthMM * aspect * ppm));
            ppm = w / widthMM;
            const c = document.createElement('canvas'); c.width = w; c.height = h;
            const g = c.getContext('2d', { willReadFrequently: true });
            g.imageSmoothingQuality = 'high';
            g.drawImage(img, 0, 0, w, h);
            const px = g.getImageData(0, 0, w, h).data;
            const masks = [];
            if (O.colorMode === 'single') {
                const m = new Uint8Array(w * h), th = +O.threshold;
                for (let i = 0, j = 0; j < w * h; i += 4, j++) {
                    if (px[i + 3] <= 30) continue;
                    const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
                    m[j] = (O.invert ? lum >= th : lum < th) ? 1 : 0;
                }
                masks.push({ color: '#000000', data: m });
            } else {
                if (!clusters.length) detectColors();
                const on = clusters.filter(c => c.enabled);
                const datas = clusters.map(() => new Uint8Array(w * h));
                for (let i = 0, j = 0; j < w * h; i += 4, j++) {
                    if (px[i + 3] <= 30) continue;
                    let bi = 0, bd = Infinity;
                    for (let k = 0; k < clusters.length; k++) {
                        const r = clusters[k].rgb, d = (px[i] - r[0]) ** 2 + (px[i + 1] - r[1]) ** 2 + (px[i + 2] - r[2]) ** 2;
                        if (d < bd) { bd = d; bi = k; }
                    }
                    datas[bi][j] = 1;
                }
                clusters.forEach((c, k) => { if (c.enabled) masks.push({ color: c.color, data: datas[k] }); });
                if (!on.length) return null;
            }
            return { masks, w, h, pxPerMM: ppm, originX: 0, originY: 0 };
        }
        // vector selection → filled bitmap per colour
        const b = src.bounds, pad = 1;
        let ppm = Math.max(2, +O.detail || 8);
        const bw = b.w + 2 * pad, bh = b.h + 2 * pad;
        while (bw * bh * ppm * ppm > MAX_PIXELS && ppm > 1) ppm *= 0.85;
        const w = Math.max(2, Math.ceil(bw * ppm)), h = Math.max(2, Math.ceil(bh * ppm));
        const ox = b.minX - pad, oy = b.minY - pad, top = oy + h / ppm;
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d', { willReadFrequently: true });
        const masks = [];
        for (const col of src.colors) {
            if (!col.enabled) continue;
            g.clearRect(0, 0, w, h);
            g.fillStyle = '#000';
            for (const d of src.designs) {
                const ps = d.worldPaths(col.color);
                if (!ps.length) continue;
                const p2 = new Path2D();
                for (const p of ps) {
                    const a = p.pts;
                    p2.moveTo((a[0] - ox) * ppm, (top - a[1]) * ppm);
                    for (let k = 2; k < a.length; k += 2) p2.lineTo((a[k] - ox) * ppm, (top - a[k + 1]) * ppm);
                    p2.closePath();
                }
                g.fill(p2, 'evenodd');
            }
            const px = g.getImageData(0, 0, w, h).data, m = new Uint8Array(w * h);
            let any = 0;
            for (let i = 3, j = 0; j < w * h; i += 4, j++) if (px[i] > 127) { m[j] = 1; any = 1; }
            if (any) masks.push({ color: col.color, data: m });
        }
        return masks.length ? { masks, w, h, pxPerMM: ppm, originX: ox, originY: oy } : null;
    }

    function changed() {
        saveOpts();
        clearTimeout(timer);
        $('trStatus').textContent = 'Updating…';
        timer = setTimeout(run, 220);
    }

    async function run() {
        if (!src) return;
        const built = buildMasks();
        if (!built) { result = { paths: [], mode }; lastMasks = null; drawPreview(); $('trStatus').textContent = 'Nothing selected to trace — tick at least one colour.'; return; }
        lastMasks = { w: built.w, h: built.h, pxPerMM: built.pxPerMM, originX: built.originX, originY: built.originY };
        const myMode = mode;
        const myId = seq + 1;
        try {
            const t0 = performance.now();
            const paths = await runWorker({ ...built, mode, opts: { ...O } }, (v) => { if (myId === seq) $('trStatus').textContent = `Working… ${Math.round(v * 100)}%`; });
            if (myId !== seq) return; // a newer run started
            result = { paths, mode: myMode };
            const len = paths.reduce((s, p) => { let L = 0; for (let k = 2; k < p.pts.length; k += 2) L += Math.hypot(p.pts[k] - p.pts[k - 2], p.pts[k + 1] - p.pts[k - 1]); return s + L; }, 0);
            const cols = new Set(paths.map(p => p.color)).size;
            $('trStatus').textContent = `${paths.length.toLocaleString()} paths · ${cols} colour${cols === 1 ? '' : 's'} · ${(len / 1000).toFixed(2)} m · ${Math.round(performance.now() - t0)} ms`;
            $('trApply').disabled = !paths.length;
            drawPreview();
        } catch (err) {
            if (myId === seq) $('trStatus').textContent = 'Error: ' + err.message;
        }
    }

    // ── preview ──
    function drawPreview() {
        const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
        cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
        cx.setTransform(dpr, 0, 0, dpr, 0, 0);
        cx.fillStyle = '#f4f3ef'; cx.fillRect(0, 0, r.width, r.height);
        if (!src) return;
        // world-mm frame of the source
        let fx0, fy0, fw, fh;
        if (src.kind === 'image') { fw = Math.max(1, +O.widthMM || 100); fh = fw * src.img.naturalHeight / src.img.naturalWidth; fx0 = 0; fy0 = 0; }
        else { fx0 = src.bounds.minX; fy0 = src.bounds.minY; fw = src.bounds.w; fh = src.bounds.h; }
        const pad = 18, s = Math.min((r.width - 2 * pad) / fw, (r.height - 2 * pad) / fh);
        const ox = (r.width - fw * s) / 2, oy = (r.height + fh * s) / 2;
        const X = (x) => ox + (x - fx0) * s, Y = (y) => oy - (y - fy0) * s;
        if (O.showOriginal) {
            cx.globalAlpha = 0.22;
            if (src.kind === 'image') cx.drawImage(src.img, X(0), Y(fh), fw * s, fh * s);
            else for (const d of src.designs) for (const p of d.worldPaths()) {
                cx.beginPath(); const a = p.pts; cx.moveTo(X(a[0]), Y(a[1]));
                for (let k = 2; k < a.length; k += 2) cx.lineTo(X(a[k]), Y(a[k + 1]));
                cx.closePath(); cx.fillStyle = p.color; cx.fill('evenodd');
            }
            cx.globalAlpha = 1;
        }
        if (!result) return;
        const penPx = result.mode === 'fill' ? Math.max(0.8, (+O.penMM || 0.5) * s) : 1.2;
        cx.lineCap = 'round'; cx.lineJoin = 'round';
        const groups = new Map();
        for (const p of result.paths) { if (!groups.has(p.color)) groups.set(p.color, []); groups.get(p.color).push(p); }
        for (const [color, ps] of groups) {
            cx.beginPath();
            for (const p of ps) {
                const a = p.pts; cx.moveTo(X(a[0]), Y(a[1]));
                for (let k = 2; k < a.length; k += 2) cx.lineTo(X(a[k]), Y(a[k + 1]));
            }
            cx.strokeStyle = color; cx.lineWidth = penPx; cx.globalAlpha = result.mode === 'fill' ? 0.85 : 1;
            if (result.mode === 'outline' && /^#[0-9a-f]{6}$/i.test(color) && parseInt(color.slice(1), 16) > 0xd0d0d0) {
                cx.save(); cx.strokeStyle = 'rgba(40,45,55,.6)'; cx.lineWidth = 2.6; cx.stroke(); cx.restore();
            }
            cx.stroke();
            cx.globalAlpha = 1;
        }
    }
    new ResizeObserver(() => { if (dlg.open) drawPreview(); }).observe(cv);

    // ── open / apply ──
    function open() {
        result = null;
        $('trApply').disabled = true;
        syncControls();
        if (!dlg.open) dlg.showModal();
        drawPreview();
        changed();
    }

    $('trCancel').onclick = () => dlg.close();
    dlg.addEventListener('close', () => { src = null; result = null; seq++; });
    $('trApply').onclick = async () => {
        if (!result || !result.paths.length) return;
        const penWidth = result.mode === 'fill' ? +O.penMM : 0;
        if (src.kind === 'image') {
            api.addTraced(src.name, result.paths, { penWidth, world: false });
        } else {
            api.addTraced(src.designs.length === 1 ? `${src.designs[0].name.replace(/\.[^.]+$/, '')} fill` : 'Contour fill', result.paths,
                { penWidth, world: true, replace: O.replace ? src.designs : null });
        }
        dlg.close();
    };

    return {
        openImage(file) {
            return new Promise((resolve, reject) => {
                const url = URL.createObjectURL(file);
                const img = new Image();
                img.onload = () => {
                    src = { kind: 'image', img, name: file.name };
                    mode = 'outline';
                    clusters = [];
                    if (O.colorMode === 'multi') detectColors();
                    $('trSource').textContent = `${file.name} · ${img.naturalWidth} × ${img.naturalHeight} px`;
                    open();
                    resolve();
                };
                img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read this image')); };
                img.src = url;
            });
        },
        openSelection(designs, layers) {
            if (!designs.length) { api.toast('Select one or more objects to fill first.', 'warn'); return; }
            const bs = designs.map(d => d.bounds());
            const minX = Math.min(...bs.map(b => b.minX)), minY = Math.min(...bs.map(b => b.minY));
            const maxX = Math.max(...bs.map(b => b.maxX)), maxY = Math.max(...bs.map(b => b.maxY));
            const colors = [...new Set(designs.flatMap(d => d.colors))].map(c => ({ color: c, enabled: true, name: layers.find(l => l.color === c)?.name || colorName(c) }));
            src = { kind: 'vector', designs, bounds: { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY }, colors };
            mode = 'fill';
            $('trSource').textContent = `${designs.length === 1 ? designs[0].name : designs.length + ' objects'} · ${(maxX - minX).toFixed(1)} × ${(maxY - minY).toFixed(1)} mm`;
            const box = $('trVectorSwatches'); box.innerHTML = '';
            for (const c of colors) {
                const row = document.createElement('label'); row.className = 'tr-swatch';
                const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true;
                cb.onchange = () => { c.enabled = cb.checked; row.classList.toggle('off', !c.enabled); changed(); };
                const sw = document.createElement('i'); sw.style.background = c.color;
                const name = document.createElement('span'); name.textContent = c.name;
                row.append(cb, sw, name, document.createElement('em'));
                box.appendChild(row);
            }
            open();
        },
    };
}
