// Heat loss per room and of the whole dwelling (simplified NBN EN 12831), and a proposal for the heat pump.
//
// Build-ups (profiles) live in b.heatLoss.profiles: layers of a material with a thickness give the U-value
// (EN ISO 6946: U = 1 / (Rsi + Σ d/λ + Rse)); windows and doors have their U-value directly. Walls (w.prof),
// openings (o.prof), roofs (st.prof), floors (f.hlFloor) and rooms (r.hl.floor) point to a profile; without
// one the project default for that kind is used.
//
// Per room: transmission through every wall section, window, floor and ceiling, to what is on the other
// side (outside, ground, an unheated space or another room) + ventilation (infiltration and the air of the
// ventilation system, after the heat recovery for system D) + an optional reheat allowance.
import { uid } from '../util.js';
import { t } from '../i18n.js';
import { isDivider, isRoof, polygonArea, projectOnWall } from './model.js';
import { roomAt } from './heating.js';
import { roomPolygon } from './rooms.js';
import { ventCfg, ventRows, ventType } from './vent.js';

/** Materials with their thermal conductivity λ (W/mK, design values); `r`: a fixed thermal resistance (m²K/W). */
export const MATERIALS = {
  // masonry and concrete
  facing: { label: 'Gevelsteen (baksteen)', lambda: 0.9, group: 'Metselwerk' },
  brick: { label: 'Snelbouwsteen (baksteen)', lambda: 0.54, group: 'Metselwerk' },
  porotherm: { label: 'Geïsoleerde snelbouwsteen (Porotherm, Thermobrick)', lambda: 0.22, group: 'Metselwerk' },
  calsil: { label: 'Kalkzandsteen', lambda: 1.0, group: 'Metselwerk' },
  block: { label: 'Betonblok (zwaar)', lambda: 1.3, group: 'Metselwerk' },
  aerated: { label: 'Cellenbeton (Ytong)', lambda: 0.12, group: 'Metselwerk' },
  concrete: { label: 'Gewapend beton', lambda: 2.2, group: 'Metselwerk' },
  hollow: { label: 'Welfsels / holle vloerelementen', lambda: 1.3, group: 'Metselwerk' },
  // insulation
  pir: { label: 'PIR / PUR-plaat', lambda: 0.022, group: 'Isolatie' },
  pur: { label: 'Gespoten PUR', lambda: 0.028, group: 'Isolatie' },
  eps: { label: 'EPS', lambda: 0.035, group: 'Isolatie' },
  epsg: { label: 'Grafiet-EPS', lambda: 0.031, group: 'Isolatie' },
  xps: { label: 'XPS', lambda: 0.034, group: 'Isolatie' },
  mw: { label: 'Minerale wol (glas- / rotswol)', lambda: 0.035, group: 'Isolatie' },
  cellulose: { label: 'Cellulose', lambda: 0.04, group: 'Isolatie' },
  woodfibre: { label: 'Houtvezel', lambda: 0.042, group: 'Isolatie' },
  foamglass: { label: 'Cellulair glas', lambda: 0.041, group: 'Isolatie' },
  pref: { label: 'Resol (fenolschuim)', lambda: 0.021, group: 'Isolatie' },
  screedins: { label: 'Isolerende uitvullaag (EPS-mortel)', lambda: 0.07, group: 'Isolatie' },
  // finishes and floors
  gypsum: { label: 'Gipspleister', lambda: 0.52, group: 'Afwerking' },
  cement: { label: 'Cementpleister / crepi', lambda: 0.93, group: 'Afwerking' },
  board: { label: 'Gipskartonplaat', lambda: 0.25, group: 'Afwerking' },
  screed: { label: 'Chape / dekvloer', lambda: 1.3, group: 'Afwerking' },
  tiles: { label: 'Tegels / natuursteen', lambda: 1.3, group: 'Afwerking' },
  parquet: { label: 'Parket / hout', lambda: 0.13, group: 'Afwerking' },
  wood: { label: 'Hout (kepers, balken, OSB)', lambda: 0.13, group: 'Afwerking' },
  cladding: { label: 'Gevelbekleding (hout, vezelcement)', lambda: 0.2, group: 'Afwerking' },
  membrane: { label: 'Dakbedekking (EPDM, bitumen)', lambda: 0.2, group: 'Afwerking' },
  // air layers
  cavity: { label: 'Luchtspouw (niet geventileerd)', r: 0.17, group: 'Lucht' },
  ventcav: { label: 'Geventileerde spouw / pannen (telt niet mee)', r: 0, group: 'Lucht' },
};

