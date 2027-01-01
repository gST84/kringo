// Chat with Claude in a panel next to the drawing. The page talks to the Claude API itself, with
// the user's own key (claude.js); Claude draws with the same commands as through the link (commands.js, control.js).
// The conversation lives in this page only and grows at the end: earlier parts are never changed, because Claude's
// own notes in it are only valid with everything before them unchanged (and the prompt cache needs it too).
import '../../mcp/server/tools.js';
import { ApiError, MODELS, ask, clearKey, costOf, getKey, getModel, isRemembered, setKey, setModel } from './claude.js';
import { MANUAL_URL, append, h } from '../util.js';
import { lang, t } from '../i18n.js';

const HERE = `You are talking with the user in a narrow chat panel inside Kringo, next to the drawing. Answer in the language of the user, briefly, in plain text: short paragraphs or simple "- " lists, **bold** at most for a few words, no tables or headings. Draw right away when the request is clear, choose sensible sizes yourself and say which you chose. The user sees the drawing, so do not list everything you drew.`;

const MAX_STEPS = 50; // answers in a row on one question, so that a loop cannot keep spending money
const TRIES = 3;

/** What the user reads for each command. */
const STEPS = {
  get_project: 'Project lezen', get_floor: 'Verdieping lezen', list_symbols: 'Symbolen zoeken', view: 'Tekening bekijken', check: 'Tekening nakijken',
  new_project: 'Nieuw project', setup_project: 'Project instellen', add_floor: 'Verdieping toevoegen', draw_walls: 'Muren tekenen', draw_rectangle: 'Muren tekenen',
  add_openings: 'Deuren en ramen plaatsen', add_rooms: 'Ruimtes benoemen', add_objects: 'Trappen en meubels plaatsen', add_dimensions: 'Maatlijnen tekenen',
  set_circuits: 'Kringen instellen', add_symbols: 'Symbolen plaatsen', link_symbols: 'Schakelaars en lampen koppelen', generate_single_line: 'Eendraadschema genereren',
  get_page: 'Blad lezen', set_details: 'Projectgegevens invullen', add_pages: 'Bladen toevoegen', add_devices: 'Toestellen plaatsen', connect: 'Draden tekenen', add_notes: 'Teksten plaatsen',
  update_items: 'Elementen wijzigen', renumber: 'Hernummeren', simulate: 'Schakeling simuleren',
  update_elements: 'Elementen wijzigen', delete_elements: 'Elementen verwijderen', undo: 'Ongedaan maken',
};

const ERRORS = {
  key: 'Claude aanvaardt deze sleutel niet. Kijk hem na bij ⚙.',
  credit: 'Er staat geen tegoed meer op je Claude-account. Vul het aan in de Claude Console.',
  busy: 'Claude is overbelast of je hebt de limiet van je account bereikt. Probeer het straks opnieuw.',
  offline: 'De verbinding met Claude is verbroken. Ben je online?',
  other: 'Claude gaf een fout.',
};

