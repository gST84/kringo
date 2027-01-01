// Link with an AI model: this page asks a small program on the same computer (mcp/server, started
// by the Claude app or Claude Code) for drawing commands, carries them out and sends the answer back.
// Nothing happens until the user presses "Claude koppelen"; the link lasts as long as this tab.
import { runCommand } from './common.js';
import { MANUAL_URL, h, ROOT, uid } from '../util.js';
import { modal, toast } from '../ui/dialogs.js';
import { t } from '../i18n.js';

const PORTS = [8766, 8767, 8768, 8769, 8770]; // as in mcp/server/index.js
const KEY = 'kringo.ai'; // sessionStorage: linked in this tab (survives a reload)
const RETRY = 3000;
const CONTROL_SINCE = '0.2.0'; // first version of the program that knows the tools of Kringo Besturing
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class AiLink {
  /** `commands`: the drawing commands of this app (commands.js or control.js). */
  constructor(app, commands) {
    this.app = app;
    this.commands = commands;
    this.client = uid('pg');
    this.on = false;
    this.run = 0; // number of the current link; loops of an earlier one stop
    this.links = new Map(); // port → name of the program
    this.busy = Promise.resolve(); // commands run one after the other, also from several programs
    this.working = 0;
    this.listeners = new Set();
  }

  changed() { for (const fn of this.listeners) fn(); }

  async post(port, path, body = {}, signal = undefined) {
    const r = await fetch(`http://127.0.0.1:${port}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ client: this.client, ...body }),
    });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  }

  start() {
    if (this.on) return;
    this.on = true;
    this.run++;
    this.stopper = new AbortController();
    try { sessionStorage.setItem(KEY, '1'); } catch { /* private mode */ }
    for (const p of PORTS) this.loop(p, this.run, this.stopper.signal);
    this.changed();
  }

  stop() {
    if (!this.on) return;
    this.on = false;
    this.run++;
    this.stopper.abort();
    try { sessionStorage.removeItem(KEY); } catch { /* private mode */ }
    for (const p of this.links.keys()) this.post(p, 'bye').catch(() => {});
    this.links.clear();
    this.changed();
  }

  async loop(port, run, signal) {
    const alive = () => this.on && this.run === run;
    while (alive()) {
      try {
        const hi = await this.post(port, 'hello', {}, signal);
        if (!alive()) return;
        if (hi.name !== 'kringo') throw new Error('other program');
        this.links.set(port, hi.model || '');
        this.old = this.app.cfg.kind !== 'building' && String(hi.version).localeCompare(CONTROL_SINCE, undefined, { numeric: true }) < 0;
        this.changed();
        while (alive()) {
          const job = await this.post(port, 'next', {}, signal);
          if (!alive()) return;
          if (job.replaced) { this.stop(); toast(t('De koppeling met Claude loopt nu in een ander tabblad.')); return; }
          if (job.unknown) break; // the program restarted: say hello again
          if (job.model !== undefined && job.model !== this.links.get(port)) { this.links.set(port, job.model); this.changed(); }
          if (job.id) await this.post(port, 'result', { id: job.id, ...(await this.execute(job)) }, signal);
        }
      } catch {
        if (!alive()) return;
        if (this.links.delete(port)) this.changed();
        await sleep(RETRY);
      }
    }
  }

  /** Runs one command after the commands before it. */
  execute({ command, args }) {
    const r = this.busy.then(async () => {
      this.working++;
      this.changed();
      try { return { result: await runCommand(this.app, this.commands, command, args) }; } catch (e) {
        if (e.constructor.name !== 'CommandError') console.error(e);
        return { error: e.message };
      } finally { this.working--; this.changed(); }
    });
    this.busy = r;
    return r;
  }

  /** Was this tab linked before it was reloaded? */
  resume() {
    try { if (sessionStorage.getItem(KEY)) this.start(); } catch { /* private mode */ }
  }
}

/** Permission of the browser to reach programs on this computer: 'granted' | 'prompt' | 'denied' | 'unknown'. */
async function permission() {
  for (const name of ['loopback-network', 'local-network-access']) {
    try { return (await navigator.permissions.query({ name })).state; } catch { /* not known in this browser */ }
  }
  return 'unknown';
}

/** Dialog behind the button: what it is, how to install it, connect / disconnect. */
export async function aiDialog(link) {
  let starting = false;
  const state = h('p', { class: 'aistate' });
  const note = h('p', { class: 'warn' });
  let close;
  const draw = async () => {
    // just connected from this dialog: done, and an open dialog would keep Claude from drawing
    if (starting && link.links.size && !link.old) { toast(t('Claude gekoppeld')); close?.(undefined); return; }
    const names = [...new Set([...link.links.values()].filter(Boolean))].join(', ');
    state.textContent = !link.on ? t('Niet gekoppeld.') : link.links.size ? t('Gekoppeld met {name}. Vraag nu in Claude wat er getekend moet worden.', { name: names || 'Claude' }) : t('Wachten op Claude op deze computer …');
    state.classList.toggle('on', link.on && link.links.size > 0);
    const perm = link.on && !link.links.size ? await permission() : '';
    note.hidden = true;
    if (link.links.size && link.old) { note.hidden = false; note.textContent = t('Je hebt een oudere versie van de koppeling, die Kringo Besturing nog niet kent. Download ze hieronder opnieuw en open het bestand met de Claude-app.'); }
    else if (perm === 'denied') { note.hidden = false; note.textContent = t('De browser blokkeert de verbinding. Klik links van het adres op het icoon van de site-instellingen en sta toegang tot het lokale netwerk of apps op dit apparaat toe.'); }
    else if (perm && location.protocol === 'https:' && /^((?!chrome|chromium|android|firefox).)*safari/i.test(navigator.userAgent)) { note.hidden = false; note.textContent = t('Safari laat deze verbinding waarschijnlijk niet toe. Gebruik Chrome of Edge.'); }
  };
  link.listeners.add(draw);
  draw();
  const action = await modal({
    title: 'Claude koppelen',
    body: h('div', { class: 'aidlg' },
      h('p', null, t(link.app.cfg.kind === 'building'
        ? 'Met deze koppeling tekent Claude rechtstreeks in je open project: muren, deuren, ruimtes, symbolen, kringen en het eendraadschema. Je ziet elke stap en kan die ongedaan maken met ↶.'
        : 'Met deze koppeling tekent Claude rechtstreeks in je open project: bladen, toestellen, draden, klemmen en teksten. Claude kan het schema ook nakijken en simuleren. Je ziet elke stap en kan die ongedaan maken met ↶.')),
      state, note,
      h('h3', null, 'Eenmalig installeren'),
      h('ol', null,
        h('li', null, h('a', { href: ROOT + 'mcp/kringo.mcpb', download: 'kringo.mcpb' }, 'Download de koppeling (kringo.mcpb)')),
        h('li', null, t('Open het bestand met de Claude-app op deze computer en kies Installeren.')),
        h('li', null, t('Klik hieronder op Koppelen. Vraagt de browser toegang tot andere apps op dit apparaat, kies dan Toestaan.'))),
      h('p', null, h('a', { href: MANUAL_URL + '#l-tekenen-met-claude', target: '_blank', rel: 'noopener' }, 'Meer uitleg en Claude Code')),
      h('p', { class: 'hint' }, t('Wat Claude leest van je project (namen, maten, afbeeldingen van de tekening) gaat naar Claude, net als wat je er zelf typt. Zonder koppeling of chat verlaat er niets je browser.'))),
    buttons: [{ label: 'Sluiten', value: undefined }, link.on ? { label: 'Ontkoppelen', value: 'stop' } : { label: 'Koppelen', value: 'start', primary: true }],
    bind: (c) => { close = c; },
    onButton: (v) => { if (v === 'start') { starting = true; link.start(); return false; } return true; },
  });
  link.listeners.delete(draw);
  if (action === 'stop') link.stop();
}

/** Button for the top bar: a dot shows the state of the link. */
export function aiButton(app, commands) {
  const link = new AiLink(app, commands);
  const btn = h('button', { class: 'aibtn', onclick: () => aiDialog(link) }, h('span', { class: 'aidot' }), h('span', null, 'Claude koppelen'));
  const draw = () => {
    const linked = link.links.size > 0;
    btn.classList.toggle('linked', linked);
    btn.classList.toggle('waiting', link.on && !linked);
    btn.classList.toggle('working', link.working > 0);
    btn.lastChild.textContent = link.working ? t('Claude tekent …') : linked ? t('Claude gekoppeld') : t('Claude koppelen');
    btn.title = t('Claude laten tekenen in dit project');
  };
  link.listeners.add(draw);
  draw();
  return { btn, link };
}
