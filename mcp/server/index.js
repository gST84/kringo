#!/usr/bin/env node
// Link between an AI model and an open Kringo page, without dependencies.
//   model (Claude) ←stdio, MCP→ this program ←http on 127.0.0.1→ Kringo in the browser (src/ai/link.js)
// The page asks for work (/next, a request that waits until there is some), carries it out on the open
// project and posts the answer (/result). Nothing leaves the computer here; what the tools return goes to
// the model the user is talking to.
'use strict';
const fs = require('fs/promises');
const http = require('http');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { TOOLS, INSTRUCTIONS, forApp } = require('./tools.js');

const VERSION = '0.3.0';
const INFO = { name: 'kringo', title: 'Kringo', version: VERSION };
/** Several programs (the Claude app, Claude Code) can each run a link; the page looks at all these ports. */
const PORTS = [8766, 8767, 8768, 8769, 8770];
/** Only Kringo itself may connect: every website in the browser can reach 127.0.0.1. */
const ORIGINS = new Set(['https://gst84.github.io', 'http://localhost:8765', 'http://127.0.0.1:8765', ...(process.env.KRINGO_ORIGINS || '').split(',').filter(Boolean)]);
const WAIT = 25000; // a /next request is answered with 'nothing' after this time
const TIMEOUT = 60000; // longest time for one command in the page
const MAX_BODY = 32 * 1024 * 1024;

const log = (...a) => console.error('[kringo]', ...a);

// ---------- the page ----------

let page = null; // {client, project, waiting: response | null, seen: time}
let port = 0;
let model = ''; // name of the program that started this link, shown in Kringo
const queue = []; // commands the page did not fetch yet: {id, command, args}
const open = new Map(); // id → {resolve, reject, timer}

function hand() {
  if (!page?.waiting || !queue.length) return;
  const res = page.waiting;
  page.waiting = null;
  send(res, 200, queue.shift());
}
const connected = () => !!page && (!!page.waiting || Date.now() - page.seen < 5000);

const NOT_CONNECTED = () => (port
  ? 'Kringo is not connected. Ask the user to open Kringo Gebouw (https://gst84.github.io/kringo/gebouw/) or Kringo Besturing (https://gst84.github.io/kringo/besturing/) in Chrome or Edge, click "Claude koppelen" (English: "Connect Claude", French: "Connecter Claude") in the bar at the top and allow access to this computer when the browser asks. Then try again.'
  : `The link could not start: ports ${PORTS[0]}–${PORTS.at(-1)} are all in use. Ask the user to close other programs that use the Kringo link and to restart this one.`);

async function runInPage(command, args) {
  for (let i = 0; !connected() && i < 15; i++) await new Promise((r) => setTimeout(r, 200)); // just reloading?
  if (!connected()) throw new Error(NOT_CONNECTED());
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => {
      open.delete(id);
      const i = queue.findIndex((q) => q.id === id);
      if (i >= 0) queue.splice(i, 1);
      reject(new Error(i >= 0 ? NOT_CONNECTED() : 'Kringo did not answer in time. The change may still have been made: look with get_floor or get_page before trying again.'));
    }, TIMEOUT);
    open.set(id, { resolve, reject, timer });
    queue.push({ id, command, args });
    hand();
  });
}

function send(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  // the Host check keeps out websites that point their own name at 127.0.0.1
  if (!ORIGINS.has(origin) || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) { res.writeHead(403); res.end(); return; }
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-allow-private-network': 'true', 'access-control-max-age': '600' });
    res.end();
    return;
  }
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
  let body;
  try { body = await readJson(req); } catch { send(res, 400, { error: 'bad request' }); return; }
  if (!body || typeof body.client !== 'string') { send(res, 400, { error: 'bad request' }); return; }

  if (req.url === '/hello') {
    // the last page that connects gets the work; an earlier one hears that it was replaced
    if (page && page.client !== body.client && page.waiting) send(page.waiting, 200, { replaced: true });
    if (page?.client !== body.client) log(`page connected on port ${port}`);
    page = { client: body.client, project: body.project, waiting: null, seen: Date.now() };
    send(res, 200, { ...INFO, model });
  } else if (page?.client !== body.client) {
    send(res, 200, page ? { replaced: true } : { unknown: true });
  } else if (req.url === '/next') {
    if (page.waiting) send(page.waiting, 200, {});
    page.waiting = res;
    page.seen = Date.now();
    const timer = setTimeout(() => { if (page?.waiting === res) { page.waiting = null; page.seen = Date.now(); send(res, 200, { model }); } }, WAIT);
    res.on('close', () => { clearTimeout(timer); if (page?.waiting === res) page.waiting = null; });
    hand();
  } else if (req.url === '/result') {
    page.seen = Date.now();
    const job = open.get(body.id);
    if (job) {
      open.delete(body.id);
      clearTimeout(job.timer);
      if (body.error !== undefined) job.reject(new Error(String(body.error))); else job.resolve(body.result);
    }
    send(res, 200, {});
  } else if (req.url === '/bye') {
    if (page.waiting) send(page.waiting, 200, {});
    page = null;
    send(res, 200, {});
  } else send(res, 404, { error: 'not found' });
});

