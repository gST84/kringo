// Drawing commands for AI models in Kringo Besturing: electrical, pneumatic, hydraulic and cooling sheets.
// Names, descriptions and argument schemas as the model sees them: mcp/server/tools.js; Kringo Gebouw has its
// own commands in commands.js. Every command is one undo step.
// Texts in this file go to the model, so they are in English and not translated.
import { frameOf, newPage, newRail, PAGE_TEMPLATES, PAGE_TYPES, pageType, SHEET_SIZES, sortPages, wireColor } from '../model.js';
import { analyze, onRail, onSegment } from '../schematic/analyze.js';
import { autoTag, needsTag, nextTerminal, numberContact, renumberDevices, renumberTerminals } from '../schematic/tags.js';
import { Simulation } from '../sim/engine.js';
import { bbox, geometry, worldBox } from '../symbols/geom.js';
import { createProject } from '../ui/project.js';
import { setSheet } from '../ui/panels.js';
import { clone, r2, uid } from '../util.js';
import { changeProject, fail, listOf, num, oneOf, point, positive, result, undo, viewSheet } from './common.js';
import { importSymbols, openProject } from './files.js';
import { routeWire } from './route.js';

const GRID = 5;
const ROTATIONS = [0, 90, 180, 270];
const snap = ([x, y]) => [Math.round(x / GRID) * GRID, Math.round(y / GRID) * GRID];
const same = (a, b) => Math.abs(a[0] - b[0]) < 0.01 && Math.abs(a[1] - b[1]) < 0.01;
const norm = (s) => String(s ?? '').trim().replace(/^-+/, '').toUpperCase();
const pinName = (p) => p.name || p.id;
/** Runs fn for every item and says in the message which one went wrong. */
const each = (list, name, fn) => listOf(list, name).forEach((it, i) => { try { fn(it || {}, i); } catch (e) { e.message = `${name}[${i}]: ${e.message}`; throw e; } });

// ---------- finding things ----------

/** Sheet by index (0 = first), id or title; without a reference the sheet that is open. */
function pageIndex(app, ref) {
  const { pages } = app.project;
  if (ref === undefined || ref === null || ref === '') return app.pageIdx;
  let i = typeof ref === 'number' ? ref : pages.findIndex((p) => p.id === ref);
  if (i === -1) i = pages.findIndex((p) => p.title.trim().toLowerCase() === String(ref).trim().toLowerCase());
  if (!pages[i]) fail(`Sheet "${ref}" does not exist. Sheets: ${pages.map((p, k) => `${k} = ${p.title}`).join(', ')}.`);
  return i;
}

/** Everything drawn by hand: not the inside of placed building blocks. */
const own = (an) => [...an.comps.values()].filter((i) => !i.owner);

/** Device by id or tag: the device itself, not its linked contacts. */
function deviceOf(an, ref) {
  const id = String(ref ?? '').trim();
  const byId = an.comps.get(id);
  if (byId && !byId.owner) return byId;
  const hits = own(an).filter((i) => !i.master && needsTag(i.def) && norm(i.tag) === norm(id) && norm(id));
  if (!hits.length) fail(`There is no device "${id}". Use get_page for the tags and ids.`);
  if (hits.length > 1) fail(`The tag "${id}" is used ${hits.length} times; use an id: ${hits.map((i) => i.comp.id).join(', ')}.`);
  return hits[0];
}

/** Pin by "tag:pin" or "id:pin"; a terminal by "strip:number" or "strip:number:a|b". Linked contacts count as the device. */
function pinOf(an, ref) {
  const at = ref.lastIndexOf(':');
  if (at < 1) fail(`"${ref}" is not a pin. Write "tag:pin" (e.g. "-K1:A1"), "id:pin", "rail:L" or give a point [x, y].`);
  const dev = ref.slice(0, at).trim(), name = ref.slice(at + 1).trim();
  const pinIn = (i, n) => i.pins.find((p) => pinName(p).toUpperCase() === n.toUpperCase()) || i.pins.find((p) => p.id.toUpperCase() === n.toUpperCase());
  const byId = an.comps.get(dev);
  if (byId && !byId.owner) return { info: byId, pin: pinIn(byId, name) || fail(`${byId.tag || dev} has no pin "${name}". Pins: ${byId.pins.map(pinName).join(', ')}.`) };
  const terminal = (strip, number) => own(an).find((i) => i.def?.role === 'terminal' && norm(i.tag) === norm(strip) && String(i.comp.props?.number).toUpperCase() === number.toUpperCase());
  const k = dev.lastIndexOf(':');
  const withSide = k > 0 && terminal(dev.slice(0, k), dev.slice(k + 1).trim());
  if (withSide) return { info: withSide, pin: pinIn(withSide, name) || fail(`A terminal has the sides a and b, not "${name}".`) };
  const t = terminal(dev, name);
  if (t) return { info: t, pin: t.pins.find((p) => an.openPins.has(`${t.comp.id}:${p.id}`)) || t.pins[0] };
  const family = own(an).filter((i) => i.def?.role !== 'terminal' && i.tag && norm(i.tag) === norm(dev));
  if (!family.length) fail(`There is no device "${dev}". Use get_page for the tags and ids.`);
  // the printed name first: "1" can also be the internal id of a pin called 13
  let hits = family.map((i) => ({ info: i, pin: i.pins.find((p) => pinName(p).toUpperCase() === name.toUpperCase()) })).filter((h) => h.pin);
  if (!hits.length && family.length === 1) hits = family.map((i) => ({ info: i, pin: pinIn(i, name) })).filter((h) => h.pin);
  if (!hits.length) fail(`${dev} has no pin "${name}". Pins: ${family.flatMap((i) => i.pins.map(pinName)).join(', ')}.`);
  if (hits.length > 1) fail(`${dev} has ${hits.length} pins called "${name}"; use the id of the symbol: ${hits.map((h) => `"${h.info.comp.id}:${h.pin.id}"`).join(', ')}.`);
  return hits[0];
}

