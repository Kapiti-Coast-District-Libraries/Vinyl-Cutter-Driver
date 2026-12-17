/**
 * core.js — design model, job building and file output.
 *
 * World space: millimetres, Y-up, material origin (0,0) at bottom-left.
 * Machine space: world → (optional HTV mirror) → (optional 90° rotation).
 */

let nextId = 1;

// ─── Affine helpers ─────────────────────────────────────────────────────────
export const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];
export const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

// ─── Geometry container (immutable; shared between undo snapshots) ────────
export function makeGeom(paths) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, points = 0;
    const groups = new Map();
    paths.forEach((p, i) => {
        const a = p.pts;
        for (let k = 0; k < a.length; k += 2) {
            const x = a[k], y = a[k + 1];
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
        points += a.length / 2;
        if (!groups.has(p.color)) groups.set(p.color, []);
        groups.get(p.color).push(i);
    });
    if (minX === Infinity) { minX = minY = maxX = maxY = 0; }
    return { paths, minX, minY, w: maxX - minX, h: maxY - minY, groups, points };
}

// ─── Design ─────────────────────────────────────────────────────────────────
export class Design {
    constructor(name, geomOrPaths) {
        this.id = nextId++;
        this.name = name;
        this.geom = geomOrPaths.groups ? geomOrPaths : makeGeom(geomOrPaths);
        this.x = 0; this.y = 0;
        this.sx = 1; this.sy = 1;
        this.rot = 0; // degrees, counter-clockwise
        this.flipX = false; this.flipY = false;
        this.penWidth = 0; // mm; >0 for pen-plotter fills (preview draws the real line width)
    }
    get W() { return this.geom.w * this.sx; }
    get H() { return this.geom.h * this.sy; }
    get colors() { return [...this.geom.groups.keys()]; }

    /** local (source) coords → world mm */
    matrix() {
        const g = this.geom, W = this.W, H = this.H;
        const a = this.sx * (this.flipX ? -1 : 1), d = this.sy * (this.flipY ? -1 : 1);
        const S = [a, 0, 0, d, -a * g.minX + (this.flipX ? W : 0), -d * g.minY + (this.flipY ? H : 0)];
        const r = this.rot * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
        const cx = W / 2, cy = H / 2;
        const R = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
        return mul([1, 0, 0, 1, this.x, this.y], mul(R, S));
    }

    /** axis-aligned bounds in world space */
    bounds() {
        const m = this.matrix(), g = this.geom;
        const cs = [[g.minX, g.minY], [g.minX + g.w, g.minY], [g.minX, g.minY + g.h], [g.minX + g.w, g.minY + g.h]].map(([x, y]) => apply(m, x, y));
        const xs = cs.map(c => c[0]), ys = cs.map(c => c[1]);
        const minX = Math.min(...xs), minY = Math.min(...ys), maxX = Math.max(...xs), maxY = Math.max(...ys);
        return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
    }

    moveBy(dx, dy) { this.x += dx; this.y += dy; }

    /** keep world-bounds min corner fixed while changing something */
    preserveCorner(fn, corner = 'min') {
        const b0 = this.bounds();
        fn();
        const b1 = this.bounds();
        if (corner === 'center') this.moveBy((b0.minX + b0.maxX - b1.minX - b1.maxX) / 2, (b0.minY + b0.maxY - b1.minY - b1.maxY) / 2);
        else this.moveBy(b0.minX - b1.minX, b0.minY - b1.minY);
    }

    snapshot() {
        const { id, name, geom, x, y, sx, sy, rot, flipX, flipY, penWidth } = this;
        return { id, name, geom, x, y, sx, sy, rot, flipX, flipY, penWidth };
    }
    static fromSnapshot(s) {
        const d = new Design(s.name, s.geom);
        Object.assign(d, s);
        nextId = Math.max(nextId, s.id + 1);
        return d;
    }
    clone() {
        const d = Design.fromSnapshot(this.snapshot());
        d.id = nextId++;
        return d;
    }

