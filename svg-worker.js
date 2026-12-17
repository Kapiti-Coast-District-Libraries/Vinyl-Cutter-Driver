/**
 * svg-worker.js — SVG → cut paths (runs in a Web Worker, no DOM needed)
 *
 * Output: { paths: [{ color, closed, pts: Float32Array[x0,y0,x1,y1,...] }], warnings, size }
 * Coordinates are millimetres, Y-up (SVG's Y-down is flipped here so designs
 * appear upright in the preview).
 *
 * Handles:
 *  - path / rect (incl. rounded) / circle / ellipse / line / polyline / polygon
 *  - <g>, nested <svg>, <use> + <symbol>, all transform functions
 *  - colour from fill (preferred, since vinyl layers are filled shapes) or stroke,
 *    via presentation attributes, inline style, <style> CSS classes/ids/tags,
 *    inheritance, currentColor, rgb()/hsl()/hex/named colours and gradients
 *    (gradient → its first stop colour)
 *  - hidden elements (display:none, visibility:hidden, opacity:0, fill+stroke none)
 *  - compact path data such as "M10-5L.5.5a1 1 0 00.5.5"
 *  - real-world units (mm, cm, in, pt, pc, px)
 */

const TOL = 0.025; // mm – max deviation when flattening curves

// ─── Units ──────────────────────────────────────────────────────────────────
const UNIT_MM = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, q: 0.25 };

function makeUnits(mode) {
    // mode: 'px96' (default, browsers/Inkscape/Figma), 'pt72' (Illustrator), 'mm'
    const px = mode === 'pt72' ? 25.4 / 72 : 25.4 / 96;
    const unitless = mode === 'mm' ? 1 : px;
    return { px, unitless };
}

function parseLength(v, units) {
    if (v == null) return null;
    const m = String(v).trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*([a-z%]*)$/i);
    if (!m) return null;
    const n = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    if (!u) return n * units.unitless;
    if (u === 'px') return n * units.px;
    if (u in UNIT_MM) return n * UNIT_MM[u];
    return null; // %, em, ex … unknown size
}

// ─── Colours ────────────────────────────────────────────────────────────────
const NAMED = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff',
    yellow: '#ffff00', cyan: '#00ffff', magenta: '#ff00ff', orange: '#ffa500', purple: '#800080',
    pink: '#ffc0cb', gray: '#808080', grey: '#808080', silver: '#c0c0c0', gold: '#ffd700',
    brown: '#a52a2a', navy: '#000080', teal: '#008080', lime: '#00ff00', maroon: '#800000',
    olive: '#808000', coral: '#ff7f50', salmon: '#fa8072', violet: '#ee82ee', indigo: '#4b0082',
    turquoise: '#40e0d0', tan: '#d2b48c', crimson: '#dc143c', lavender: '#e6e6fa', beige: '#f5f5dc',
    aqua: '#00ffff', fuchsia: '#ff00ff', chartreuse: '#7fff00', peru: '#cd853f', khaki: '#f0e68c',
    ivory: '#fffff0', darkred: '#8b0000', darkgreen: '#006400', darkblue: '#00008b',
    darkgray: '#a9a9a9', darkgrey: '#a9a9a9', lightgray: '#d3d3d3', lightgrey: '#d3d3d3',
    dimgray: '#696969', dimgrey: '#696969', skyblue: '#87ceeb', steelblue: '#4682b4',
    royalblue: '#4169e1', hotpink: '#ff69b4', deeppink: '#ff1493', tomato: '#ff6347',
    orangered: '#ff4500', darkorange: '#ff8c00', firebrick: '#b22222', forestgreen: '#228b22',
    seagreen: '#2e8b57', limegreen: '#32cd32', yellowgreen: '#9acd32', goldenrod: '#daa520',
    chocolate: '#d2691e', sienna: '#a0522d', plum: '#dda0dd', orchid: '#da70d6',
    slateblue: '#6a5acd', slategray: '#708090', midnightblue: '#191970', mintcream: '#f5fffa',
    wheat: '#f5deb3', whitesmoke: '#f5f5f5', snow: '#fffafa', rebeccapurple: '#663399',
};