const LISTS = { comps: 'device', wires: 'wire', texts: 'text', boxes: 'frame', rails: 'rail' };
function findItem(p, id) {
  for (const [pi, page] of p.pages.entries()) for (const list of Object.keys(LISTS)) {
    const el = page[list].find((x) => x.id === id);
    if (el) return { el, list, type: LISTS[list], page, pi };
  }
  return null;
}

// ---------- descriptions for the model ----------

const box4 = (b) => [b.x0, b.y0, b.x1, b.y1].map(r2);
const netName = (net) => (!net ? null : [...net.rails][0] || net.label || [...net.pots][0] || null);

function deviceInfo(an, id) {
  const i = an.comps.get(id), c = i.comp, role = i.def?.role;
  const { desc, number, strip, ...props } = c.props || {};
  for (const k of Object.keys(props)) if (k.startsWith('_') || props[k] === '' || props[k] === i.def?.props?.[k]) delete props[k];
  return {
    id, symbol: c.sym, ...(role === 'terminal' ? { terminal: `${i.tag}:${number ?? ''}` } : i.tag ? { tag: i.tag } : {}),
    at: [c.x, c.y], ...(c.rot ? { rotation: c.rot } : {}), ...(c.mirror ? { mirror: true } : {}), ...(desc ? { text: desc } : {}),
    ...(i.master ? { linked_to: i.master.comp.id } : {}), ...(Object.keys(props).length ? { props } : {}),
    pins: i.pins.map((p) => ({ pin: pinName(p), at: [p.x, p.y], connected_to: an.openPins.has(`${id}:${p.id}`) ? null : netName(an.pinNet.get(`${id}:${p.id}`)) ?? 'yes' })),
  };
}

function pageInfo(app, i) {
  const pg = app.project.pages[i];
  return {
    page: i, title: pg.title, type: pg.block ? 'block' : pageType(pg), size: pg.sheet || 'A3', drawing_area: box4(frameOf(pg).area),
    rails: pg.rails.map((r) => ({ id: r.id, name: r.name, y: r.y, x0: r.x0, x1: r.x1 })), devices: pg.comps.length,
  };
}

function projectInfo(app) {
  const p = app.project;
  const { logo, ...meta } = p.meta;
  return { project: p.name, details: meta, tag_format: p.settings.tagFormat, open_page: app.pageIdx, pages: p.pages.map((_, i) => pageInfo(app, i)) };
}

// ---------- changing the project ----------

/** Shows the sheet that was drawn on, so the user sees it happen. */
function show(app, page) {
  const i = app.project.pages.indexOf(page);
  if (i >= 0 && i !== app.pageIdx) app.setPage(i);
}

const COMMON_PROPS = ['desc', 'maker', 'article', 'prefix'];
function setProps(def, comp, props) {
  const fields = new Map((def.fields || []).map((f) => [f.k, f]));
  const known = new Set([...Object.keys(def.props || {}).filter((k) => !k.startsWith('_')), ...fields.keys(), ...COMMON_PROPS]);
  if (/^std\/coil-(on|off)$/.test(def.id)) known.add('t');
  if (/^std\/limit/.test(def.id)) known.add('mark');
  if (def.role === 'terminal') known.add('number');
  for (const [k, v] of Object.entries(props || {})) {
    if (!known.has(k)) fail(`${def.name} (${def.id}) has no property "${k}". Properties: ${[...known].join(', ')}.`);
    if (!['string', 'number', 'boolean'].includes(typeof v)) fail(`Property ${k} must be a text or a number.`);
    const f = fields.get(k);
    if (f?.options) oneOf(v, f.options.map(([o]) => o), k);
    if (f?.type === 'number') num(v, k);
    if (k === 'channels' && !(Number.isInteger(v) && v >= 1 && v <= 64)) fail('channels must be 1 to 64.');
    if (k === 't') positive(v, 't');
    comp.props[k] = v;
  }
}

function setPinNames(def, comp, pins) {
  const list = geometry(def, comp).pins;
  for (const [k, v] of Object.entries(pins || {})) {
    const p = list.find((x) => x.id === k) || list.find((x) => pinName(x) === k) || fail(`${def.name} has no pin "${k}". Pins: ${list.map((x) => x.id).join(', ')}.`);
    comp.pinNames = { ...(comp.pinNames || {}), [p.id]: String(v) };
  }
}

function setLink(app, an, comp, ref) {
  const def = app.lib.get(comp.sym);
  const m = deviceOf(an, ref);
  if (!needsTag(def)) fail(`${def.name} cannot be linked to a device.`);
  if (m.comp.id === comp.id) fail('A device cannot be linked to itself.');
  if (m.master) fail(`${m.tag} is itself linked to another device; link to that one.`);
  if (an.comps.get(comp.id)?.linked.length) fail('Other contacts are linked to this device, so it cannot be linked itself.');
  comp.link = m.comp.id;
  numberContact(app.project, app.lib, comp);
}

