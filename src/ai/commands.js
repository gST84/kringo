// Drawing commands for AI models (Kringo Gebouw). A model such as Claude calls them through the local link
// (src/ai/link.js ← mcp/server); they change the open project like the plan editor does, one undo step per
// command. Names, descriptions and argument schemas as the model sees them: mcp/server/tools.js.
// Texts in this file go to the model, so they are in English and not translated.
import { FRAME, SHEET } from '../model.js';
import { r2, uid } from '../util.js';
import { SOCKET_DEFAULTS } from '../building/arei.js';
import { generateEendraad } from '../building/eendraad.js';
import {
  boardOf, boxCentre, CABINETS, circuitSymbols, DISCS, FURNITURE, isDivider, linkGroup, nearestWall, newCircuit, newFloor, newPlan, newRcd,
  nextCircuitName, nextNumber, nextPos, projectOnWall, removeNode, ROOFS, rootBoards, rotateStair, setGroupCircuit, symDisc, treeNode, wallGeom,
} from '../building/model.js';
import { wallPlacement } from '../building/place.js';
import { dimGeom, OPENING_TYPES, PLAN_ORIGIN, planK, standalonePlanSvg, wallPolygon } from '../building/render.js';
import { guessPreset, newRoom, presetInfl, presetOf, roomArea, roomPolygon } from '../building/rooms.js';
import { checkCircuits } from '../building/rules.js';
import { standalonePageSvg } from '../schematic/render.js';
import { createProject } from '../ui/project.js';

/** A mistake the model can correct itself; the message goes back to it. */
class CommandError extends Error {}
const fail = (msg) => { throw new CommandError(msg); };