/** Kinds of build-up with their surface resistances (Rsi, Rse in m²K/W). */
export const PROFILE_KINDS = {
  wall: { label: 'Buitenmuur', rsi: 0.13, rse: 0.04 },
  inner: { label: 'Binnenmuur', rsi: 0.13, rse: 0.13 },
  floor: { label: 'Vloer op grond / boven buiten', rsi: 0.17, rse: 0.04 },
  slab: { label: 'Tussenvloer', rsi: 0.13, rse: 0.13 },
  roof: { label: 'Dak / plafond naar buiten', rsi: 0.1, rse: 0.04 },
  window: { label: 'Raam', direct: true },
  door: { label: 'Deur', direct: true },
};

const L = (mat, d) => ({ mat, d });
/** The build-ups a new project starts with (ids are fixed so the defaults below can point to them). */
const STANDARD = [
  { id: 'hp-wall', name: 'Spouwmuur geïsoleerd (PIR 10)', kind: 'wall', layers: [L('gypsum', 1.5), L('brick', 14), L('pir', 10), L('cavity', 3), L('facing', 9)] },
  { id: 'hp-wall-old', name: 'Spouwmuur ongeïsoleerd', kind: 'wall', layers: [L('gypsum', 1.5), L('brick', 14), L('cavity', 5), L('facing', 9)] },
  { id: 'hp-inner', name: 'Binnenmuur snelbouw 14', kind: 'inner', layers: [L('gypsum', 1.5), L('brick', 14), L('gypsum', 1.5)] },
  { id: 'hp-ground', name: 'Vloer op grond (PUR 10)', kind: 'floor', layers: [L('tiles', 1), L('screed', 7), L('pur', 10), L('concrete', 15)] },
  { id: 'hp-slab', name: 'Tussenvloer (welfsels)', kind: 'slab', layers: [L('tiles', 1), L('screed', 7), L('screedins', 6), L('hollow', 13), L('gypsum', 1)] },
  { id: 'hp-roof', name: 'Hellend dak (minerale wol 22)', kind: 'roof', layers: [L('board', 1.25), L('mw', 22), L('ventcav', 0)] },
  { id: 'hp-flat', name: 'Plat dak (PIR 14)', kind: 'roof', layers: [L('gypsum', 1), L('concrete', 15), L('pir', 14), L('membrane', 0.5)] },
  { id: 'hp-window', name: 'Raam dubbel glas (Uw 1,3)', kind: 'window', u: 1.3, layers: [] },
  { id: 'hp-window3', name: 'Raam driedubbel glas (Uw 0,9)', kind: 'window', u: 0.9, layers: [] },
  { id: 'hp-door', name: 'Buitendeur (Ud 1,5)', kind: 'door', u: 1.5, layers: [] },
  { id: 'hp-idoor', name: 'Binnendeur', kind: 'door', u: 2.0, layers: [] },
];
/** Default build-up per use. */
export const DEFAULT_KEYS = {
  outer: ['Buitenmuren', 'wall', 'hp-wall'],
  inner: ['Binnenmuren', 'inner', 'hp-inner'],
  ground: ['Vloer gelijkvloers (op grond)', 'floor', 'hp-ground'],
  slab: ['Vloer verdiepingen', 'slab', 'hp-slab'],
  roof: ['Hellend dak / plafond onder het dak', 'roof', 'hp-roof'],
  flat: ['Plat dak', 'roof', 'hp-flat'],
  window: ['Ramen', 'window', 'hp-window'],
  door: ['Buitendeuren', 'door', 'hp-door'],
  idoor: ['Binnendeuren', 'door', 'hp-idoor'],
};

/** Design indoor temperature (°C) per ventilation room type (Belgian annex of EN 12831); null = unheated. */
const TEMPS = { living: 20, kitchen: 20, 'kitchen-open': 20, bed: 18, bath: 24, laundry: 18, wc: 18, hall: 18, none: null };

