// Ventilation ducts drawn on the ventilation plans: a polyline shape (type 'duct') with a diameter and a kind
// (supply, extract, outside air, exhaust air). Ducts join where their points meet, at symbols (unit,
// collector, valves, roof / wall terminal) and through vent floor passages to the floor above. From that
// network every duct gets its length (horizontal + vertical), its flow and the air speed in it.
import { t } from '../i18n.js';
import { boxCentre, isFloorPass, floorPassMedia } from './model.js';
import { hlSet } from './heatloss.js';
import { ventRows, VENT_SYSTEMS } from './vent.js';

/** Kinds of duct: label, colour, short code. */
export const DUCT_KINDS = {
  T: { label: 'Toevoer (pulsie)', color: '#1c7ed6', code: 'SUP' },
  A: { label: 'Afvoer (extractie)', color: '#c2410c', code: 'ETA' },
  ODA: { label: 'Buitenlucht (aanzuig)', color: '#2f9e44', code: 'ODA' },
  EHA: { label: 'Uitblaas (naar buiten)', color: '#7d5a3c', code: 'EHA' },
};
/** Usual round duct sizes (mm): semi-rigid / flexible 63 – 90, rigid spiro 100 – 250. */
export const DUCT_SIZES = [63, 75, 80, 90, 100, 125, 150, 160, 180, 200, 250];
export const DUCT_DEFAULT = 125;
/** Floor thickness added to the room height for a riser between two floors (cm). */
const SLAB = 30;
/** Highest air speed before a warning (m/s): above this a duct gets noisy. */
export const ductVmax = (b) => +b.ventCfg?.vmax || 3;

export const isDuct = (sh) => sh?.type === 'duct';
export const ductColor = (sh) => (DUCT_KINDS[sh.kind] || DUCT_KINDS.T).color;
const ventSym = (s) => String(s.sym).startsWith('hvac/vent');

/** Height of a riser from this floor to the next one: room height of the floor + the floor slab (cm). */
export const storeyHeight = (b, floor) => +b.ventCfg?.storey || (+floor.hlHeight || hlSet(b, 'height')) + SLAB;

/** Horizontal length of the points (cm). */
const polyLen = (pts) => pts.reduce((s, p, i) => (i ? s + Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : s), 0);

/** Is (x, y) inside a box of floor.stairs (rotated about its corner), with a margin (cm)? */
function inBox(st, x, y, m = 0) {
  const a = ((st.rot || 0) * Math.PI) / 180;
  const dx = x - st.x, dy = y - st.y;
  const lx = dx * Math.cos(a) + dy * Math.sin(a), ly = -dx * Math.sin(a) + dy * Math.cos(a);
  return lx >= -m && ly >= -m && lx <= st.w + m && ly <= st.h + m;
}

/** Vent floor passages of a floor. */
const ventPasses = (floor) => (floor?.stairs || []).filter((st) => isFloorPass(st) && floorPassMedia(st) === 'vent');

/** Vent floor passage (of this floor: up, or of the floor below: down) that a point lies in. */
export function passageAt(b, fi, p) {
  const up = ventPasses(b.floors[fi]).find((st) => inBox(st, p[0], p[1], 2));
  if (up) return { st: up, dir: 'up', to: b.floors[fi + 1] || null };
  const down = ventPasses(b.floors[fi - 1]).find((st) => inBox(st, p[0], p[1], 2));
  if (down) return { st: down, dir: 'down', to: b.floors[fi - 1] };
  return null;
}

/**
 * Length of a duct: horizontal (drawn), vertical (a riser to the floor above for every end in a vent floor
 * passage of this floor, plus its own extra vertical length `vert`), in cm.
 */
export function ductLength(b, fi, sh) {
  const horiz = polyLen(sh.pts);
  const floor = b.floors[fi];
  const ups = [], downs = [];
  let vert = +sh.vert || 0;
  for (const p of [sh.pts[0], sh.pts.at(-1)]) {
    const pa = p && passageAt(b, fi, p);
    if (pa?.dir === 'up' && pa.to) { vert += storeyHeight(b, floor); ups.push(pa.to.name); }
    if (pa?.dir === 'down') downs.push(pa.to.name);
  }
  return { horiz, vert, total: horiz + vert, ups, downs };
}