const num = (v, name) => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${name} must be a number (centimetres).`));
const optNum = (v, name) => (v === undefined ? undefined : num(v, name));
const positive = (v, name) => (num(v, name) > 0 ? v : fail(`${name} must be greater than 0.`));
const oneOf = (v, list, name) => (list.includes(v) ? v : fail(`${name} must be one of: ${list.join(', ')}.`));
const point = (p, name = 'point') => (Array.isArray(p) && p.length === 2 ? [r2(num(p[0], name)), r2(num(p[1], name))] : fail(`${name} must be [x, y] in centimetres.`));
const listOf = (v, name, max = 300) => {
  if (!Array.isArray(v) || !v.length) fail(`${name} must be a list with at least one item.`);
  if (v.length > max) fail(`${name}: at most ${max} items per call.`);
  return v;
};
const same = (a, b, tol = 0.5) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol;
const inPoly = (x, y, poly) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

// ---------- finding things ----------

/** Floor by index (0 = first), id or name; without a reference the floor that is open. */
function floorIndex(app, ref) {
  const floors = app.project.building.floors;
  if (ref === undefined || ref === null || ref === '') return app.floorIdx;
  let i = typeof ref === 'number' ? ref : floors.findIndex((f) => f.id === ref);
  if (i === -1 && typeof ref === 'string') i = floors.findIndex((f) => f.name.toLowerCase() === ref.trim().toLowerCase());
  if (!floors[i]) fail(`Floor "${ref}" does not exist. Floors: ${floors.map((f, k) => `${k} = ${f.name}`).join(', ')}.`);
  return i;
}

/** Lists of a floor that hold drawn elements, with the element type the model sees. */
const LISTS = { walls: 'wall', openings: 'opening', rooms: 'room', symbols: 'symbol', stairs: 'object', links: 'link', texts: 'text', dims: 'dimension', shapes: 'shape' };

function findElement(b, id) {
  for (const [floorIdx, floor] of b.floors.entries()) for (const list of Object.keys(LISTS)) {
    const el = floor[list].find((x) => x.id === id);
    if (el) return { el, list, type: LISTS[list], floor, floorIdx };
  }
  return fail(`No element with id "${id}". Use get_floor for the current ids.`);
}

/** Circuit by name ("A") or id. */
function circuitOf(b, ref) {
  const r = String(ref).trim();
  return b.circuits.find((c) => c.id === r) || b.circuits.find((c) => c.name.toLowerCase() === r.toLowerCase())
    || fail(`Circuit "${ref}" does not exist. Create it with set_circuits. Circuits: ${b.circuits.map((c) => c.name).join(', ') || 'none'}.`);
}
const circuitName = (b, id) => b.circuits.find((c) => c.id === id)?.name || null;

/** Symbol definition by id ("arei/socket", or just "socket"). */
function symbolDef(app, ref) {
  const id = String(ref || '');
  const def = app.lib.get(id) || app.lib.get('arei/' + id) || app.lib.get('hvac/' + id);
  if (!def) fail(`Unknown symbol "${ref}". Use list_symbols to find the right id.`);
  return def;
}
const placeable = (d) => !d.hidden && !String(d.folder).startsWith('AREI/Eendraad') && (d.arei || d.source !== 'builtin');

const roomAt = (floor, x, y) => floor.rooms.find((r) => { const p = roomPolygon(floor, r); return p && inPoly(x, y, p); });

/** Part of the plan (cm) that fits on the sheet at the current scale. */
function drawableArea(b) {
  const k = planK(b), a = FRAME.area, [ox, oy] = PLAN_ORIGIN;
  return { x_min: Math.ceil((a.x0 - ox) / k), y_min: Math.ceil((a.y0 - oy) / k), x_max: Math.floor((a.x1 - ox) / k), y_max: Math.floor((a.y1 - oy) / k) };
}
function sheetWarnings(b, pts) {
  const a = drawableArea(b);
  return pts.some(([x, y]) => x < a.x_min || x > a.x_max || y < a.y_min || y > a.y_max)
    ? [`Part of this lies outside the sheet (x ${a.x_min}…${a.x_max}, y ${a.y_min}…${a.y_max} cm at 1:${b.scale}). Move it, or choose another scale with setup_project.`] : [];
}

// ---------- changing the project ----------

/** One change = one undo step. When it fails halfway, the project goes back to what it was. */
function change(app, fn) {
  app.checkpoint();
  try {
    const r = fn(app.project.building);
    app.touched();
    return r;
  } catch (e) {
    app.restore(app.undoStack.pop());
    throw e;
  }
}

/** Shows the plan that was drawn on, so the user sees it happen. disc null = the floor plan itself. */
function show(app, floorIdx, disc = null) {
  const b = app.project.building;
  app.setMode('building');
  const plan = disc && b.plans.find((p) => p.floor === b.floors[floorIdx].id && p.disc === disc);
  app.setFloor(floorIdx, plan?.id || null);
}

/** The installation plan of a type on a floor; made when it does not exist yet. */
function ensurePlan(b, floor, disc) {
  if (!b.plans.some((p) => p.floor === floor.id && p.disc === disc)) b.plans.push(newPlan(floor.id, disc));
}

const result = (o, warnings = []) => (warnings.length ? { ...o, warnings: [...new Set(warnings)] } : o);

// ---------- descriptions for the model ----------

const wallInfo = (w) => ({
  id: w.id, from: [w.x1, w.y1], to: [w.x2, w.y2], ...(w.cx != null ? { through: [w.cx, w.cy] } : {}),
  thickness: w.t, kind: w.kind, length: r2(wallGeom(w).len),
});
const openingInfo = (floor, o) => {
  const w = floor.walls.find((x) => x.id === o.wall);
  const c = w && wallGeom(w).at(o.pos);
  return { id: o.id, type: o.type, wall: o.wall, position: o.pos, width: o.width, height: o.height, centre: c ? [r2(c.x), r2(c.y)] : null, ...(o.leaf === false ? { leaf: false } : {}), hinge: o.hinge, side: o.side };
};
const roomInfo = (floor, r) => {
  const p = roomPolygon(floor, r);
  return { id: r.id, name: r.name, type: r.preset, area_m2: p ? r2(roomArea(p)) : null, outline: p ? p.map((q) => q.map(r2)) : null, ...(p ? {} : { problem: 'not closed by walls' }) };
};
const symbolInfo = (app, floor, s) => {
  const b = app.project.building, def = app.lib.get(s.sym);
  return {
    id: s.id, symbol: s.sym, name: def?.name, plan: symDisc(s, def), at: [s.x, s.y], rotation: s.rot || 0, room: roomAt(floor, s.x, s.y)?.name || null,
    circuit: circuitName(b, s.circuit), ...(s.n ? { number: s.n } : {}), ...(Object.keys(s.props || {}).length ? { props: s.props } : {}), ...(s.pts ? { path: s.pts } : {}),
  };
};
const objectInfo = (s) => ({ id: s.id, kind: s.kind || 'stair', centre: boxCentre(s).map(r2), ...(s.r ? { radius: s.r } : { width: s.w, depth: s.h }), rotation: s.rot || 0 });

function projectInfo(app) {
  const p = app.project, b = p.building;
  return {
    project: p.name, scale: `1:${b.scale}`, drawable_area_cm: drawableArea(b), open_floor: app.floorIdx,
    floors: b.floors.map((f, i) => ({
      index: i, id: f.id, name: f.name, walls: f.walls.length, openings: f.openings.length, rooms: f.rooms.map((r) => r.name), symbols: f.symbols.length,
      plans: b.plans.filter((pl) => pl.floor === f.id).map((pl) => pl.disc),
    })),
    circuits: circuitsInfo(b),
    single_line_sheets: p.pages.map((pg, i) => ({ page: i, title: pg.title })),
  };
}

function circuitsInfo(b) {
  const parent = (id) => treeNode(b, id)?.node.name || null;
  return {
    boards: b.boards.map((x) => ({ id: x.id, name: x.name })),
    rcds: b.rcds.map((r) => ({ id: r.id, name: r.name, fed_by: parent(r.parent), sensitivity_mA: r.sens, rating_A: r.In, type: r.type, poles: r.poles })),
    circuits: b.circuits.map((c) => ({
      id: c.id, name: c.name, description: c.desc, fed_by: parent(c.parent), fed_by_id: c.parent, board: boardOf(b, c.id)?.name || null,
      breaker_A: c.In, curve: c.curve, poles: c.poles, section_mm2: c.section, cable: c.cable, symbols: circuitSymbols(b, c.id).length,
    })),
  };
}

// ---------- walls ----------

const WALL_KINDS = ['outer', 'inner', 'divider'];

/** The parts of segment a–b that are not yet covered by a wall on the same line (so shared walls stay single). */
function freeParts(floor, a, b) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  let parts = [[0, len]];
  for (const w of floor.walls) {
    if (w.cx != null) continue;
    const q = [[w.x1, w.y1], [w.x2, w.y2]].map(([x, y]) => ({ t: (x - a[0]) * u[0] + (y - a[1]) * u[1], d: (x - a[0]) * -u[1] + (y - a[1]) * u[0] }));
    if (q.some((e) => Math.abs(e.d) > 1)) continue;
    const t0 = Math.min(q[0].t, q[1].t), t1 = Math.max(q[0].t, q[1].t);
    parts = parts.flatMap(([p0, p1]) => (t1 <= p0 || t0 >= p1 ? [[p0, p1]] : [[p0, Math.min(p1, t0)], [Math.max(p0, t1), p1]])).filter(([p0, p1]) => p1 - p0 > 1);
  }
  return parts.map(([p0, p1]) => [p0 === 0 ? a : [r2(a[0] + u[0] * p0), r2(a[1] + u[1] * p0)], p1 === len ? b : [r2(a[0] + u[0] * p1), r2(a[1] + u[1] * p1)]]);
}

/** Straight horizontal / vertical walls are locked that way, like in the editor. */
function lockDirection(b, w) {
  delete w.cdir;
  if (b.autoCons === false || w.cx != null) return;
  if (w.y1 === w.y2) w.cdir = 'h'; else if (w.x1 === w.x2) w.cdir = 'v';
}

function addWalls(app, floorIdx, pts, closed, kind, thickness) {
  const t = kind === 'divider' ? 1 : thickness ?? (kind === 'inner' ? 14 : 30);
  const made = [];
  let skipped = 0;
  change(app, (b) => {
    const floor = b.floors[floorIdx];
    const all = closed && !same(pts[0], pts.at(-1)) ? [...pts, pts[0]] : pts;
    for (let i = 1; i < all.length; i++) {
      const [p, q] = [all[i - 1], all[i]];
      if (same(p, q, 1)) fail(`Points ${i - 1} and ${i} are (almost) the same.`);
      const parts = freeParts(floor, p, q);
      if (parts.length !== 1 || parts[0][0] !== p || parts[0][1] !== q) skipped++;
      for (const [m, n] of parts) {
        const w = { id: uid('w'), x1: m[0], y1: m[1], x2: n[0], y2: n[1], t, kind };
        lockDirection(b, w);
        floor.walls.push(w);
        made.push(w);
      }
    }
  });
  show(app, floorIdx);
  const warnings = sheetWarnings(app.project.building, pts);
  if (skipped) warnings.push(`${skipped} segment(s) lay (partly) on an existing wall; only the missing parts were drawn.`);
  return result({ walls: made.map(wallInfo) }, warnings);
}

/** New coordinates for a wall; corners shared with other walls and walls that end on it (T) come along. */
function moveWall(b, floor, w, c) {
  const old = { ...w };
  // doors and windows are kept as a distance from the start of their wall: remember where they are
  const before = new Map(floor.walls.map((x) => [x, { ...x }]));
  const a = c.from ? point(c.from, 'from') : [w.x1, w.y1], e = c.to ? point(c.to, 'to') : [w.x2, w.y2];
  if (same(a, e, 1)) fail('A wall needs two different end points.');
  const oldA = [w.x1, w.y1], oldE = [w.x2, w.y2];
  const d = [a[0] - oldA[0], a[1] - oldA[1]];
  const translated = same(d, [e[0] - oldE[0], e[1] - oldE[1]], 0.01);
  if (w.cx != null) { if (translated) { w.cx = r2(w.cx + d[0]); w.cy = r2(w.cy + d[1]); } else if (!c.through) fail('Give "through" (a point on the arc) as well for a curved wall.'); }
  Object.assign(w, { x1: a[0], y1: a[1], x2: e[0], y2: e[1] });
  delete w.clen;
  lockDirection(b, w);
  for (const o of floor.walls) {
    if (o === w) continue;
    for (const i of [1, 2]) {
      const q = [o['x' + i], o['y' + i]];
      let to = same(q, oldA, 0.01) ? a : same(q, oldE, 0.01) ? e : null;
      if (!to && translated) {
        const pr = projectOnWall(old, q[0], q[1]);
        if (Math.abs(pr.d) < 1 && pr.t > 0.5 && pr.t < pr.len - 0.5) to = [r2(q[0] + d[0]), r2(q[1] + d[1])];
      }
      if (!to) continue;
      [o['x' + i], o['y' + i]] = to;
      if (Math.hypot(o.x2 - o.x1, o.y2 - o.y1) < 1) fail(`Wall ${o.id} would get no length.`);
      delete o.clen;
      lockDirection(b, o);
    }
  }
  // … and keep them there when the wall got longer or shorter at its start (a wall moved as a whole takes them along)
  for (const o of floor.openings) {
    const ww = floor.walls.find((x) => x.id === o.wall), was = before.get(ww);
    if (!ww || (ww.x1 === was.x1 && ww.y1 === was.y1) || same([ww.x1 - was.x1, ww.y1 - was.y1], [ww.x2 - was.x2, ww.y2 - was.y2], 0.01)) continue;
    const p = wallGeom(was).at(o.pos), pr = projectOnWall(ww, p.x, p.y);
    o.pos = r2(Math.max(Math.min(o.width / 2, pr.len / 2), Math.min(pr.len - o.width / 2, pr.t)));
    checkOpening(floor, o);
  }
}

// ---------- openings ----------

const OPENINGS = Object.keys(OPENING_TYPES).filter((k) => k !== 'passage');

/** Checks that an opening fits on its wall and does not overlap another one. */
function checkOpening(floor, o) {
  const w = floor.walls.find((x) => x.id === o.wall);
  const len = wallGeom(w).len;
  if (o.width > len) fail(`The opening (${o.width} cm) is wider than wall ${w.id} (${r2(len)} cm).`);
  if (o.pos < o.width / 2 - 0.01 || o.pos > len - o.width / 2 + 0.01) fail(`Position ${o.pos} does not fit: on wall ${w.id} the centre of this opening must be between ${r2(o.width / 2)} and ${r2(len - o.width / 2)} cm.`);
  const hit = floor.openings.find((x) => x !== o && x.wall === o.wall && x.type !== 'passage' && Math.abs(x.pos - o.pos) < (x.width + o.width) / 2 - 0.01);
  if (hit) fail(`It overlaps ${hit.type} ${hit.id} (centre ${hit.pos}, width ${hit.width}) on the same wall.`);
}

function makeOpening(floor, it) {
  const type = oneOf(it.type, OPENINGS, 'type');
  let w, pos;
  if (it.wall !== undefined) {
    w = floor.walls.find((x) => x.id === it.wall) || fail(`Wall "${it.wall}" does not exist on this floor.`);
    pos = it.position ?? (it.at ? projectOnWall(w, ...point(it.at, 'at')).t : wallGeom(w).len / 2);
  } else if (it.at) {
    const p = point(it.at, 'at');
    const nw = nearestWall(floor, p[0], p[1], 50) || fail(`No wall within 50 cm of [${p}].`);
    [w, pos] = [nw.wall, nw.t];
  } else fail('Give "at" ([x, y] on the wall) or "wall" with "position".');
  if (isDivider(w)) fail('A room divider has no openings.');
  const o = { id: uid('o'), wall: w.id, pos: r2(num(pos, 'position')), width: it.width === undefined ? OPENING_TYPES[type].width : positive(it.width, 'width'), type, side: 1, hinge: 'l', height: it.height === undefined ? OPENING_TYPES[type].height : positive(it.height, 'height') };
  openingOptions(floor, o, it);
  checkOpening(floor, o);
  return o;
}
function openingOptions(floor, o, it) {
  if (it.hinge !== undefined) o.hinge = oneOf(it.hinge, ['left', 'right'], 'hinge')[0];
  if (it.leaf !== undefined) { if (it.leaf) delete o.leaf; else o.leaf = false; }
  if (it.opens_towards !== undefined) {
    const p = point(it.opens_towards, 'opens_towards');
    o.side = projectOnWall(floor.walls.find((w) => w.id === o.wall), p[0], p[1]).d >= 0 ? 1 : -1;
  }
}

// ---------- symbols ----------

const PROPS = {
  units: (v) => (Number.isInteger(v) && v >= 1 && v <= 6 ? v : fail('units must be 1 to 6.')),
  earth: Boolean, child: Boolean,
  mark: (v) => oneOf(v, ['', 'IP', '3F', 'USB'], 'mark'),
  power: (v) => num(v, 'power'), h: (v) => num(v, 'h'), wpm: (v) => num(v, 'wpm'), wp: (v) => num(v, 'wp'), count: (v) => num(v, 'count'), kw: (v) => num(v, 'kw'), kwh: (v) => num(v, 'kwh'),
  model: String, room: String,
};
function symbolProps(props) {
  const out = {};
  for (const [k, v] of Object.entries(props || {})) {
    if (!Object.hasOwn(PROPS, k)) fail(`Unknown property "${k}". Possible: ${Object.keys(PROPS).join(', ')}.`);
    out[k] = PROPS[k](v);
  }
  return out;
}

/** Puts a symbol at p: wall-mounted symbols against the nearest wall, unless a rotation is given. */
function placeSymbol(b, floor, s, def, p, rotation, warnings) {
  const wall = def.wall && rotation === undefined ? wallPlacement(b, floor, p) : null;
  if (wall) {
    Object.assign(s, { x: wall.x, y: wall.y, rot: wall.rot });
    const o = floor.openings.find((x) => x.wall === wall.wall.id && x.type !== 'passage' && Math.abs(x.pos - wall.t) < x.width / 2);
    if (o) warnings.push(`${def.name} at [${s.x}, ${s.y}] sits in front of ${o.type} ${o.id}.`);
  } else {
    Object.assign(s, { x: p[0], y: p[1], rot: rotation === undefined ? s.rot || 0 : ((Math.round(num(rotation, 'rotation')) % 360) + 360) % 360 });
    if (def.wall && rotation === undefined) warnings.push(`${def.name} at [${p}]: no wall within 60 cm, so it was placed freely.`);
  }
  if (floor.walls.some((w) => !isDivider(w) && inPoly(s.x, s.y, wallPolygon(w, floor.walls)))) warnings.push(`${def.name} at [${s.x}, ${s.y}] lies inside a wall.`);
}

// ---------- pictures ----------

/** The part of the plan that is drawn, as an SVG viewBox in sheet millimetres. */
function drawingBox(b, floor) {
  const k = planK(b), [ox, oy] = PLAN_ORIGIN;
  const pts = [
    ...floor.walls.flatMap((w) => [[w.x1, w.y1], [w.x2, w.y2], ...(w.cx != null ? [[w.cx, w.cy]] : [])]),
    ...floor.symbols.map((s) => [s.x, s.y]), ...floor.stairs.flatMap((s) => (s.r ? [[s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]] : [[s.x, s.y], [s.x + s.w, s.y + s.h]])),
    ...floor.texts.map((s) => [s.x, s.y]), ...floor.shapes.flatMap((s) => s.pts || []),
    ...floor.dims.flatMap((d) => { const { n } = dimGeom(d); return [[d.x1 + n[0] * (d.off || 0), d.y1 + n[1] * (d.off || 0)], [d.x2 + n[0] * (d.off || 0), d.y2 + n[1] * (d.off || 0)]]; }),
  ];
  if (!pts.length) return [0, 0, SHEET.w, SHEET.h];
  const xs = pts.map((p) => ox + p[0] * k), ys = pts.map((p) => oy + p[1] * k), m = 12;
  const x = Math.min(...xs) - m, y = Math.min(...ys) - m;
  return [x, y, Math.max(...xs) + m - x, Math.max(...ys) + m - y];
}

/** SVG text → PNG (base64, white background), at most `max` pixels on the long side. */
async function toPng(svg, [, , w, h], max = 1500) {
  const k = max / Math.max(w, h);
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('The drawing could not be turned into a picture.')); img.src = url; });
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/png').split(',')[1];
  } finally { URL.revokeObjectURL(url); }
}

/** Shows only a part of a standalone SVG. */
const crop = (svg, box) => svg.replace(/viewBox="[^"]*" width="[^"]*" height="[^"]*"/, `viewBox="${box.map(r2).join(' ')}" width="${r2(box[2])}mm" height="${r2(box[3])}mm"`);

// ---------- the commands ----------

export const COMMANDS = {
  get_project: (app) => projectInfo(app),

  get_floor(app, a) {
    const i = floorIndex(app, a.floor), f = app.project.building.floors[i];
    return {
      index: i, name: f.name,
      walls: f.walls.map(wallInfo), openings: f.openings.filter((o) => o.type !== 'passage').map((o) => openingInfo(f, o)), rooms: f.rooms.map((r) => roomInfo(f, r)),
      symbols: f.symbols.map((s) => symbolInfo(app, f, s)), links: f.links.map((l) => ({ id: l.id, from: l.a, to: l.b })), objects: f.stairs.map(objectInfo),
      texts: f.texts.map((t) => ({ id: t.id, text: t.text, at: [t.x, t.y] })), dimensions: f.dims.map((d) => ({ id: d.id, from: [d.x1, d.y1], to: [d.x2, d.y2], offset: d.off })),
      other_shapes: f.shapes.map((s) => ({ id: s.id, type: s.type, points: s.pts })),
    };
  },

  list_symbols(app, a) {
    const q = String(a.search || '').trim().toLowerCase();
    const plan = a.plan === undefined ? null : oneOf(a.plan, Object.keys(DISCS), 'plan');
    return {
      symbols: app.lib.all().filter(placeable).map((d) => ({ id: d.id, name: d.name, group: d.folder, plan: symDisc({ sym: d.id }, d), wall_mounted: !!d.wall }))
        .filter((d) => (!plan || d.plan === plan) && (!q || `${d.id} ${d.name} ${d.group}`.toLowerCase().includes(q))),
      objects: plan ? [] : OBJECTS.map((k) => ({ kind: k, name: FURNITURE[k]?.label || OBJECT_NAMES[k], ...(FURNITURE[k] ? { width: FURNITURE[k].w, depth: FURNITURE[k].h } : {}) }))
        .filter((o) => !q || `${o.kind} ${o.name}`.toLowerCase().includes(q)),
    };
  },

  async new_project(app, a) {
    const name = String(a.name || '').trim() || fail('Give the project a name.');
    await app.save();
    if (app.saveState === 'error') fail('The open project could not be saved, so no new one was started.');
    app.setProject(createProject(name, 'building'));
    await app.save();
    return projectInfo(app);
  },

  setup_project(app, a) {
    if (a.scale !== undefined) oneOf(a.scale, [20, 50, 75, 100], 'scale');
    change(app, (b) => {
      if (a.name) app.project.name = String(a.name).trim();
      if (a.scale) b.scale = a.scale;
      for (const [i, n] of Object.entries(a.floor_names || {})) b.floors[floorIndex(app, +i)].name = String(n);
    });
    return projectInfo(app);
  },

  add_floor(app, a) {
    const name = String(a.name || '').trim() || fail('Give the floor a name.');
    if (app.project.building.floors.some((f) => f.name.toLowerCase() === name.toLowerCase())) fail(`There is already a floor "${name}".`);
    const src = a.copy_outer_walls_from === undefined ? null : floorIndex(app, a.copy_outer_walls_from);
    change(app, (b) => {
      const f = newFloor(name);
      if (src !== null) f.walls = b.floors[src].walls.filter((w) => w.kind === 'outer').map((w) => ({ ...w, id: uid('w') }));
      b.floors.push(f);
    });
    show(app, app.project.building.floors.length - 1);
    return projectInfo(app);
  },

  draw_walls(app, a) {
    const pts = listOf(a.points, 'points').map((p) => point(p));
    if (pts.length < 2) fail('Give at least two points.');
    if (a.thickness !== undefined) positive(a.thickness, 'thickness');
    return addWalls(app, floorIndex(app, a.floor), pts, !!a.closed, oneOf(a.kind || 'outer', WALL_KINDS, 'kind'), a.thickness);
  },

  draw_rectangle(app, a) {
    const kind = oneOf(a.kind || 'outer', WALL_KINDS, 'kind');
    const t = a.thickness === undefined ? (kind === 'inner' ? 14 : kind === 'divider' ? 1 : 30) : positive(a.thickness, 'thickness');
    const d = { inside: -t / 2, outside: t / 2, centre: 0 }[oneOf(a.measured || 'inside', ['inside', 'outside', 'centre'], 'measured')];
    const x0 = num(a.x, 'x') + d, y0 = num(a.y, 'y') + d, x1 = a.x + positive(a.width, 'width') - d, y1 = a.y + positive(a.depth, 'depth') - d;
    if (x1 - x0 < 1 || y1 - y0 < 1) fail('The rectangle is smaller than its walls.');
    return addWalls(app, floorIndex(app, a.floor), [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => p.map(r2)), true, kind, t);
  },

  add_openings(app, a) {
    const i = floorIndex(app, a.floor), made = [];
    change(app, (b) => {
      const f = b.floors[i];
      listOf(a.openings, 'openings').forEach((it, k) => {
        try { const o = makeOpening(f, it); f.openings.push(o); made.push(o); } catch (e) { fail(`openings[${k}]: ${e.message}`); }
      });
    });
    show(app, i);
    const f = app.project.building.floors[i];
    return { openings: made.map((o) => openingInfo(f, o)) };
  },

  add_rooms(app, a) {
    const i = floorIndex(app, a.floor), made = [];
    change(app, (b) => {
      const f = b.floors[i];
      for (const it of listOf(a.rooms, 'rooms')) {
        const seed = point(it.at, 'at'), name = String(it.name || '').trim() || fail('Every room needs a name.');
        const poly = roomPolygon(f, { id: 'probe', seed });
        if (!poly) fail(`"${name}": [${seed}] is not inside an area closed by walls. Check the walls with get_floor or view.`);
        const there = roomAt(f, ...seed);
        if (there) fail(`"${name}": [${seed}] already lies in room "${there.name}" (${there.id}).`);
        const preset = it.type ? oneOf(it.type, ['normal', 'kitchen', 'bathroom', 'wc', 'laundry', 'cellar', 'attic', 'garage', 'technical', 'terrace', 'outside'], 'type') : guessPreset(name);
        const r = newRoom({ seed, name, preset, infl: presetInfl(preset), pub: !!presetOf(preset)?.pub });
        f.rooms.push(r);
        made.push(r);
      }
    });
    show(app, i);
    const f = app.project.building.floors[i];
    return { rooms: made.map((r) => roomInfo(f, r)) };
  },

  add_symbols(app, a) {
    const i = floorIndex(app, a.floor), made = [], warnings = [];
    let disc = null;
    change(app, (b) => {
      const f = b.floors[i];
      listOf(a.symbols, 'symbols').forEach((it, k) => {
        try {
          const def = symbolDef(app, it.symbol);
          if (!placeable(def)) fail(`"${it.symbol}" cannot be placed on a plan.`);
          const s = { id: uid('a'), sym: def.id, x: 0, y: 0, rot: 0, circuit: '', props: { ...(def.id === 'arei/socket' ? { child: SOCKET_DEFAULTS.child } : {}), ...symbolProps(it.props) } };
          const d = symDisc(s, def);
          if (it.path) {
            if (def.id !== 'arei/ledstrip') fail('Only arei/ledstrip has a path.');
            s.pts = listOf(it.path, 'path').map((p) => point(p));
            if (s.pts.length < 2) fail('A LED strip needs at least two points.');
            [s.x, s.y] = s.pts[0];
            s.props.wpm ??= 10;
          } else if (def.id === 'arei/ledstrip') fail('A LED strip needs "path": a list of points.');
          else placeSymbol(b, f, s, def, point(it.at, 'at'), it.rotation, warnings);
          if (it.circuit) {
            if (d !== 'elec') fail('Only electrical symbols have a circuit.');
            s.circuit = circuitOf(b, it.circuit).id;
            s.n = nextNumber(b, s.circuit);
          }
          ensurePlan(b, f, d);
          disc = d;
          f.symbols.push(s);
          made.push(s);
        } catch (e) { fail(`symbols[${k}]: ${e.message}`); }
      });
    });
    show(app, i, disc);
    const f = app.project.building.floors[i];
    warnings.push(...sheetWarnings(app.project.building, made.map((s) => [s.x, s.y])));
    return result({ symbols: made.map((s) => symbolInfo(app, f, s)) }, warnings);
  },

  link_symbols(app, a) {
    let at = null;
    const made = [];
    change(app, (b) => {
      for (const chain of listOf(a.chains, 'chains')) {
        const els = listOf(chain, 'chain').map((id) => findElement(b, id));
        if (els.length < 2) fail('A chain needs at least two symbol ids.');
        for (const e of els) {
          if (e.type !== 'symbol') fail(`${e.el.id} is a ${e.type}, not a symbol.`);
          if (symDisc(e.el, app.lib.get(e.el.sym)) !== 'elec') fail(`${e.el.id} is not an electrical symbol.`);
          if (e.floorIdx !== els[0].floorIdx) fail('Linked symbols must be on the same floor.');
        }
        at = els[0].floorIdx;
        const f = b.floors[at];
        for (let k = 1; k < els.length; k++) {
          const p = els[k - 1].el, q = els[k].el;
          if (p === q) fail('A symbol cannot be linked to itself.');
          if (!f.links.some((l) => (l.a === p.id && l.b === q.id) || (l.a === q.id && l.b === p.id))) {
            const l = { id: uid('l'), a: p.id, b: q.id };
            f.links.push(l);
            made.push(l);
          }
          // linked symbols share circuit and number, as in the editor
          const from = p.circuit ? p : q.circuit ? q : null;
          if (from && linkGroup(f, p.id, app.lib).some((x) => x === q)) setGroupCircuit(b, f, p.id, from.circuit, from.n, app.lib);
        }
      }
    });
    show(app, at, 'elec');
    return { links: made.map((l) => ({ id: l.id, from: l.a, to: l.b })) };
  },

  set_circuits(app, a) {
    if (!a.rcds?.length && !a.circuits?.length) fail('Give "rcds" and / or "circuits".');
    change(app, (b) => {
      /** Board, RCD or circuit by id or name. */
      const feeder = (ref) => treeNode(b, ref)?.node || [...b.rcds, ...b.boards].find((x) => x.name.toLowerCase() === String(ref).toLowerCase()) || fail(`fed_by "${ref}" does not exist.`);
      for (const it of a.rcds || []) {
        const name = String(it.name || '').trim() || fail('Every RCD needs a name.');
        let r = b.rcds.find((x) => x.id === it.id) || b.rcds.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!r) {
          const p = it.fed_by ? feeder(it.fed_by) : rootBoards(b)[0];
          r = { ...newRcd(p.id, name), pos: nextPos(b, p.id) };
          b.rcds.push(r);
        }
        r.name = name;
        if (it.sensitivity_mA !== undefined) r.sens = oneOf(it.sensitivity_mA, [10, 30, 100, 300], 'sensitivity_mA');
        if (it.rating_A !== undefined) r.In = oneOf(it.rating_A, [25, 40, 63, 80, 100], 'rating_A');
        if (it.type !== undefined) r.type = oneOf(it.type, ['A', 'B', 'F', 'AC'], 'type');
        if (it.poles !== undefined) r.poles = oneOf(it.poles, [2, 3, 4], 'poles');
      }
      for (const it of a.circuits || []) {
        const name = String(it.name || '').trim() || nextCircuitName(b);
        let c = it.id ? b.circuits.find((x) => x.id === it.id) || fail(`No circuit with id "${it.id}".`) : b.circuits.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!c) {
          const p = it.fed_by ? feeder(it.fed_by) : b.rcds.find((r) => r.sens <= 30) || rootBoards(b)[0];
          c = { ...newCircuit(name, p.id), pos: nextPos(b, p.id) };
          b.circuits.push(c);
        } else if (it.fed_by) {
          const p = feeder(it.fed_by);
          if (p === c) fail('A circuit cannot feed itself.');
          if (p.id !== c.parent) { c.pos = nextPos(b, p.id); c.parent = p.id; }
        }
        if (it.name) c.name = name;
        if (it.description !== undefined) c.desc = String(it.description);
        if (it.breaker_A !== undefined) c.In = oneOf(it.breaker_A, [6, 10, 16, 20, 25, 32, 40, 50, 63], 'breaker_A');
        if (it.section_mm2 !== undefined) c.section = oneOf(it.section_mm2, [1.5, 2.5, 4, 6, 10, 16], 'section_mm2');
        if (it.curve !== undefined) c.curve = oneOf(it.curve, ['B', 'C', 'D'], 'curve');
        if (it.poles !== undefined) c.poles = oneOf(it.poles, [2, 3, 4], 'poles');
        if (it.conductors !== undefined) c.cores = oneOf(it.conductors, ['2x', '3G', '4G', '5G'], 'conductors');
        if (it.cable !== undefined) c.cable = oneOf(it.cable, ['VOB', 'XVB', 'XGB', 'EXVB'], 'cable');
      }
    });
    app.emit('planCircuits');
    return circuitsInfo(app.project.building);
  },

  add_objects(app, a) {
    const i = floorIndex(app, a.floor), made = [];
    change(app, (b) => {
      for (const it of listOf(a.objects, 'objects')) {
        const o = makeObject(it);
        b.floors[i].stairs.push(o);
        made.push(o);
      }
    });
    show(app, i);
    return result({ objects: made.map(objectInfo) }, sheetWarnings(app.project.building, made.map((s) => [s.x, s.y])));
  },

  add_dimensions(app, a) {
    const i = floorIndex(app, a.floor), made = [];
    change(app, (b) => {
      for (const it of listOf(a.dimensions, 'dimensions')) {
        const p = point(it.from, 'from'), q = point(it.to, 'to');
        if (same(p, q)) fail('A dimension line needs two different points.');
        const d = { id: uid('dm'), x1: p[0], y1: p[1], x2: q[0], y2: q[1] };
        const at = it.line_at ? point(it.line_at, 'line_at') : p, { n } = dimGeom(d);
        d.off = r2((at[0] - p[0]) * n[0] + (at[1] - p[1]) * n[1]);
        b.floors[i].dims.push(d);
        made.push(d);
      }
    });
    show(app, i);
    return { dimensions: made.map((d) => ({ id: d.id, length: r2(Math.hypot(d.x2 - d.x1, d.y2 - d.y1)) })) };
  },

  update_elements(app, a) {
    const warnings = [], ids = [];
    let at = null;
    change(app, (b) => {
      for (const c of listOf(a.changes, 'changes')) {
        const { el, type, floor, floorIdx } = findElement(b, c.id);
        const allowed = EDITABLE[type] || fail(`A ${type} cannot be changed; delete it and draw it again.`);
        for (const k of Object.keys(c)) if (k !== 'id' && !allowed.includes(k)) fail(`${c.id}: "${k}" cannot be set on a ${type}. Possible: ${allowed.join(', ')}.`);
        try { UPDATE[type](app, b, floor, el, c, warnings); } catch (e) { fail(`${c.id}: ${e.message}`); }
        ids.push(c.id);
        at = [floorIdx, type === 'symbol' ? symDisc(el, app.lib.get(el.sym)) : null];
      }
    });
    app.emit('planCircuits');
    show(app, ...at);
    const b = app.project.building;
    return result({
      updated: ids.map((id) => {
        const { el, type, floor } = findElement(b, id);
        return { type, ...({ wall: () => wallInfo(el), opening: () => openingInfo(floor, el), room: () => roomInfo(floor, el), symbol: () => symbolInfo(app, floor, el), object: () => objectInfo(el), text: () => ({ id, text: el.text, at: [el.x, el.y] }) }[type]()) };
      }),
    }, warnings);
  },

  delete_elements(app, a) {
    const ids = new Set(listOf(a.ids, 'ids'));
    let n = 0;
    change(app, (b) => {
      for (const id of ids) {
        // a circuit or an RCD: with everything below it; its symbols stay, without a circuit
        const node = treeNode(b, id);
        if (node) {
          if (node.type === 'board') fail('Boards are removed in Kringo itself (Kringen).');
          removeNode(b, id);
          n++;
          continue;
        }
        const { floor, list, type } = findElement(b, id);
        floor[list] = floor[list].filter((x) => x.id !== id);
        n++;
        if (type === 'wall') floor.openings = floor.openings.filter((o) => o.wall !== id);
        if (type === 'symbol') floor.links = floor.links.filter((l) => l.a !== id && l.b !== id);
        // walls and symbols take their openings / links along, which may be in the list as well
        for (const x of ids) if (x !== id && !treeNode(b, x) && !b.floors.some((f) => Object.keys(LISTS).some((l) => f[l].some((e) => e.id === x)))) ids.delete(x);
      }
      const left = new Set(b.circuits.map((c) => c.id));
      for (const f of b.floors) for (const s of f.symbols) if (s.circuit && !left.has(s.circuit)) { s.circuit = ''; delete s.n; }
    });
    app.select([]);
    app.emit('planCircuits');
    return { deleted: n };
  },

  check(app) {
    const b = app.project.building;
    const open = b.floors.flatMap((f) => f.rooms.filter((r) => !roomPolygon(f, r)).map((r) => `Room "${r.name}" on ${f.name} is not closed by walls.`));
    return { arei: checkCircuits(b, app.lib).map((c) => ({ level: c.level, circuit: c.name || null, text: c.text })), drawing: open };
  },

  generate_single_line(app, a) {
    if (app.project.pages.some((p) => p.gen === 'eendraad') && !a.replace) fail('There already is a single-line diagram. Generating again replaces those sheets, with any manual changes on them. Ask the user, then call again with replace: true.');
    let first = 0;
    change(app, () => { first = generateEendraad(app.project, app.lib); });
    app.setMode('schematic');
    app.pageIdx = -1;
    app.setPage(first);
    app.emit('change');
    return { sheets: app.project.pages.map((p, i) => ({ page: i, title: p.title })) };
  },

  async view(app, a) {
    const p = app.project;
    if (a.page !== undefined) {
      const pg = p.pages[a.page] || fail(`Sheet ${a.page} does not exist (${p.pages.length} sheet(s)).`);
      const svg = standalonePageSvg(p, pg, a.page, app.analysis());
      const [w, h] = svg.match(/viewBox="0 0 (\S+) (\S+)"/).slice(1).map(Number);
      return { title: pg.title, image: await toPng(svg, [0, 0, w, h], 1800) };
    }
    const i = floorIndex(app, a.floor), f = p.building.floors[i];
    const disc = a.plan === undefined ? app.disc : a.plan === 'floor' ? null : oneOf(a.plan, Object.keys(DISCS), 'plan');
    const layer = disc ? p.building.plans.find((x) => x.floor === f.id && x.disc === disc) : null;
    if (a.plan !== undefined && disc && !layer) fail(`${f.name} has no "${disc}" plan yet; it appears with its first symbol.`);
    const box = drawingBox(p.building, f);
    return { title: `${f.name} – ${layer ? disc : 'floor plan'}`, image: await toPng(crop(standalonePlanSvg(p, i, app.lib, layer), box), box) };
  },

  undo(app, a) {
    const steps = a.steps === undefined ? 1 : a.steps;
    if (!Number.isInteger(steps) || steps < 1) fail('steps must be 1 or more.');
    let n = 0;
    while (n < steps && app.undoStack.length) { app.undo(); n++; }
    return { undone: n };
  },
};

// ---------- objects (stairs, cabinets, roofs, furniture) ----------

const OBJECTS = ['stair', 'quarter', 'spiral', 'tall', 'counter', 'flat', 'pitched', ...Object.keys(FURNITURE)];
const OBJECT_NAMES = { stair: 'Trap', quarter: 'Kwartdraaitrap', spiral: 'Wenteltrap', ...CABINETS, ...ROOFS };
const SIZES = { stair: [100, 300], quarter: [250, 250], tall: [60, 60], counter: [240, 60], flat: [400, 300], pitched: [400, 300] };

/** An object with its centre at `at`; `rotation` turns it clockwise (0: the front is the bottom edge). */
function makeObject(it) {
  const kind = oneOf(it.kind, OBJECTS, 'kind'), c = point(it.at, 'at');
  const rot = it.rotation === undefined ? 0 : num(it.rotation, 'rotation');
  if (kind === 'spiral') return { id: uid('st'), kind, x: c[0], y: c[1], r: (it.width === undefined ? 200 : positive(it.width, 'width')) / 2, steps: 14, turn: 360, rot: ((Math.round(rot) % 360) + 360) % 360, dir: 1 };
  const [dw, dh] = SIZES[kind] || [FURNITURE[kind].w, FURNITURE[kind].h];
  const w = it.width === undefined ? dw : positive(it.width, 'width'), h = it.depth === undefined ? dh : positive(it.depth, 'depth');
  const st = { id: uid('st'), kind, x: r2(c[0] - w / 2), y: r2(c[1] - h / 2), w, h, rot: 0 };
  if (kind === 'stair' || kind === 'quarter') st.steps = Math.max(3, Math.round((kind === 'quarter' ? w + h : Math.max(w, h)) / 25));
  if (kind === 'stair') delete st.kind;
  if (kind === 'quarter') st.b = Math.min(90, Math.round(Math.min(w, h) / 2));
  if (kind === 'pitched') { st.roof = 'gable'; st.pitch = 35; }
  if (kind === 'flat') st.slope = 2;
  if (rot) rotateStair(st, rot);
  return st;
}

// ---------- changing elements ----------

const EDITABLE = {
  wall: ['from', 'to', 'through', 'thickness', 'kind'],
  opening: ['position', 'width', 'height', 'type', 'hinge', 'leaf', 'opens_towards'],
  room: ['name', 'type'],
  symbol: ['at', 'rotation', 'circuit', 'props'],
  object: ['at', 'rotation', 'width', 'depth'],
  text: ['text', 'at'],
};

const UPDATE = {
  wall(app, b, floor, w, c) {
    if (c.from || c.to) moveWall(b, floor, w, c);
    if (c.through) { [w.cx, w.cy] = point(c.through, 'through'); delete w.cdir; delete w.clen; }
    if (c.kind !== undefined) w.kind = oneOf(c.kind, WALL_KINDS, 'kind');
    if (c.thickness !== undefined) w.t = positive(c.thickness, 'thickness');
    for (const o of floor.openings) if (o.wall === w.id) checkOpening(floor, o);
  },
  opening(app, b, floor, o, c) {
    if (c.type !== undefined) o.type = oneOf(c.type, OPENINGS, 'type');
    if (c.position !== undefined) o.pos = r2(num(c.position, 'position'));
    if (c.width !== undefined) o.width = positive(c.width, 'width');
    if (c.height !== undefined) o.height = positive(c.height, 'height');
    openingOptions(floor, o, c);
    checkOpening(floor, o);
  },
  room(app, b, floor, r, c) {
    if (c.name !== undefined) r.name = String(c.name);
    if (c.type !== undefined) { if (!presetOf(c.type)) fail(`Unknown room type "${c.type}".`); r.preset = c.type; r.infl = presetInfl(c.type); r.pub = !!presetOf(c.type).pub; }
  },
  symbol(app, b, floor, s, c, warnings) {
    const def = app.lib.get(s.sym);
    if (c.at || c.rotation !== undefined) {
      if (s.pts) fail('A LED strip cannot be moved; delete it and draw it again.');
      placeSymbol(b, floor, s, def || { name: s.sym }, c.at ? point(c.at, 'at') : [s.x, s.y], c.rotation, warnings);
    }
    if (c.circuit !== undefined) {
      if (c.circuit && symDisc(s, def) !== 'elec') fail('Only electrical symbols have a circuit.');
      const id = c.circuit ? circuitOf(b, c.circuit).id : '';
      if (id !== (s.circuit || '')) setGroupCircuit(b, floor, s.id, id, undefined, app.lib);
    }
    if (c.props) s.props = { ...(s.props || {}), ...symbolProps(c.props) };
  },
  object(app, b, floor, o, c) {
    if (o.r) {
      if (c.width !== undefined) o.r = positive(c.width, 'width') / 2;
      if (c.at) [o.x, o.y] = point(c.at, 'at');
      if (c.rotation !== undefined) o.rot = ((Math.round(num(c.rotation, 'rotation')) % 360) + 360) % 360;
      return;
    }
    const rot = optNum(c.rotation, 'rotation') ?? (o.rot || 0);
    rotateStair(o, 0);
    const mid = c.at ? point(c.at, 'at') : boxCentre(o);
    if (c.width !== undefined) o.w = positive(c.width, 'width');
    if (c.depth !== undefined) o.h = positive(c.depth, 'depth');
    o.x = r2(mid[0] - o.w / 2); o.y = r2(mid[1] - o.h / 2);
    rotateStair(o, rot);
  },
  text(app, b, floor, t, c) {
    if (c.text !== undefined) t.text = String(c.text);
    if (c.at) [t.x, t.y] = point(c.at, 'at');
  },
};

/** Commands that only read: they also work while the user is busy in a dialog. */
const READ = new Set(['get_project', 'get_floor', 'list_symbols', 'check', 'view']);

/** Runs a command on the open project. Throws an Error with a message for the model. */
export async function runCommand(app, name, args) {
  if (!Object.hasOwn(COMMANDS, name)) fail(`This version of Kringo does not know "${name}". Ask the user to update Kringo with the version button at the top right.`);
  if (!READ.has(name)) {
    // never change the drawing under the user's hands: a dialog may hold a copy, a drag holds references
    if (document.querySelector('.modal-back')) fail('A dialog is open in Kringo. Ask the user to close it, then try again.');
    for (let i = 0; app.plan?.drag && i < 50; i++) await new Promise((r) => setTimeout(r, 100));
    if (app.plan?.drag) fail('The user is dragging something in Kringo. Try again in a moment.');
  }
  return COMMANDS[name](app, args || {});
}
