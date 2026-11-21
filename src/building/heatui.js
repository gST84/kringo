// Heat loss screens: build-up (profile) choice in the side panel, the build-up editor and the heat loss dialog.
import { t } from '../i18n.js';
import { download, h, safeName, toCsv } from '../util.js';
import { confirmDlg, field, modal, toast } from '../ui/dialogs.js';
import { DEFAULT_KEYS, fmtU, heatLoss, hlCfg, hlSet, HL_DEFAULTS, layerR, MATERIALS, newProfile, PROFILE_KINDS, profileById, profileU, profilesOf, roomHeight, roomTemp } from './heatloss.js';
import { VENT_SYSTEMS } from './vent.js';

const section = (title, ...children) => h('div', { class: 'psec' }, h('h3', null, title), ...children);
const num = (v, d = 1) => (Math.round(v * 10 ** d) / 10 ** d).toFixed(d).replace('.', ',');
const kW = (w) => `${num(w / 1000, 2)} kW`;
const W = (w) => `${Math.round(w)} W`;
const parse = (s) => parseFloat(String(s).replace(',', '.'));

/** Number input that commits a parsed value (NaN when empty). */
function numInput(value, commit, { placeholder, key, width } = {}) {
  const el = h('input', { type: 'text', inputmode: 'decimal', value: value ?? '', placeholder: placeholder ?? '', 'data-key': key, style: width ? { width } : null });
  el.addEventListener('change', () => commit(parse(el.value)));
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); });
  return el;
}

/** Every reference to a build-up: [count, clear()] (clear sets them back to the default). */
function usage(b, id) {
  const refs = [];
  for (const f of b.floors) {
    for (const w of f.walls) if (w.prof === id) refs.push(() => delete w.prof);
    for (const o of f.openings) if (o.prof === id) refs.push(() => delete o.prof);
    for (const st of f.stairs) if (st.prof === id) refs.push(() => delete st.prof);
    for (const r of f.rooms || []) if (r.hl?.floor === id) refs.push(() => delete r.hl.floor);
    if (f.hlFloor === id) refs.push(() => delete f.hlFloor);
  }
  return refs;
}

/**
 * Choice of a build-up: "Standaard (…)" or one of the profiles of these kinds, or a new one.
 * `cur`: the element's own profile id; `def`: the profile used without one.
 */
export function profileSelect(app, kinds, cur, def, commit, key) {
  const b = app.project.building;
  hlCfg(b);
  const list = profilesOf(b, kinds);
  const opt = (v, l, s) => h('option', { value: v, selected: s }, l);
  const el = h('select', { 'data-key': key },
    opt('', `${t('Standaard')}${def ? ` – ${def.name} (U ${fmtU(profileU(def).u)})` : ''}`, !cur),
    list.map((p) => opt(p.id, `${p.name} (U ${fmtU(profileU(p).u)})`, p.id === cur)),
    opt('__new', t('＋ Nieuwe opbouw…'), false));
  el.addEventListener('change', () => {
    if (el.value === '__new') {
      const p = newProfile([kinds].flat()[0], t('Nieuwe opbouw'));
      app.mutate(() => { hlCfg(app.project.building).profiles.push(p); commit(p.id); });
      profileEditor(app, p.id);
      return;
    }
    app.mutate(() => commit(el.value || null));
  });
  return el;
}

/** Side panel block: the build-up of an element, its U-value and an edit button. */
export function profileField(app, label, kinds, cur, def, commit, key) {
  const b = app.project.building;
  const p = profileById(b, cur) || def;
  const u = p ? profileU(p) : null;
  return h('div', null,
    field(label, profileSelect(app, kinds, cur, def, commit, key)),
    p ? h('div', { class: 'btnrow' },
      h('span', { class: 'hint' }, t('U = {u} W/m²K', { u: fmtU(u.u) }), u.thick ? ` · ${num(u.thick)} cm` : ''),
      h('button', { onclick: () => profileEditor(app, p.id) }, t('✎ Opbouw…'))) : null);
}