/** Which pins and rails hang together, per pin: to see whether a move changed a connection. */
function links(an) {
  const m = new Map();
  for (const [pin, net] of an.pinNet) m.set(pin, [...net.pins.map((x) => `${x.info.comp.id}:${x.pin.id}`), ...net.rails].sort().join(' '));
  return m;
}

const placeWarnings = (app, an, ids) => {
  const out = [], set = new Set(ids);
  for (const id of ids) {
    const i = an.comps.get(id), b = worldBox(i.comp, i.geom), a = frameOf(i.page).area;
    const name = i.tag || i.def?.name;
    if (b.x0 < a.x0 || b.x1 > a.x1 || b.y0 < a.y0 || b.y1 > a.y1) out.push(`${name} (${id}) lies partly outside the drawing area ${JSON.stringify(box4(a))}.`);
    for (const o of own(an)) {
      if (o === i || o.page !== i.page || (o.def?.role === 'terminal' && i.def?.role === 'terminal') || (set.has(o.comp.id) && o.comp.id < id)) continue;
      const q = worldBox(o.comp, o.geom);
      if (Math.min(b.x1, q.x1) - Math.max(b.x0, q.x0) > 1 && Math.min(b.y1, q.y1) - Math.max(b.y0, q.y0) > 1) out.push(`${name} (${id}) overlaps ${o.tag || o.def?.name} (${o.comp.id}).`);
    }
    if (i.def?.role === 'contact' && !i.master && !/^std\/plc-/.test(i.def.id)) out.push(`${i.def.name} (${id}) is a contact without a device: give it link_to, e.g. the coil that moves it.`);
    if (i.tag && !i.master && an.duplicates.has(i.tag)) out.push(`The tag ${i.tag} is used more than once.`);
  }
  return out;
};

// ---------- wires ----------

const mediumOf = (def) => (def?.cool ? 'cooling' : def?.fluid ? 'fluid' : 'electrical');

/** What one end of a wire refers to: {pin} | {rail name} | {point}. */
function endOf(an, ref) {
  if (Array.isArray(ref)) return { at: point(ref), text: JSON.stringify(ref) };
  const s = String(ref ?? '').trim();
  if (!s) fail('Give both from and to.');
  if (/^rail:/i.test(s)) return { rail: s.slice(5).trim(), text: s };
  const { info, pin } = pinOf(an, s);
  return { info, pin, at: [pin.x, pin.y], page: info.page, text: s };
}

/** Pins, wires and rails on a sheet that are connected to a place ({pts, wires, rails}), and the same for the rest. */
function connectionAt(app, an, page, end) {
  const rails = end.rail === undefined ? [] : page.rails.filter((r) => norm(r.name) === norm(end.rail));
  if (end.rail !== undefined && !rails.length) fail(`Sheet "${page.title}" has no rail "${end.rail}". Rails: ${page.rails.map((r) => r.name).join(', ') || 'none'}.`);
  let net = null;
  if (end.pin) net = an.pinNet.get(`${end.info.comp.id}:${end.pin.id}`);
  else if (end.at) {
    const [x, y] = end.at;
    const w = page.wires.find((q) => q.points.some((p, i) => i + 1 < q.points.length && onSegment(x, y, p, q.points[i + 1])));
    const r = page.rails.find((q) => onRail(x, y, q));
    const pin = own(an).filter((i) => i.page === page).flatMap((i) => i.pins.map((p) => [i, p])).find(([, p]) => same([p.x, p.y], end.at));
    if (w) net = an.wireNet.get(w.id);
    else if (pin) net = an.pinNet.get(`${pin[0].comp.id}:${pin[1].id}`);
    else if (r) rails.push(r);
    else fail(`There is no pin, wire or rail at ${end.text}.`);
  }
  if (!net && rails.length) net = [...an.nets.values()].find((n) => n.rails.has(rails[0].name || '')) || null;
  const names = new Set([...(net?.rails || []), ...rails.map((r) => r.name || '')]);
  return { net, rails: page.rails.filter((r) => names.has(r.name || '')) };
}

const onPage = (page, net) => ({
  pts: net ? net.pins.filter((x) => x.info.page === page && !x.info.owner).map((x) => [x.pin.x, x.pin.y]) : [],
  wires: net ? net.wires.filter((w) => w.page === page).map((w) => w.wire.points) : [],
});

/** Straight pieces through all points, with a corner where two points are not in line. */
function orthogonal(pts) {
  const out = [pts[0]];
  for (const p of pts.slice(1)) {
    const a = out.at(-1), b = out.at(-2);
    if (Math.abs(a[0] - p[0]) > 0.01 && Math.abs(a[1] - p[1]) > 0.01) out.push(b && Math.abs(b[0] - a[0]) < 0.01 ? [p[0], a[1]] : b ? [a[0], p[1]] : Math.abs(p[0] - a[0]) >= Math.abs(p[1] - a[1]) ? [p[0], a[1]] : [a[0], p[1]]);
    out.push(p);
  }
  return out;
}

const size = (net) => (net ? net.pins.length : 0);