function listen(i = 0) {
  if (i >= PORTS.length) { log(NOT_CONNECTED()); return; }
  server.once('error', (e) => { if (e.code === 'EADDRINUSE') listen(i + 1); else log(e.message); });
  server.listen(PORTS[i], '127.0.0.1', () => { port = PORTS[i]; server.removeAllListeners('error'); server.on('error', (e) => log(e.message)); log(`listening on port ${port}`); });
}

// ---------- files ----------

/** Tools that open a file: this program reads it, because the page cannot reach the disk. */
const FILE_TOOLS = { open_project: ['.kringo', '.qet'], import_symbols: ['.ksym', '.json'] };
const MAX_FILE = 32 * 1024 * 1024;

/** {path} → {name, content} for the page. Only the kinds of file that the tool is for. */
async function readFile(tool, given) {
  const types = FILE_TOOLS[tool];
  const fits = (p) => types.includes(path.extname(p).toLowerCase());
  let file = typeof given === 'string' ? given.trim() : '';
  if (/^~[\\/]/.test(file)) file = path.join(os.homedir(), file.slice(2));
  if (!path.isAbsolute(file)) throw new Error('Give the full path of the file.');
  // a path to another computer (\\server\share) would make Windows sign in to that server
  if (process.platform === 'win32' && /^[\\/]{2}/.test(file)) throw new Error('Network paths are not supported. Ask the user to copy the file to this computer, or to use a drive letter.');
  if (!fits(file)) throw new Error(`Only ${types.join(' and ')} files can be opened with ${tool}.`);
  try {
    const real = await fs.realpath(file); // a link may point to another kind of file
    if (!fits(real)) throw new Error(`Only ${types.join(' and ')} files can be opened with ${tool}.`);
    const st = await fs.stat(real);
    if (!st.isFile()) throw new Error(`${file} is not a file.`);
    if (st.size > MAX_FILE) throw new Error(`${file} is larger than ${MAX_FILE / 1024 / 1024} MB.`);
    return { name: path.basename(file), content: (await fs.readFile(real, 'utf8')).replace(/^\uFEFF/, '') };
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`There is no file ${file}.`);
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new Error(`No permission to read ${file}. On a Mac the user may have to allow the Claude app access to this folder (System Settings > Privacy & Security > Files and Folders).`);
    throw e;
  }
}

// ---------- the model (MCP over stdio) ----------
// Both generations of the protocol: with the 'initialize' handshake (up to 2025-11-25) and without it
// (from 2026-07-28: 'server/discover', the version in _meta of every request, resultType in every result).

const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MODERN = ['2026-07-28'];
const V = 'io.modelcontextprotocol/protocolVersion';
const rpcError = (code, message, data) => Object.assign(new Error(message), { code, data });

async function callTool(params) {
  if (!TOOLS.some((t) => t.name === params?.name)) throw rpcError(-32602, `Unknown tool: ${params?.name}`);
  try {
    const args = params.arguments || {};
    const r = await runInPage(params.name, Object.hasOwn(FILE_TOOLS, params.name) ? await readFile(params.name, args.path) : args);
    const { image, ...rest } = r || {};
    const content = [{ type: 'text', text: JSON.stringify(rest) }];
    if (image) content.push({ type: 'image', data: image, mimeType: 'image/png' });
    // here and not in INSTRUCTIONS: only now is it known which app is open, and programs cut long instructions off
    if (['get_project', 'open_project'].includes(params.name)) content.push({ type: 'text', text: forApp(rest.floors ? 'building' : 'schematic').instructions });
    return { content };
  } catch (e) {
    return { content: [{ type: 'text', text: e.message }], isError: true };
  }
}

async function handle(method, params) {
  const version = params?._meta?.[V];
  const modern = version !== undefined;
  if (modern && !MODERN.includes(version)) throw rpcError(-32022, 'Unsupported protocol version', { supported: MODERN, requested: version });
  const client = params?.clientInfo || params?._meta?.['io.modelcontextprotocol/clientInfo'];
  if (client) model = String(client.title || client.name || '').slice(0, 60);
  const done = (r, cache) => (modern ? { resultType: 'complete', ...r, ...(cache ? { ttlMs: 3600000, cacheScope: 'public' } : {}), _meta: { 'io.modelcontextprotocol/serverInfo': INFO } } : r);
  switch (method) {
    case 'initialize': return { protocolVersion: LEGACY.includes(params?.protocolVersion) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} }, serverInfo: INFO, instructions: INSTRUCTIONS };
    case 'server/discover': return done({ supportedVersions: MODERN, capabilities: { tools: {} }, instructions: INSTRUCTIONS }, true);
    case 'ping': return done({});
    case 'tools/list': return done({ tools: TOOLS }, true);
    case 'tools/call': return done(await callTool(params));
    default: throw rpcError(-32601, `Method not found: ${method}`);
  }
}

const write = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

async function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { write({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  if (msg?.method === undefined || msg.id === undefined) return; // notifications and answers
  try { write({ id: msg.id, result: await handle(msg.method, msg.params) }); } catch (e) {
    write({ id: msg.id, error: { code: e.code || -32603, message: e.message, ...(e.data ? { data: e.data } : {}) } });
  }
}

let rest = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  const lines = (rest + d).split('\n');
  rest = lines.pop();
  for (const l of lines) onLine(l);
});
process.stdin.on('end', () => process.exit(0)); // the program that started us is gone
process.stdout.on('error', () => process.exit(0));
listen();