/** Where a point snaps to for a duct: a vent symbol, the centre of a vent floor passage (here or from below). */
export function ductTargets(b, fi, lib) {
  const floor = b.floors[fi];
  const out = [];
  for (const s of floor.symbols) if (ventSym(s) || lib?.get(s.sym)?.disc === 'vent') out.push({ p: [s.x, s.y], what: 'sym', s });
  for (const st of [...ventPasses(floor), ...ventPasses(b.floors[fi - 1])]) out.push({ p: boxCentre(st).map((v) => Math.round(v * 100) / 100), what: 'pass', st });
  for (const sh of floor.shapes || []) if (isDuct(sh)) for (const p of sh.pts) out.push({ p, what: 'duct', sh });
  return out;
}

// ---------- network: flows ----------

/**
 * The duct network over all floors and the flow in every piece of duct. Returns
 * { ducts: [{ floor, fi, sh, len, flow, speed, unit }], warnings }:
 * flow (m³/h) = what the valves beyond that piece need (seen from the ventilation unit); for outside air and
 * exhaust ducts the unit's total supply / extract. `flow` of a duct is that of its busiest piece; an own
 * value `sh.flow` wins.
 */
export function ductNetwork(b, lib) {
  const res = ventRows(b);
  const valveFlow = new Map();
  for (const r of res.rows) for (const v of r.valves) valveFlow.set(v.s.id, v.flow || 0);
  const mech = VENT_SYSTEMS[res.cfg.system]?.mech || '';
  // nodes: duct points (per floor, rounded to 0.5 cm), symbols, floor passages
  const adj = new Map();
  const link = (a, c, e) => {
    if (!adj.has(a)) adj.set(a, []);
    if (!adj.has(c)) adj.set(c, []);
    adj.get(a).push([c, e]); adj.get(c).push([a, e]);
  };
  const key = (fi, p) => `${fi}:${Math.round(p[0] * 2)},${Math.round(p[1] * 2)}`;
  const edges = []; // { a, c, duct }
  const ducts = [];
  const nodeInfo = new Map(); // node → { valve flow, unit }
  b.floors.forEach((floor, fi) => {
    const list = (floor.shapes || []).filter((sh) => isDuct(sh) && sh.pts?.length > 1);
    // every point of every duct, to split segments where another duct joins halfway (T-junction)
    const allPts = list.flatMap((sh) => sh.pts);
    for (const sh of list) {
      const d = { floor, fi, sh, len: ductLength(b, fi, sh), segs: [] };
      ducts.push(d);
      for (let i = 1; i < sh.pts.length; i++) {
        const A = sh.pts[i - 1], C = sh.pts[i];
        const L = Math.hypot(C[0] - A[0], C[1] - A[1]);
        if (L < 0.5) continue;
        const u = [(C[0] - A[0]) / L, (C[1] - A[1]) / L];
        const mids = allPts.map((q) => {
          const tt = (q[0] - A[0]) * u[0] + (q[1] - A[1]) * u[1];
          const dd = Math.abs((q[0] - A[0]) * u[1] - (q[1] - A[1]) * u[0]);
          return dd < 1 && tt > 0.5 && tt < L - 0.5 ? tt : null;
        }).filter((x) => x != null).sort((x, y) => x - y);
        const stops = [A, ...mids.map((tt) => [A[0] + u[0] * tt, A[1] + u[1] * tt]), C];
        for (let j = 1; j < stops.length; j++) {
          const e = { a: key(fi, stops[j - 1]), c: key(fi, stops[j]), duct: d };
          edges.push(e); d.segs.push(e);
          link(e.a, e.c, e);
        }
      }
    }
    // symbols: joined to the duct points near them
    const pts = list.flatMap((sh) => sh.pts);
    for (const s of floor.symbols) {
      const def = lib?.get(s.sym);
      if (!ventSym(s) && def?.disc !== 'vent') continue;
      const r = Math.max(15, (((def?.half || 2.5) + 1.5) * (b.scale || 50)) / 10);
      const id = 'S:' + s.id;
      nodeInfo.set(id, { flow: valveFlow.get(s.id) || 0, unit: s.sym === 'hvac/vent-unit', s, floor });
      for (const p of pts) if (Math.hypot(p[0] - s.x, p[1] - s.y) <= r) link(id, key(fi, p), null);
    }
    // vent floor passages of this floor: join the points in it here and on the floor above
    for (const st of ventPasses(floor)) {
      const id = 'F:' + st.id;
      for (const p of pts) if (inBox(st, p[0], p[1], 2)) link(id, key(fi, p), null);
      const above = b.floors[fi + 1];
      if (above) for (const sh of (above.shapes || []).filter(isDuct)) for (const p of sh.pts) if (inBox(st, p[0], p[1], 2)) link(id, key(fi + 1, p), null);
    }
  });
  // flow of one piece: take it out, see on which side the unit is; the flow is that of the valves on the other side
  const reach = (start, skip) => {
    const seen = new Set([start]);
    const stack = [start];
    let flow = 0, unit = false;
    while (stack.length) {
      const n = stack.pop();
      const info = nodeInfo.get(n);
      if (info) { flow += info.flow; if (info.unit) unit = true; }
      for (const [m, e] of adj.get(n) || []) if (e !== skip && !seen.has(m)) { seen.add(m); stack.push(m); }
    }
    return { flow, unit };
  };
  const units = [...nodeInfo.values()].filter((x) => x.unit).length;
  for (const d of ducts) {
    const kind = d.sh.kind || 'T';
    let flow = null;
    if (kind === 'ODA' || kind === 'EHA') {
      const side = kind === 'ODA' ? 'T' : 'A';
      flow = mech.includes(side) ? (side === 'T' ? res.supplyBal : res.extractBal) : null;
    } else if (units) {
      for (const e of d.segs) {
        const A = reach(e.a, e), C = reach(e.c, e);
        const f = A.unit && !C.unit ? C.flow : C.unit && !A.unit ? A.flow : null;
        if (f != null) flow = Math.max(flow ?? 0, f);
      }
    }
    if (+d.sh.flow > 0) flow = +d.sh.flow;
    d.flow = flow;
    d.speed = flow ? ductSpeed(flow, d.sh.dia || DUCT_DEFAULT) : null;
    d.advice = flow ? adviceSize(flow, ductVmax(b)) : null;
  }
  return { ducts, units, res };
}