/** Wall: its build-up. */
export function wallHeatSection(app, w) {
  const b = app.project.building;
  hlCfg(b);
  const def = profileById(b, b.heatLoss.defaults[w.kind === 'inner' ? 'inner' : 'outer']);
  const thick = Math.round((profileU(profileById(b, w.prof) || def).thick || 0) * 10) / 10;
  return section('Opbouw (warmteverlies)',
    profileField(app, 'Muuropbouw', ['wall', 'inner'], w.prof, def, (id) => { if (id) w.prof = id; else delete w.prof; }, 'wprof'),
    thick && Math.abs(thick - (w.t || 0)) >= 0.5 ? h('div', { class: 'btnrow' }, h('button', {
      title: t('De getekende muur is {w} cm dik, de opbouw {d} cm.', { w: w.t, d: num(thick) }),
      onclick: () => app.mutate(() => { w.t = thick; }),
    }, t('Muurdikte → {d} cm', { d: num(thick) }))) : null,
    h('p', { class: 'hint' }, t('Steen, isolatie, pleisterwerk en hun diktes bepalen de U-waarde. Alle muren met dezelfde opbouw delen het profiel.')));
}
/** Several walls at once. */
export function wallsHeatSection(app, walls) {
  return field(t('Opbouw voor {n} muur/muren', { n: walls.length }), profileSelect(app, ['wall', 'inner'], walls.every((w) => w.prof === walls[0].prof) ? walls[0].prof : undefined, null,
    (id) => { for (const w of walls) { if (id) w.prof = id; else delete w.prof; } }, 'mwprof'));
}
/** Window / door: its build-up (U-value). */
export function openingHeatSection(app, o, w) {
  const b = app.project.building;
  hlCfg(b);
  const win = o.type === 'window' || o.type === 'slide';
  const def = profileById(b, b.heatLoss.defaults[win ? 'window' : w?.kind === 'inner' ? 'idoor' : 'door']);
  return section('Opbouw (warmteverlies)',
    profileField(app, win ? 'Raamtype' : 'Deurtype', ['window', 'door'], o.prof, def, (id) => { if (id) o.prof = id; else delete o.prof; }, 'oprof'));
}
/** Roof: its build-up. */
export function roofHeatSection(app, st) {
  const b = app.project.building;
  hlCfg(b);
  const def = profileById(b, b.heatLoss.defaults[st.kind === 'flat' ? 'flat' : 'roof']);
  return section('Opbouw (warmteverlies)',
    profileField(app, 'Dakopbouw', ['roof'], st.prof, def, (id) => { if (id) st.prof = id; else delete st.prof; }, 'stprof'),
    h('p', { class: 'hint' }, t('Ruimtes onder dit dak zonder ruimte erboven verliezen warmte door deze opbouw (bij een schuin dak over de schuine oppervlakte).')));
}

/** Room: heated, design temperature, height, floor build-up and its heat loss. */
export function roomHeatSection(app, r) {
  const b = app.project.building;
  const f = app.floor;
  hlCfg(b);
  const set = (fn) => app.mutate(fn);
  const hl = () => (r.hl ||= {});
  const { heated, temp, def } = roomTemp(b, r);
  const idx = b.floors.indexOf(f);
  const res = heated ? heatLoss(b).rooms.find((x) => x.room === r) : null;
  const fdef = profileById(b, f.hlFloor) || profileById(b, b.heatLoss.defaults[idx === 0 ? 'ground' : 'slab']);
  return section('Warmteverlies',
    h('label', { class: 'check' }, (() => {
      const c = h('input', { type: 'checkbox', checked: heated, 'data-key': 'hlheat' });
      c.addEventListener('change', () => set(() => { hl().heated = c.checked; delete hl().temp; }));
      return c;
    })(), t('Verwarmde ruimte')),
    h('div', { class: 'grid2' },
      field(heated ? 'Ontwerptemperatuur (°C)' : 'Geschatte temperatuur (°C)', numInput(r.hl?.temp, (v) => set(() => { if (Number.isFinite(v)) hl().temp = v; else delete hl().temp; }), { placeholder: num(def, 1).replace(',0', ''), key: 'hltemp' })),
      field('Vrije hoogte (cm)', numInput(r.hl?.height, (v) => set(() => { if (v > 0) hl().height = v; else delete hl().height; }), { placeholder: String(roomHeight(b, f, { })), key: 'hlh' }))),
    profileField(app, 'Vloeropbouw', ['floor', 'slab'], r.hl?.floor, fdef, (id) => { if (id) hl().floor = id; else delete hl().floor; }, 'hlfloor'),
    field('Onder de vloer', (() => {
      const opts = [['auto', idx === 0 ? t('Automatisch (grond)') : t('Automatisch (ruimte eronder)')], ['ground', t('Grond')], ['out', t('Buitenlucht')], ['unheated', t('Onverwarmd (kelder, kruipruimte)')]];
      const s = h('select', { 'data-key': 'hlbelow' }, opts.map(([v, l]) => h('option', { value: v, selected: (r.hl?.below || 'auto') === v }, l)));
      s.addEventListener('change', () => set(() => { if (s.value === 'auto') delete hl().below; else hl().below = s.value; }));
      return s;
    })()),
    res ? h('p', null, t('Warmteverlies'), ': ', h('b', null, W(res.total)), ` (${Math.round(res.perM2)} W/m²) · `, t('{t} °C', { t: num(temp, 1).replace(',0', '') })) : null,
    h('div', { class: 'btnrow' }, h('button', { class: 'primary', onclick: () => heatLossDialog(app) }, t('♨ Warmteverlies…'))));
}

