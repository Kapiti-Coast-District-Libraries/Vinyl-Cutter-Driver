/**
 * trace-worker.js — bitmap → paths (Web Worker)
 *
 * Ported and reworked from PlotterFill:
 *  - outline tracing (cut lines around each colour region)
 *  - concentric contour fill for pen plotters (distance-field iso-lines spaced by the pen width)
 *  - centre lines for areas thinner than the pen
 *  - smoothing, simplification and minimum-length cleanup
 *
 * Input  { id, masks:[{color, data:Uint8Array}], w, h, pxPerMM, originX, originY, mode:'outline'|'fill', opts }
 *        masks are w×h, 1 = ink. originX/Y = world mm of the bitmap's bottom-left corner.
 * Output { id, paths:[{color, closed, pts:Float32Array}] }  (millimetres, Y-up)
 */

const INF = 1e20;

// Exact Euclidean distance transform (Felzenszwalb & Huttenlocher), squared distances in/out.
function edt1d(f, n, d, v, z) {
    let k = 0;
    v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
        let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
        k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
        while (z[k + 1] < q) k++;
        d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
}
function edt(grid, w, h) {
    // grid: Float64Array with 0 at sources, INF elsewhere → squared distance (in place)
    const n = Math.max(w, h);
    const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
        edt1d(f, h, d, v, z);
        for (let y = 0; y < h; y++) grid[y * w + x] = d[y];
    }
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) f[x] = grid[y * w + x];
        edt1d(f, w, d, v, z);
        for (let x = 0; x < w; x++) grid[y * w + x] = d[x];
    }
    return grid;
}

/** signed distance in px: positive inside ink, 0 on the edge (between pixel centres). */
function signedDistance(mask, w, h) {
    const N = w * h;
    const inside = new Float64Array(N), outside = new Float64Array(N);
    for (let i = 0; i < N; i++) {
        if (mask[i]) { inside[i] = INF; outside[i] = 0; }
        else { inside[i] = 0; outside[i] = INF; }
    }
    edt(inside, w, h); edt(outside, w, h);
    const sd = new Float32Array(N);
    let max = 0;
    for (let i = 0; i < N; i++) {
        sd[i] = mask[i] ? Math.sqrt(inside[i]) - 0.5 : 0.5 - Math.sqrt(outside[i]);
        if (sd[i] > max) max = sd[i];
    }
    return { sd, max };
}

/**
 * Marching squares on a padded field (border cells must be below `level`), so every
 * contour is a closed loop. Returns arrays of [x0,y0,x1,y1,…] in pixel coordinates.
 */
function isoContours(field, w, h, level) {
    const segA = [], segB = [];
    const H = (x, y) => y * w + x;               // horizontal edge (x,y)-(x+1,y)
    const V = (x, y) => w * h + y * w + x;        // vertical edge   (x,y)-(x,y+1)
    for (let y = 0; y < h - 1; y++) {
        const r0 = y * w, r1 = r0 + w;
        for (let x = 0; x < w - 1; x++) {
            const tl = field[r0 + x], tr = field[r0 + x + 1], br = field[r1 + x + 1], bl = field[r1 + x];
            const c = (tl >= level ? 1 : 0) | (tr >= level ? 2 : 0) | (br >= level ? 4 : 0) | (bl >= level ? 8 : 0);
            if (c === 0 || c === 15) continue;
            const T = H(x, y), R = V(x + 1, y), B = H(x, y + 1), L = V(x, y);
            switch (c) {
                case 1: case 14: segA.push(L); segB.push(T); break;
                case 2: case 13: segA.push(T); segB.push(R); break;
                case 3: case 12: segA.push(L); segB.push(R); break;
                case 4: case 11: segA.push(R); segB.push(B); break;
                case 6: case 9: segA.push(T); segB.push(B); break;
                case 7: case 8: segA.push(L); segB.push(B); break;
                case 5: case 10: {
                    const centre = (tl + tr + br + bl) / 4 >= level;
                    if ((c === 5) === centre) { segA.push(L, T); segB.push(B, R); }
                    else { segA.push(L, R); segB.push(T, B); }
                    break;
                }
            }
        }
    }
    const n = segA.length;
    if (!n) return [];
    const adj = new Map();
    const link = (e, s) => { const a = adj.get(e); if (a === undefined) adj.set(e, [s]); else a.push(s); };
    for (let s = 0; s < n; s++) { link(segA[s], s); link(segB[s], s); }

    const point = (e) => {
        let x0, y0, x1, y1;
        if (e < w * h) { y0 = y1 = Math.floor(e / w); x0 = e - y0 * w; x1 = x0 + 1; }
        else { const k = e - w * h; y0 = Math.floor(k / w); x0 = x1 = k - y0 * w; y1 = y0 + 1; }
        const v0 = field[y0 * w + x0], v1 = field[y1 * w + x1];
        const t = Math.abs(v1 - v0) < 1e-9 ? 0.5 : (level - v0) / (v1 - v0);
        return [x0 + (x1 - x0) * t, y0 + (y1 - y0) * t];
    };

    const used = new Uint8Array(n);
    const out = [];
    for (let s0 = 0; s0 < n; s0++) {
        if (used[s0]) continue;
        used[s0] = 1;
        const start = segA[s0];
        const pts = [...point(start)];
        let edge = segB[s0];
        let guard = 0;
        while (guard++ < n + 2) {
            pts.push(...point(edge));
            if (edge === start) break;
            const cand = adj.get(edge);
            let next = -1;
            for (const s of cand) if (!used[s]) { next = s; break; }
            if (next < 0) break;
            used[next] = 1;
            edge = segA[next] === edge ? segB[next] : segA[next];
        }
        if (pts.length >= 6) out.push(pts);
    }
    return out;
}

