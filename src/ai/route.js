// Finds a way for a new wire on a sheet (drawing commands for AI models, control.js): from any point of one
// connection to any point of another, over the 5 mm grid. In a schematic a wire that ends on another wire, or runs
// over a pin, is connected to it, so those places are forbidden; crossing a wire, a bend and running through a
// symbol only cost extra.
import { onRail, onSegment } from '../schematic/analyze.js';
import { r2 } from '../util.js';

const GRID = 5;
const BEND = 12, CROSS = 12, CORNER = 30, BODY = 15, RAIL_BEND = 25, JOIN = 4;
const key = (x, y) => `${x},${y}`;

/** Smallest item first. */
class Heap {
  constructor() { this.a = []; }
  push(d, v) {
    const { a } = this;
    let i = a.push([d, v]) - 1;
    for (let p; i > 0 && a[(p = (i - 1) >> 1)][0] > d; i = p) [a[i], a[p]] = [a[p], a[i]];
  }
  pop() {
    const { a } = this;
    const top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let i = 0; ;) {
        let c = 2 * i + 1;
        if (c >= a.length) break;
        if (c + 1 < a.length && a[c + 1][0] < a[c][0]) c++;
        if (a[c][0] >= a[i][0]) break;
        [a[i], a[c]] = [a[c], a[i]];
        i = c;
      }
    }
    return top;
  }
}

/**
 * `from`, `to`: {pts: [[x, y]] pins, wires: [[points]], rails: [rail]} of both connections on this sheet.
 * `others`: the same for everything else. `boxes`: symbols, `rails`: all rails of the sheet.
 * Returns the points of the wire, or null when there is no way.
 */