export const HL_DEFAULTS = {
  te: -7, // design outdoor temperature (Ukkel)
  tg: 10, // mean annual outdoor temperature (ground)
  n50: 3, // air changes per hour at 50 Pa
  eta: 85, // % heat recovery of the ventilation unit (system D)
  tb: 0.05, // W/m²K added for thermal bridges (elements to outside, ground, unheated)
  reheat: 0, // W/m² reheat allowance after a night setback
  persons: 4, // for domestic hot water
  dhw: true, // the heat pump also heats the domestic hot water
  margin: 10, // % safety margin on the proposal
  height: 260, // cm clear room height
};

/** The heat loss settings of a project, made (with the standard build-ups) on first use. */
export function hlCfg(b) {
  if (!b.heatLoss) b.heatLoss = {};
  const c = b.heatLoss;
  if (!Array.isArray(c.profiles)) c.profiles = structuredClone(STANDARD);
  c.defaults ||= {};
  for (const [k, [, , id]] of Object.entries(DEFAULT_KEYS)) if (!c.profiles.some((p) => p.id === c.defaults[k])) c.defaults[k] = c.profiles.some((p) => p.id === id) ? id : null;
  return c;
}
/** A setting: the project's own value or the default. */
export const hlSet = (b, k) => (b.heatLoss?.[k] ?? HL_DEFAULTS[k]);

export const profileById = (b, id) => (id ? b.heatLoss?.profiles?.find((p) => p.id === id) : null) || null;
export const profilesOf = (b, kinds) => (b.heatLoss?.profiles || []).filter((p) => [kinds].flat().includes(p.kind));
export const defaultProfile = (b, key) => profileById(b, b.heatLoss?.defaults?.[key]);

/** Thermal resistance of a layer (m²K/W). */
export function layerR(l) {
  const m = MATERIALS[l.mat];
  if (m?.r != null && !(l.lambda > 0)) return m.r;
  const lambda = l.lambda > 0 ? l.lambda : m?.lambda;
  return lambda > 0 ? (+l.d || 0) / 100 / lambda : 0;
}
/** R of all layers, the surface resistances and the U-value (W/m²K) of a build-up. */
export function profileU(p) {
  if (!p) return { u: 0, r: 0 };
  const k = PROFILE_KINDS[p.kind] || PROFILE_KINDS.wall;
  if (k.direct || p.u > 0 && !p.layers?.length) return { u: +p.u || 0, r: 0, direct: true };
  const r = (p.layers || []).reduce((s, l) => s + layerR(l), 0);
  const total = k.rsi + k.rse + r;
  return { u: total > 0 ? 1 / total : 0, r, rsi: k.rsi, rse: k.rse, total, thick: (p.layers || []).reduce((s, l) => s + (+l.d || 0), 0) };
}
export const fmtU = (u) => (Math.round(u * 100) / 100).toFixed(2).replace('.', ',');

export function newProfile(kind, name) {
  const base = STANDARD.find((p) => p.kind === kind) || STANDARD[0];
  return { ...structuredClone(base), id: uid('hp'), name: name || t('Nieuwe opbouw'), kind };
}

/** Profile of a wall (its own or the default for its kind). */
export const wallProfile = (b, w) => profileById(b, w.prof) || defaultProfile(b, w.kind === 'inner' ? 'inner' : 'outer');
/** Profile of an opening: its own, or windows / outer doors / inner doors. */
export function openingProfile(b, o, w) {
  const own = profileById(b, o.prof);
  if (own) return own;
  if (o.type === 'window' || o.type === 'slide') return defaultProfile(b, 'window');
  return defaultProfile(b, w?.kind === 'inner' ? 'idoor' : 'door');
}
/** Profile of the floor of a room (the room's own, the storey's, or ground / upper floor default). */
export function floorProfile(b, floor, room) {
  return profileById(b, room?.hl?.floor) || profileById(b, floor.hlFloor) || defaultProfile(b, b.floors.indexOf(floor) === 0 ? 'ground' : 'slab');
}
export const roofProfile = (b, st) => profileById(b, st?.prof) || defaultProfile(b, st?.kind === 'flat' ? 'flat' : 'roof');