/** centre lines of regions thinner than maxLevel (ridge of the distance field) */
function medialAxis(sd, w, h, minLevel, maxLevel) {
    const ridge = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = y * w + x, v = sd[i];
            if (v <= minLevel || v >= maxLevel) continue;
            let isMax = true;
            for (let dy = -1; dy <= 1 && isMax; dy++)
                for (let dx = -1; dx <= 1; dx++) {
                    if ((dx || dy) && sd[i + dy * w + dx] > v + 1e-3) { isMax = false; break; }
                }
            if (isMax) ridge[i] = 1;
        }
    }
    const used = new Uint8Array(w * h);
    const count = (i) => { let c = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && ridge[i + dy * w + dx]) c++; return c; };
    const chains = [];
    const walk = (i0) => {
        if (used[i0]) return;
        const pts = [];
        let i = i0;
        while (true) {
            used[i] = 1;
            pts.push(i % w, Math.floor(i / w));
            let best = -1, bv = -Infinity;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                if (!(dx || dy)) continue;
                const j = i + dy * w + dx;
                if (ridge[j] && !used[j] && sd[j] > bv) { bv = sd[j]; best = j; }
            }
            if (best < 0) break;
            i = best;
        }
        if (pts.length >= 6) chains.push(pts);
    };
    for (let i = w; i < w * (h - 1); i++) if (ridge[i] && count(i) <= 1) walk(i);
    for (let i = w; i < w * (h - 1); i++) if (ridge[i] && !used[i]) walk(i);
    return chains;
}

/** morphological opening (erode then dilate, 4-neighbour): removes 1-px slivers and specks */
function opening(m, w, h) {
    const e = new Uint8Array(w * h), o = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        e[i] = m[i] & m[i - 1] & m[i + 1] & m[i - w] & m[i + w];
    }
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        o[i] = (e[i] | e[i - 1] | e[i + 1] | e[i - w] | e[i + w]) & m[i];
    }
    return o;
}

// ── polyline cleanup (flat arrays) ──
function isClosed(a) { return Math.hypot(a[0] - a[a.length - 2], a[1] - a[a.length - 1]) < 1e-6; }