function connectOne(app, it) {
  const p = app.project;
  // without the bridges inside terminals: a wire goes to the side of the terminal that was asked for
  const look = () => analyze(p, app.lib, { bridges: false });
  const an = look();
  const a = endOf(an, it.from), b = endOf(an, it.to);
  const page = a.page || b.page || p.pages[pageIndex(app, it.page)];
  if ((b.page || page) !== page) fail(`${a.text} and ${b.text} are on different sheets. Put an std/link-out symbol with the same name on both sheets, and connect each side to its own symbol.`);
  if (a.pin && b.pin && mediumOf(a.info.def) !== mediumOf(b.info.def)) fail(`${a.text} is ${mediumOf(a.info.def)} and ${b.text} is ${mediumOf(b.info.def)}.`);
  const A = connectionAt(app, an, page, a), B = connectionAt(app, an, page, b);
  if ((A.net && A.net === B.net) || A.rails.some((r) => B.rails.includes(r))) return { from: it.from, to: it.to, already_connected: true };
  const src = { ...onPage(page, A.net), rails: A.rails }, dst = { ...onPage(page, B.net), rails: B.rails };
  let pts;
  if (it.via) {
    const via = listOf(it.via, 'via', 50).map((q) => point(q, 'via'));
    // a rail has no place of its own: straight up or down from the point next to it
    const place = (e, c, next) => e.at || [next[0], c.rails.find((r) => onRail(next[0], r.y, r))?.y ?? fail(`The rail ${e.text} does not reach x ${next[0]}.`)];
    pts = orthogonal([place(a, A, via[0]), ...via, place(b, B, via.at(-1))]);
  } else {
    const others = { pts: [], wires: [] };
    for (const n of an.nets.values()) if (n !== A.net && n !== B.net) { const o = onPage(page, n); others.pts.push(...o.pts); others.wires.push(...o.wires); }
    const boxes = own(an).filter((i) => i.page === page).map((i) => worldBox(i.comp, i.geom));
    pts = routeWire({ area: frameOf(page).area, from: src, to: dst, others, boxes, rails: page.rails })
      || fail(`There is no free way from ${a.text} to ${b.text}. Move devices apart, or give the corner points in "via".`);
  }
  const w = { id: uid('w'), points: pts };
  wireProps(w, it);
  page.wires.push(w);
  app.editor.cleanWires(page);
  // the wire may connect these two and nothing else
  const net = look().wireNet.get(w.id);
  const want = size(A.net) + size(B.net);
  const rails = new Set([...(A.net?.rails || []), ...(B.net?.rails || []), ...A.rails.map((r) => r.name || ''), ...B.rails.map((r) => r.name || '')]);
  if (!net || net.pins.length !== want || net.rails.size > rails.size) {
    const before = new Set([...(A.net?.pins || []), ...(B.net?.pins || [])].map((x) => `${x.info.comp.id}:${x.pin.id}`));
    const extra = (net?.pins || []).filter((x) => !before.has(`${x.info.comp.id}:${x.pin.id}`)).map((x) => `${x.info.tag || x.info.comp.id}:${pinName(x.pin)}`);
    fail(extra.length ? `The wire from ${a.text} to ${b.text} would also touch ${extra.slice(0, 6).join(', ')}. Choose other "via" points, or leave them out.` : `The wire from ${a.text} to ${b.text} does not reach both ends. Choose other "via" points, or leave them out.`);
  }
  return { id: w.id, from: it.from, to: it.to, page, points: w.points };
}

function wireProps(w, c) {
  if (c.label !== undefined) w.label = String(c.label);
  if (c.section !== undefined) w.section = String(c.section);
  if (c.color !== undefined) {
    if (!c.color) delete w.color;
    else if (wireColor(c.color)) w.color = String(c.color).trim(); else fail(`Unknown wire colour "${c.color}". Use a code such as BK, BN, BU, RD, GNYE.`);
  }
}

// ---------- changing elements ----------

const EDITABLE = {
  device: ['at', 'rotation', 'mirror', 'tag', 'text', 'link_to', 'props', 'pins'],
  wire: ['label', 'color', 'section'],
  text: ['at', 'text', 'size'],
  frame: ['at', 'width', 'height', 'text'],
  rail: ['name', 'y'],
};

/** Moves things on a sheet; the wires on them stretch, as when the user drags them. */
function move(app, page, sel, dx, dy) {
  const e = app.editor;
  const d = e.makeMove([0, 0], null, { pg: page, an: analyze(app.project, app.lib), sel: new Set([sel]) });
  e.applyMove({ ...d, dx, dy });
  e.cleanWires(page);
}

/** Changes the shape of a device (turned, other type …); the wires follow its pins. */
function reshape(app, page, comp, fn) {
  const pins = () => analyze(app.project, app.lib).comps.get(comp.id).pins;
  const before = pins();
  fn();
  const after = pins();
  for (const w of page.wires) {
    let hit = false;
    for (const k of [0, w.points.length - 1]) {
      const old = before.find((q) => same([q.x, q.y], w.points[k]));
      const now = old && after.find((q) => q.id === old.id);
      if (now && !same([now.x, now.y], w.points[k])) { w.points[k] = [now.x, now.y]; hit = true; }
    }
    if (hit) w.points = orthogonal(w.points);
  }
  app.editor.cleanWires(page);
}