const hex2 = n => Math.max(0, Math.min(255, Math.round(n || 0))).toString(16).padStart(2, '0');

function hslToHex(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360; s = Math.max(0, Math.min(1, s)); l = Math.max(0, Math.min(1, l));
    const f = (p, q, t) => {
        if (t < 0) t += 1; if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
    };
    let r, g, b;
    if (s === 0) r = g = b = l;
    else {
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
        r = f(p, q, h + 1 / 3); g = f(p, q, h); b = f(p, q, h - 1 / 3);
    }
    return '#' + hex2(r * 255) + hex2(g * 255) + hex2(b * 255);
}

/** Returns '#rrggbb', null for "no paint", or undefined if not understood. */
function parseColor(raw, ctx) {
    if (raw == null) return undefined;
    let s = String(raw).trim().toLowerCase().replace(/\s*!important\s*$/, '');
    if (!s || s === 'inherit') return undefined;
    if (s === 'none' || s === 'transparent') return null;
    if (s === 'currentcolor') return parseColor(ctx.currentColor || 'black', ctx);
    let m;
    if ((m = s.match(/^url\(\s*['"]?#([^'")\s]+)['"]?\s*\)\s*(.*)$/))) {
        const g = ctx.gradientColor(m[1]);
        if (g) return g;
        return m[2] ? parseColor(m[2], ctx) : '#000000';
    }
    if ((m = s.match(/^#([0-9a-f]+)$/))) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map(c => c + c).join('');
        else if (h.length === 6 || h.length === 8) h = h.slice(0, 6);
        else return undefined;
        return '#' + h;
    }
    if ((m = s.match(/^rgba?\(([^)]*)\)/))) {
        const p = m[1].split(/[\s,/]+/).filter(Boolean);
        if (p.length < 3) return undefined;
        if (p.length >= 4) {
            const a = parseFloat(p[3]) * (p[3].endsWith('%') ? 0.01 : 1);
            if (a === 0) return null;
        }
        const v = p.slice(0, 3).map(x => x.endsWith('%') ? parseFloat(x) * 2.55 : parseFloat(x));
        return '#' + v.map(hex2).join('');
    }
    if ((m = s.match(/^hsla?\(([^)]*)\)/))) {
        const p = m[1].split(/[\s,/]+/).filter(Boolean);
        if (p.length < 3) return undefined;
        if (p.length >= 4 && parseFloat(p[3]) === 0) return null;
        return hslToHex(parseFloat(p[0]), parseFloat(p[1]) / 100, parseFloat(p[2]) / 100);
    }
    return NAMED[s];
}

// ─── Matrices ───────────────────────────────────────────────────────────────
const I = [1, 0, 0, 1, 0, 0];
const mul = (a, b) => [
    a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
];

function parseTransform(t) {
    if (!t) return I;
    let m = I;
    const re = /([a-z]+)\s*\(([^)]*)\)/gi;
    let match;
    while ((match = re.exec(t)) !== null) {
        const a = (match[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || []).map(Number);
        let tm;
        switch (match[1].toLowerCase()) {
            case 'matrix': if (a.length === 6) tm = a; break;
            case 'translate': tm = [1, 0, 0, 1, a[0] || 0, a[1] || 0]; break;
            case 'scale': tm = [a[0] ?? 1, 0, 0, a[1] ?? a[0] ?? 1, 0, 0]; break;
            case 'rotate': {
                const r = (a[0] || 0) * Math.PI / 180, cx = a[1] || 0, cy = a[2] || 0;
                const c = Math.cos(r), s = Math.sin(r);
                tm = mul([1, 0, 0, 1, cx, cy], mul([c, s, -s, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
                break;
            }
            case 'skewx': tm = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
            case 'skewy': tm = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
        }
        if (tm) m = mul(m, tm);
    }
    return m;
}

// ─── XML → tree ─────────────────────────────────────────────────────────────
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEnt = s => s.indexOf('&') < 0 ? s : s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e.toLowerCase()] ?? all;
});