/** Floor plan: storey height, floor build-up and the dialog. */
export function floorHeatSection(app) {
  const b = app.project.building;
  const f = app.floor;
  hlCfg(b);
  const idx = b.floors.indexOf(f);
  const def = profileById(b, b.heatLoss.defaults[idx === 0 ? 'ground' : 'slab']);
  return section('Warmteverlies',
    field('Vrije hoogte van de ruimtes (cm)', numInput(f.hlHeight, (v) => app.mutate(() => { if (v > 0) f.hlHeight = v; else delete f.hlHeight; }), { placeholder: String(hlSet(b, 'height')), key: 'fhlh' })),
    profileField(app, 'Vloeropbouw van deze verdieping', ['floor', 'slab'], f.hlFloor, def, (id) => { if (id) f.hlFloor = id; else delete f.hlFloor; }, 'fhlfloor'),
    h('p', { class: 'hint' }, t('Kies de opbouw van muren, ramen, deuren en daken door ze aan te klikken. De berekening per ruimte en het voorstel voor de warmtepomp staan in Warmteverlies.')),
    h('div', { class: 'btnrow' }, h('button', { class: 'primary', onclick: () => heatLossDialog(app) }, t('♨ Warmteverlies…'))));
}

// ---------- build-up editor ----------

const matOptions = (cur) => {
  const groups = new Map();
  for (const [k, m] of Object.entries(MATERIALS)) { if (!groups.has(m.group)) groups.set(m.group, []); groups.get(m.group).push([k, m]); }
  return [...groups].map(([g, items]) => h('optgroup', { label: t(g) }, items.map(([k, m]) => h('option', { value: k, selected: k === cur },
    `${t(m.label)} ${m.r != null ? `(R ${num(m.r, 2)})` : `(λ ${String(m.lambda).replace('.', ',')})`}`))));
};

