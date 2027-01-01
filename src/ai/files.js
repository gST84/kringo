// Opening files for AI models, in both apps: the program of the link (mcp/server/index.js) reads the file from the
// disk and sends its name and content; the page itself cannot reach the disk. Nothing in the browser is overwritten:
// a project or symbol that already exists comes in as a copy.
import { normalizeProject } from '../model.js';
import { loadProject } from '../storage.js';
import { readProjectFile } from '../ui/project.js';
import { appKind, APPS, uid } from '../util.js';
import { fail, result } from './common.js';

function fileOf(a) {
  if (typeof a.name !== 'string' || typeof a.content !== 'string') fail('Files can only be opened through the link (kringo.mcpb), not here.');
  return [a.name, a.content];
}

/** Opens a project file instead of the open project, which is saved first. `info`: what get_project answers. */
export async function openProject(app, a, info) {
  const [name, content] = fileOf(a);
  let project, report;
  try {
    ({ project, report } = readProjectFile(name, content));
    normalizeProject(project);
  } catch (e) { fail(`${name} could not be opened: ${e.message}`); }
  const kind = appKind(project.kind);
  if (kind !== app.cfg.kind) fail(`${name} is a project for ${APPS[kind].name}, and ${app.cfg.name} is open now. Ask the user to open and link ${APPS[kind].name}, then try again.`);
  await app.save();
  if (app.saveState === 'error') fail('The open project could not be saved, so the file was not opened.');

  const notes = [];
  if (typeof project.id !== 'string' || !project.id) project.id = uid('prj');
  if (await loadProject(project.id)) {
    project.id = uid('prj');
    project.name += ' (kopie)';
    notes.push(`This project was already in the browser. The file was opened as a copy, "${project.name}"; the other one is unchanged.`);
  }
  if (report?.skipped) notes.push(`${report.skipped} element(s) of the QElectroTech project could not be imported.`);
  if (report?.routed) notes.push(`${report.routed} wire(s) had no fixed course in the QElectroTech project and were routed again. Look at the sheets with view.`);
  const before = app.project;
  try { app.setProject(project); } catch (e) {
    console.error(e);
    app.setProject(before);
    fail(`${name} is damaged and could not be shown (${e.message}). The project that was open is back.`);
  }
  await app.save();
  if (app.saveState === 'error') notes.push('The project is open, but it could not be saved in the browser. Tell the user.');
  return result(info(app), notes);
}

const sameSymbol = (a, b) => {
  const plain = ({ source, _file, updated, folder, ...d }) => JSON.stringify(Object.entries(d).filter(([, v]) => v !== undefined).sort(([x], [y]) => (x < y ? -1 : 1)));
  return plain(a) === plain(b);
};

/** Adds the symbols of a .ksym file or a library to the user's own symbols. */
export async function importSymbols(app, a) {
  const [name, content] = fileOf(a);
  let data;
  try { data = JSON.parse(content); } catch { fail(`${name} is not valid JSON.`); }
  const defs = (Array.isArray(data?.symbols) ? data.symbols : [data?.symbol]).filter((d) => Array.isArray(d?.graphics));
  if (!defs.length) fail(`There are no Kringo symbols in ${name}.`);
  const add = [], skipped = [], copies = [], used = new Set();
  for (const d of defs) {
    const old = d.id && app.lib.get(d.id);
    const same = old && sameSymbol(old, d);
    if (same && ['user', 'folder', 'builtin'].includes(old.source)) { skipped.push(d.id); continue; }
    const def = { ...d, name: String(d.name || name.replace(/\.\w+$/, '')) };
    // another symbol with this id: drawings that use it must not change
    if ((old && !same) || used.has(def.id)) { def.id = 'user/' + uid(); def.name += ' (kopie)'; copies.push(def.name); } else if (typeof def.id !== 'string' || !def.id) def.id = 'user/' + uid();
    used.add(def.id);
    add.push(def);
  }
  if (add.length) {
    const text = JSON.stringify('symbols' in data ? { ...data, symbols: add } : { ...data, symbol: add[0] });
    const n = await app.lib.importFiles([{ name, text: async () => text }]);
    if (n !== add.length) fail(`${name} is not a Kringo symbol file or library.`);
  }
  return result({ imported: add.map((d) => ({ id: d.id, name: d.name })), ...(skipped.length ? { already_there: skipped } : {}) },
    copies.length ? [`Other symbols with the same id were already there, so these came in as copies: ${copies.join(', ')}.`] : []);
}