function parseXML(src) {
    const root = { tag: '#root', attrs: {}, children: [], text: '' };
    const stack = [root];
    let i = 0;
    const n = src.length;
    while (i < n) {
        const lt = src.indexOf('<', i);
        if (lt < 0) break;
        const top = stack[stack.length - 1];
        if (lt > i && top.tag === 'style') top.text += src.slice(i, lt);
        if (src.startsWith('<!--', lt)) {
            const e = src.indexOf('-->', lt + 4); i = e < 0 ? n : e + 3; continue;
        }
        if (src.startsWith('<![CDATA[', lt)) {
            const e = src.indexOf(']]>', lt + 9);
            top.text += src.slice(lt + 9, e < 0 ? n : e);
            i = e < 0 ? n : e + 3; continue;
        }
        if (src[lt + 1] === '?' || src[lt + 1] === '!') {
            let e = src.indexOf('>', lt);
            const b = src.indexOf('[', lt);
            if (b >= 0 && e >= 0 && b < e) { const be = src.indexOf(']>', b); if (be >= 0) e = be + 1; }
            i = e < 0 ? n : e + 1; continue;
        }
        // find end of tag, respecting quoted attribute values
        let j = lt + 1, q = 0;
        for (; j < n; j++) {
            const c = src.charCodeAt(j);
            if (q) { if (c === q) q = 0; } else if (c === 34 || c === 39) q = c; else if (c === 62) break;
        }
        const body = src.slice(lt + 1, j);
        i = j + 1;
        if (body[0] === '/') {
            const name = body.slice(1).trim().toLowerCase().replace(/^.*:/, '');
            // pop to the matching element (tolerates sloppy markup)
            for (let k = stack.length - 1; k > 0; k--) {
                if (stack[k].tag === name) { stack.length = k; break; }
            }
            continue;
        }
        const selfClose = body.endsWith('/');
        const inner = selfClose ? body.slice(0, -1) : body;
        const m = inner.match(/^([^\s/>]+)/);
        if (!m) continue;
        const tag = m[1].toLowerCase().replace(/^.*:/, '');
        const attrs = {};
        const re = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        const rest = inner.slice(m[1].length);
        let am;
        while ((am = re.exec(rest)) !== null) attrs[am[1].toLowerCase()] = decodeEnt(am[2] ?? am[3]);
        const node = { tag, attrs, children: [], text: '' };
        top.children.push(node);
        if (!selfClose) stack.push(node);
    }
    return root;
}

// ─── Tiny CSS engine (enough for Illustrator/Inkscape/Figma exports) ──────
function parseDecls(text) {
    const out = {};
    if (!text) return out;
    for (const part of text.split(';')) {
        const k = part.indexOf(':');
        if (k < 0) continue;
        const key = part.slice(0, k).trim().toLowerCase();
        const val = part.slice(k + 1).trim();
        if (key && val) out[key] = val;
    }
    return out;
}

