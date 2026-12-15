// Ventilation ducts: properties of a drawn duct in the side panel and the overview of all ducts (lengths per
// diameter, flows, air speeds).
import { t } from '../i18n.js';
import { download, h, safeName, toCsv } from '../util.js';
import { field, modal } from '../ui/dialogs.js';
import { adviceSize, DUCT_DEFAULT, DUCT_KINDS, DUCT_SIZES, ductLength, ductNetwork, ductTotals, ductVmax, kindLabel, storeyHeight } from './ducts.js';

const section = (title, ...children) => h('div', { class: 'psec' }, h('h3', null, title), ...children);
const parse = (s) => parseFloat(String(s).replace(',', '.'));
const m = (cm, d = 2) => `${(cm / 100).toFixed(d).replace('.', ',')} m`;
/** Faster than allowed, as shown (one decimal). */
const tooFast = (v, vmax) => v != null && Math.round(v * 10) / 10 > vmax;
const ms = (v) => `${v.toFixed(1).replace('.', ',')} m/s`;

function numInput(value, commit, { placeholder, key, width } = {}) {
  const el = h('input', { type: 'text', inputmode: 'decimal', value: value ?? '', placeholder: placeholder ?? '', 'data-key': key, style: width ? { width } : null });
  el.addEventListener('change', () => commit(parse(el.value)));
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); });
  return el;
}

function select(value, options, commit, key) {
  const el = h('select', { 'data-key': key }, options.map(([v, l]) => h('option', { value: v, selected: String(v) === String(value) }, l)));
  el.addEventListener('change', () => commit(el.value));
  return el;
}

/** Diameter: the usual sizes, or an own value. */
function diaField(cur, commit) {
  const own = !DUCT_SIZES.includes(cur);
  const box = select(own ? 'own' : cur, [...DUCT_SIZES.map((d) => [d, `Ø ${d} mm`]), ['own', t('Andere…')]], (v) => {
    if (v === 'own') { inp.hidden = false; inp.focus(); return; }
    commit(+v);
  }, 'ddia');
  const inp = numInput(own ? cur : '', (v) => { if (v > 0) commit(Math.round(v)); }, { placeholder: 'mm', key: 'ddiaown', width: '70px' });
  inp.hidden = !own;
  return h('div', { class: 'inline' }, box, inp);
}