/** Clear room height (cm) of a room. */
export const roomHeight = (b, floor, r) => +r?.hl?.height || +floor.hlHeight || hlSet(b, 'height');
/** Temperature of an unheated space without an own value: halfway between outside and 20 °C. */
export const unheatedTemp = (b) => Math.round((hlSet(b, 'te') + (20 - hlSet(b, 'te')) * 0.5) * 10) / 10;
/** Whether a room is heated, and its design temperature (°C). */
export function roomTemp(b, r) {
  const std = ['outside', 'terrace'].includes(r.preset) ? null : TEMPS[ventType(r)];
  const heated = r.hl?.heated ?? std != null;
  const def = heated ? (std ?? 20) : unheatedTemp(b);
  return { heated, temp: Number.isFinite(+r.hl?.temp) && r.hl?.temp !== '' && r.hl?.temp != null ? +r.hl.temp : def, def };
}

const inPoly = (x, y, poly) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
/** Is (x, y) inside a box of floor.stairs (rotated about its corner)? */
function inBox(st, x, y) {
  const a = (-(st.rot || 0) * Math.PI) / 180;
  const dx = x - st.x, dy = y - st.y;
  const lx = dx * Math.cos(a) - dy * Math.sin(a), ly = dx * Math.sin(a) + dy * Math.cos(a);
  return lx >= 0 && ly >= 0 && lx <= st.w && ly <= st.h;
}

/** The wall whose face a point of a room outline lies on: {w, t (along the wall)} or null. */
function wallAtFace(floor, x, y) {
  let best = null;
  for (const w of floor.walls) {
    if (Math.hypot(w.x2 - w.x1, w.y2 - w.y1) < 1 && w.cx == null) continue;
    const p = projectOnWall(w, x, y);
    const real = Math.hypot(x - p.x, y - p.y);
    const off = Math.abs(real - (isDivider(w) ? 0 : (w.t || 20) / 2));
    if (off > 4 + (w.t || 20) * 0.15) continue;
    if (!best || off < best.off) best = { w, t: p.t, off, n: [(x - p.x) / (real || 1), (y - p.y) / (real || 1)] };
  }
  return best;
}

/** Room templates that are outside (terrace, garden): a wall to them is a wall to outside air. */
const OUTSIDE_PRESETS = new Set(['outside', 'terrace']);
const OUT = 'out', GROUND = 'ground', UNHEATED = 'unheated';

/** The room at a point on another storey; a point over a wall there takes the nearest room (rooms end at the wall face). */
function roomNear(floor, x, y) {
  const r = roomAt(floor, x, y)?.room;
  if (r) return r;
  for (const d of [15, 30, 50]) for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const n = roomAt(floor, x + d * Math.cos(a), y + d * Math.sin(a))?.room;
    if (n) return n;
  }
  return null;
}

/**
 * Heat loss of every room and of the dwelling:
 * { rooms: [{ floor, room, name, area, vol, temp, heated, parts: [{ label, to, toName, area, u, dt, phi }], trans, transExt,
 *   vent, inf, reheat, total, perM2 }], trans, vent, reheat, total, dhw, proposal, sizes, warnings, cfg }.
 */