    /** world-space paths, optionally only one colour */
    worldPaths(color) {
        const m = this.matrix(), out = [];
        const idx = color ? (this.geom.groups.get(color) || []) : this.geom.paths.map((_, i) => i);
        for (const i of idx) {
            const p = this.geom.paths[i], src = p.pts, dst = new Float64Array(src.length);
            for (let k = 0; k < src.length; k += 2) {
                const x = src[k], y = src[k + 1];
                dst[k] = m[0] * x + m[2] * y + m[4];
                dst[k + 1] = m[1] * x + m[3] * y + m[5];
            }
            out.push({ color: p.color, closed: p.closed, pts: dst });
        }
        return out;
    }
}

/** Bake designs into a fresh design positioned identically (used by group/ungroup/split). */
export function bakeDesign(name, worldPaths) {
    const paths = worldPaths.map(p => ({ color: p.color, closed: p.closed, pts: Float32Array.from(p.pts) }));
    const d = new Design(name, paths);
    d.x = d.geom.minX; d.y = d.geom.minY;
    return d;
}

export function recolorGeom(geom, from, to) {
    return makeGeom(geom.paths.map(p => p.color === from ? { ...p, color: to } : p));
}

// ─── Colours ────────────────────────────────────────────────────────────────
const FRIENDLY = {
    Black: '#000000', Charcoal: '#333333', White: '#ffffff', Grey: '#808080', Silver: '#c0c0c0', Red: '#e02020',
    'Dark red': '#8b0000', Orange: '#ff8c00', Yellow: '#ffd700', Gold: '#c9a227', Green: '#1f9d3a',
    'Dark green': '#0b5d1e', Lime: '#7ed321', Teal: '#008080', Cyan: '#00bcd4', Blue: '#1e5bd8',
    Navy: '#0b1f5c', 'Sky blue': '#69b7f0', Purple: '#7b2fbf', Violet: '#b26bdc', Pink: '#ff7eb6',
    Magenta: '#e91e8c', Brown: '#7a4a24', Tan: '#d2b48c', Cream: '#f3e9c6',
};
export const hexToRgb = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
export function colorDistance(a, b) {
    // "redmean" approximation of perceptual distance
    const [r1, g1, b1] = hexToRgb(a), [r2, g2, b2] = hexToRgb(b);
    const rm = (r1 + r2) / 2, dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
    return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
}
export function colorName(hex) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return hex;
    let best = 'Colour', bd = Infinity;
    for (const [n, c] of Object.entries(FRIENDLY)) {
        const d = colorDistance(hex, c);
        if (d < bd) { bd = d; best = n; }
    }
    return best;
}
export function luminance(hex) {
    if (!/^#[0-9a-f]{6}$/i.test(hex)) return 0.5;
    const [r, g, b] = hexToRgb(hex);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

// ─── Machine transform ──────────────────────────────────────────────────────
export function machineTransform(opts) {
    const W = opts.materialW;
    const to = (x, y) => {
        if (opts.mirror) x = W - x;
        return opts.rotate90 ? [y, W - x] : [x, y];
    };
    const from = (mx, my) => {
        let x = mx, y = my;
        if (opts.rotate90) { x = W - my; y = mx; }
        if (opts.mirror) x = W - x;
        return [x, y];
    };
    return { to, from };
}

// ─── Extras: weed border + registration marks ─────────────────────────────
function circlePts(cx, cy, r, n = 48) {
    const a = new Float64Array((n + 1) * 2);
    for (let i = 0; i <= n; i++) {
        const t = (i / n) * Math.PI * 2;
        a[i * 2] = cx + r * Math.cos(t); a[i * 2 + 1] = cy + r * Math.sin(t);
    }
    return a;
}

export function buildExtras(b, opts) {
    const out = [];
    if (!b) return out;
    const wm = opts.weedBorder ? Math.max(0, +opts.weedMargin || 0) : 0;
    if (opts.weedBorder) {
        const x0 = b.minX - wm, y0 = b.minY - wm, x1 = b.maxX + wm, y1 = b.maxY + wm;
        out.push({ kind: 'weed', closed: true, pts: Float64Array.from([x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]) });
    }
    if (opts.regMarks) {
        const off = wm + 8, arm = 5, r = 2.5;
        const corners = [[b.minX - off, b.maxY + off], [b.maxX + off, b.maxY + off], [b.minX - off, b.minY - off]];
        for (const [cx, cy] of corners) {
            out.push({ kind: 'reg', closed: true, pts: circlePts(cx, cy, r) });
            out.push({ kind: 'reg', closed: false, pts: Float64Array.from([cx - arm, cy, cx + arm, cy]) });
            out.push({ kind: 'reg', closed: false, pts: Float64Array.from([cx, cy - arm, cx, cy + arm]) });
        }
    }
    return out;
}

export function pathsBounds(paths) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of paths) {
        const a = p.pts;
        for (let k = 0; k < a.length; k += 2) {
            if (a[k] < minX) minX = a[k]; if (a[k] > maxX) maxX = a[k];
            if (a[k + 1] < minY) minY = a[k + 1]; if (a[k + 1] > maxY) maxY = a[k + 1];
        }
    }
    return minX === Infinity ? null : { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

const pathLength = (a) => {
    let L = 0;
    for (let k = 2; k < a.length; k += 2) L += Math.hypot(a[k] - a[k - 2], a[k + 1] - a[k - 1]);
    return L;
};

// ─── Cut ordering ───────────────────────────────────────────────────────────
/**
 * Orders paths to (1) cut inner shapes before the shapes that contain them,
 * so letter counters are cut while the vinyl is still held by the outline, and
 * (2) minimise pen-up travel (nearest neighbour, using a spatial grid).
 * Closed paths are rotated to start at the vertex nearest the blade; open paths
 * may be reversed. Works in machine coordinates, in place.
 */
export function optimizeOrder(paths, startX = 0, startY = 0) {
    const n = paths.length;
    if (n <= 1) return paths;
    const bb = paths.map(p => pathsBounds([p]));
    const area = bb.map(b => b.w * b.h);

    // containment: children must be cut before their container
    const pending = new Int32Array(n);
    const parentsOf = Array.from({ length: n }, () => []);
    if (n <= 6000) {
        const byArea = [...Array(n).keys()].sort((a, b) => area[a] - area[b]);
        for (let ii = 0; ii < n; ii++) {
            const i = byArea[ii], bi = bb[i];
            for (let jj = ii + 1; jj < n; jj++) {
                const j = byArea[jj];
                if (!paths[j].closed) continue;
                const bj = bb[j];
                if (bi.minX >= bj.minX && bi.maxX <= bj.maxX && bi.minY >= bj.minY && bi.maxY <= bj.maxY && area[j] > area[i]) {
                    parentsOf[i].push(j); pending[j]++;
                }
            }
        }
    }

    // spatial grid of candidate entry points
    const all = pathsBounds(paths);
    const cell = Math.max(1, Math.sqrt((all.w * all.h + 1) / n) * 1.5);
    const gw = Math.max(1, Math.ceil(all.w / cell) + 1), gh = Math.max(1, Math.ceil(all.h / cell) + 1);
    const grid = new Map();
    const key = (cx, cy) => cy * gw + cx;
    const cellOf = (x, y) => [Math.min(gw - 1, Math.max(0, Math.floor((x - all.minX) / cell))), Math.min(gh - 1, Math.max(0, Math.floor((y - all.minY) / cell)))];
    const insert = (i) => {
        const a = paths[i].pts;
        const ends = [[a[0], a[1], false]];
        if (!paths[i].closed) ends.push([a[a.length - 2], a[a.length - 1], true]);
        for (const [x, y, rev] of ends) {
            const [cx, cy] = cellOf(x, y), k = key(cx, cy);
            if (!grid.has(k)) grid.set(k, []);
            grid.get(k).push({ i, x, y, rev });
        }
    };
    const done = new Uint8Array(n);
    let available = 0;
    for (let i = 0; i < n; i++) if (pending[i] === 0) { insert(i); available++; }

    const result = [];
    let px = startX, py = startY;
    while (result.length < n) {
        if (available === 0) { // shouldn't happen, but never deadlock
            for (let i = 0; i < n; i++) if (!done[i] && pending[i] > 0) { pending[i] = 0; insert(i); available++; }
            if (available === 0) break;
        }
        const [qx, qy] = cellOf(px, py);
        let best = null, bd = Infinity;
        const maxR = Math.max(gw, gh);
        for (let r = 0; r <= maxR; r++) {
            for (let cy = qy - r; cy <= qy + r; cy++) {
                if (cy < 0 || cy >= gh) continue;
                const step = (cy === qy - r || cy === qy + r) ? 1 : 2 * r || 1;
                for (let cx = qx - r; cx <= qx + r; cx += step) {
                    if (cx < 0 || cx >= gw) continue;
                    const list = grid.get(key(cx, cy));
                    if (!list) continue;
                    for (let e = list.length - 1; e >= 0; e--) {
                        const en = list[e];
                        if (done[en.i]) { list.splice(e, 1); continue; }
                        const d = (en.x - px) ** 2 + (en.y - py) ** 2;
                        if (d < bd) { bd = d; best = en; }
                    }
                }
            }
            // distance from query point to ring r+1 is at least r*cell (point can sit anywhere in its cell)
            if (best && Math.sqrt(bd) <= r * cell) break;
        }
        if (!best) break;
        const i = best.i;
        done[i] = 1; available--;
        let p = paths[i];
        if (best.rev) p = { ...p, pts: reversePts(p.pts) };
        else if (p.closed) p = { ...p, pts: rotateClosed(p.pts, px, py) };
        result.push(p);
        px = p.pts[p.pts.length - 2]; py = p.pts[p.pts.length - 1];
        for (const j of parentsOf[i]) if (--pending[j] === 0) { insert(j); available++; }
    }
    return result;
}

function reversePts(a) {
    const r = new Float64Array(a.length);
    for (let k = 0; k < a.length; k += 2) { r[k] = a[a.length - 2 - k]; r[k + 1] = a[a.length - 1 - k]; }
    return r;
}

/** start a closed loop at its vertex nearest (px,py) */
function rotateClosed(a, px, py) {
    const n = a.length / 2;
    const closedExactly = a[0] === a[a.length - 2] && a[1] === a[a.length - 1];
    const m = closedExactly ? n - 1 : n;
    let bi = 0, bd = Infinity;
    for (let k = 0; k < m; k++) {
        const d = (a[k * 2] - px) ** 2 + (a[k * 2 + 1] - py) ** 2;
        if (d < bd) { bd = d; bi = k; }
    }
    if (bi === 0) return a;
    const r = new Float64Array((m + 1) * 2);
    for (let k = 0; k <= m; k++) {
        const s = ((bi + k) % m) * 2;
        r[k * 2] = a[s]; r[k * 2 + 1] = a[s + 1];
    }
    return r;
}

/** extend a closed path past its start so the cut fully closes */
function addOvercut(a, len) {
    if (!(len > 0)) return a;
    const extra = [];
    let remaining = len;
    for (let k = 2; k < a.length && remaining > 0; k += 2) {
        const x0 = a[k - 2], y0 = a[k - 1], x1 = a[k], y1 = a[k + 1];
        const seg = Math.hypot(x1 - x0, y1 - y0);
        if (seg >= remaining) {
            const t = remaining / seg;
            extra.push(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
            remaining = 0;
        } else { extra.push(x1, y1); remaining -= seg; }
    }
    const r = new Float64Array(a.length + extra.length);
    r.set(a); r.set(extra, a.length);
    return r;
}

// ─── Job building ───────────────────────────────────────────────────────────
/**
 * @param designs  Design[]
 * @param layers   [{color, name, enabled}] in cut order
 * @param opts     settings (materialW, materialH, mirror, rotate90, optimize, overcut,
 *                 weedBorder, weedMargin, regMarks)
 * @returns {layers:[{color,name,paths}], extras, bounds, stats, outside}
 *          paths are in MACHINE coordinates, already ordered.
 */
export function buildJob(designs, layers, opts) {
    const mt = machineTransform(opts);
    const enabled = layers.filter(l => l.enabled);
    const worldLayers = enabled.map(l => ({
        color: l.color, name: l.name,
        paths: designs.flatMap(d => d.worldPaths(l.color)),
    })).filter(l => l.paths.length);

    const bounds = pathsBounds(worldLayers.flatMap(l => l.paths));
    const extrasWorld = buildExtras(bounds, opts);
    const allWorld = [...worldLayers.flatMap(l => l.paths), ...extrasWorld];
    const ext = pathsBounds(allWorld);
    const outside = !!ext && (ext.minX < -0.01 || ext.minY < -0.01 || ext.maxX > opts.materialW + 0.01 || ext.maxY > opts.materialH + 0.01);

    const toMachine = (p) => {
        const a = p.pts, r = new Float64Array(a.length);
        for (let k = 0; k < a.length; k += 2) { const [x, y] = mt.to(a[k], a[k + 1]); r[k] = x; r[k + 1] = y; }
        return { ...p, pts: r };
    };
    const finish = (paths) => {
        let ps = paths.map(toMachine);
        if (opts.optimize) ps = optimizeOrder(ps, 0, 0);
        const oc = +opts.overcut || 0;
        if (oc > 0) ps = ps.map(p => p.closed ? { ...p, pts: addOvercut(p.pts, oc) } : p);
        return ps;
    };

    let cutLen = 0;
    const outLayers = worldLayers.map(l => {
        const paths = finish(l.paths);
        const len = paths.reduce((s, p) => s + pathLength(p.pts), 0);
        cutLen += len;
        return { color: l.color, name: l.name, paths, length: len, count: l.paths.length };
    });
    const extras = finish(extrasWorld);
    return { layers: outLayers, extras, bounds, ext, outside, stats: { cutLen, paths: outLayers.reduce((s, l) => s + l.count, 0) }, transform: mt };
}

/** pen-up travel length for an ordered list of machine paths */
export function travelLength(paths) {
    let L = 0, px = 0, py = 0;
    for (const p of paths) { L += Math.hypot(p.pts[0] - px, p.pts[1] - py); px = p.pts[p.pts.length - 2]; py = p.pts[p.pts.length - 1]; }
    return L + Math.hypot(px, py);
}

// ─── Output formats ─────────────────────────────────────────────────────────
const HPGL_UNITS = 40; // plotter units per mm

/**
 * HPGL. Format matches the original driver (PU/PD per point, one command per line).
 * @param groups [{paths, pen}]  pen = optional pen number (SPn)
 */
export function toHPGL(groups, opts = {}) {
    const out = ['IN;', 'PU;', 'SP1;'];
    if (+opts.hpglSpeed > 0) out.push(`VS${+opts.hpglSpeed};`);
    if (+opts.hpglForce > 0) out.push(`FS${+opts.hpglForce};`);
    let first = null, lx = null, ly = null, lastPen = 1;
    for (const g of groups) {
        if (opts.penPerLayer && g.pen && g.pen !== lastPen) { out.push('PU;', `SP${g.pen};`); lastPen = g.pen; }
        for (const p of g.paths) {
            const a = p.pts;
            for (let k = 0; k < a.length; k += 2) {
                const hx = Math.round(a[k] * HPGL_UNITS), hy = Math.round(a[k + 1] * HPGL_UNITS);
                if (first === null) first = [hx, hy];
                if (hx === lx && hy === ly && k > 0) continue;
                out.push(`${k === 0 ? 'PU' : 'PD'}${hx},${hy};`);
                lx = hx; ly = hy;
            }
        }
    }
    out.push('PU;');
    const park = opts.park || 'start';
    if (park === 'origin' || (park === 'start' && !first)) out.push('PU0,0;');
    else if (park === 'start') out.push(`PU${first[0]},${first[1]};`);
    return out.join('\n') + '\n';
}

export function toGCode(groups, opts = {}) {
    const nl = opts.lineEnding || '\r\n';
    const f = n => n.toFixed(3);
    const feed = +opts.gFeed > 0 ? ` F${+opts.gFeed}` : '';
    const up = (opts.gPenUp || '').trim(), down = (opts.gPenDown || '').trim();
    const out = ['G21', 'G90'];
    if (up) out.push(up);
    let first = null, isDown = false;
    for (const g of groups) {
        out.push(`; COLOR: ${g.color || '#000000'}`);
        for (const p of g.paths) {
            const a = p.pts;
            if (up && isDown) out.push(up);
            out.push(`G0 X${f(a[0])} Y${f(a[1])}`);
            if (!first) first = [a[0], a[1]];
            if (down) out.push(down);
            isDown = true;
            for (let k = 2; k < a.length; k += 2) out.push(`G1 X${f(a[k])} Y${f(a[k + 1])}${k === 2 ? feed : ''}`);
        }
    }
    if (up) out.push(up);
    const park = opts.park || 'start';
    if (park === 'origin' || (park === 'start' && !first)) out.push('G0 X0.000 Y0.000');
    else if (park === 'start') out.push(`G0 X${f(first[0])} Y${f(first[1])}`);
    return out.join(nl) + nl;
}

/** SVG in world orientation (mirrored if HTV mirror is on, never rotated) */
export function toSVG(layers, extras, opts) {
    const W = opts.materialW, H = opts.materialH;
    const mt = machineTransform({ ...opts, mirror: false });
    const f = n => +n.toFixed(3);
    const pathD = (p) => {
        const a = p.pts;
        let d = '';
        for (let k = 0; k < a.length; k += 2) {
            const [wx, wy] = mt.from(a[k], a[k + 1]);
            d += (k === 0 ? 'M' : 'L') + f(wx) + ' ' + f(H - wy);
        }
        return d + (p.closed ? 'Z' : '');
    };
    let s = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">\n`;
    for (const l of layers) {
        s += `  <g id="layer-${l.color.replace('#', '')}" inkscape:groupmode="layer" inkscape:label="${escapeXml(l.name)}" fill="none" stroke="${l.color}" stroke-width="0.2">\n`;
        for (const p of l.paths) s += `    <path d="${pathD(p)}"/>\n`;
        s += '  </g>\n';
    }
    if (extras && extras.length) {
        s += `  <g id="marks" inkscape:groupmode="layer" inkscape:label="Weed border + registration" fill="none" stroke="#00a0ff" stroke-width="0.2">\n`;
        for (const p of extras) s += `    <path d="${pathD(p)}"/>\n`;
        s += '  </g>\n';
    }
    return s + '</svg>\n';
}

const escapeXml = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

// ─── Importers for machine files ───────────────────────────────────────────
const PEN_COLORS = ['#000000', '#e02020', '#1f9d3a', '#1e5bd8', '#ff8c00', '#7b2fbf', '#00bcd4', '#e91e8c'];

export function parseGCode(text) {
    const paths = [];
    let color = '#000000', abs = true, scale = 1, x = 0, y = 0, z = null, modal = 0;
    let cur = null;
    const seenZ = /\bZ[-+]?\d/i.test(text);
    const penDown = () => (seenZ && z !== null ? z <= 0 : true);
    const flush = () => { if (cur && cur.length >= 4) paths.push({ color, closed: false, pts: cur }); cur = null; };
    const draw = (nx, ny) => {
        if (!cur) cur = [x, y];
        cur.push(nx, ny);
    };
    for (let raw of text.split(/\r?\n/)) {
        const cm = raw.match(/^\s*;\s*COLOR:\s*(#[0-9a-f]{6})/i);
        if (cm) { flush(); color = cm[1].toLowerCase(); continue; }
        const line = raw.replace(/\(.*?\)/g, '').replace(/;.*/, '').trim().toUpperCase();
        if (!line) continue;
        const words = {};
        const gs = [];
        for (const w of line.matchAll(/([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g)) {
            if (w[1] === 'G') gs.push(parseFloat(w[2])); else words[w[1]] = parseFloat(w[2]);
        }
        for (const g of gs) {
            if (g === 20) scale = 25.4; else if (g === 21) scale = 1;
            else if (g === 90) abs = true; else if (g === 91) abs = false;
            else if (g >= 0 && g <= 3 && Number.isInteger(g)) modal = g;
        }
        if ('Z' in words) { const was = penDown(); z = abs ? words.Z * scale : (z || 0) + words.Z * scale; if (was !== penDown()) flush(); }
        if (!('X' in words) && !('Y' in words)) continue;
        const nx = 'X' in words ? (abs ? words.X * scale : x + words.X * scale) : x;
        const ny = 'Y' in words ? (abs ? words.Y * scale : y + words.Y * scale) : y;
        if (modal === 0 || !penDown()) { flush(); }
        else if (modal === 1) draw(nx, ny);
        else {
            // arcs: centre from I/J (relative to start)
            const cx = x + (words.I || 0) * scale, cy = y + (words.J || 0) * scale;
            const r = Math.hypot(x - cx, y - cy);
            let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ny - cy, nx - cx);
            let da = a1 - a0;
            if (modal === 2 && da >= 0) da -= 2 * Math.PI;
            if (modal === 3 && da <= 0) da += 2 * Math.PI;
            const steps = Math.max(4, Math.ceil(Math.abs(da) * r / 0.2));
            for (let s = 1; s <= steps; s++) {
                const t = a0 + da * s / steps;
                draw(s === steps ? nx : cx + r * Math.cos(t), s === steps ? ny : cy + r * Math.sin(t));
            }
        }
        x = nx; y = ny;
    }
    flush();
    return paths.map(p => {
        const a = p.pts, n = a.length;
        return { ...p, closed: Math.abs(a[0] - a[n - 2]) < 1e-3 && Math.abs(a[1] - a[n - 1]) < 1e-3, pts: Float32Array.from(a) };
    });
}

export function parseHPGL(text) {
    const paths = [];
    let color = PEN_COLORS[0], x = 0, y = 0, down = false, abs = true, cur = null;
    const flush = () => { if (cur && cur.length >= 4) paths.push({ color, closed: false, pts: cur }); cur = null; };
    for (const cmdRaw of text.split(/[;\n\r]+/)) {
        const cmd = cmdRaw.trim();
        if (cmd.length < 2) continue;
        const op = cmd.slice(0, 2).toUpperCase();
        const nums = (cmd.slice(2).match(/[-+]?(?:\d+\.?\d*|\.\d+)/g) || []).map(Number);
        if (op === 'SP') { flush(); const pen = nums[0] || 1; color = PEN_COLORS[(pen - 1) % PEN_COLORS.length]; continue; }
        if (op === 'PA') abs = true;
        else if (op === 'PR') abs = false;
        else if (op === 'PU') { down = false; flush(); }
        else if (op === 'PD') down = true;
        else continue;
        for (let k = 0; k + 1 < nums.length; k += 2) {
            const nx = abs ? nums[k] / HPGL_UNITS : x + nums[k] / HPGL_UNITS;
            const ny = abs ? nums[k + 1] / HPGL_UNITS : y + nums[k + 1] / HPGL_UNITS;
            if (down) { if (!cur) cur = [x, y]; cur.push(nx, ny); }
            x = nx; y = ny;
        }
    }
    flush();
    return paths.map(p => {
        const a = p.pts, n = a.length;
        return { ...p, closed: Math.abs(a[0] - a[n - 2]) < 1e-3 && Math.abs(a[1] - a[n - 1]) < 1e-3, pts: Float32Array.from(a) };
    });
}