/** Side panel of a selected duct. */
export function ductProps(app, plan, sh) {
  const b = app.project.building;
  const fi = app.floorIdx;
  const set = (fn) => app.mutate(fn);
  // what the next duct gets: the last chosen diameter and kind
  const remember = (k, v) => { plan.lastStyle ||= {}; plan.lastStyle.duct = { ...(plan.lastStyle.duct || {}), [k]: v }; };
  const len = ductLength(b, fi, sh);
  const net = ductNetwork(b, app.lib);
  const me = net.ducts.find((d) => d.sh === sh);
  const vmax = ductVmax(b);
  const dia = sh.dia || DUCT_DEFAULT;
  const flowLine = me?.flow
    ? h('p', { class: tooFast(me.speed, vmax) ? 'warn' : '' },
      t('Debiet'), ': ', h('b', null, `${Math.round(me.flow)} m³/h`), ' · ', t('Luchtsnelheid'), ': ', h('b', null, ms(me.speed)),
      tooFast(me.speed, vmax) ? ` – ${t('te snel (max. {v}); neem Ø {d} mm', { v: ms(vmax), d: adviceSize(me.flow, vmax) })}` : '')
    : h('p', { class: 'hint' }, net.units
      ? t('Geen debiet gevonden: verbind de leiding met de unit en met ventielen (of vul zelf een debiet in).')
      : t('Zet een ventilatie-unit op het plan en verbind de leidingen ermee om debiet en luchtsnelheid te zien.'));
  return [section(t('Ventilatieleiding') + (sh.name ? ` ${sh.name}` : ''),
    h('p', null, t('Lengte'), ': ', h('b', null, m(len.total)),
      len.vert ? ` (${m(len.horiz)} ${t('horizontaal')} + ${m(len.vert)} ${t('verticaal')})` : ''),
    len.ups.length ? h('p', { class: 'hint' }, '↑ ', t('Gaat via de vloerdoorvoer naar {f} (+{h} cm).', { f: len.ups.join(', '), h: storeyHeight(b, b.floors[fi]) })) : null,
    len.downs.length ? h('p', { class: 'hint' }, '↓ ', t('Komt via de vloerdoorvoer van {f}; die stijgleiding telt bij de leiding daar.', { f: len.downs.join(', ') })) : null,
    flowLine,
    field(t('Soort'), select(sh.kind || 'T', Object.keys(DUCT_KINDS).map((k) => [k, kindLabel(k)]), (v) => { set(() => { sh.kind = v; }); remember('kind', v); }, 'dkind')),
    field(t('Diameter'), diaField(dia, (v) => { set(() => { sh.dia = v; }); remember('dia', v); })),
    h('div', { class: 'grid2' },
      field(t('Naam'), (() => {
        const el = h('input', { type: 'text', value: sh.name || '', placeholder: t('bv. T1'), 'data-key': 'dname' });
        el.addEventListener('change', () => set(() => { if (el.value.trim()) sh.name = el.value.trim(); else delete sh.name; }));
        return el;
      })()),
      field(t('Extra verticaal (cm)'), numInput(sh.vert || '', (v) => set(() => { if (v > 0) sh.vert = v; else delete sh.vert; }), { key: 'dvert', placeholder: '0' }))),
    field(t('Eigen debiet (m³/h)'), numInput(sh.flow || '', (v) => set(() => { if (v > 0) sh.flow = v; else delete sh.flow; }), { key: 'dflow', placeholder: me?.flow && !(+sh.flow > 0) ? String(Math.round(me.flow)) : t('automatisch') }),
      t('Leeg = berekend uit de ventielen achter deze leiding.')),
    (() => {
      const box = h('input', { type: 'checkbox', checked: sh.label !== false });
      box.addEventListener('change', () => set(() => { if (box.checked) delete sh.label; else sh.label = false; }));
      return h('label', { class: 'check' }, box, t('Label op het plan (naam, Ø, lengte)'));
    })(),
    h('p', { class: 'hint' }, t('Sleep de punten om het verloop aan te passen; ze springen op ventielen, de unit, collectoren, vloerdoorvoeren en andere leidingen (Alt = vrij). Ctrl+D = dupliceren.')),
    h('div', { class: 'btnrow' },
      h('button', { onclick: () => ductsDialog(app) }, t('≡ Alle leidingen…')),
      h('button', { class: 'danger', onclick: () => plan.deleteSelection() }, t('Verwijderen'))))];
}