const UPDATE = {
  device(app, page, c, ch) {
    const def = app.lib.get(c.sym) || fail('The symbol of this device is missing.');
    if (ch.rotation !== undefined) oneOf(ch.rotation, ROTATIONS, 'rotation');
    if (ch.at) { const [x, y] = snap(point(ch.at, 'at')); move(app, page, 'c:' + c.id, r2(x - c.x), r2(y - c.y)); }
    if (ch.rotation !== undefined || ch.mirror !== undefined || ch.props) {
      reshape(app, page, c, () => {
        if (ch.rotation !== undefined) c.rot = ch.rotation;
        if (ch.mirror !== undefined) c.mirror = !!ch.mirror;
        setProps(def, c, ch.props);
      });
    }
    if (ch.text !== undefined) c.props.desc = String(ch.text);
    if (ch.link_to !== undefined) {
      if (ch.link_to) setLink(app, analyze(app.project, app.lib), c, ch.link_to);
      else { delete c.link; if (c.autoTag !== false) c.tag = autoTag(app.project, app.lib, c, app.project.pages.indexOf(page)); }
    }
    if (ch.tag !== undefined) {
      if (c.link) fail('A linked contact takes the tag of its device; change the tag there.');
      if (!needsTag(def)) fail(`${def.name} has no tag. A terminal has props strip and number, a link symbol props name.`);
      if (ch.tag) { c.tag = String(ch.tag).trim(); c.autoTag = false; } else { c.autoTag = true; c.tag = autoTag(app.project, app.lib, c, app.project.pages.indexOf(page)); }
    }
    setPinNames(def, c, ch.pins);
  },
  wire: (app, page, w, ch) => wireProps(w, ch),
  text(app, page, x, ch) {
    if (ch.at) [x.x, x.y] = point(ch.at, 'at');
    if (ch.text !== undefined) x.text = String(ch.text);
    if (ch.size !== undefined) x.size = positive(ch.size, 'size');
  },
  frame(app, page, b, ch) {
    if (ch.at) [b.x, b.y] = point(ch.at, 'at');
    if (ch.width !== undefined) b.w = positive(ch.width, 'width');
    if (ch.height !== undefined) b.h = positive(ch.height, 'height');
    if (ch.text !== undefined) b.label = String(ch.text);
  },
  rail(app, page, r, ch) {
    if (ch.y !== undefined) move(app, page, 'r:' + r.id, 0, r2(num(ch.y, 'y') - r.y));
    if (ch.name !== undefined) { r.name = String(ch.name).trim() || fail('A rail needs a name.'); r.color = newRail(r.name, r.y, page).color; }
  },
};

// ---------- checking ----------

function checkProject(app) {
  const p = app.project, an = app.analysis(), flat = analyze(p, app.lib, { bridges: false });
  const problems = [];
  const where = (i) => `${i.tag || i.def?.name || '?'}${i.def?.role === 'terminal' ? `:${i.comp.props?.number ?? ''}` : ''} on sheet ${i.pageIdx} (${i.comp.id})`;
  for (const i of own(an)) {
    const open = i.pins.filter((q) => an.openPins.has(`${i.comp.id}:${q.id}`));
    // one free side of a terminal and unused channels of a card are normal
    if (open.length && !(i.def?.role === 'terminal' && open.length < i.pins.length) && !/^std\/plc-card/.test(i.def?.id) && !(i.def?.fluid && open.every((q) => /^[RS]$/.test(q.id)))) problems.push(`Not connected: ${where(i)}, pin ${open.map(pinName).join(', ')}.`);
    if (i.def?.role === 'contact' && !i.master && !/^std\/plc-/.test(i.def.id)) problems.push(`Contact without a device: ${where(i)}. Give it link_to.`);
    if (i.pins.length === 2 && i.def?.role !== 'terminal' && flat.pinNet.get(`${i.comp.id}:${i.pins[0].id}`) === flat.pinNet.get(`${i.comp.id}:${i.pins[1].id}`)) problems.push(`Short-circuited by a wire: both pins of ${where(i)} are on the same connection.`);
    if (i.def?.role === 'link' && !i.refs?.length) problems.push(`Link symbol "${i.tag}" on sheet ${i.pageIdx} (${i.comp.id}) has no counterpart with the same name.`);
  }
  for (const t of an.duplicates) problems.push(`The tag ${t} is used by more than one device.`);
  for (const n of an.nets.values()) if (n.rails.size > 1) problems.push(`The rails ${[...n.rails].join(' and ')} are connected to each other.`);
  for (const [pi, pg] of p.pages.entries()) for (const w of pg.wires) for (const k of [0, w.points.length - 1]) {
    const e = w.points[k];
    const held = pg.rails.some((r) => onRail(e[0], e[1], r)) || own(an).some((i) => i.page === pg && i.pins.some((q) => same([q.x, q.y], e)))
      || pg.wires.some((v) => v !== w && v.points.some((q, j) => j + 1 < v.points.length && onSegment(e[0], e[1], q, v.points[j + 1])));
    if (!held) problems.push(`Wire ${w.id} on sheet ${pi} ends in nothing at ${JSON.stringify(e)}.`);
  }
  const ids = own(an).map((i) => i.comp.id);
  problems.push(...placeWarnings(app, an, ids).filter((w) => /overlaps|outside/.test(w)));
  if (new Simulation(p, app.lib, an).short) problems.push('Short circuit: with everything at rest, the supply is connected straight to the return.');
  return [...new Set(problems)];
}

// ---------- simulating ----------

const MAX_TIME = 120; // simulated seconds per call
const pct = (v) => Math.round(v * 100);