export function heatLoss(b) {
  const c = hlCfg(b);
  const te = hlSet(b, 'te'), tg = hlSet(b, 'tg'), tb = hlSet(b, 'tb'), n50 = hlSet(b, 'n50');
  const vcfg = ventCfg(b);
  const vent = ventRows(b);
  const flowOf = new Map(vent.rows.map((x) => [x.room, x]));
  const eta = vcfg.system === 'D' ? Math.min(0.95, Math.max(0, hlSet(b, 'eta') / 100)) : 0;
  const tSupply = te + eta * (20 - te);
  const warnings = [];
  const out = [];
  const info = new Map(); // room → { temp, heated }
  for (const f of b.floors) for (const r of f.rooms || []) info.set(r, roomTemp(b, r));

  b.floors.forEach((floor, fi) => {
    for (const room of floor.rooms || []) {
      const poly = roomPolygon(floor, room);
      const { temp, heated } = info.get(room);
      if (!poly || poly.length < 3) { if (heated) warnings.push(t('{r} ({f}) is niet gesloten en telt niet mee.', { r: room.name || '?', f: floor.name })); continue; }
      if (!heated) continue;
      const H = roomHeight(b, floor, room);
      const area = polygonArea(poly) / 10000;
      const parts = [];
      const other = (nb) => {
        if (nb === OUT) return { to: OUT, toName: t('buiten'), dt: temp - te, ext: true };
        if (nb === GROUND) return { to: GROUND, toName: t('grond'), dt: 1.45 * (temp - tg), ext: true };
        if (nb === UNHEATED) return { to: UNHEATED, toName: t('onverwarmd'), dt: temp - unheatedTemp(b), ext: true };
        if (OUTSIDE_PRESETS.has(nb.preset)) return { to: OUT, toName: nb.name || t('buiten'), dt: temp - te, ext: true };
        const o = info.get(nb);
        return { to: o.heated ? 'room' : 'uroom', toName: o.heated ? nb.name || '?' : `${nb.name || '?'} (${t('onverwarmd')})`, dt: temp - o.temp, ext: !o.heated };
      };
      const add = (label, prof, a, nb) => {
        if (a <= 0.0001) return;
        const o = other(nb);
        const u = profileU(prof).u + (o.ext && !PROFILE_KINDS[prof?.kind]?.direct ? tb : 0);
        const phi = Math.max(0, a * u * o.dt);
        parts.push({ label, prof, area: a, u, dt: o.dt, phi, to: o.to, toName: o.toName, ext: o.ext });
      };

      // ---- walls and openings: walk along the outline in steps
      const sgn = Math.sign(polygonArea(poly)) || 1;
      const segs = new Map();
      let exposed = false;
      for (let i = 0; i < poly.length; i++) {
        const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length];
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < 1) continue;
        const n = Math.max(1, Math.round(len / 10)), step = len / n;
        const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
        // outward normal (the polygon's winding decides the side)
        let ox = uy * sgn, oy = -ux * sgn;
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        if (inPoly(mx + ox * 2, my + oy * 2, poly)) { ox = -ox; oy = -oy; }
        for (let k = 0; k < n; k++) {
          const px = x1 + ux * step * (k + 0.5), py = y1 + uy * step * (k + 0.5);
          const hit = wallAtFace(floor, px - ox * 1, py - oy * 1);
          if (!hit || isDivider(hit.w)) continue;
          const th = hit.w.t || 20;
          const nbRoom = roomAt(floor, px + ox * (th + 8), py + oy * (th + 8))?.room;
          const nb = nbRoom && nbRoom !== room ? nbRoom : hit.w.kind === 'inner' ? UNHEATED : OUT;
          if (nb === OUT) exposed = true;
          const key = hit.w.id + '|' + (typeof nb === 'string' ? nb : nb.id);
          let s = segs.get(key);
          if (!s) segs.set(key, (s = { w: hit.w, nb, len: 0, t0: Infinity, t1: -Infinity }));
          s.len += step;
          s.t0 = Math.min(s.t0, hit.t - step / 2); s.t1 = Math.max(s.t1, hit.t + step / 2);
        }
      }
      const usedOpen = new Set();
      for (const s of segs.values()) {
        if (s.nb === UNHEATED && s.len < 15) continue; // a corner sample that looked past the wall end
        const gross = (s.len / 100) * (H / 100);
        let holes = 0;
        for (const o of floor.openings) {
          if (o.wall !== s.w.id || o.type === 'passage' || usedOpen.has(o.id)) continue;
          if (o.pos < s.t0 - 5 || o.pos > s.t1 + 5) continue;
          usedOpen.add(o.id);
          const a = Math.min((o.width / 100) * ((+o.height || 210) / 100), gross - holes);
          holes += a;
          const prof = openingProfile(b, o, s.w);
          add(prof?.name || t('Opening'), prof, a, s.nb);
        }
        const prof = wallProfile(b, s.w);
        add(prof?.name || t('Muur'), prof, gross - holes, s.nb);
      }

      // ---- floor and ceiling: a raster over the room, per cell what is below / above
      const below = b.floors[fi - 1], above = b.floors[fi + 1];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [px, py] of poly) { x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py); }
      const cell = Math.max(10, Math.sqrt(((x1 - x0) * (y1 - y0)) / 400));
      const down = new Map(), up = new Map();
      let cells = 0;
      const roofs = b.floors.slice(fi).flatMap((f) => f.stairs.filter(isRoof));
      const tally = (m, key, val) => { const e = m.get(key) || { ...val, n: 0 }; e.n++; m.set(key, e); };
      for (let y = y0 + cell / 2; y < y1; y += cell) for (let x = x0 + cell / 2; x < x1; x += cell) {
        if (!inPoly(x, y, poly)) continue;
        cells++;
        // below
        const ownFloor = room.hl?.below;
        if (ownFloor && ownFloor !== 'auto') tally(down, ownFloor, { nb: ownFloor });
        else if (!below) tally(down, GROUND, { nb: GROUND });
        else {
          const r = roomNear(below, x, y);
          tally(down, r ? r.id : OUT, { nb: r || OUT });
        }
        // above
        const ra = above ? roomNear(above, x, y) : null;
        if (ra) tally(up, ra.id, { nb: ra, prof: floorProfile(b, above, ra) });
        else {
          const roof = roofs.find((st) => inBox(st, x, y));
          const pitch = roof?.kind === 'pitched' ? Math.min(75, +roof.pitch || 35) : 0;
          tally(up, 'roof|' + (roof?.id || ''), { nb: OUT, prof: roofProfile(b, roof), extra: pitch ? 1 / Math.cos((pitch * Math.PI) / 180) : 1, roof });
        }
      }
      if (cells) {
        const fp = floorProfile(b, floor, room);
        for (const e of down.values()) add(fp?.name || t('Vloer'), fp, (area * e.n) / cells, e.nb);
        for (const e of up.values()) add(e.prof?.name || t('Plafond'), e.prof, ((area * e.n) / cells) * (e.extra || 1), e.nb);
        if (!below) exposed = true;
        if (below && (area * (down.get(OUT)?.n || 0)) / cells >= 0.5) warnings.push(t('{r} ({f}): geen ruimte eronder op {o} – gerekend als vloer boven buitenlucht.', { r: room.name || '?', f: floor.name, o: below.name }));
      }

      // ---- ventilation: infiltration and the ventilation system
      const vol = area * (H / 100);
      const inf = exposed ? 0.04 * n50 * vol : 0; // EN 12831: 2 · V · n50 · e (e = 0.02)
      const vr = flowOf.get(room);
      const q = vr?.side ? vr.bal ?? vr.flow : 0;
      let ventW = 0.34 * inf * (temp - te);
      let src = '';
      if (vr?.side === 'T') {
        const ts = vcfg.system === 'D' ? tSupply : te;
        ventW += 0.34 * q * Math.max(0, temp - ts);
        src = vcfg.system === 'D' ? t('toevoer {q} m³/h na WTW ({ts} °C)', { q, ts: Math.round(ts * 10) / 10 }) : t('toevoer {q} m³/h buitenlucht', { q });
      } else if (vr?.side === 'A') {
        ventW += 0.34 * q * Math.max(0, temp - 20);
        src = t('afvoer {q} m³/h (lucht uit andere ruimtes)', { q });
      }
      const reheat = area * hlSet(b, 'reheat');
      const trans = parts.reduce((s, p) => s + p.phi, 0);
      const transExt = parts.filter((p) => p.ext).reduce((s, p) => s + p.phi, 0);
      const total = trans + ventW + reheat;
      out.push({ floor, room, name: room.name || '?', area, vol, H, temp, heated, parts, trans, transExt, vent: ventW, inf, q, src, reheat, total, perM2: area ? total / area : 0 });
    }
  });

  const trans = out.reduce((s, r) => s + r.transExt, 0);
  const ventW = out.reduce((s, r) => s + r.vent, 0);
  const reheat = out.reduce((s, r) => s + r.reheat, 0);
  const total = trans + ventW + reheat;
  const dhw = hlSet(b, 'dhw') ? 250 * hlSet(b, 'persons') : 0;
  const proposal = (total + dhw) * (1 + hlSet(b, 'margin') / 100);
  const size = HP_SIZES.find((s) => s * 1000 >= proposal) || Math.ceil(proposal / 1000);
  if (!out.length) warnings.push(t('Geen verwarmde ruimtes gevonden: duid eerst de ruimtes aan op de plattegrond.'));
  return { rooms: out, trans, vent: ventW, reheat, total, dhw, proposal, size, warnings, system: vcfg.system, eta, tSupply, te, cfg: c };
}

/** Usual nominal heat pump sizes (kW). */
export const HP_SIZES = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 20, 25, 30];