/** Overview of all ducts over all floors, with the totals per kind and diameter (material list). */
export function ductsDialog(app) {
  const b = app.project.building;
  const body = h('div', { class: 'cables ducts' });
  const render = () => {
    const net = ductNetwork(b, app.lib);
    const vmax = ductVmax(b);
    const totals = ductTotals(net);
    const go = (d) => {
      app.setFloor(d.fi);
      const pl = b.plans.find((p) => p.floor === d.floor.id && p.disc === 'vent');
      if (pl) app.setLayer(pl.id);
      app.select(['P:' + d.sh.id]);
    };
    const cfgNum = (label, k, ph, hint) => field(label, numInput(b.ventCfg?.[k] ?? '', (v) => { app.mutate(() => { b.ventCfg ||= {}; if (v > 0) b.ventCfg[k] = v; else delete b.ventCfg[k]; }); render(); }, { placeholder: ph, width: '90px' }), hint);
    body.replaceChildren(...[
      h('p', { class: 'hint' }, t('Teken leidingen op het ventilatieplan met "Leiding tekenen". Leidingen zijn verbonden waar hun punten samenvallen, op ventielen, de unit en collectoren, en via een vloerdoorvoer ventilatie naar de verdieping erboven. Het debiet van een leiding is dat van de ventielen erachter, gezien vanaf de unit.')),
      h('div', { class: 'grid2' },
        cfgNum(t('Max. luchtsnelheid (m/s)'), 'vmax', '3', t('Woningen: ± 3 m/s in hoofdleidingen, minder bij ventielen tegen geluid.')),
        cfgNum(t('Hoogte stijgleiding (cm)'), 'storey', t('auto'), t('Leeg = plafondhoogte van de verdieping + 30 cm vloer.'))),
      net.ducts.length ? h('div', { class: 'tablewrap' }, h('table', { class: 'list cabletable ducttable' },
        h('thead', null, h('tr', null, ['Verdieping', 'Naam', 'Soort', 'Ø (mm)', 'Horizontaal', 'Verticaal', 'Totaal', 'Debiet', 'Snelheid', 'Min. Ø'].map((x) => h('th', null, t(x))))),
        h('tbody', null, net.ducts.map((d) => {
          const fast = tooFast(d.speed, vmax);
          return h('tr', { title: t('Klik om naar de leiding te gaan'), onclick: () => go(d) },
            h('td', null, d.floor.name), h('td', null, d.sh.name || '—'),
            h('td', null, h('span', { class: 'ductdot', style: { background: (DUCT_KINDS[d.sh.kind] || DUCT_KINDS.T).color } }), ' ', kindLabel(d.sh.kind)),
            h('td', null, String(d.sh.dia || DUCT_DEFAULT)),
            h('td', null, m(d.len.horiz)), h('td', null, d.len.vert ? m(d.len.vert) : '—'), h('td', null, h('b', null, m(d.len.total))),
            h('td', null, d.flow ? `${Math.round(d.flow)} m³/h` : '—'),
            h('td', { class: fast ? 'warn' : '' }, d.speed ? ms(d.speed) : '—'),
            h('td', { class: fast ? 'warn' : '' }, d.advice ? String(d.advice) : '—'));
        })))) : h('p', { class: 'empty' }, t('Nog geen leidingen getekend.')),
      totals.length ? h('h4', null, t('Totaal per soort en diameter')) : null,
      totals.length ? h('table', { class: 'list ducttotals' },
        h('thead', null, h('tr', null, h('th', null, t('Soort')), h('th', null, 'Ø (mm)'), h('th', null, t('Lengte')))),
        h('tbody', null, totals.map((x) => h('tr', null, h('td', null, kindLabel(x.kind)), h('td', null, String(x.dia)), h('td', null, h('b', null, `${x.m.toFixed(1).replace('.', ',')} m`)))))) : null,
      !net.units && net.ducts.length ? h('p', { class: 'hint' }, t('Geen ventilatie-unit op de plannen: debieten en snelheden zijn onbekend.')) : null,
    ].filter(Boolean));
    return net;
  };
  const csv = () => {
    const net = ductNetwork(b, app.lib);
    const head = ['Verdieping', 'Naam', 'Soort', 'Ø (mm)', 'Horizontaal (m)', 'Verticaal (m)', 'Totaal (m)', 'Debiet (m³/h)', 'Snelheid (m/s)'].map((x) => t(x));
    const n = (v, d = 2) => (v == null ? '' : v.toFixed(d).replace('.', ','));
    const rows = net.ducts.map((d) => [d.floor.name, d.sh.name || '', kindLabel(d.sh.kind), d.sh.dia || DUCT_DEFAULT, n(d.len.horiz / 100), n(d.len.vert / 100), n(d.len.total / 100), d.flow ? Math.round(d.flow) : '', n(d.speed, 1)]);
    const tot = ductTotals(net).map((x) => [t('Totaal'), '', kindLabel(x.kind), x.dia, '', '', n(x.m), '', '']);
    download(`${safeName(app.project.name)} - ${t('Ventilatieleidingen')}.csv`, '﻿' + toCsv([head, ...rows, [], ...tot]), 'text/csv;charset=utf-8');
  };
  render();
  return modal({
    title: 'Ventilatieleidingen', wide: true, body,
    buttons: [{ label: 'CSV exporteren', value: 'csv' }, { label: 'Sluiten', value: false, primary: true }],
    onButton: (v) => { if (v === 'csv') { csv(); return false; } return true; },
  });
}