/** Device to operate: "-S1", or "1V1:L" for the left side of a valve. */
function operated(an, ref) {
  const m = /^(.+):([LR])$/i.exec(String(ref));
  const info = deviceOf(an, m ? m[1] : ref);
  const valve = ['valve', 'm4sec'].includes(info.def?.fluid?.kind);
  if (valve && !m) fail(`Say which side of valve ${ref} to operate: "${ref}:L" or "${ref}:R".`);
  return [info.comp.id, valve ? m[2].toUpperCase() : undefined];
}

function simState(sim, an) {
  const infos = own(an).filter((i) => !i.template);
  const tag = (i) => i.tag || i.comp.id;
  const on = infos.filter((i) => sim.loadsOn.has(i.comp.id)).map(tag);
  const cyl = Object.fromEntries(infos.filter((i) => sim.cyl.has(i.comp.id)).map((i) => [tag(i), `${pct(sim.cyl.get(i.comp.id).x)}% out`]));
  const gauges = Object.fromEntries(infos.filter((i) => i.def?.fluid?.kind === 'gauge').map((i) => [i.comp.id, `${r2(sim.pressure(sim.net(i, '1')))} bar`]));
  const closed = infos.filter((i) => i.def?.contact === 'NO3' && sim.contactAct(i)).map(tag);
  return {
    time: r2(sim.time), energised: on, ...(closed.length ? { main_contacts_closed: closed } : {}), ...(Object.keys(cyl).length ? { cylinders: cyl } : {}), ...(Object.keys(gauges).length ? { gauges } : {}),
    ...(sim.short ? { short_circuit: true } : {}),
  };
}

// ---------- the commands ----------

