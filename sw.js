// Service worker for the whole site (registered with scope ROOT by both apps): installing Kringo Gebouw
// or Kringo Besturing makes both available offline, they share the code in src/.
// Strategy: network first (always the newest version when online), cache as fallback.
// Bump VERSION for every release (0.61 → 0.62 …), equal to APP_VERSION in src/version.js; add new source files to SHELL.
const VERSION = 'kringo-0.123';
const SHELL = [
  './', 'index.html', 'styles.css', 'manifest.webmanifest',
  'gebouw/', 'gebouw/index.html', 'gebouw/manifest.webmanifest',
  'besturing/', 'besturing/index.html', 'besturing/manifest.webmanifest',
  'src/shell.js', 'src/apps/gebouw.js', 'src/apps/besturing.js', 'src/fluid/marks.js', 'src/fluid/m4.js', 'src/fluid/m4art.js', 'src/fluid/m4demo.js', 'src/cooling/symbols.js', 'src/cooling/sim.js', 'src/cooling/demo.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png',
  'icons/gebouw.svg', 'icons/gebouw-192.png', 'icons/gebouw-512.png', 'icons/gebouw-maskable-512.png', 'icons/gebouw-apple-touch-icon.png',
  'src/building/arei.js', 'src/building/background.js', 'src/building/editor.js', 'src/building/eendraad.js', 'src/building/influences.js', 'src/building/traces.js', 'src/building/heating.js', 'src/building/ufh.js', 'src/ui/contextMenu.js', 'src/building/vent.js', 'src/building/constraints.js', 'src/building/heatloss.js', 'src/building/heatui.js', 'src/building/hvac.js', 'src/building/ducts.js', 'src/building/ductui.js',
  'src/building/align.js', 'src/building/place.js', 'src/ai/common.js', 'src/ai/files.js', 'src/ai/commands.js', 'src/ai/control.js', 'src/ai/route.js', 'src/ai/link.js', 'src/ai/chat.js', 'src/ai/claude.js', 'mcp/server/tools.js',
  'demos/gebouw.kringo',
  'src/fluid/symbols.js',
  'src/fluid/demo.js',
  'src/sim/engine.js', 'src/sim/dots.js',
  'src/sim/ui.js',
  'src/ui/demos.js', 'src/building/model.js',
  'src/building/panels.js', 'src/building/render.js', 'src/building/rooms.js', 'src/building/rules.js',
  'src/app.js',
  'src/blocks/block.js', 'src/demo.js', 'src/import/qet.js', 'src/i18n.js', 'src/i18n-dict.js', 'src/model.js', 'src/pwa.js', 'src/touch.js',
  'src/schematic/analyze.js', 'src/schematic/editor.js', 'src/schematic/viewer.js', 'src/schematic/render.js', 'src/schematic/tags.js',
  'src/storage.js', 'src/symbols/builtin.js', 'src/symbols/geom.js', 'src/symbols/library.js',
  'src/ui/splitters.js', 'src/version.js', 'src/ui/dialogs.js', 'src/ui/lists.js', 'src/ui/panels.js', 'src/ui/project.js', 'src/ui/start.js', 'src/ui/symbolEditor.js', 'src/util.js',
];

/** URL with a unique query, so neither the browser nor the CDN can answer with an old copy. */
const bust = (url) => url + (url.includes('?') ? '&' : '?') + '__fresh=' + Date.now();

/**
 * Fetches past every cache and hands back a response without that unique URL: browsers (Safari) use the
 * response URL as the address of a page or module, so it must look like the original request.
 */
async function fresh(url) {
  const res = await fetch(bust(url), { cache: 'no-store', credentials: 'same-origin' });
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // fetched past every cache (browser and GitHub's CDN), stored under the plain URL
    await Promise.all(SHELL.map(async (u) => {
      const url = new URL(u, self.location).href;
      const res = await fresh(url);
      if (res.ok) await cache.put(url, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const net = fresh(req.url);
      net.catch(() => {});
      // slow network: a cached copy after 5 s, otherwise keep waiting for the network
      let res = await Promise.race([net, new Promise((r) => setTimeout(r, 5000))]);
      if (!res) {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        res = await net;
      }
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch {
      const hit = await cache.match(req, { ignoreSearch: true });
      if (hit) return hit;
      if (req.mode === 'navigate') {
        // an app page with a query (?kies, file launch): its cached page, otherwise the choice page
        const page = new URL(req.url).pathname.endsWith('/') ? new URL('index.html', req.url).href : req.url;
        return (await cache.match(page, { ignoreSearch: true })) || (await cache.match(new URL('index.html', self.location).href)) || Response.error();
      }
      return Response.error();
    }
  })());
});