function parseSelector(sel) {
    if (!sel || /[[:]/.test(sel.replace(/::?(first-child|root)\b/g, ''))) return null; // ignore pseudo/attr selectors
    const compound = sel.trim().split(/[\s>+~]+/).pop();
    if (!compound) return null;
    const m = compound.match(/^([a-zA-Z*][\w-]*)?((?:[.#][\w-]+)*)$/);
    if (!m) return null;
    const tag = m[1] && m[1] !== '*' ? m[1].toLowerCase() : null;
    let id = null; const classes = [];
    (m[2].match(/[.#][\w-]+/g) || []).forEach(p => p[0] === '#' ? (id = p.slice(1)) : classes.push(p.slice(1)));
    return { tag, id, classes, spec: (id ? 100 : 0) + classes.length * 10 + (tag ? 1 : 0) };
}

function parseCSS(text) {
    const rules = [];
    text = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m, order = 0;
    while ((m = re.exec(text)) !== null) {
        const selText = m[1].trim();
        if (selText.startsWith('@')) continue;
        const decls = parseDecls(m[2]);
        for (const s of selText.split(',')) {
            const p = parseSelector(s);
            if (p) rules.push({ ...p, decls, order: order++ });
        }
    }
    rules.sort((a, b) => a.spec - b.spec || a.order - b.order);
    return rules;
}

// ─── Path data → subpaths of line/cubic segments (local coords) ───────────
const K = 0.5522847498307936; // circle → bezier constant

function arcToCubics(x1, y1, rx, ry, phiDeg, fa, fs, x2, y2) {
    if (x1 === x2 && y1 === y2) return [];
    rx = Math.abs(rx); ry = Math.abs(ry);
    if (!rx || !ry) return [[x1, y1, x2, y2, x2, y2]];
    const phi = phiDeg * Math.PI / 180, cp = Math.cos(phi), sp = Math.sin(phi);
    const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
    const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
    const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lam > 1) { const s = Math.sqrt(lam); rx *= s; ry *= s; }
    const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
    const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
    let co = Math.sqrt(Math.max(0, num / den));
    if (fa === fs) co = -co;
    const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
    const cx = cp * cxp - sp * cyp + (x1 + x2) / 2, cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
    const ang = (ux, uy, vx, vy) => {
        const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
        return a;
    };
    const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!fs && dt > 0) dt -= 2 * Math.PI;
    if (fs && dt < 0) dt += 2 * Math.PI;
    const segs = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9));
    const d = dt / segs, k = 4 / 3 * Math.tan(d / 4);
    const out = [];
    let t = t1;
    const pt = (a) => [cx + rx * Math.cos(a) * cp - ry * Math.sin(a) * sp, cy + rx * Math.cos(a) * sp + ry * Math.sin(a) * cp];
    const dpt = (a) => [-rx * Math.sin(a) * cp - ry * Math.cos(a) * sp, -rx * Math.sin(a) * sp + ry * Math.cos(a) * cp];
    for (let s = 0; s < segs; s++) {
        const a = t, b = t + d;
        const p0 = pt(a), p3 = pt(b), d0 = dpt(a), d3 = dpt(b);
        const end = s === segs - 1 ? [x2, y2] : p3;
        out.push([p0[0] + k * d0[0], p0[1] + k * d0[1], p3[0] - k * d3[0], p3[1] - k * d3[1], end[0], end[1]]);
        t = b;
    }
    return out;
}

function parsePathData(d) {
    const subs = [];
    let cur = null;
    let i = 0;
    const n = d.length;
    let cx = 0, cy = 0, sx = 0, sy = 0;
    let lc = null; // last cubic control pt (for S)
    let lq = null; // last quad control pt (for T)
    let cmd = null;
    const numRe = /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/y;
    const skip = () => { while (i < n) { const c = d.charCodeAt(i); if (c === 32 || c === 44 || c === 9 || c === 10 || c === 13) i++; else break; } };
    const num = () => { skip(); numRe.lastIndex = i; const m = numRe.exec(d); if (!m) throw 0; i = numRe.lastIndex; return parseFloat(m[0]); };
    const flag = () => { skip(); const c = d[i]; if (c === '0' || c === '1') { i++; return c === '1'; } throw 0; };
    const startsNum = () => { skip(); if (i >= n) return false; const c = d[i]; return (c >= '0' && c <= '9') || c === '-' || c === '+' || c === '.'; };
    const ensure = () => { if (!cur) { cur = { start: [cx, cy], segs: [], closed: false }; subs.push(cur); sx = cx; sy = cy; } };
    const line = (x, y) => { ensure(); cur.segs.push([x, y]); cx = x; cy = y; };
    const cubic = (x1, y1, x2, y2, x, y) => { ensure(); cur.segs.push([x1, y1, x2, y2, x, y]); cx = x; cy = y; };

    try {
        while (true) {
            skip();
            if (i >= n) break;
            const ch = d[i];
            if (/[a-zA-Z]/.test(ch)) { cmd = ch; i++; }
            else if (!cmd || !startsNum() || cmd === 'Z' || cmd === 'z') { i++; continue; }
            const rel = cmd === cmd.toLowerCase();
            const C = cmd.toUpperCase();
            const ox = rel ? cx : 0, oy = rel ? cy : 0;
            let nlc = null, nlq = null;
            switch (C) {
                case 'M': {
                    const x = num() + ox, y = num() + oy;
                    cur = { start: [x, y], segs: [], closed: false }; subs.push(cur);
                    cx = sx = x; cy = sy = y;
                    cmd = rel ? 'l' : 'L'; // implicit lineto for following pairs
                    break;
                }
                case 'L': { const x = num() + ox, y = num() + oy; line(x, y); break; }
                case 'H': line(num() + ox, cy); break;
                case 'V': line(cx, num() + (rel ? cy : 0)); break;
                case 'C': {
                    const x1 = num() + ox, y1 = num() + oy, x2 = num() + ox, y2 = num() + oy, x = num() + ox, y = num() + oy;
                    cubic(x1, y1, x2, y2, x, y); nlc = [x2, y2]; break;
                }
                case 'S': {
                    const x1 = lc ? 2 * cx - lc[0] : cx, y1 = lc ? 2 * cy - lc[1] : cy;
                    const x2 = num() + ox, y2 = num() + oy, x = num() + ox, y = num() + oy;
                    cubic(x1, y1, x2, y2, x, y); nlc = [x2, y2]; break;
                }
                case 'Q': {
                    const qx = num() + ox, qy = num() + oy, x = num() + ox, y = num() + oy;
                    cubic(cx + 2 / 3 * (qx - cx), cy + 2 / 3 * (qy - cy), x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), x, y);
                    nlq = [qx, qy]; break;
                }
                case 'T': {
                    const qx = lq ? 2 * cx - lq[0] : cx, qy = lq ? 2 * cy - lq[1] : cy;
                    const x = num() + ox, y = num() + oy;
                    cubic(cx + 2 / 3 * (qx - cx), cy + 2 / 3 * (qy - cy), x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), x, y);
                    nlq = [qx, qy]; break;
                }
                case 'A': {
                    const rx = num(), ry = num(), rot = num(), fa = flag(), fs = flag();
                    const x = num() + ox, y = num() + oy;
                    const sx0 = cx, sy0 = cy;
                    ensure();
                    for (const c of arcToCubics(sx0, sy0, rx, ry, rot, fa, fs, x, y)) cur.segs.push(c);
                    cx = x; cy = y;
                    break;
                }
                case 'Z': {
                    if (cur) cur.closed = true;
                    cx = sx; cy = sy; cur = null;
                    break;
                }
                default: i++;
            }
            lc = nlc; lq = nlq;
        }
    } catch (e) { /* malformed data: keep what parsed so far (SVG error rule) */ }
    return subs;
}

const shapeToPathData = (tag, a, units) => {
    const L = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
    switch (tag) {
        case 'rect': {
            const x = L(a.x), y = L(a.y), w = L(a.width), h = L(a.height);
            if (w <= 0 || h <= 0) return '';
            let rx = a.rx != null ? L(a.rx) : null, ry = a.ry != null ? L(a.ry) : null;
            if (rx == null && ry != null) rx = ry; if (ry == null && rx != null) ry = rx;
            rx = Math.min(Math.max(rx || 0, 0), w / 2); ry = Math.min(Math.max(ry || 0, 0), h / 2);
            if (!rx || !ry) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
            return `M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}` +
                `A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}` +
                `V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`;
        }
        case 'circle': case 'ellipse': {
            const cx = L(a.cx), cy = L(a.cy);
            const rx = tag === 'circle' ? L(a.r) : L(a.rx ?? a.ry), ry = tag === 'circle' ? L(a.r) : L(a.ry ?? a.rx);
            if (rx <= 0 || ry <= 0) return '';
            const kx = rx * K, ky = ry * K;
            return `M${cx + rx} ${cy}C${cx + rx} ${cy + ky} ${cx + kx} ${cy + ry} ${cx} ${cy + ry}` +
                `C${cx - kx} ${cy + ry} ${cx - rx} ${cy + ky} ${cx - rx} ${cy}` +
                `C${cx - rx} ${cy - ky} ${cx - kx} ${cy - ry} ${cx} ${cy - ry}` +
                `C${cx + kx} ${cy - ry} ${cx + rx} ${cy - ky} ${cx + rx} ${cy}Z`;
        }
        case 'line': return `M${L(a.x1)} ${L(a.y1)}L${L(a.x2)} ${L(a.y2)}`;
        case 'polyline': case 'polygon': {
            const p = (a.points || '').match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || [];
            if (p.length < 4) return '';
            let s = `M${p[0]} ${p[1]}`;
            for (let k = 2; k + 1 < p.length; k += 2) s += `L${p[k]} ${p[k + 1]}`;
            return tag === 'polygon' ? s + 'Z' : s;
        }
        case 'path': return a.d || '';
    }
    return '';
};

// ─── Flattening (in mm, after transforming control points) ────────────────
function flattenCubic(x0, y0, x1, y1, x2, y2, x3, y3, out, depth) {
    const dx = x3 - x0, dy = y3 - y0, d2 = dx * dx + dy * dy;
    let dist;
    if (d2 < 1e-12) dist = Math.max(Math.hypot(x1 - x0, y1 - y0), Math.hypot(x2 - x0, y2 - y0));
    else {
        const L = Math.sqrt(d2);
        dist = Math.max(Math.abs((x1 - x0) * dy - (y1 - y0) * dx), Math.abs((x2 - x0) * dy - (y2 - y0) * dx)) / L;
    }
    if (dist <= TOL || depth >= 18) { out.push(x3, y3); return; }
    const x01 = (x0 + x1) / 2, y01 = (y0 + y1) / 2, x12 = (x1 + x2) / 2, y12 = (y1 + y2) / 2,
        x23 = (x2 + x3) / 2, y23 = (y2 + y3) / 2, xa = (x01 + x12) / 2, ya = (y01 + y12) / 2,
        xb = (x12 + x23) / 2, yb = (y12 + y23) / 2, xm = (xa + xb) / 2, ym = (ya + yb) / 2;
    flattenCubic(x0, y0, x01, y01, xa, ya, xm, ym, out, depth + 1);
    flattenCubic(xm, ym, xb, yb, x23, y23, x3, y3, out, depth + 1);
}

function flattenSub(sub, M) {
    const T = (x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
    const out = [];
    let [px, py] = T(sub.start[0], sub.start[1]);
    out.push(px, py);
    for (const s of sub.segs) {
        if (s.length === 2) { [px, py] = T(s[0], s[1]); out.push(px, py); }
        else {
            const a = T(s[0], s[1]), b = T(s[2], s[3]), c = T(s[4], s[5]);
            flattenCubic(px, py, a[0], a[1], b[0], b[1], c[0], c[1], out, 0);
            px = c[0]; py = c[1];
        }
    }
    if (sub.closed) {
        const [fx, fy] = [out[0], out[1]];
        if (Math.abs(out[out.length - 2] - fx) > 1e-6 || Math.abs(out[out.length - 1] - fy) > 1e-6) out.push(fx, fy);
    }
    // de-duplicate consecutive points
    const res = [out[0], out[1]];
    for (let k = 2; k < out.length; k += 2) {
        const lx = res[res.length - 2], ly = res[res.length - 1];
        if (Math.abs(out[k] - lx) > 1e-5 || Math.abs(out[k + 1] - ly) > 1e-5) res.push(out[k], out[k + 1]);
    }
    return res;
}

// ─── Main conversion ────────────────────────────────────────────────────────
const SKIP = new Set(['defs', 'clippath', 'mask', 'symbol', 'metadata', 'title', 'desc', 'pattern',
    'filter', 'lineargradient', 'radialgradient', 'marker', 'style', 'script', 'font', 'font-face',
    'foreignobject', 'namedview', 'sodipodi:namedview', 'cursor', 'view', 'animate', 'set']);
const SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const PROPS = ['fill', 'stroke', 'color', 'display', 'visibility', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width'];

function convertSVG(svgText, options = {}) {
    const units = makeUnits(options.units || 'mm');
    const tree = parseXML(svgText);
    const findRoot = (n) => n.tag === 'svg' ? n : n.children.reduce((r, c) => r || findRoot(c), null);
    const root = findRoot(tree);
    if (!root) throw new Error('No <svg> element found');

    // ids + css
    const byId = new Map();
    let css = '';
    (function index(n) {
        if (n.attrs.id) byId.set(n.attrs.id, n);
        if (n.tag === 'style') css += '\n' + n.text;
        n.children.forEach(index);
    })(root);
    const rules = parseCSS(css);

    const warnings = { text: 0, images: 0, unknownColors: new Set() };

    const gradientCache = new Map();
    const gradientColor = (id, depth = 0) => {
        if (gradientCache.has(id)) return gradientCache.get(id);
        const g = byId.get(id);
        let col = null;
        if (g) {
            const stop = g.children.find(c => c.tag === 'stop');
            if (stop) {
                const st = { ...stop.attrs, ...matchCss(stop), ...parseDecls(stop.attrs.style) };
                col = parseColor(st['stop-color'] || 'black', { gradientColor: () => null }) || null;
            } else {
                const href = g.attrs.href || g.attrs['xlink:href'];
                if (href && href[0] === '#' && depth < 5) col = gradientColor(href.slice(1), depth + 1);
            }
        }
        gradientCache.set(id, col);
        return col;
    };

    function matchCss(node) {
        if (!rules.length) return {};
        const cls = (node.attrs.class || '').split(/\s+/).filter(Boolean);
        const out = {};
        for (const r of rules) {
            if (r.tag && r.tag !== node.tag) continue;
            if (r.id && r.id !== node.attrs.id) continue;
            if (r.classes.length && !r.classes.every(c => cls.includes(c))) continue;
            Object.assign(out, r.decls);
        }
        return out;
    }

    function styleOf(node, parent) {
        const local = {};
        for (const p of PROPS) if (node.attrs[p] != null) local[p] = node.attrs[p];
        Object.assign(local, matchCss(node), parseDecls(node.attrs.style));
        const s = {
            fill: parent.fill, stroke: parent.stroke, color: parent.color, visibility: parent.visibility,
            fillExplicit: parent.fillExplicit, 'fill-opacity': parent['fill-opacity'],
            'stroke-opacity': parent['stroke-opacity'], 'stroke-width': parent['stroke-width'],
        };
        for (const k of ['fill', 'stroke', 'color', 'visibility', 'fill-opacity', 'stroke-opacity', 'stroke-width']) {
            if (local[k] != null && local[k] !== 'inherit') s[k] = local[k];
        }
        if (local.fill != null && local.fill !== 'inherit') s.fillExplicit = true;
        s.display = local.display;
        s.opacity = local.opacity;
        return s;
    }

    function shapeColor(tag, st) {
        const ctx = { currentColor: st.color, gradientColor };
        const resolve = (v, opacity) => {
            if (opacity != null && parseFloat(opacity) === 0) return null;
            const c = parseColor(v, ctx);
            if (c === undefined) { if (v) warnings.unknownColors.add(String(v)); return '#000000'; }
            return c;
        };
        const fill = resolve(st.fill, st['fill-opacity']);
        let stroke = resolve(st.stroke, st['stroke-opacity']);
        if (stroke && st['stroke-width'] != null && parseFloat(st['stroke-width']) === 0) stroke = null;
        if (tag === 'line' || tag === 'polyline') return stroke || fill;
        if (fill && st.fillExplicit) return fill;
        return stroke || fill;
    }

    const paths = [];

    function walk(node, M, parentStyle, depth, viaUse) {
        if (depth > 64) return;
        const tag = node.tag;
        if (tag === 'text') { warnings.text++; return; }
        if (tag === 'image') { warnings.images++; return; }
        if (SKIP.has(tag) && !(viaUse && tag === 'symbol')) return;

        const st = styleOf(node, parentStyle);
        if (st.display === 'none') return;
        if (st.opacity != null && parseFloat(st.opacity) === 0) return;

        let m = M;
        if (node !== root && node.attrs.transform) m = mul(m, parseTransform(node.attrs.transform));
        if (node !== root && tag === 'svg') m = mul(m, [1, 0, 0, 1, parseFloat(node.attrs.x) || 0, parseFloat(node.attrs.y) || 0]);

        if (tag === 'use') {
            const href = node.attrs.href || node.attrs['xlink:href'] || '';
            const target = href[0] === '#' ? byId.get(href.slice(1)) : null;
            if (!target) return;
            m = mul(m, [1, 0, 0, 1, parseFloat(node.attrs.x) || 0, parseFloat(node.attrs.y) || 0]);
            walk(target, m, st, depth + 1, true);
            return;
        }

        if (SHAPES.has(tag)) {
            if (st.visibility === 'hidden' || st.visibility === 'collapse') return;
            const color = shapeColor(tag, st);
            if (!color) return; // fill:none + stroke:none → not visible, don't cut
            const d = shapeToPathData(tag, node.attrs, units);
            if (!d) return;
            for (const sub of parsePathData(d)) {
                const pts = flattenSub(sub, m);
                if (pts.length < 4) continue;
                const n = pts.length;
                const closed = sub.closed || (Math.abs(pts[0] - pts[n - 2]) < 1e-3 && Math.abs(pts[1] - pts[n - 1]) < 1e-3);
                paths.push({ color, closed, pts: new Float32Array(pts) });
            }
            return;
        }

        for (const c of node.children) walk(c, m, st, depth + 1, false);
    }

    // Root sizing: viewBox → millimetres, then flip Y so the preview is Y-up.
    const vb = (root.attrs.viewbox || '').trim().split(/[\s,]+/).map(Number);
    const hasVB = vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0;
    const wMM = parseLength(root.attrs.width, units), hMM = parseLength(root.attrs.height, units);
    let base;
    if (hasVB) {
        const par = (root.attrs.preserveaspectratio || '').trim();
        let sx, sy;
        if (wMM && hMM) { sx = wMM / vb[2]; sy = hMM / vb[3]; if (!par.startsWith('none')) sx = sy = Math.min(sx, sy); }
        else if (wMM) sx = sy = wMM / vb[2];
        else if (hMM) sx = sy = hMM / vb[3];
        else sx = sy = units.unitless;
        base = [sx, 0, 0, sy, -vb[0] * sx, -vb[1] * sy];
    } else {
        base = [units.unitless, 0, 0, units.unitless, 0, 0];
    }
    const M0 = mul([1, 0, 0, -1, 0, 0], base);
    const rootStyle = { fill: 'black', stroke: 'none', color: 'black', visibility: 'visible', fillExplicit: false };
    walk(root, M0, rootStyle, 0, false);

    return {
        paths,
        warnings: { text: warnings.text, images: warnings.images, unknownColors: [...warnings.unknownColors].slice(0, 10) },
        size: { width: wMM, height: hMM },
    };
}

// ─── Worker glue ────────────────────────────────────────────────────────────
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { convertSVG, parsePathData, parseColor, parseCSS };
} else {
    self.onmessage = (e) => {
        const { svgText, units, id } = e.data;
        try {
            const res = convertSVG(svgText, { units });
            const buffers = res.paths.map(p => p.pts.buffer);
            self.postMessage({ type: 'done', id, ...res }, buffers);
        } catch (err) {
            self.postMessage({ type: 'error', id, error: String(err && err.message || err) });
        }
    };
}
