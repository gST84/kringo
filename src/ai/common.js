// Shared by the drawing commands of Kringo Gebouw (commands.js) and Kringo Besturing (control.js): checking
// arguments, one undo step per command, pictures, and running a command.
// Texts in these files go to the model, so they are in English and not translated.
import { r2 } from '../util.js';
import { standalonePageSvg } from '../schematic/render.js';

/** A mistake the model can correct itself; the message goes back to it. */
export class CommandError extends Error {}
export const fail = (msg) => { throw new CommandError(msg); };

export const num = (v, name) => (typeof v === 'number' && Number.isFinite(v) ? v : fail(`${name} must be a number.`));
export const positive = (v, name) => (num(v, name) > 0 ? v : fail(`${name} must be greater than 0.`));
export const oneOf = (v, list, name) => (list.includes(v) ? v : fail(`${name} must be one of: ${list.join(', ')}.`));
export const point = (p, name = 'point') => (Array.isArray(p) && p.length === 2 ? [r2(num(p[0], name)), r2(num(p[1], name))] : fail(`${name} must be [x, y].`));
export const listOf = (v, name, max = 300) => {
  if (!Array.isArray(v) || !v.length) fail(`${name} must be a list with at least one item.`);
  if (v.length > max) fail(`${name}: at most ${max} items per call.`);
  return v;
};
export const result = (o, warnings = []) => (warnings.length ? { ...o, warnings: [...new Set(warnings)] } : o);

/** One change = one undo step. When it fails halfway, the project goes back to what it was. */
export function changeProject(app, fn) {
  app.checkpoint();
  try {
    const r = fn(app.project);
    app.touched();
    return r;
  } catch (e) {
    app.restore(app.undoStack.pop());
    throw e;
  }
}

export function undo(app, a) {
  const steps = a.steps === undefined ? 1 : a.steps;
  if (!Number.isInteger(steps) || steps < 1) fail('steps must be 1 or more.');
  let n = 0;
  while (n < steps && app.undoStack.length) { app.undo(); n++; }
  return { undone: n };
}

export async function toPng(svg, [, , w, h], max = 1500) {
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
export const crop = (svg, box) => svg.replace(/viewBox="[^"]*" width="[^"]*" height="[^"]*"/, `viewBox="${box.map(r2).join(' ')}" width="${r2(box[2])}mm" height="${r2(box[3])}mm"`);

/** Picture of a sheet. */
export async function viewSheet(app, i) {
  const pg = app.project.pages[i] || fail(`Sheet ${i} does not exist (${app.project.pages.length} sheet(s)).`);
  const svg = standalonePageSvg(app.project, pg, i, app.analysis());
  const [w, h] = svg.match(/viewBox="0 0 (\S+) (\S+)"/).slice(1).map(Number);
  return { title: pg.title, image: await toPng(svg, [0, 0, w, h], 1800) };
}

/** Commands that only read: they also work while the user is busy in a dialog. */
const READ = new Set(['get_project', 'get_floor', 'get_page', 'list_symbols', 'check', 'view', 'simulate']);

/** Runs a command on the open project. Throws an Error with a message for the model. */
export async function runCommand(app, commands, name, args) {
  if (!Object.hasOwn(commands, name)) {
    // the model sees the tools of both apps, when it works through the link
    const all = globalThis.kringoTools?.TOOLS.some((t) => t.name === name);
    fail(all ? `"${name}" does not exist in ${app.cfg.name}, which is the app that is open now. Use the tools for this app, or ask the user to open and link ${app.cfg.kind === 'building' ? 'Kringo Besturing' : 'Kringo Gebouw'}.`
      : `This version of Kringo does not know "${name}". Ask the user to update Kringo with the version button at the top right.`);
  }
  if (!READ.has(name)) {
    // never change the drawing under the user's hands: a dialog may hold a copy, a drag holds references
    if (document.querySelector('.modal-back')) fail('A dialog is open in Kringo. Ask the user to close it, then try again.');
    const busy = () => app.plan?.drag || app.editor?.drag || app.editor?.wirePts;
    for (let i = 0; busy() && i < 50; i++) await new Promise((r) => setTimeout(r, 100));
    if (busy()) fail('The user is drawing or dragging something in Kringo. Try again in a moment.');
  }
  return commands[name](app, args || {});
}