/** Air speed (m/s) for a flow (m³/h) in a round duct (mm). */
export const ductSpeed = (flow, dia) => flow / 3600 / (Math.PI * (dia / 1000) ** 2 / 4);
/** Smallest usual size with a speed of at most vmax. */
export const adviceSize = (flow, vmax) => DUCT_SIZES.find((d) => Math.round(ductSpeed(flow, d) * 10) / 10 <= vmax) || DUCT_SIZES.at(-1);

/** Totals: length per kind and diameter (m), for the material list. */
export function ductTotals(net) {
  const map = new Map();
  for (const d of net.ducts) {
    const k = `${d.sh.kind || 'T'}|${d.sh.dia || DUCT_DEFAULT}`;
    map.set(k, (map.get(k) || 0) + d.len.total);
  }
  return [...map.entries()].map(([k, cm]) => { const [kind, dia] = k.split('|'); return { kind, dia: +dia, m: cm / 100 }; })
    .sort((x, y) => Object.keys(DUCT_KINDS).indexOf(x.kind) - Object.keys(DUCT_KINDS).indexOf(y.kind) || x.dia - y.dia);
}

/** Text on the plan beside a duct: "T1 · Ø125 · 4,3 m ↑". */
export function ductLabel(b, fi, sh) {
  const len = ductLength(b, fi, sh);
  const m = (len.total / 100).toFixed(1).replace('.', ',');
  return [sh.name, `Ø${sh.dia || DUCT_DEFAULT}`, `${m} m`].filter(Boolean).join(' · ') + (len.ups.length ? ' ↑' : '') + (len.downs.length ? ' ↓' : '');
}

export const kindLabel = (k) => t((DUCT_KINDS[k] || DUCT_KINDS.T).label);