export function routeWire({ area, from, to, others, boxes, rails }) {
  const xs = new Set(), ys = new Set();
  for (let x = Math.ceil(area.x0 / GRID) * GRID; x <= area.x1; x += GRID) xs.add(x);
  for (let y = Math.ceil(area.y0 / GRID) * GRID; y <= area.y1; y += GRID) ys.add(y);
  const ends = others.wires.flatMap((w) => [w[0], w[w.length - 1]]);
  for (const [x, y] of [...from.pts, ...to.pts, ...others.pts, ...ends]) { xs.add(r2(x)); ys.add(r2(y)); }
  for (const r of [...from.rails, ...to.rails]) ys.add(r2(r.y));
  const X = [...xs].sort((a, b) => a - b), Y = [...ys].sort((a, b) => a - b);
  const nx = X.length, ny = Y.length;
  const xi = new Map(X.map((x, i) => [x, i])), yi = new Map(Y.map((y, i) => [y, i]));

  const blocked = new Set([...others.pts, ...ends].map(([x, y]) => key(r2(x), r2(y))));
  const crossed = new Map(); // place → extra cost: another wire runs here
  const noEdge = new Set(); // 'h' | 'v' + index of the left / top node
  for (const w of others.wires) for (let i = 0; i + 1 < w.length; i++) {
    const [a, b] = [w[i], w[i + 1]];
    for (const p of [a, b]) crossed.set(key(r2(p[0]), r2(p[1])), CORNER);
    const along = (list, lo, hi, fn) => list.forEach((v, k) => { if (v >= lo && v <= hi) fn(v, k); });
    if (Math.abs(a[0] - b[0]) < 0.01) {
      const lo = Math.min(a[1], b[1]), hi = Math.max(a[1], b[1]), ix = xi.get(r2(a[0]));
      along(Y, lo, hi, (y) => { const k = key(r2(a[0]), y); if (!crossed.has(k)) crossed.set(k, CROSS); });
      if (ix !== undefined) Y.forEach((y, k) => { if (k + 1 < ny && Y[k + 1] > lo && y < hi) noEdge.add(`v${k * nx + ix}`); });
    } else if (Math.abs(a[1] - b[1]) < 0.01) {
      const lo = Math.min(a[0], b[0]), hi = Math.max(a[0], b[0]), iy = yi.get(r2(a[1]));
      along(X, lo, hi, (x) => { const k = key(x, r2(a[1])); if (!crossed.has(k)) crossed.set(k, CROSS); });
      if (iy !== undefined) X.forEach((x, k) => { if (k + 1 < nx && X[k + 1] > lo && x < hi) noEdge.add(`h${iy * nx + k}`); });
    }
  }
  for (const r of rails) {
    const iy = yi.get(r2(r.y));
    if (iy !== undefined) X.forEach((x, k) => { if (k + 1 < nx && X[k + 1] > r.x0 && x < r.x1) noEdge.add(`h${iy * nx + k}`); });
  }
  const railAt = (x, y) => rails.some((r) => onRail(x, y, r));
  const inBox = (x, y) => boxes.some((b) => x > b.x0 - 0.5 && x < b.x1 + 0.5 && y > b.y0 - 0.5 && y < b.y1 + 0.5);

  /** Places of a connection: its pins for free, somewhere along its wires or rails for a little more. */
  const places = (c) => {
    const m = new Map();
    const pins = new Set(c.pts.map(([x, y]) => key(r2(x), r2(y))));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const x = X[i], y = Y[j], k = key(x, y);
      if (blocked.has(k)) continue;
      if (pins.has(k)) m.set(j * nx + i, 0);
      else if (c.rails.some((r) => onRail(x, y, r))) m.set(j * nx + i, 0);
      else if (!crossed.has(k) && c.wires.some((w) => w.some((p, n) => n + 1 < w.length && onSegment(x, y, p, w[n + 1])))) m.set(j * nx + i, JOIN);
    }
    return m;
  };
  const start = places(from), goal = places(to);
  if (!start.size || !goal.size) return null;

  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const dist = new Map(), prev = new Map(), heap = new Heap();
  for (const [n, c] of start) for (let d = 0; d < 4; d++) { const s = n * 4 + d; dist.set(s, c); heap.push(c, s); }
  const END = nx * ny * 4;
  while (heap.a.length) {
    const [dd, s] = heap.pop();
    if (s === END) break;
    if (dd > (dist.get(s) ?? Infinity)) continue;
    const n = s >> 2, d = s & 3, i = n % nx, j = (n - i) / nx;
    const visit = (t, cost) => { if (cost < (dist.get(t) ?? Infinity)) { dist.set(t, cost); prev.set(t, s); heap.push(cost, t); } };
    if (goal.has(n) && prev.has(s)) { visit(END, dd + goal.get(n)); continue; }
    DIRS.forEach(([dx, dy], e) => {
      const a = i + dx, b = j + dy;
      if (a < 0 || b < 0 || a >= nx || b >= ny) return;
      if (prev.has(s) && (d ^ 1) === e) return; // straight back
      const turn = prev.has(s) && d !== e;
      const here = key(X[i], Y[j]), there = key(X[a], Y[b]);
      if (turn && crossed.has(here)) return; // a bend on another wire would look like a connection
      if (blocked.has(there) || noEdge.has(dx ? `h${j * nx + Math.min(i, a)}` : `v${Math.min(j, b) * nx + i}`)) return;
      let c = Math.abs(X[a] - X[i]) + Math.abs(Y[b] - Y[j]);
      if (inBox((X[a] + X[i]) / 2, (Y[b] + Y[j]) / 2)) c *= BODY;
      if (turn) c += BEND + (railAt(X[i], Y[j]) ? RAIL_BEND : 0);
      visit((b * nx + a) * 4 + e, dd + c + (crossed.get(there) || 0));
    });
  }
  if (!prev.has(END)) return null;
  const pts = [];
  for (let s = prev.get(END); s !== undefined; s = prev.get(s)) { const n = s >> 2, i = n % nx; pts.push([X[i], Y[(n - i) / nx]]); }
  pts.reverse();
  return pts.filter((p, i) => !i || i === pts.length - 1 || !((pts[i - 1][0] === p[0] && p[0] === pts[i + 1][0]) || (pts[i - 1][1] === p[1] && p[1] === pts[i + 1][1])));
}
