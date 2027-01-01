// Kringo Besturing: control cabinets (electrical sheets) together with pneumatic / hydraulic and machine
// cooling sheets, simulated as one circuit.
import { boot } from '../shell.js';
import { aiButton } from '../ai/link.js';
import { chatButton } from '../ai/chat.js';
import { COMMANDS } from '../ai/control.js';
import { FLUID } from '../fluid/symbols.js';
import { COOLING } from '../cooling/symbols.js';
import { M4 } from '../fluid/m4.js';
import { demoProject } from '../demo.js';
import { simControls } from '../sim/ui.js';
import { listsDialog } from '../ui/lists.js';
import { renumberDialog, settingsDialog } from '../ui/project.js';
import { pageGroup } from '../model.js';
import { PAGE_GROUPS } from '../ui/panels.js';
import { t } from '../i18n.js';
import { h } from '../util.js';

/** Link with Claude (src/ai/link.js). */
let ai = null;

boot({
  kind: 'schematic',
  name: 'Kringo Besturing',
  newText: 'Stuurkasten (stuurstroom, vermogen, PLC, klemmen, lijsten), pneumatische / hydraulische schema\'s (ISO 1219) en koelcircuits van machines – samen te simuleren.',
  fileText: '.kringo, .elecad of QElectroTech (.qet)',
  symbols: [...FLUID, ...M4, ...COOLING],
  demos: [{ icon: '⚙️', name: 'Besturing', text: 'Motorstarter, tijdrelais, PLC, elektropneumatiek, pneumatica, hydraulica en machinekoeling met chiller – met simulatie', make: demoProject }],
  initialProject: demoProject,
  menu: ({ app, btn }) => [
    btn('Instellingen', 'Nummering en bladindeling', () => settingsDialog(app)),
    btn('Hernummeren', 'Toestellen / klemmen hernummeren', () => renumberDialog(app)),
    btn('Lijsten', 'Toestellen-, klemmen-, draad- en PLC-lijst', () => listsDialog(app)),
    (ai = aiButton(app, COMMANDS)).btn,
    chatButton(app, ai.link),
  ],
  setup: () => ({ started: () => ai?.link.resume() }),
  sheetTools: ({ app, editor }) => [h('span', { class: 'sep' }), simControls(app, editor)],
  // electrical, pneumatic / hydraulic and cooling sheets in separate groups
  pageOptions: ({ app }, pageOpts) => {
    const pages = app.project.pages;
    if (pages.every((pg) => pageGroup(pg) === 'electric')) return null;
    const opts = pageOpts();
    return PAGE_GROUPS.map((g) => {
      const o = opts.filter((_, i) => pageGroup(pages[i]) === g.type);
      return o.length ? h('optgroup', { label: t(g.label.replace(/^\S+\s/, '')) }, o) : null;
    }).filter(Boolean);
  },
});