/** Text of Claude as elements: **bold** and "- " lists, never HTML. */
function rich(el, text) {
  el.replaceChildren();
  text.replace(/^[-*] /gm, '• ').replace(/^#+ /gm, '').split(/\*\*(.+?)\*\*/g).forEach((s, i) => append(el, [i % 2 ? h('b', null, s) : s]));
}

class Chat {
  constructor(app, link) {
    this.app = app;
    this.link = link;
    const { tools, instructions } = globalThis.kringoTools.forApp(app.cfg.kind);
    this.tools = tools.map(({ name, description, inputSchema }) => ({ name, description, input_schema: inputSchema }));
    this.system = `${instructions}\n\n${HERE}`;
    this.log = h('div', { class: 'chatlog', 'aria-live': 'polite' });
    this.input = h('textarea', { rows: 3, placeholder: 'Wat wil je tekenen of weten?', onkeydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.send(); } } });
    this.sendBtn = h('button', { class: 'primary', onclick: () => (this.stopper ? this.stop() : this.send()) });
    this.cost = h('span', { class: 'hint' });
    this.talk = h('div', { class: 'chattalk' }, this.log, h('div', { class: 'chatinput' }, this.input, h('div', { class: 'chatfoot' }, this.cost, this.sendBtn)));
    this.setup = h('div', { class: 'chatsetup' });
    this.gear = h('button', { class: 'icon', title: 'Sleutel en model', onclick: () => this.show(!this.setup.hidden && getKey() ? 'talk' : 'setup') }, '⚙');
    this.el = h('aside', { id: 'chat', 'aria-label': 'Chat met Claude' },
      h('div', { class: 'chathead' }, h('b', null, 'Chat met Claude'), h('button', { class: 'link', onclick: () => this.reset() }, 'Nieuw gesprek'), this.gear, h('button', { class: 'icon', title: 'Sluiten', onclick: () => this.toggle(false) }, '✕')),
      this.setup, this.talk);
    this.reset();
  }

  // ---------- panel ----------

  toggle(on = !this.el.isConnected) {
    if (on) { document.querySelector('main').append(this.el); this.show(getKey() ? 'talk' : 'setup'); } else this.el.remove();
    document.body.classList.toggle('show-chat', on);
    this.btn.classList.toggle('active', on);
    window.dispatchEvent(new Event('resize'));
    if (this.app.mode === 'schematic') this.app.editor.refit();
  }

  show(view) {
    this.setup.hidden = view !== 'setup';
    this.talk.hidden = view === 'setup';
    if (view === 'setup') this.drawSetup();
    else { this.update(); this.input.focus(); }
  }

  drawSetup() {
    const has = !!getKey();
    const key = h('input', { type: 'password', placeholder: has ? '••••••••' : 'sk-ant-…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'API-sleutel' });
    const keep = h('input', { type: 'checkbox', checked: !has || isRemembered() });
    const model = h('select', null, MODELS.map((m) => h('option', { value: m.id, selected: m === getModel() }, `${m.name} – ${t(m.note)}`)));
    const warn = h('p', { class: 'warn', hidden: true });
    const save = () => {
      const k = key.value.trim() || getKey();
      if (!/^sk-ant-\S+$/.test(k)) { warn.hidden = false; warn.textContent = t('Dit lijkt geen sleutel van Claude. Hij begint met sk-ant-.'); return; }
      setKey(k, keep.checked);
      setModel(model.value);
      this.show('talk');
    };
    this.setup.replaceChildren(
      h('p', null, t('Claude tekent en antwoordt hier in Kringo, met je eigen API-sleutel van Anthropic.')),
      h('ol', null,
        h('li', null, h('a', { href: 'https://platform.claude.com/settings/keys', target: '_blank', rel: 'noopener noreferrer' }, 'Maak een sleutel in de Claude Console')),
        h('li', null, t('Zet er tegoed op en stel daar een maandlimiet in.')),
        h('li', null, t('Plak de sleutel hieronder.'))),
      h('form', { onsubmit: (e) => { e.preventDefault(); save(); } },
        h('label', { class: 'field' }, h('span', null, 'API-sleutel'), key),
        h('label', { class: 'chatkeep' }, keep, h('span', null, 'Onthouden in deze browser')),
        h('label', { class: 'field' }, h('span', null, 'Model'), model, h('small', null, 'Een ander model geldt vanaf het volgende gesprek.')),
        warn,
        h('div', { class: 'chatfoot' },
          has ? h('button', { type: 'button', onclick: () => { this.stop(); clearKey(); this.drawSetup(); } }, 'Sleutel wissen') : null,
          h('button', { class: 'primary', type: 'submit' }, 'Bewaren'))),
      h('p', { class: 'hint' }, t('Je betaalt Anthropic per gebruik. De sleutel blijft in deze browser en gaat enkel naar Anthropic, niet naar Kringo. Vink Onthouden uit op een gedeelde computer.')),
      h('p', { class: 'hint' }, t('Wat je typt en wat Claude leest van je project (namen, maten, afbeeldingen van de tekening) gaat naar Anthropic.')),
      h('p', null, h('a', { href: MANUAL_URL + '#m-chat-met-claude', target: '_blank', rel: 'noopener' }, 'Meer uitleg')));
    if (!has) key.focus();
  }

  update() {
    this.sendBtn.textContent = t(this.stopper ? 'Stop' : 'Versturen');
    this.btn?.classList.toggle('working', !!this.stopper);
    this.cost.textContent = this.spent ? t('± {n} voor dit gesprek', { n: new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: this.spent < 0.1 ? 3 : 2 }).format(this.spent) }) : '';
  }

  add(cls, ...children) {
    const el = h('div', { class: cls }, ...children);
    const low = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 60;
    this.log.append(el);
    if (low) this.down();
    return el;
  }

  down() { this.log.scrollTop = this.log.scrollHeight; }

  // ---------- conversation ----------

  reset() {
    this.stop();
    this.messages = [];
    this.model = null;
    this.spent = 0;
    this.stopped = false;
    this.project = null;
    this.log.replaceChildren();
    this.add('chatnote', t(this.app.cfg.kind === 'building'
      ? 'Vraag bijvoorbeeld: teken een living van 5 op 4 meter met een deur, een raam, vier stopcontacten en een lamp met schakelaar.'
      : 'Vraag bijvoorbeeld: teken een motorstarter voor een pomp met start, stop, noodstop en een signaallamp, en test of hij werkt.'));
    this.update();
  }

  stop() { this.stopper?.abort(); }

  send() {
    const text = this.input.value.trim();
    if (!text || this.stopper) return;
    if (!getKey()) { this.show('setup'); return; }
    this.input.value = '';
    const content = [];
    if (this.stopped) content.push({ type: 'text', text: '[Kringo: the user stopped your previous answer before it was finished.]' });
    if (this.project && this.project !== this.app.project.id) content.push({ type: 'text', text: '[Kringo: another project is open now. Read it again before drawing.]' });
    content.push({ type: 'text', text });
    this.messages.push({ role: 'user', content });
    this.add('chatuser', text);
    this.down();
    this.run();
  }

  /** Lets Claude answer, carries out what it asks for, and goes on until it is done. */
  async run() {
    const { messages } = this; // a new conversation gets a new list: this run then only touches the old one
    const stopper = (this.stopper = new AbortController());
    const mine = () => this.messages === messages;
    const note = (text, ...more) => { if (mine()) this.add('chatnote', text, ...more); };
    this.model ||= getModel();
    const model = this.model;
    this.stopped = false;
    this.update();
    try {
      for (let step = 0; ; step++) {
        if (step === MAX_STEPS) { note(t('Claude heeft al veel stappen gezet en wacht nu. Typ "ga verder" om door te gaan.')); break; }
        const a = await this.answer(model, messages, stopper.signal);
        if (mine()) { this.spent += costOf(model, a.usage); this.update(); }
        if (a.stop === 'refusal') {
          if (messages.at(-1).content.every((b) => b.type === 'text')) messages.pop();
          note(t('Claude wil deze vraag niet beantwoorden. Stel ze anders, of begin een nieuw gesprek.'));
          break;
        }
        if (a.content.length) messages.push({ role: 'assistant', content: a.content });
        const calls = a.content.filter((b) => b.type === 'tool_use');
        if (calls.length) messages.push({ role: 'user', content: await this.carryOut(calls, a, stopper.signal, mine) });
        if (stopper.signal.aborted) throw new DOMException('', 'AbortError');
        if (a.stop === 'model_context_window_exceeded') { note(t('Dit gesprek is te lang geworden. Begin een nieuw gesprek.')); break; }
        if (!calls.length) {
          if (a.stop === 'max_tokens') note(t('Het antwoord was te lang en is afgebroken. Typ "ga verder" om door te gaan.'));
          break;
        }
      }
    } catch (e) {
      if (stopper.signal.aborted) { if (mine()) this.stopped = true; note(t('Gestopt.')); } else {
        if (!(e instanceof ApiError)) console.error(e);
        const again = h('button', { class: 'link', onclick: () => { if (this.stopper || !mine()) return; again.remove(); this.run(); } }, 'Opnieuw proberen');
        note(t(ERRORS[e.kind] || ERRORS.other), e.kind === 'other' || !e.kind ? ` (${e.message})` : '', ' ', again);
      }
    } finally {
      if (this.stopper === stopper) this.stopper = null;
      if (mine()) this.project = this.app.project.id;
      this.update();
    }
  }

  /** One answer, shown while it comes in. Tries again by itself when Claude is busy. */
  async answer(model, messages, signal) {
    for (let n = 1; ; n++) {
      const wait = this.add('chatwait', t('Claude denkt na …'));
      const parts = new Map();
      const onText = (i, kind, s) => {
        let p = parts.get(i);
        if (!p) { p = { el: this.add(kind === 'text' ? 'chatai' : 'chatnote'), text: '' }; parts.set(i, p); this.log.append(wait); }
        p.text += s;
        const low = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 60;
        rich(p.el, p.text);
        if (low) this.down();
      };
      try {
        const a = await ask({ key: getKey(), model, system: this.system, tools: this.tools, messages, signal, onText });
        if (a.stop === 'refusal') for (const p of parts.values()) p.el.remove();
        return a;
      } catch (e) {
        if (signal.aborted || !e.retry || n === TRIES) throw e;
        for (const p of parts.values()) p.el.remove();
        await new Promise((r) => { const id = setTimeout(r, Math.min(e.wait || n * 2, 30) * 1000); signal.addEventListener('abort', () => { clearTimeout(id); r(); }); });
        if (signal.aborted) throw e;
      } finally { wait.remove(); }
    }
  }

  /** Carries out the commands in an answer. Every command gets a result, also when it was not carried out. */
  async carryOut(calls, { stop, broken }, signal, mine) {
    const results = [];
    for (const c of calls) {
      const row = mine() ? this.add('chatstep', h('span', { class: 'mark' }, '…'), h('span', null, t(STEPS[c.name] || c.name))) : h('div', null, h('span'));
      let r;
      if (signal.aborted) r = { error: 'Not carried out: the user pressed stop.' };
      else if (stop !== 'tool_use') r = { error: 'Not carried out: your answer was cut off. Use smaller steps.' };
      else if (broken.has(c.id)) r = { error: 'Not carried out: the arguments were not valid JSON.' };
      else r = await this.link.execute({ command: c.name, args: c.input });
      const { image, ...rest } = r.result || {};
      const content = [{ type: 'text', text: r.error || JSON.stringify(rest) }];
      if (image) {
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } });
        row.append(h('img', { src: `data:image/png;base64,${image}`, alt: '' }));
      }
      row.firstChild.textContent = r.error ? '✕' : '✓';
      if (r.error) { row.classList.add('failed'); row.title = r.error; }
      results.push({ type: 'tool_result', tool_use_id: c.id, content, ...(r.error ? { is_error: true } : {}) });
    }
    if (mine()) this.down();
    return results;
  }
}

/** Button for the top bar that opens and closes the chat. */
export function chatButton(app, link) {
  const chat = new Chat(app, link);
  chat.btn = h('button', { class: 'aibtn chatbtn', title: 'Vraag Claude om te tekenen of uitleg te geven, met je eigen sleutel', onclick: () => chat.toggle() }, h('span', { class: 'aidot' }), h('span', null, 'Chat met Claude'));
  return chat.btn;
}