/** Dialog to edit the layers of a build-up (or the U-value of a window / door). */
export function profileEditor(app, id) {
  const b = app.project.building;
  const body = h('div', { class: 'hlprof' });
  const get = () => profileById(b, id);
  const edit = (fn) => { app.mutate(() => { const p = get(); if (p) fn(p); }); render(); };
  const render = () => {
    const p = get();
    if (!p) { body.replaceChildren(h('p', null, t('Deze opbouw bestaat niet meer.'))); return; }
    const kind = PROFILE_KINDS[p.kind] || PROFILE_KINDS.wall;
    const u = profileU(p);
    const n = usage(b, id).length;
    const isDef = Object.values(b.heatLoss.defaults).includes(id);
    const kindSel = h('select', { 'data-key': 'pkind' }, Object.entries(PROFILE_KINDS).map(([k, v]) => h('option', { value: k, selected: k === p.kind }, t(v.label))));
    kindSel.addEventListener('change', () => edit((q) => { q.kind = kindSel.value; if (PROFILE_KINDS[q.kind].direct) { q.u ||= 1.5; q.layers = []; } else delete q.u; }));
    const name = h('input', { type: 'text', value: p.name, 'data-key': 'pname' });
    name.addEventListener('change', () => edit((q) => { q.name = name.value.trim() || q.name; }));
    const parts = [
      h('div', { class: 'grid2' }, field('Naam', name), field('Soort', kindSel)),
      h('p', { class: 'hint' }, n || isDef ? t('Gebruikt door {n} element(en){d}. Wijzigingen gelden overal waar deze opbouw gebruikt wordt.', { n, d: isDef ? t(' en als standaard') : '' }) : t('Nog nergens gebruikt.')),
    ];
    if (kind.direct) {
      parts.push(field(p.kind === 'window' ? 'Uw van het raam (W/m²K)' : 'Ud van de deur (W/m²K)', numInput(String(p.u ?? '').replace('.', ','), (v) => { if (v > 0) edit((q) => { q.u = v; }); }, { key: 'pu', width: '90px' }),
        p.kind === 'window' ? t('Richtwaarden: enkel glas 5,8 · dubbel glas oud 2,9 · HR++ in pvc/hout 1,3–1,5 · driedubbel glas 0,7–1,0 · aluminium met onderbroken koudebrug ±1,5.') : t('Richtwaarden: geïsoleerde buitendeur 1,0–1,8 · oude houten deur 3,5 · binnendeur 2,0 · sectionale garagepoort 1,5–3.')));
    } else {
      const rows = p.layers.map((l, i) => {
        const m = MATERIALS[l.mat];
        const mat = h('select', null, matOptions(l.mat));
        mat.addEventListener('change', () => edit((q) => { q.layers[i].mat = mat.value; delete q.layers[i].lambda; }));
        const fixed = m?.r != null;
        return h('tr', null,
          h('td', { class: 'num' }, String(i + 1)),
          h('td', null, mat),
          h('td', null, numInput(String(l.d ?? '').replace('.', ','), (v) => edit((q) => { q.layers[i].d = v >= 0 ? v : 0; }), { width: '60px' })),
          h('td', null, numInput(l.lambda ? String(l.lambda).replace('.', ',') : '', (v) => edit((q) => { if (v > 0) q.layers[i].lambda = v; else delete q.layers[i].lambda; }), { width: '70px', placeholder: fixed ? '—' : String(m?.lambda ?? '').replace('.', ',') })),
          h('td', { class: 'num' }, num(layerR(l), 2)),
          h('td', { class: 'nowrap' },
            h('button', { class: 'icon', title: t('Omhoog'), disabled: i === 0, onclick: () => edit((q) => { q.layers.splice(i - 1, 0, ...q.layers.splice(i, 1)); }) }, '↑'),
            h('button', { class: 'icon', title: t('Omlaag'), disabled: i === p.layers.length - 1, onclick: () => edit((q) => { q.layers.splice(i + 1, 0, ...q.layers.splice(i, 1)); }) }, '↓'),
            h('button', { class: 'icon', title: t('Laag verwijderen'), onclick: () => edit((q) => { q.layers.splice(i, 1); }) }, '✕')));
      });
      parts.push(
        h('p', { class: 'hint' }, t('Lagen van binnen naar buiten (bij een vloer: van boven naar onder). Laat λ leeg voor de standaardwaarde of vul de waarde van de fabrikant in.')),
        h('div', { class: 'tablewrap' }, h('table', { class: 'list hllayers' },
          h('thead', null, h('tr', null, h('th', null, '#'), h('th', null, t('Materiaal')), h('th', null, t('Dikte (cm)')), h('th', null, t('λ (W/mK)')), h('th', null, t('R (m²K/W)')), h('th', null, ''))),
          h('tbody', null,
            h('tr', { class: 'hlsurf' }, h('td', null, ''), h('td', null, t('Overgangsweerstand binnen (Rsi)')), h('td', null, ''), h('td', null, ''), h('td', { class: 'num' }, num(kind.rsi, 2)), h('td', null, '')),
            rows,
            h('tr', { class: 'hlsurf' }, h('td', null, ''), h('td', null, t('Overgangsweerstand buiten (Rse)')), h('td', null, ''), h('td', null, ''), h('td', { class: 'num' }, num(kind.rse, 2)), h('td', null, ''))))),
        h('div', { class: 'btnrow' }, h('button', { onclick: () => edit((q) => { q.layers.push({ mat: 'mw', d: 10 }); }) }, t('＋ Laag toevoegen'))),
        h('p', { class: 'hlu' }, t('Totale dikte {d} cm · Rtotaal {r} m²K/W · ', { d: num(u.thick), r: num(u.total, 2) }), h('b', null, t('U = {u} W/m²K', { u: fmtU(u.u) }))),
        h('p', { class: 'hint' }, t('Richtwaarden EPB (nieuwbouw): muur ≤ 0,24 · dak ≤ 0,24 · vloer ≤ 0,24 · raam ≤ 1,5 W/m²K. Houten kepers en ankers tellen niet mee; reken ze in met de toeslag voor koudebruggen.')));
    }
    body.replaceChildren(...parts);
  };
  render();
  return modal({
    title: 'Opbouw', wide: true, body,
    buttons: [{ label: 'Kopie maken', value: 'copy' }, { label: 'Verwijderen', value: 'del' }, { label: 'Sluiten', value: false, primary: true }],
    onButton: async (v) => {
      const p = get();
      if (!p) return true;
      if (v === 'copy') {
        const q = { ...structuredClone(p), id: newProfile(p.kind).id, name: t('{n} (kopie)', { n: p.name }) };
        app.mutate(() => b.heatLoss.profiles.push(q));
        toast(t('Kopie "{n}" gemaakt.', { n: q.name }));
        return true;
      }
      if (v === 'del') {
        const refs = usage(b, id);
        if (!(await confirmDlg('Opbouw verwijderen', t('"{n}" verwijderen? {k} element(en) krijgen weer de standaardopbouw.', { n: p.name, k: refs.length }), 'Verwijderen', true))) return false;
        app.mutate(() => {
          for (const clear of usage(b, id)) clear();
          b.heatLoss.profiles = b.heatLoss.profiles.filter((x) => x.id !== id);
          hlCfg(b);
        });
        return true;
      }
      return true;
    },
  });
}