export const COMMANDS = {
  get_project: (app) => projectInfo(app),

  get_page(app, a) {
    const i = pageIndex(app, a.page), pg = app.project.pages[i], an = app.analysis();
    return {
      ...pageInfo(app, i),
      devices: pg.comps.map((c) => deviceInfo(an, c.id)),
      wires: pg.wires.map((w) => ({ id: w.id, number: netName(an.wireNet.get(w.id)), points: w.points, ...(w.color ? { color: w.color } : {}), ...(w.section ? { section: w.section } : {}) })),
      texts: pg.texts.map((t) => ({ id: t.id, at: [t.x, t.y], text: t.text, size: t.size })),
      frames: pg.boxes.map((b) => ({ id: b.id, at: [b.x, b.y], width: b.w, height: b.h, text: b.label || '' })),
    };
  },

  list_symbols(app, a) {
    const words = String(a.search || '').toLowerCase().split(/\s+/).filter(Boolean);
    const hits = app.lib.all().filter((d) => !d.hidden && d.id !== 'blk/port')
      .filter((d) => { const s = `${d.id} ${d.name} ${d.folder} ${d.prefix || ''}`.toLowerCase(); return words.every((w) => s.includes(w)); });
    const full = hits.length <= 40;
    return {
      symbols: hits.map((d) => {
        if (!full) return { id: d.id, name: d.name };
        const g = geometry(d, { props: {} });
        const fields = Object.fromEntries((d.fields || []).map((f) => [f.k, f.options ? f.options.map(([v]) => v) : f.label]));
        const props = Object.fromEntries(Object.entries(d.props || {}).filter(([k, v]) => !k.startsWith('_') && v !== ''));
        return {
          id: d.id, name: d.name, group: d.folder, box: box4(bbox(g)), pins: (g.pins || []).map((q) => ({ pin: pinName(q), at: [q.x, q.y] })),
          ...(d.role === 'contact' ? { needs_link_to: !/^std\/plc-/.test(d.id) } : {}), ...(Object.keys(props).length ? { default_props: props } : {}), ...(d.fields ? { props: fields } : {}),
        };
      }),
      ...(full ? {} : { note: 'Search for something narrower to see the pins, sizes and properties.' }),
    };
  },

  async new_project(app, a) {
    const name = String(a.name || '').trim() || fail('Give the project a name.');
    await app.save();
    if (app.saveState === 'error') fail('The open project could not be saved, so no new one was started.');
    app.setProject(createProject(name, 'schematic'));
    await app.save();
    return projectInfo(app);
  },

  set_details(app, a) {
    changeProject(app, (p) => {
      if (a.name) p.name = String(a.name).trim();
      for (const k of ['description', 'customer', 'company', 'address', 'drawer', 'date', 'revision']) if (a[k] !== undefined) p.meta[k] = String(a[k]);
      if (a.page_titles) each(a.page_titles, 'page_titles', (it) => { p.pages[pageIndex(app, it.page)].title = String(it.title || '').trim() || fail('Give a title.'); });
    });
    return projectInfo(app);
  },

  add_pages(app, a) {
    const made = [];
    changeProject(app, (p) => {
      each(a.pages, 'pages', (it) => {
        const type = oneOf(it.type || 'electric', PAGE_TYPES, 'type');
        const title = String(it.title || '').trim() || fail('Give the sheet a title.');
        const template = oneOf(it.rails || 'empty', Object.keys(PAGE_TEMPLATES), 'rails');
        if (type !== 'electric' && template !== 'empty') fail('Only electrical sheets have supply rails.');
        const pg = newPage(title, template, type);
        if (it.size) setSheet(pg, oneOf(it.size, Object.keys(SHEET_SIZES), 'size'));
        if (pg.sheet) for (const r of pg.rails) if (r.y > 200) r.y += frameOf(pg).area.y1 - 255;
        if (it.extra_rails) each(it.extra_rails, 'extra_rails', (r) => {
          if (type !== 'electric') fail('Only electrical sheets have supply rails.');
          const { y0, y1 } = frameOf(pg).area, y = num(r.y, 'y');
          if (y <= y0 || y >= y1 || pg.rails.some((q) => Math.abs(q.y - y) < GRID)) fail(`y must be between ${y0} and ${y1}, at least ${GRID} mm from another rail.`);
          pg.rails.push(newRail(String(r.name || '').trim() || fail('A rail needs a name.'), y, pg));
        });
        p.pages.push(pg);
        made.push(pg);
      });
      sortPages(p);
    });
    show(app, made[0]);
    return { pages: made.map((pg) => pageInfo(app, app.project.pages.indexOf(pg))) };
  },

  add_devices(app, a) {
    const pi = pageIndex(app, a.page), made = [], warnings = [];
    changeProject(app, (p) => {
      each(a.devices, 'devices', (it) => {
        const at = it.page === undefined ? pi : pageIndex(app, it.page), pg = p.pages[at];
        const def = app.lib.get(it.symbol) || fail(`Unknown symbol "${it.symbol}". Use list_symbols to find the right id.`);
        if (def.id === 'blk/' + pg.id) fail('A building block cannot contain itself.');
        const [x, y] = snap(point(it.at, 'at'));
        const c = { id: uid('c'), sym: def.id, x, y, rot: oneOf(it.rotation || 0, ROTATIONS, 'rotation'), mirror: !!it.mirror, props: clone(def.props || {}), autoTag: true, tag: '' };
        setProps(def, c, it.props);
        if (it.text !== undefined) c.props.desc = String(it.text);
        if (def.role === 'terminal' && !c.props.number) c.props.number = nextTerminal(p, app.lib, c.props.strip || '-X1');
        setPinNames(def, c, it.pins);
        pg.comps.push(c);
        if (it.tag) {
          if (!needsTag(def)) fail(`${def.name} has no tag. A terminal has props strip and number, a link symbol props name.`);
          if (it.link_to) fail('A linked contact takes the tag of its device: leave out tag.');
          c.tag = String(it.tag).trim(); c.autoTag = false;
        } else if (needsTag(def) && !it.link_to) c.tag = autoTag(p, app.lib, c, at);
        made.push([c, it]);
      });
      // links last: the device may come later in the same list
      const an = analyze(p, app.lib);
      made.forEach(([c, it], i) => {
        if (!it.link_to) return;
        try { setLink(app, an, c, it.link_to); } catch (e) { e.message = `devices[${i}]: ${e.message}`; throw e; }
        setPinNames(app.lib.get(c.sym), c, it.pins);
      });
    });
    const an = app.analysis(), ids = made.map(([c]) => c.id);
    show(app, an.comps.get(ids.at(-1)).page);
    warnings.push(...placeWarnings(app, an, ids));
    return result({ devices: ids.map((id) => ({ page: an.comps.get(id).pageIdx, ...deviceInfo(an, id) })) }, warnings);
  },

  connect(app, a) {
    const made = [];
    changeProject(app, () => each(a.connections, 'connections', (it) => made.push(connectOne(app, it))));
    const last = made.findLast((m) => m.page)?.page;
    if (last) show(app, last);
    const an = app.analysis();
    const joined = [...an.nets.values()].filter((n) => n.rails.size > 1).map((n) => `The rails ${[...n.rails].join(' and ')} are now connected to each other.`);
    return result({ wires: made.map(({ page, ...m }) => (m.id ? { ...m, number: netName(an.wireNet.get(m.id)) } : m)) }, joined);
  },

  add_notes(app, a) {
    const pi = pageIndex(app, a.page), ids = [];
    if (!a.texts && !a.frames) fail('Give texts or frames.');
    changeProject(app, (p) => {
      const pg = p.pages[pi];
      if (a.texts) each(a.texts, 'texts', (it) => {
        const [x, y] = point(it.at, 'at');
        const t = { id: uid('t'), x, y, text: String(it.text || '').trim() || fail('The text is empty.'), size: it.size === undefined ? 3 : positive(it.size, 'size'), anchor: 'start' };
        pg.texts.push(t); ids.push(t.id);
      });
      if (a.frames) each(a.frames, 'frames', (it) => {
        const [x, y] = point(it.at, 'at');
        const b = { id: uid('b'), x, y, w: positive(it.width, 'width'), h: positive(it.height, 'height'), style: 'dashdot', label: String(it.text || '') };
        pg.boxes.push(b); ids.push(b.id);
      });
    });
    show(app, app.project.pages[pi]);
    return { page: pi, ids };
  },

  update_items(app, a) {
    const before = links(app.analysis()), touched = [];
    changeProject(app, (p) => each(a.changes, 'changes', ({ id, ...ch }) => {
      const f = findItem(p, String(id)) || fail(`No element with id "${id}". Use get_page for the current ids.`);
      const bad = Object.keys(ch).filter((k) => !EDITABLE[f.type].includes(k));
      if (bad.length) fail(`A ${f.type} has no ${bad.join(', ')}. Possible: ${EDITABLE[f.type].join(', ')}.`);
      UPDATE[f.type](app, f.page, f.el, ch);
      touched.push([f, ch]);
    }));
    show(app, touched[0][0].page);
    const an = app.analysis(), after = links(an), warnings = [];
    const other = [...before].filter(([pin, s]) => after.has(pin) && after.get(pin) !== s && !touched.some(([f, ch]) => f.type === 'rail' && ch.name !== undefined)).map(([pin]) => pin);
    if (other.length) warnings.push(`This changed what is connected at: ${other.slice(0, 12).map((k) => { const i = k.lastIndexOf(':'), c = an.comps.get(k.slice(0, i)); return `${c?.tag || k.slice(0, i)}:${pinName(c.pins.find((q) => q.id === k.slice(i + 1)))}`; }).join(', ')}. Look at it, and undo or correct it if that was not meant.`);
    const ids = [...new Set(touched.filter(([f]) => f.type === 'device').map(([f]) => f.el.id))];
    warnings.push(...placeWarnings(app, an, ids));
    return result({ changed: touched.length, ...(ids.length ? { devices: ids.map((id) => deviceInfo(an, id)) } : {}) }, warnings);
  },

  delete_elements(app, a) {
    const ids = new Set(listOf(a.ids, 'ids').map(String));
    let wires = 0;
    changeProject(app, (p) => {
      for (const id of ids) {
        const pg = p.pages.find((x) => x.id === id);
        if (pg) {
          if (p.pages.length === 1) fail('The last sheet cannot be deleted.');
          p.pages = p.pages.filter((x) => x !== pg);
          for (const c of pg.comps) ids.add(c.id);
          if (pg.block) for (const x of p.pages) x.comps = x.comps.filter((c) => c.sym !== 'blk/' + pg.id);
          continue;
        }
        const f = findItem(p, id);
        if (!f) { if (app.analysis().comps.has(id) || [...app.analysis().wireNet.keys()].includes(id)) continue; fail(`No element with id "${id}". Use get_page for the current ids.`); }
        if (f.type === 'device') {
          // wires that only served this device go with it
          const pins = app.analysis().comps.get(id).pins;
          const rest = analyze({ ...p, pages: [{ ...f.page, comps: f.page.comps.filter((c) => c.id !== id) }] }, app.lib);
          const ends = (w) => [w.points[0], w.points.at(-1)];
          const gone = f.page.wires.filter((w) => ends(w).some((e) => pins.some((q) => same([q.x, q.y], e))
            && ![...rest.comps.values()].some((i) => i.pins.some((q) => same([q.x, q.y], e)))
            && !f.page.wires.some((v) => v !== w && v.points.some((q, j) => j + 1 < v.points.length && onSegment(e[0], e[1], q, v.points[j + 1])))));
          wires += gone.filter((w) => !ids.has(w.id)).length;
          f.page.wires = f.page.wires.filter((w) => !gone.includes(w));
        }
        f.page[f.list] = f.page[f.list].filter((x) => x !== f.el);
      }
      for (const pg of p.pages) for (const c of pg.comps) if (ids.has(c.link)) delete c.link;
      app.pageIdx = Math.min(app.pageIdx, p.pages.length - 1);
    });
    app.select([]);
    return { deleted: a.ids.length, ...(wires ? { wires_deleted_too: wires } : {}) };
  },

  renumber(app, a) {
    if (!a.devices && !a.terminals) fail('Give devices: true or terminals: true.');
    let n = 0;
    changeProject(app, (p) => {
      if (a.devices) n = renumberDevices(p, app.lib);
      if (a.terminals) renumberTerminals(p, app.lib);
    });
    return { tags_changed: n };
  },

  check: (app) => ({ problems: checkProject(app), sheets: app.project.pages.map((pg, i) => ({ page: i, title: pg.title, devices: pg.comps.length })) }),

  async simulate(app, a) {
    const an = app.analysis(), sim = new Simulation(app.project, app.lib, an);
    const steps = listOf(a.steps, 'steps', 50);
    const total = steps.reduce((s, it) => s + (it?.seconds === undefined ? 1 : positive(it.seconds, 'seconds')), 0);
    if (total > MAX_TIME) fail(`At most ${MAX_TIME} simulated seconds per call.`);
    const dt = sim.fluid.length || sim.cooling.parts.length ? 0.01 : 0.05;
    const out = [{ step: 'at rest', ...simState(sim, an) }];
    const until = Date.now() + 40000;
    let n = 0;
    const run = async (s) => {
      for (let i = Math.round(s / dt); i > 0; i--) {
        sim.step(dt);
        if (++n % 100 === 0) { if (Date.now() > until) fail('The simulation takes too long. Use fewer seconds.'); await new Promise((r) => setTimeout(r)); }
      }
    };
    for (const [i, it] of steps.entries()) {
      const list = (k) => (it[k] === undefined ? [] : listOf(it[k], k)).map((ref) => operated(an, ref));
      const hold = list('hold'), press = list('press');
      // `hold` switches over and stays: a second time lets go again
      for (const [id, side] of hold) sim.press(id, side, true);
      for (const [id, side] of press) sim.press(id, side);
      const s = it.seconds === undefined ? 1 : it.seconds;
      await run(Math.min(s, 0.2));
      const during = press.length ? simState(sim, an) : null;
      if (press.length) sim.release();
      await run(Math.max(0, s - 0.2));
      out.push({ step: i, ...(during ? { while_pressed: { energised: during.energised, ...(during.short_circuit ? { short_circuit: true } : {}) } } : {}), ...simState(sim, an) });
    }
    return { states: out };
  },

  view: (app, a) => viewSheet(app, pageIndex(app, a.page)),

  open_project: (app, a) => openProject(app, a, projectInfo),

  import_symbols: (app, a) => importSymbols(app, a),

  undo: (app, a) => undo(app, a),
};
