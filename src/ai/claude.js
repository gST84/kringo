// The Claude API, called straight from the browser with the user's own key (there is no Kringo server).
// Plain fetch instead of the SDK: Kringo has no build step and must keep working from its offline copy.

const URL_ = 'https://api.anthropic.com/v1/messages';
const KEY = 'kringo.claude.key';
const MODEL = 'kringo.claude.model';

/**
 * Prices in $ per million tokens: input, cache write (5 min), cache read, output. `long`: for prompts over
 * 100 000 tokens. `beta`: this model shows progress notes and can hand a declined request to another model.
 * Source: platform.claude.com/docs/en/about-claude/pricing (1 January 2027).
 */
export const MODELS = [
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', note: 'beste keuze om te tekenen', price: [4, 5, 0.2, 20], beta: true },
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', note: 'halve prijs', price: [2, 2.5, 0.1, 10], beta: true },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'goedkoopst, voor eenvoudige vragen', price: [0.1, 0.125, 0.01, 0.5], long: [0.5, 0.625, 0.05, 2.5] },
];

const store = (name) => { try { return window[name]; } catch { return null; } };

/** The key: in localStorage when the user wants it remembered, otherwise only for this tab. */
let memory = ''; // when the browser stores nothing (private mode)
export const getKey = () => memory || store('sessionStorage')?.getItem(KEY) || store('localStorage')?.getItem(KEY) || '';
export const isRemembered = () => !!store('localStorage')?.getItem(KEY);
export function setKey(key, remember) {
  clearKey();
  try { store(remember ? 'localStorage' : 'sessionStorage').setItem(KEY, key); } catch { memory = key; }
}
export function clearKey() { memory = ''; for (const s of ['localStorage', 'sessionStorage']) store(s)?.removeItem(KEY); }

export const getModel = () => MODELS.find((m) => m.id === store('localStorage')?.getItem(MODEL)) || MODELS[0];
export const setModel = (id) => { try { localStorage.setItem(MODEL, id); } catch { /* private mode */ } };

/** Cost of one answer in $. */
export function costOf(model, u = {}) {
  const inp = u.input_tokens || 0, write = u.cache_creation_input_tokens || 0, read = u.cache_read_input_tokens || 0;
  const p = model.long && inp + write + read > 100000 ? model.long : model.price;
  return (inp * p[0] + write * p[1] + read * p[2] + (u.output_tokens || 0) * p[3]) / 1e6;
}

/** `kind`: key | credit | busy | offline | other. */
export class ApiError extends Error {
  constructor(kind, message, retry = false, wait = 0) { super(message); this.kind = kind; this.retry = retry; this.wait = wait; }
}

function apiError(status, type, message, wait = 0) {
  if (status === 401 || type === 'authentication_error') return new ApiError('key', message);
  if (status === 402 || type === 'billing_error' || /credit balance/i.test(message)) return new ApiError('credit', message);
  if (status === 429 || status === 529 || type === 'rate_limit_error' || type === 'overloaded_error') return new ApiError('busy', message, true, wait);
  return new ApiError('other', message, status >= 500 || type === 'api_error');
}

/** Server-sent events of a response, as parsed JSON. */
async function* events(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const data = buf.slice(0, i).split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, '');
      if (data.trim()) yield JSON.parse(data);
    }
  }
}

/**
 * Sends the conversation and reads the answer as it comes in. `onText(index, kind, text)` gets every piece of
 * text ('text' or 'thinking' = a progress note). Returns {content, stop, usage}; a tool call whose arguments
 * could not be read has its id in `broken`.
 */
export async function ask({ key, model, system, tools, messages, signal, onText }) {
  const body = {
    model: model.id, max_tokens: 64000, stream: true, cache_control: { type: 'ephemeral' },
    thinking: { type: 'adaptive', ...(model.beta ? { display: 'updates' } : {}) }, output_config: { effort: 'medium' },
    ...(model.beta ? { fallbacks: 'default' } : {}),
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], tools, messages,
  };
  const headers = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-dangerous-direct-browser-access': 'true' };
  if (model.beta) headers['anthropic-beta'] = 'thinking-display-updates-2026-08-18,server-side-fallback-2026-07-01';
  const lost = (e) => (signal.aborted || e instanceof ApiError ? e : new ApiError('offline', e.message, true));

  let res;
  try { res = await fetch(URL_, { method: 'POST', headers, body: JSON.stringify(body), signal, credentials: 'omit', referrerPolicy: 'no-referrer' }); } catch (e) { throw lost(e); }
  if (!res.ok) {
    const err = (await res.json().catch(() => null))?.error;
    throw apiError(res.status, err?.type, err?.message || `HTTP ${res.status}`, Number(res.headers.get('retry-after')) || 0);
  }

  const blocks = [], json = [], broken = new Set(), usage = {};
  const count = (u) => { for (const [k, v] of Object.entries(u || {})) if (v !== null) usage[k] = v; };
  let stop = null, ended = false;
  try {
    for await (const e of events(res.body)) {
      if (e.type === 'message_start') count(e.message.usage);
      else if (e.type === 'content_block_start') { blocks[e.index] = e.content_block; json[e.index] = ''; }
      else if (e.type === 'content_block_delta') {
        const b = blocks[e.index], d = e.delta;
        if (d.type === 'text_delta') { b.text += d.text; onText?.(e.index, 'text', d.text); }
        else if (d.type === 'thinking_delta') { b.thinking += d.thinking || ''; if (d.thinking) onText?.(e.index, 'thinking', d.thinking); }
        else if (d.type === 'signature_delta') b.signature = d.signature;
        else if (d.type === 'input_json_delta') json[e.index] += d.partial_json;
      } else if (e.type === 'content_block_stop') {
        const b = blocks[e.index];
        if (b.type === 'tool_use' && json[e.index]) {
          try { b.input = JSON.parse(json[e.index]); } catch { b.input = {}; broken.add(b.id); }
        }
      } else if (e.type === 'message_delta') { stop = e.delta.stop_reason ?? stop; count(e.usage); }
      else if (e.type === 'message_stop') ended = true;
      else if (e.type === 'error') throw apiError(0, e.error?.type, e.error?.message || 'error');
    }
  } catch (e) { throw lost(e); }
  if (!ended) throw new ApiError('offline', 'The answer stopped halfway.', true);

  // after a hand-over to another model, what the first model thought or wanted to do no longer counts
  const over = blocks.findLastIndex((b) => b?.type === 'fallback');
  const content = blocks.filter((b, i) => b && !(b.type === 'text' && !b.text) && !(i < over && ['thinking', 'redacted_thinking', 'tool_use'].includes(b.type)));
  return { content, stop, usage, broken };
}