function smooth(a, iters) {
    if (iters <= 0 || a.length < 6) return a;
    const closed = isClosed(a);
    let p = closed ? a.slice(0, -2) : a.slice();
    const n = p.length / 2;
    for (let it = 0; it < iters; it++) {
        const q = new Float64Array(p.length);
        for (let i = 0; i < n; i++) {
            if (!closed && (i === 0 || i === n - 1)) { q[i * 2] = p[i * 2]; q[i * 2 + 1] = p[i * 2 + 1]; continue; }
            const a0 = ((i - 1 + n) % n) * 2, a2 = ((i + 1) % n) * 2;
            q[i * 2] = p[i * 2] * 0.5 + (p[a0] + p[a2]) * 0.25;
            q[i * 2 + 1] = p[i * 2 + 1] * 0.5 + (p[a0 + 1] + p[a2 + 1]) * 0.25;
        }
        p = q;
    }
    const r = Array.from(p);
    if (closed) r.push(r[0], r[1]);
    return r;
}

function simplify(a, eps) {
    const n = a.length / 2;
    if (eps <= 0 || n <= 2) return a;
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    while (stack.length) {
        const [s, e] = stack.pop();
        const ax = a[s * 2], ay = a[s * 2 + 1], bx = a[e * 2], by = a[e * 2 + 1];
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        let md = -1, mi = -1;
        for (let i = s + 1; i < e; i++) {
            const px = a[i * 2], py = a[i * 2 + 1];
            let d;
            if (l2 === 0) d = Math.hypot(px - ax, py - ay);
            else {
                const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
                d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
            }
            if (d > md) { md = d; mi = i; }
        }
        if (md > eps) { keep[mi] = 1; stack.push([s, mi], [mi, e]); }
    }
    const r = [];
    for (let i = 0; i < n; i++) if (keep[i]) r.push(a[i * 2], a[i * 2 + 1]);
    return r;
}

function length(a) { let L = 0; for (let k = 2; k < a.length; k += 2) L += Math.hypot(a[k] - a[k - 2], a[k + 1] - a[k - 1]); return L; }

self.onmessage = (e) => {
    const { id, masks, w, h, pxPerMM, originX = 0, originY = 0, mode, opts } = e.data;
    try {
        const paths = [];
        const W = w + 2, Ht = h + 2; // 1px empty border so every contour closes
        const toMM = (a) => {
            const r = new Float32Array(a.length);
            for (let k = 0; k < a.length; k += 2) {
                r[k] = originX + (a[k] - 1) / pxPerMM;
                r[k + 1] = originY + (h - (a[k + 1] - 1)) / pxPerMM;
            }
            return r;
        };
        const smoothIt = Math.max(0, opts.smoothing | 0);
        const eps = Math.max(0, +opts.simplifyMM || 0) * pxPerMM;
        const minLen = Math.max(0, +opts.minLengthMM || 0) * pxPerMM;
        const finish = (color, raw, forceOpen) => {
            let a = smooth(raw, smoothIt);
            a = simplify(a, eps);
            if (a.length < 4 || length(a) < minLen) return;
            paths.push({ color, closed: !forceOpen && isClosed(a), pts: toMM(a) });
        };

        masks.forEach((m, mi) => {
            let pm = new Uint8Array(W * Ht);
            for (let y = 0; y < h; y++) pm.set(m.data.subarray(y * w, y * w + w), (y + 1) * W + 1);
            if (opts.despeckle) pm = opening(pm, W, Ht);
            const { sd, max } = signedDistance(pm, W, Ht);
            const levels = [];
            if (mode === 'outline') levels.push(0);
            else {
                const penR = Math.max(0, +opts.penMM || 0) / 2 * pxPerMM;
                const step = Math.max(0.25, (+opts.spacingMM || 0.5) * pxPerMM);
                const first = Math.max(0, penR);
                for (let L = first; L <= max && levels.length < 4000; L += step) levels.push(L);
                if (opts.thinAreas && first > 0.75) {
                    for (const c of medialAxis(sd, W, Ht, 0, first)) finish(m.color, c, true);
                }
            }
            levels.forEach((L, li) => {
                for (const c of isoContours(sd, W, Ht, L)) finish(m.color, c, false);
                if (li % 10 === 9) self.postMessage({ id, type: 'progress', value: (mi + li / levels.length) / masks.length });
            });
            self.postMessage({ id, type: 'progress', value: (mi + 1) / masks.length });
        });
        self.postMessage({ id, type: 'done', paths }, paths.map(p => p.pts.buffer));
    } catch (err) {
        self.postMessage({ id, type: 'error', error: String(err && err.message || err) });
    }
};