// ---------- heat loss dialog ----------

const TO_LABEL = { out: 'buiten', ground: 'grond', unheated: 'onverwarmd' };
const toText = (p) => (TO_LABEL[p.to] && p.to !== 'out' ? t(TO_LABEL[p.to]) : p.to === 'out' && p.toName !== t('buiten') ? `${p.toName} (${t('buiten')})` : p.to === 'out' ? t('buiten') : p.toName);

export function heatLossDialog(app) {
  const b = app.project.building;
  const body = h('div', { class: 'cables heatloss' });
  const open = new Set();
  const setCfg = (k, v) => { app.mutate(() => { hlCfg(b)[k] = v; }); render(); };
  const setting = (label, k, unit, hint) => field(`${t(label)}${unit ? ` (${unit})` : ''}`,
    numInput(b.heatLoss?.[k] ?? '', (v) => setCfg(k, Number.isFinite(v) ? v : undefined), { placeholder: String(HL_DEFAULTS[k]).replace('.', ','), width: '80px' }), hint);
  const render = () => {
    hlCfg(b);
    const res = heatLoss(b);
    const sys = h('select', null, Object.entries(VENT_SYSTEMS).map(([k, v]) => h('option', { value: k, selected: k === res.system }, t(v.label))));
    sys.addEventListener('change', () => { app.mutate(() => { (b.ventCfg ||= {}).system = sys.value; }); render(); });
    const dhw = h('input', { type: 'checkbox', checked: hlSet(b, 'dhw') });
    dhw.addEventListener('change', () => setCfg('dhw', dhw.checked));
    const defs = Object.entries(DEFAULT_KEYS).map(([k, [label, kind]]) => {
      const cur = profileById(b, b.heatLoss.defaults[k]);
      const s = h('select', null, profilesOf(b, kind === 'roof' ? 'roof' : kind === 'floor' || kind === 'slab' ? ['floor', 'slab'] : kind === 'wall' || kind === 'inner' ? ['wall', 'inner'] : ['window', 'door'])
        .map((p) => h('option', { value: p.id, selected: p.id === cur?.id }, p.name)));
      s.addEventListener('change', () => { app.mutate(() => { b.heatLoss.defaults[k] = s.value; }); render(); });
      return h('tr', null, h('td', null, t(label)), h('td', null, s), h('td', { class: 'num' }, cur ? fmtU(profileU(cur).u) : '—'),
        h('td', null, cur ? h('button', { onclick: async () => { await profileEditor(app, cur.id); render(); } }, t('✎')) : null));
    });
    const newKind = h('select', { style: { width: 'auto' } }, Object.entries(PROFILE_KINDS).map(([k, v]) => h('option', { value: k }, t(v.label))));
    const profRows = b.heatLoss.profiles.map((p) => h('tr', null,
      h('td', null, h('b', null, p.name)), h('td', null, t(PROFILE_KINDS[p.kind]?.label || p.kind)),
      h('td', { class: 'num' }, profileU(p).thick ? `${num(profileU(p).thick)} cm` : '—'),
      h('td', { class: 'num' }, fmtU(profileU(p).u)),
      h('td', { class: 'num' }, String(usage(b, p.id).length)),
      h('td', null, h('button', { onclick: async () => { await profileEditor(app, p.id); render(); } }, t('✎ Opbouw…')))));

    const roomRows = [];
    for (const x of res.rooms) {
      const key = x.room.id;
      const isOpen = open.has(key);
      roomRows.push(h('tr', { class: 'hlroom' + (isOpen ? ' open' : ''), onclick: () => { if (isOpen) open.delete(key); else open.add(key); render(); } },
        h('td', null, isOpen ? '▾ ' : '▸ ', x.floor.name), h('td', null, h('b', null, x.name)), h('td', { class: 'num' }, `${num(x.temp, 0)} °C`),
        h('td', { class: 'num' }, `${num(x.area, 1)} m²`), h('td', { class: 'num' }, W(x.trans)), h('td', { class: 'num' }, W(x.vent)),
        h('td', { class: 'num' }, h('b', null, W(x.total))), h('td', { class: 'num' + (x.perM2 > 70 ? ' warntx' : '') }, `${Math.round(x.perM2)}`)));
      if (isOpen) {
        roomRows.push(h('tr', { class: 'hldetail' }, h('td', { colspan: 8 }, h('table', { class: 'list hlparts' },
          h('thead', null, h('tr', null, h('th', null, t('Element')), h('th', null, t('Naar')), h('th', null, t('Opp.')), h('th', null, 'U'), h('th', null, 'ΔT'), h('th', null, t('Verlies')))),
          h('tbody', null,
            x.parts.map((p) => h('tr', null, h('td', null, p.label), h('td', null, toText(p)),
              h('td', { class: 'num' }, `${num(p.area, 2)} m²`), h('td', { class: 'num' }, fmtU(p.u)), h('td', { class: 'num' }, `${num(p.dt, 1)} K`), h('td', { class: 'num' }, W(p.phi)))),
            h('tr', null, h('td', null, t('Infiltratie')), h('td', null, t('buiten')), h('td', { class: 'num' }, `${num(x.inf, 0)} m³/h`), h('td', null, ''), h('td', { class: 'num' }, `${num(x.temp - res.te, 1)} K`), h('td', { class: 'num' }, W(0.34 * x.inf * (x.temp - res.te)))),
            x.src ? h('tr', null, h('td', null, t('Ventilatie')), h('td', { colspan: 4 }, x.src), h('td', { class: 'num' }, W(x.vent - 0.34 * x.inf * (x.temp - res.te)))) : null,
            x.reheat ? h('tr', null, h('td', null, t('Opwarmtoeslag')), h('td', { colspan: 4 }, ''), h('td', { class: 'num' }, W(x.reheat))) : null)))));
      }
    }
    const high = res.rooms.filter((x) => x.perM2 > 70);
    const parts = [
      h('p', { class: 'hint' }, t('Vereenvoudigde berekening volgens NBN EN 12831: per ruimte het verlies door muren, ramen, deuren, vloer en plafond naar buiten, de grond, onverwarmde ruimtes en koudere ruimtes, plus infiltratie en ventilatie. Klik een muur, raam, deur, dak of ruimte aan om zijn opbouw te kiezen.')),
      h('h4', null, t('Instellingen')),
      h('div', { class: 'cablegrid' },
        setting('Ontwerp-buitentemperatuur', 'te', '°C', t('Ukkel −7, Kempen −8, Ardennen tot −11')),
        setting('Gemiddelde jaartemperatuur (grond)', 'tg', '°C'),
        setting('Luchtdichtheid n50', 'n50', '1/h', t('nieuwbouw 1–3, renovatie 4–8, oud 10+')),
        setting('Toeslag koudebruggen ΔU', 'tb', 'W/m²K', t('0,05 EPB-conform, 0,10 zonder aandacht, 0,15 oud')),
        setting('Opwarmtoeslag', 'reheat', 'W/m²', t('0 zonder nachtverlaging')),
        setting('Vrije hoogte (standaard)', 'height', 'cm')),
      h('h4', null, t('Ventilatie')),
      h('div', { class: 'cablegrid' },
        h('label', { class: 'field' }, h('span', null, t('Ventilatiesysteem')), sys),
        res.system === 'D' ? setting('Rendement warmteterugwinning', 'eta', '%', t('balansventilatie: 75–90 %')) : null),
      h('p', { class: 'hint' }, res.system === 'D'
        ? t('Systeem D: de toevoerlucht komt na de warmtewisselaar binnen op {ts} °C; de debieten komen uit Ventilatie.', { ts: num(res.tSupply, 1) })
        : t('Systeem {s}: de toevoerlucht komt koud binnen ({te} °C); de debieten komen uit Ventilatie. Afvoerruimtes krijgen lucht uit de andere ruimtes.', { s: res.system, te: num(res.te, 0) })),
      h('h4', null, t('Standaardopbouw')),
      h('div', { class: 'tablewrap' }, h('table', { class: 'list hldefs' },
        h('thead', null, h('tr', null, h('th', null, t('Voor')), h('th', null, t('Opbouw')), h('th', null, 'U'), h('th', null, ''))),
        h('tbody', null, defs))),
      h('h4', null, t('Alle opbouwen')),
      h('div', { class: 'tablewrap' }, h('table', { class: 'list hlprofs' },
        h('thead', null, h('tr', null, h('th', null, t('Naam')), h('th', null, t('Soort')), h('th', null, t('Dikte')), h('th', null, 'U'), h('th', null, t('Gebruikt')), h('th', null, ''))),
        h('tbody', null, profRows))),
      h('div', { class: 'btnrow' }, newKind, h('button', {
        onclick: async () => {
          const p = newProfile(newKind.value, t('Nieuwe opbouw'));
          app.mutate(() => b.heatLoss.profiles.push(p));
          await profileEditor(app, p.id);
          render();
        },
      }, t('＋ Nieuwe opbouw'))),
      h('h4', null, t('Warmteverlies per ruimte')),
      res.rooms.length ? h('div', { class: 'tablewrap' }, h('table', { class: 'list cabletable hltable' },
        h('thead', null, h('tr', null, h('th', null, t('Verdieping')), h('th', null, t('Ruimte')), h('th', null, 'θi'), h('th', null, t('Opp.')),
          h('th', null, t('Transmissie')), h('th', null, t('Ventilatie')), h('th', null, t('Totaal')), h('th', null, 'W/m²'))),
        h('tbody', null, roomRows))) : null,
      high.length ? h('p', { class: 'warn' }, '⚠ ' + t('Meer dan 70 W/m² in {r}: vloerverwarming alleen haalt dat mogelijk niet bij een lage aanvoertemperatuur (bijkomende radiator of betere isolatie).', { r: high.map((x) => x.name).join(', ') })) : null,
      ...res.warnings.map((w) => h('p', { class: 'warn' }, '⚠ ' + w)),
      h('h4', null, t('Warmtepomp')),
      h('table', { class: 'list hlsum' }, h('tbody', null,
        h('tr', null, h('td', null, t('Transmissie naar buiten, grond en onverwarmde ruimtes')), h('td', { class: 'num' }, kW(res.trans))),
        h('tr', null, h('td', null, t('Ventilatie en infiltratie')), h('td', { class: 'num' }, kW(res.vent))),
        res.reheat ? h('tr', null, h('td', null, t('Opwarmtoeslag')), h('td', { class: 'num' }, kW(res.reheat))) : null,
        h('tr', { class: 'hltot' }, h('td', null, h('b', null, t('Warmteverlies van de woning bij {te} °C', { te: num(res.te, 0) }))), h('td', { class: 'num' }, h('b', null, kW(res.total)))),
        h('tr', null, h('td', null, h('label', { class: 'check small' }, dhw, t('Sanitair warm water')), ' ',
          hlSet(b, 'dhw') ? h('span', null, numInput(b.heatLoss.persons ?? '', (v) => setCfg('persons', v > 0 ? Math.round(v) : undefined), { placeholder: String(HL_DEFAULTS.persons), width: '44px' }), ' ', t('personen × 0,25 kW')) : null),
        h('td', { class: 'num' }, res.dhw ? kW(res.dhw) : '—')),
        h('tr', null, h('td', null, t('Marge'), ' ', numInput(b.heatLoss.margin ?? '', (v) => setCfg('margin', v >= 0 ? v : undefined), { placeholder: String(HL_DEFAULTS.margin), width: '44px' }), ' %'),
          h('td', { class: 'num' }, kW(res.proposal - res.total - res.dhw))),
        h('tr', { class: 'hltot' }, h('td', null, h('b', null, t('Nodig vermogen'))), h('td', { class: 'num' }, h('b', null, kW(res.proposal)))))),
      res.rooms.length ? h('p', { class: 'hlprop' }, t('Voorstel: '), h('b', null, t('warmtepomp van {s} kW', { s: res.size }))) : null,
      h('p', { class: 'hint' }, t('Het vermogen moet de warmtepomp leveren bij {te} °C buiten en de aanvoertemperatuur van je afgifte (bv. 35 °C voor vloerverwarming) – niet het nominale vermogen bij A7/W35, dat ligt hoger. Kijk in de vermogenstabel van de fabrikant. Dit is een vereenvoudigde berekening voor een eerste keuze; laat de definitieve dimensionering nakijken door de installateur.', { te: num(res.te, 0) })),
    ];
    body.replaceChildren(...parts.filter(Boolean));
  };
  render();
  const csv = () => {
    const res = heatLoss(b);
    const rows = [[t('Verdieping'), t('Ruimte'), t('Element'), t('Naar'), t('Oppervlakte (m²)'), 'U (W/m²K)', 'ΔT (K)', t('Verlies (W)')]];
    for (const x of res.rooms) {
      for (const p of x.parts) rows.push([x.floor.name, x.name, p.label, toText(p), num(p.area, 2), fmtU(p.u), num(p.dt, 1), Math.round(p.phi)]);
      rows.push([x.floor.name, x.name, t('Ventilatie en infiltratie'), '', '', '', '', Math.round(x.vent)]);
      rows.push([x.floor.name, x.name, t('Totaal'), `${num(x.temp, 0)} °C`, num(x.area, 2), '', '', Math.round(x.total)]);
    }
    rows.push([], ['', t('Warmteverlies van de woning'), '', '', '', '', '', Math.round(res.total)], ['', t('Nodig vermogen'), '', '', '', '', '', Math.round(res.proposal)], ['', t('Voorstel warmtepomp (kW)'), '', '', '', '', '', res.size]);
    download(`${safeName(app.project.name)} - ${t('Warmteverlies')}.csv`, '﻿' + toCsv(rows), 'text/csv;charset=utf-8');
  };
  return modal({
    title: 'Warmteverlies', wide: true, body,
    buttons: [{ label: 'CSV exporteren', value: 'csv' }, { label: 'Sluiten', value: false, primary: true }],
    onButton: (v) => { if (v === 'csv') { csv(); return false; } return true; },
  });
}
