const showToast = WD.toast;

const M_TO_IN = 39.3700787;
function detectDefaultUnits() {
  try {
    const lang = (navigator.language || 'en-US').toLowerCase();
    return lang.startsWith('en-us') ? 'imperial' : 'metric';
  } catch (e) { return 'metric'; }
}
/* Quick Walls preferences: units, default template, auto-apply.

   These were per-browser, because Quick Walls also ran hosted on GitHub Pages
   with no server to save to. Hosted mode is retired, so the fallback is gone
   and all three live in settings.json like every other preference - the same
   whichever browser you open, and untouched by an update.

   The browser copy is the value this machine was actually using, so on first
   run it wins over the saved default and is written through; the local key is
   deleted only once that write has succeeded. */
const LEGACY_UNITS_KEY = 'wd-walls-units';
const LEGACY_DEFAULT_TPL_KEY = 'ekahau-default-template';
const LEGACY_AUTO_APPLY_KEY = 'ekahau-auto-apply';

let _wallUnits = null;          // null until the settings file has been read
let _defaultTemplate = null;
let _autoApply = false;

function _readLegacy(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}

function _persistWallsPref(patch) {
  if (!window.WD || !WD.api) return Promise.resolve(false);
  return WD.api('settings/update', { patch: { walls: patch } })
    .then(r => !!(r && r.ok))
    .catch(() => false);
}

async function loadWallsPrefs() {
  const legacyUnits = _readLegacy(LEGACY_UNITS_KEY);
  const legacyTpl = _readLegacy(LEGACY_DEFAULT_TPL_KEY);
  const legacyAuto = _readLegacy(LEGACY_AUTO_APPLY_KEY);

  let saved = {};
  if (window.WD && WD.api) {
    try {
      const r = await WD.api('settings/get');
      if (r && r.ok && r.settings && r.settings.walls) saved = r.settings.walls;
    } catch (e) { /* no server or unreadable - fall through to defaults */ }
  }

  const savedUnits = (saved.units === 'imperial' || saved.units === 'metric') ? saved.units : '';
  const savedTpl = typeof saved.default_template === 'string' ? saved.default_template : '';
  const savedAuto = saved.auto_apply_template === true;

  // The browser copy wins where it exists.
  const legacyUnitsValid = (legacyUnits === 'imperial' || legacyUnits === 'metric');
  _wallUnits = legacyUnitsValid ? legacyUnits : (savedUnits || null);

  let legacyTplName = null;
  if (legacyTpl !== null) {
    try {
      const v = JSON.parse(legacyTpl);
      if (typeof v === 'string' && v) legacyTplName = (v === 'Recommended by WD') ? 'WD Template' : v;
    } catch (e) { /* unparseable - treat as absent */ }
  }
  _defaultTemplate = legacyTplName || savedTpl || null;
  _autoApply = legacyAuto !== null ? (legacyAuto === 'true') : savedAuto;

  const patch = {};
  if ((_wallUnits || '') !== savedUnits) patch.units = _wallUnits || '';
  if ((_defaultTemplate || '') !== savedTpl) patch.default_template = _defaultTemplate || '';
  if (_autoApply !== savedAuto) patch.auto_apply_template = _autoApply;

  const nothingToWrite = !Object.keys(patch).length;
  const written = nothingToWrite ? true : await _persistWallsPref(patch);

  if (written) {
    for (const k of [LEGACY_UNITS_KEY, LEGACY_DEFAULT_TPL_KEY, LEGACY_AUTO_APPLY_KEY]) {
      try { localStorage.removeItem(k); } catch (e) {}
    }
  }

  try { syncUnitToggleUI(); } catch (e) {}
  return { units: _wallUnits, defaultTemplate: _defaultTemplate,
           autoApply: _autoApply, migrated: !nothingToWrite && written };
}

function wallUnits() {
  return _wallUnits || detectDefaultUnits();
}
function mToDisplay(m) {
  return wallUnits() === 'imperial' ? (m * M_TO_IN) : m;
}
function displayToM(v) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return 0.1;
  return wallUnits() === 'imperial' ? (n / M_TO_IN) : n;
}
window.setWallUnits = function (units) {
  if (units !== 'imperial' && units !== 'metric') return;
  const inp = document.getElementById('fThickness');
  const isOpen = document.getElementById('modal')?.classList.contains('active');
  let currentMeters = null;
  // Heights are held in metres across the switch too, or toggling in/m mid-edit
  // would reinterpret 12 ft as 12 m.
  const topEl = document.getElementById('fUpperEdge');
  const lowEl = document.getElementById('fLowerEdge');
  let topM = null, lowM = null;
  if (isOpen && inp) currentMeters = displayToM(inp.value);
  if (isOpen && topEl && topEl.value !== '') topM = heightToM(topEl.value);
  if (isOpen && lowEl && lowEl.value !== '') lowM = heightToM(lowEl.value);
  _wallUnits = units;
  _persistWallsPref({ units: units });
  syncUnitToggleUI();
  if (isOpen && inp && currentMeters != null) {
    inp.value = fmtThickness(mToDisplay(currentMeters));
  }
  if (isOpen && topEl && topM != null) topEl.value = fmtHeight(mToHeight(topM));
  if (isOpen && lowEl && lowM != null) lowEl.value = fmtHeight(mToHeight(lowM));
  if (isOpen) updateVertSummary();
  renderList();
};
function syncUnitToggleUI() {
  const u = wallUnits();
  document.querySelectorAll('.unit-btn').forEach(b => {
    const on = (u === 'imperial' && b.dataset.unit === 'in') ||
               (u === 'metric'   && b.dataset.unit === 'm');
    b.classList.toggle('active', on);
  });
}
function fmtThickness(n) {
  if (!Number.isFinite(n)) return '';
  return wallUnits() === 'imperial' ? n.toFixed(2) : n.toFixed(3);
}
function unitLabel() { return wallUnits() === 'imperial' ? 'in' : 'm'; }

// Heights are entered in feet, not the inches used for thickness. A wall is
// millimetres thick and metres tall, and mixing the two in one modal is how you
// get a 12 ft rack entered as 12 in.
const M_TO_FT = 3.280839895;
function mToHeight(m) {
  return wallUnits() === 'imperial' ? (m * M_TO_FT) : m;
}
function heightToM(v) {
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return null;
  return wallUnits() === 'imperial' ? (n / M_TO_FT) : n;
}
function heightUnitLabel() { return wallUnits() === 'imperial' ? 'ft' : 'm'; }
function fmtHeight(n) {
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 100) / 100);
}

// Segment counts per wall type id, read from the open project. A height is a
// property of the *type*, so the honest thing to show before saving one is how
// many drawn segments the change is about to move.
let _segmentCounts = {};

async function loadSegmentCounts() {
  _segmentCounts = {};
  try {
    const f = esxZip && esxZip.file('wallSegments.json');
    if (!f) return;
    const doc = JSON.parse(await f.async('string'));
    for (const seg of doc.wallSegments || []) {
      const id = seg.wallTypeId;
      if (id) _segmentCounts[id] = (_segmentCounts[id] || 0) + 1;
    }
  } catch (e) {
    _segmentCounts = {};
  }
}

function segmentsUsing(wt) {
  return (wt && wt.id && _segmentCounts[wt.id]) || 0;
}

let esxZip = null;
let wallTypes = [];
// Attenuation area types: read from the project, changed only by "Add to
// project", written back only when changed. See walls-areas.js.
let areaMember = null, areaDoc = null, areaKey = null, areaTypes = [];
let areaPresets = [], areaDirty = false;
// Which type the dialog is changing (-1 when it is adding), and how many drawn
// areas use each type - Delete is offered only where that count is known to be 0.
let areaEditing = -1, areaUsage = {}, areaUsageKnown = false;
let fileName = '';
let _originalIdMap = {};

Object.defineProperty(window, 'esxZip',    { get: () => esxZip });
Object.defineProperty(window, 'wallTypes', { get: () => wallTypes });
Object.defineProperty(window, 'fileName',  { get: () => fileName });

function preserveId(wt) {
  return _originalIdMap[wt.key] || wt.id || crypto.randomUUID();
}

// How a template type is matched to one already in the project: Ekahau's own
// key where there is one, otherwise the name with punctuation and case thrown
// away, so "Dry Wall" and "Drywall" are the same type.
//
// Letters and digits in any script. `[^a-z0-9]` reduced every Cyrillic, Greek
// or CJK name to the empty string, so all of them matched each other and a
// template wrote one over another. A name with nothing left matches nothing:
// null, which every caller treats as "no counterpart".
function matchKey(wt) {
  const k = (wt && wt.key ? String(wt.key) : '').trim();
  if (k) return 'k:' + k;
  const n = String((wt && wt.name) || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return n ? 'n:' + n : null;
}

// The key for a wall type made here. Ekahau's own types carry a key and
// matching tries it before the name, so a key derived from "Concrete" that
// equals Ekahau's `Concrete` made the custom type the stock one: it listed
// under Standard Ekahau, and a template carrying "Wall, Concrete" overwrote
// it. So a key already used by another type, or by any stock type, is never
// handed out. A name with no Latin letters gets a random one - a fixed
// fallback like "Custom" would be the same key in every project, and matching
// on it would merge unrelated types across projects.
function customKeyFor(name, self) {
  const taken = new Set();
  wallTypes.forEach(w => { if (w !== self && w.key) taken.add(String(w.key)); });
  const stock = (typeof _ekahauDefaults !== 'undefined' && _ekahauDefaults)
    ? _ekahauDefaults.wallTypes : [];
  (stock || []).forEach(w => { if (w.key) taken.add(String(w.key)); });
  const base = String(name || '').replace(/[^a-zA-Z0-9]/g, '')
    || 'Custom' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  let key = base;
  for (let n = 2; taken.has(key); n++) key = base + n;
  return key;
}

// Is this one of the wall types Ekahau itself ships?
//
// Matched the same way everything else here is matched, so a type Ekahau has
// renamed between releases still counts as the same type.
function isStockType(wt) {
  const src = (typeof _ekahauDefaults !== 'undefined' && _ekahauDefaults)
    ? _ekahauDefaults.wallTypes : null;
  if (!src) return false;
  const key = matchKey(wt);
  return key !== null && src.some(d => matchKey(d) === key);
}

// The fields a template can carry that would show up in Ekahau. `id`, `key`
// and `status` are identity and are never compared.
const TEMPLATE_FIELDS = ['name', 'color', 'attenuationFactor', 'thickness',
                         'upperEdge', 'lowerEdge', 'keybindNumber'];

// Apply a template by adding to the list, never by replacing it.
//
// Replacing is what this used to do, and it deleted every wall type the
// template had no counterpart for. That is fine until a project uses one: 92
// segments drawn with "Retail Shelf" were left pointing at a wall type that
// was no longer in the file, and nothing said so. Measured across 70 local
// projects with walls drawn, the old behaviour would have stranded walls in 11
// of them.
//
// So: a type the template carries is added, or updated in place if the project
// already has it - keeping the id the project already uses, so walls drawn with
// it still resolve. A type the template says nothing about is left exactly as
// it is. Nothing is ever removed here; "Ekahau Defaults" is the button that
// deliberately starts over, and it asks first.
//
// **A wall type Ekahau ships is updated from the template like any other, and
// that is deliberate again.** v2.100.5 made this skip stock types, on my
// reading of "I just want to add in the walls that we added, not change
// anything from the defaults". That reading was wrong: the three colours it
// was protecting Ekahau's greys from - Door Steel Fire/Exit, Elevator Shaft,
// Window Thick - are *his*, chosen so similar types can be told apart, and the
// Quick Walls guide had documented them as a feature for as long as they
// existed. He asked for them back: "get them back to where they were for my
// template."
//
// Leaving the guard in would have made that restoration cosmetic. Every Ekahau
// project already contains those three types, so the guard would skip them on
// every project he applied the template to and his colours would never land.
//
// The reporting machinery below (`kept`, `keptPhrase`) is left in place on
// purpose: if he does want the standard set protected again, re-adding the
// skip is one line and the message that explains it is already written.
function mergeTemplateTypes(newTypes, opts) {
  const fromDefaults = !!(opts && opts.fromDefaults);
  const where = new Map();
  wallTypes.forEach((wt, i) => { const k = matchKey(wt); if (k !== null) where.set(k, i); });

  let added = 0, updated = 0;
  const kept = [];
  const claimed = [];
  (newTypes || []).forEach(src => {
    const copy = JSON.parse(JSON.stringify(src));
    const key = matchKey(copy);
    const at = key === null ? undefined : where.get(key);
    if (at === undefined) {
      // Wall segments find their type by id, so two types sharing one leaves
      // the drawing ambiguous. A template captured from another project can
      // carry an id this project already gives a different type.
      let id = preserveId(src);
      if (wallTypes.some(w => w.id === id)) id = crypto.randomUUID();
      copy.id = id;
      wallTypes.push(copy);
      if (key !== null) where.set(key, wallTypes.length - 1);
      added++;
    } else {
      const have = wallTypes[at];
      copy.id = have.id;
      wallTypes[at] = copy;
      updated++;
    }
    if (copy.keybindNumber >= 1 && copy.keybindNumber <= 9) {
      claimed.push([copy.keybindNumber, copy]);
    }
  });

  // A shortcut can only belong to one type. Where the template claims a number
  // an untouched type was holding, the template wins and the old one loses the
  // binding rather than the two silently colliding.
  claimed.forEach(([num, owner]) => {
    wallTypes.forEach(wt => {
      if (wt.keybindNumber === num && wt !== owner) delete wt.keybindNumber;
    });
  });

  return { added, updated, kept };
}
let editingIndex = -1;
let openMenuIndex = -1;

// Read the saved preferences once, and migrate anything still in this browser.
// Nothing is rendered until a project is opened, so the brief window before
// this resolves costs nothing; syncUnitToggleUI() runs again when it lands.
loadWallsPrefs();

/* The default template and the units are set in a panel over this page. Re-read
   them when it reports a save, so the Template bar's note and the unit toggle
   are right without reloading - and without disturbing the project in the
   editor, which is the reason the panel exists. */
if (window.WD && WD.onSettingsChanged) {
  WD.onSettingsChanged(function () {
    return loadWallsPrefs()
      .then(() => { try { syncUnitToggleUI(); } catch (e) {} })
      .then(() => refreshTemplateBar())
      .catch(() => {});
  });
}

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');

dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('dragover', e => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', e => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  // Dropped and browsed files carry no path, so any folder the server was
  // remembering no longer describes this project.
  _openedFromDisk = false;
  if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', e => {
  _openedFromDisk = false;
  if (e.target.files.length) loadFile(e.target.files[0]);
});

function loadNewFile() {
  fileInput.value = '';
  fileInput.click();
}

async function loadFile(file) {
  if (!file.name.endsWith('.esx')) {
    showToast('Not an .esx file');
    return;
  }
  try {
    const data = await file.arrayBuffer();
    esxZip = await JSZip.loadAsync(data);
    _auditAccepted = new Set();
    fileName = file.name;

    await ensureEkahauDefaultsLoaded();
    await loadSegmentCounts();

    const wtFile = esxZip.file('wallTypes.json');
    if (wtFile) {
      const wtJson = JSON.parse(await wtFile.async('string'));
      wallTypes = wtJson.wallTypes || [];
      _originalIdMap = {};
      wallTypes.forEach(wt => { if (wt.key && wt.id) _originalIdMap[wt.key] = wt.id; });
    } else {
      wallTypes = [];
      if (_ekahauDefaults) {
        wallTypes = _ekahauDefaults.wallTypes.map(wt => ({
          ...JSON.parse(JSON.stringify(wt)),
          id: crypto.randomUUID(),
        }));
        showToast('No wall types found — loaded Ekahau Defaults (' + wallTypes.length + ' types)', 'success');
      } else {
        showToast('No wall types in this project — starting empty', 'success');
      }
    }

    await loadAreaTypes();

    dropzone.style.display = 'none';
    document.getElementById('dzTopbar').style.display = 'none';
    document.getElementById('editor').classList.add('active');
    document.getElementById('fileBadge').textContent = fileName;
    document.getElementById('fileBadge').title = fileName + '  —  click to open another .esx';
    document.getElementById('fileBadge').style.display = 'inline';
    renderAll();
    tryAutoApply();
  } catch (err) {
    showToast('Error reading file: ' + err.message);
    console.error(err);
  }
}

function getKeybindMap() {
  const map = {};
  wallTypes.forEach(wt => {
    if (wt.keybindNumber >= 1 && wt.keybindNumber <= 9) {
      map[wt.keybindNumber] = wt;
    }
  });
  return map;
}

function assignKeybind(wallIndex, num) {
  if (num) {
    wallTypes.forEach(wt => {
      if (wt.keybindNumber === num) delete wt.keybindNumber;
    });
    wallTypes[wallIndex].keybindNumber = num;
  } else {
    delete wallTypes[wallIndex].keybindNumber;
  }
  renderAll();
}

function clearKeybind(num) {
  wallTypes.forEach(wt => {
    if (wt.keybindNumber === num) delete wt.keybindNumber;
  });
  renderAll();
}

// ---------------------------------------------------------------- audit ---
// Wall types whose name states a height the file does not carry.
//
// This started out reporting anything that stands on the floor and was modelled
// to the ceiling, and it was wrong twice over. Auto is the correct default and
// an explicit height is the exception he sets deliberately - so Auto is never
// the finding. And Ekahau ships "Shelf, Warehouse" on Auto, so every freshly
// imported project was asked about it on the way in: the shipped state, queried
// as though someone had chosen it.
//
// What is left is a contradiction rather than an assumption. A type called
// "Warehouse Rack Wall - 16ft" with no upperEdge has a name asserting something
// the data does not back up, and one of the two is wrong. That is worth a line.
// Being on Auto is not.
//
// The rule lives in tools/wall_audit.py and is reached over /api/walls/audit,
// rather than being written a second time in JavaScript. One implementation is
// the whole point: a wall-type rule that existed twice in this codebase once
// had the Report printing a hex code where the Labeler printed a colour name,
// and only one of them got fixed.
let _auditFindings = [];
// Wall types he has told us really do run to the deck. Held for this project
// only: the answer is about a building, so opening another one asks again.
let _auditAccepted = new Set();

async function refreshWallAudit() {
  const panel = document.getElementById('wallAudit');
  if (!panel) return;
  if (!esxZip || !wallTypes.length) {
    _auditFindings = [];
    panel.hidden = true;
    return;
  }
  try {
    const r = await fetch('/api/walls/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
      body: JSON.stringify({ wallTypes, segmentCounts: _segmentCounts })
    });
    const d = await r.json();
    _auditFindings = (d && d.findings) || [];
  } catch (e) {
    _auditFindings = [];          // never block the editor on the check
  }
  renderWallAudit();
}

function renderWallAudit() {
  const panel = document.getElementById('wallAudit');
  if (!panel) return;
  const shown = _auditFindings.filter(f => !_auditAccepted.has(f.wallTypeId));
  if (!shown.length) { panel.hidden = true; panel.innerHTML = ''; return; }

  const n = shown.length;
  panel.hidden = false;
  // What is left to report is a contradiction, not a question about the
  // building, so this states what it found rather than asking him to adjudicate.
  panel.innerHTML =
    `<div class="wall-audit-head">${n === 1
        ? 'A wall type names a height it does not have'
        : `${n} wall types name a height they do not have`}</div>`
    + `<div class="wall-audit-why">Auto is the default and is usually right — `
    + `it models a type floor to ceiling, and nothing here is flagged for being `
    + `on it. ${n === 1 ? 'This one is' : 'These are'} flagged because the name `
    + `states a height the file does not carry, so the two disagree. Setting it `
    + `uses the height the name already gives.</div>`
    + shown.map(f => {
        const i = wallTypes.findIndex(w => w.id === f.wallTypeId);
        const ft = f.suggestedFt;
        return `<div class="wall-audit-row">`
          + `<span class="wall-audit-name">${esc(f.wallType)}</span>`
          + `<span class="wall-audit-detail">${f.segments} segment${f.segments === 1 ? '' : 's'}`
          + ` &middot; name says ${ft ? ft + ' ft' : 'a height'} &middot; none set</span>`
          + `<span class="wall-audit-spacer"></span>`
          + (ft ? `<button class="btn btn-sm btn-primary" data-action="call" data-fn="applyAuditHeight" data-arg="${WD.escAttr(f.wallTypeId)}"`
                  + ` title="${escAttr(f.why)}">Set to ${ft} ft</button>` : '')
          + (i >= 0 ? `<button class="btn btn-sm" data-action="call" data-fn="openEditModal" data-arg-json="${i}">Edit&hellip;</button>` : '')
          + `<button class="btn btn-sm" data-action="call" data-fn="dismissAuditFinding" data-arg="${WD.escAttr(f.wallTypeId)}"`
          + ` title="Leave it on Auto and stop mentioning it">Leave as is</button>`
          + `</div>`;
      }).join('');
}

// "Leave as is" is a real answer, not a way of hiding the question. The type
// stays on Auto and the row goes away for as long as this project is open.
// Nothing is written to the file, because there is nothing to write: Auto is
// already what it says, and the name is his to keep or rename.
function dismissAuditFinding(wallTypeId) {
  _auditAccepted.add(wallTypeId);
  const f = _auditFindings.find(x => x.wallTypeId === wallTypeId);
  if (f) showToast(`${f.wallType} left on Auto`, 'success');
  renderWallAudit();
}

// Applying the suggestion writes the height onto the type, the same field the
// editor writes. Nothing is saved to disk here - it lands in the .esx when he
// saves, like every other change on this page.
function applyAuditHeight(wallTypeId) {
  const f = _auditFindings.find(x => x.wallTypeId === wallTypeId);
  const i = wallTypes.findIndex(w => w.id === wallTypeId);
  if (!f || i < 0 || !f.suggestedM) return;
  wallTypes[i].lowerEdge = wallTypes[i].lowerEdge || 0;
  wallTypes[i].upperEdge = f.suggestedM;
  showToast(`${wallTypes[i].name} now stops at ${f.suggestedFt} ft `
            + `(${f.segments} segment${f.segments === 1 ? '' : 's'}) — save to keep it`,
            'success');
  renderAll();
}

// ------------------------------------------------------------ copies ---
// One name is one wall type. A project can hold the same type more than once:
// Ekahau names a copy "Window, Thick(Copy)", Clone below names it
// "Window, Thick (Copy)", and applying a template can add a type beside one
// with the same name. Each has its own id and walls are drawn against an id, so
// the copies split a type's walls and each shows as its own card.
//
// This is the one definition of "the same type" - Visual Swap reads it too, so
// the cards here and the lists there agree. Ignored: case, spacing, and any
// trailing "(Copy)" (repeated, or "(Copy 2)"). Only a *trailing* one, so a name
// that merely contains the word is left alone. A type with no name or no id is
// never merged with anything.
const COPY_TAIL = /(?:\s*\(copy(?:\s*\d+)?\))+\s*$/i;

function wallTypeBaseName(name) {
  const n = String(name || '').trim();
  return n.replace(COPY_TAIL, '').trim() || n;
}

function wallTypeIsCopy(wt) {
  return COPY_TAIL.test(String((wt && wt.name) || '').trim());
}

function wallTypeNameKey(wt) {
  return wallTypeBaseName(wt && wt.name).replace(/\s+/g, ' ').toLowerCase();
}

// The groups of wall types that are one type, each with the one to keep: the
// original if the project has it, otherwise the one most walls already use,
// then a type Ekahau ships, then the project's order. Pure - counts is a map of
// type id to drawn walls.
function findCopyGroups(types, counts) {
  const byName = new Map();
  (types || []).forEach(w => {
    const k = wallTypeNameKey(w);
    if (!k || !w.id) return;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(w);
  });
  const used = w => (counts && counts[w.id]) || 0;
  const notStock = w => (typeof _ekahauDefaultKeys !== 'undefined' && _ekahauDefaultKeys
    && _ekahauDefaultKeys.has(w.key)) ? 0 : 1;
  const out = [];
  byName.forEach(list => {
    if (list.length < 2) return;
    const keep = list.slice().sort((a, b) =>
      (wallTypeIsCopy(a) ? 1 : 0) - (wallTypeIsCopy(b) ? 1 : 0)
      || used(b) - used(a) || notStock(a) - notStock(b))[0];
    out.push({ keep, copies: list.filter(w => w !== keep), name: wallTypeBaseName(keep.name) });
  });
  out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return out;
}

function renderWallCopies() {
  const panel = document.getElementById('wallCopies');
  if (!panel) return;
  const groups = esxZip ? findCopyGroups(wallTypes, _segmentCounts) : [];
  if (!groups.length) { panel.hidden = true; panel.innerHTML = ''; return; }

  const n = groups.reduce((t, g) => t + g.copies.length, 0);
  const walls = c => { const k = segmentsUsing(c); return k + ' wall' + (k === 1 ? '' : 's'); };
  panel.hidden = false;
  panel.innerHTML =
    `<div class="wall-audit-head">${n === 1
        ? 'A wall type is a copy of another'
        : `${n} wall types are copies of another`}</div>`
    + `<div class="wall-audit-why">A copy has its own id, so the walls drawn with it `
    + `are counted apart from the original's and it shows as a card of its own. `
    + `Merging moves the walls on each copy to the type that is kept and removes `
    + `the copy; the kept type keeps its own colour and settings. Nothing is `
    + `written to the project until you save it.</div>`
    + groups.map(g => `<div class="wall-audit-row">`
        + `<span class="wall-audit-name">${esc(g.name)}</span>`
        + `<span class="wall-audit-detail">keeps ${esc(g.keep.name)} (${esc(walls(g.keep))})`
        + ` &middot; removes ${g.copies.map(c => `${esc(c.name)} (${esc(walls(c))})`).join(', ')}</span>`
        + `<span class="wall-audit-spacer"></span>`
        + `<button class="btn btn-sm" data-action="call" data-fn="mergeWallTypeCopies" data-arg="${WD.escAttr(g.keep.id)}">Merge</button>`
        + `</div>`).join('')
    + (groups.length > 1
        ? `<div class="wall-audit-row"><span class="wall-audit-spacer"></span>`
          + `<button class="btn btn-sm btn-primary" data-action="call" data-fn="mergeWallTypeCopies">Merge all</button></div>`
        : '');
}

// Move the walls on each copy to the type that is kept, then remove the copy.
// keepId limits it to one group; with none it merges every group. It asks first
// and names every type it will remove, with its wall count, because removing a
// type is not undone in this window - but nothing reaches the project file
// until it is saved, and the file on disk is still the other copy.
//
// Segments are read and rewritten before any type is removed: a project whose
// walls cannot be read merges nothing, rather than removing types and leaving
// walls pointing at ids that no longer exist.
async function mergeWallTypeCopies(keepId) {
  if (!esxZip) return;
  await loadSegmentCounts();
  const groups = findCopyGroups(wallTypes, _segmentCounts)
    .filter(g => !keepId || g.keep.id === keepId);
  if (!groups.length) return;

  let doc = null;
  const file = esxZip.file('wallSegments.json');
  if (file) {
    try { doc = JSON.parse(await file.async('string')); }
    catch (e) {
      showToast('Could not read this project’s walls — nothing was merged');
      return;
    }
  }

  const removing = groups.reduce((t, g) => t + g.copies.length, 0);
  const walls = c => { const k = segmentsUsing(c); return k + ' wall' + (k === 1 ? '' : 's'); };
  const msg = `Merge ${removing} cop${removing === 1 ? 'y' : 'ies'} into `
    + `${groups.length} wall type${groups.length === 1 ? '' : 's'}?\n\n`
    + groups.map(g => `Keep "${g.name}" (${walls(g.keep)})\n`
        + g.copies.map(c => `   remove "${c.name}" (${walls(c)})`).join('\n')).join('\n\n')
    + `\n\nWalls on a removed type move to the one kept, which keeps its own `
    + `colour and settings. Nothing is written to the project until you save it.`;
  if (!confirm(msg)) return;

  const toKeep = new Map();
  groups.forEach(g => g.copies.forEach(c => toKeep.set(c.id, g.keep.id)));

  let moved = 0;
  if (doc && Array.isArray(doc.wallSegments)) {
    doc.wallSegments.forEach(seg => {
      const f = 'wallTypeId' in seg ? 'wallTypeId' : ('wallType' in seg ? 'wallType' : null);
      const to = f && toKeep.get(seg[f]);
      if (to) { seg[f] = to; moved++; }
    });
    if (moved) esxZip.file('wallSegments.json', JSON.stringify(doc, null, 2));
  }

  // A kept type that is itself a copy (the original is not in the project)
  // reads as the original's name from here on.
  groups.forEach(g => { if (wallTypeIsCopy(g.keep)) g.keep.name = g.name; });
  wallTypes = wallTypes.filter(w => !toKeep.has(w.id));

  await loadSegmentCounts();
  renderAll();
  showToast(`Merged ${removing} cop${removing === 1 ? 'y' : 'ies'} — `
    + `${moved} wall${moved === 1 ? '' : 's'} moved — save to keep it`, 'success');
}

function renderAll() {
  renderHotkeyPanel();
  renderList();
  refreshWallAudit();
  renderWallCopies();
  renderWillWrite();
  renderAreaPanel();
}

// ------------------------------------------------- attenuation areas ---
async function areaPresetCall(action, body) {
  const r = await fetch('/api/walls/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
    body: JSON.stringify(body || {}),
  });
  return r.json();
}

async function refreshAreaPresets() {
  try {
    const res = await areaPresetCall('area_presets');
    if (res && res.ok !== false && Array.isArray(res.presets)) areaPresets = res.presets;
  } catch (e) { /* the tab says the presets could not be read */ }
}

async function loadAreaTypes() {
  areaMember = WDAreas.findMember(Object.keys(esxZip.files));
  areaDoc = null; areaKey = null; areaTypes = []; areaDirty = false;
  areaEditing = -1; areaUsage = {}; areaUsageKnown = false;
  if (areaMember) {
    try {
      const doc = JSON.parse(await esxZip.file(areaMember).async('string'));
      const key = WDAreas.listKey(doc);
      if (key) { areaDoc = doc; areaKey = key; areaTypes = doc[key]; }
    } catch (e) { /* unreadable: the panel says it cannot add */ }
  }
  // Which types the drawn areas use. No areas file means none are drawn; one
  // that cannot be read means we cannot say, and Delete says so rather than
  // guess - a type deleted from under a drawn area is not something to risk.
  const drawn = Object.keys(esxZip.files).find(n => /^attenuationAreas\.json$/i.test(n));
  if (!drawn) areaUsageKnown = true;
  else {
    try {
      const doc = JSON.parse(await esxZip.file(drawn).async('string'));
      const key = WDAreas.listKey(doc);
      (key ? doc[key] : []).forEach(a => {
        const id = a && a.attenuationAreaTypeId;
        if (id) areaUsage[id] = (areaUsage[id] || 0) + 1;
      });
      areaUsageKnown = !!key;
    } catch (e) { areaUsageKnown = false; }
  }
  if (!areaPresets.length) await refreshAreaPresets();
}

// Why Add is unavailable, or '' when it is. The control stays visible and says
// why instead of failing after the click.
function areaProjectBlock() {
  if (!esxZip) return 'Open a project first.';
  if (!areaDoc) return 'This project has no readable attenuationAreaTypes.json.';
  if (!areaTypes.some(WDAreas.usableShape)) return WDAreas.noShapeError(areaTypes);
  return '';
}

function areaBlockReason() {
  if (!areaPresets.length) return 'The presets file could not be read.';
  return areaProjectBlock();
}

function switchWallsTab(which) {
  const areas = which === 'areas';
  document.getElementById('wallsBody').hidden = areas;
  document.getElementById('areasBody').hidden = !areas;
  [['tabWalls', !areas], ['tabAreas', areas]].forEach(([id, on]) => {
    const t = document.getElementById(id);
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

// Stored per metre; shown per foot, which is how the loss is measured on site.
const perFt = v => Math.round(v * WDAreas.FT_M * 100) / 100;
const ftOf = m => Math.round(m / WDAreas.FT_M * 10) / 10;

function areaCard(name, color, meta, actions) {
  return `
    <div class="area-card" style="--wall-color:${escAttr(safeColor(color))}">
      <div class="wall-swatch"></div>
      <div class="wall-info">
        <div class="wall-name-row"><span class="wall-name">${esc(name)}</span></div>
        <div class="wall-meta">${meta}</div>
      </div>
      ${actions ? `<div class="wall-actions">${actions}</div>` : ''}
    </div>`;
}

// Why Delete is unavailable for this type, or '' when it is allowed.
function areaDeleteBlock(t) {
  if (!areaUsageKnown) return 'Could not read which drawn areas use this type.';
  const n = areaUsage[t && t.id] || 0;
  return n
    ? n + ' drawn area' + (n === 1 ? ' uses' : 's use') + ' this type. Delete or '
      + 'retype them in Ekahau first.'
    : '';
}

function renderAreaPanel() {
  const presets = document.getElementById('areaPresets');
  if (!presets) return;
  const projectWhy = areaProjectBlock();
  presets.innerHTML = areaPresets.map((p, i) => {
    const a = p.attenuationDbPerFt;
    const have = areaTypes.some(t => String(t && t.name || '').trim().toLowerCase()
      === p.name.toLowerCase());
    const top = p.upperEdgeFt == null ? 'ceiling' : esc(p.upperEdgeFt) + ' ft';
    const add = `<button class="btn btn-sm wall-act" data-action="call" data-fn="addOneAreaPreset"
        data-arg-json="${i}"${projectWhy ? ' disabled' : ''}
        title="${escAttr(projectWhy || 'Add this preset to the project')}">Add</button>`;
    const remove = p.builtin ? '' : `<button class="btn btn-sm wall-act btn-danger"
        data-action="call" data-fn="removeAreaPreset" data-arg-json="${i}"
        title="Remove this preset from the ones you kept. Projects that already have it are not changed.">Remove</button>`;
    return areaCard(p.name, p.color,
      `<span><span class="label">2.4:</span> ${esc(a.TWO)}</span>`
      + `<span><span class="label">5:</span> ${esc(a.FIVE)}</span>`
      + `<span><span class="label">6:</span> ${esc(a.SIX)}</span>`
      + `<span><span class="label">edges:</span> ${esc(p.lowerEdgeFt)}–${top}</span>`
      + `<span class="label">${p.builtin ? 'built in' : 'kept by you'}</span>`
      + (have ? '<span class="label">in this project</span>' : ''),
      add + remove);
  }).join('');

  document.getElementById('areaList').innerHTML = areaTypes.length
    ? areaTypes.map((t, i) => {
      const by = {};
      (t.propagationProperties || []).forEach(p => { by[p.band] = p.attenuationFactor; });
      const att = b => by[b] == null ? '—' : perFt(by[b]);
      const lo = Number.isFinite(t.lowerEdge) ? ftOf(t.lowerEdge) : '?';
      const hi = Number.isFinite(t.upperEdge) ? ftOf(t.upperEdge) : 'ceiling';
      const used = areaUsage[t.id] || 0;
      const delWhy = areaDeleteBlock(t);
      const actions = `<button class="btn btn-sm wall-act" data-action="call" data-fn="editAreaType"
          data-arg-json="${i}" title="Change this attenuation area's name, colour, edges or loss">Edit</button>
        <button class="btn btn-sm wall-act" data-action="call" data-fn="keepAreaPreset"
          data-arg-json="${i}" title="Keep this as a preset of your own, available in every project">Keep as preset</button>
        <button class="btn btn-sm wall-act btn-danger" data-action="call" data-fn="deleteAreaType"
          data-arg-json="${i}"${delWhy ? ' disabled' : ''}
          title="${escAttr(delWhy || 'Remove this attenuation area type from the project')}">Delete</button>`;
      return areaCard(t.name, t.color,
        `<span><span class="label">2.4:</span> ${esc(att('TWO'))}</span>`
        + `<span><span class="label">5:</span> ${esc(att('FIVE'))}</span>`
        + `<span><span class="label">6:</span> ${esc(att('SIX'))}</span>`
        + `<span><span class="label">edges:</span> ${esc(lo)}–${esc(hi)}${hi === 'ceiling' ? '' : ' ft'}</span>`
        + (areaUsageKnown ? `<span><span class="label">drawn:</span> ${esc(used)}</span>` : ''),
        actions);
    }).join('')
    : '<p class="pb-lead">This project has no attenuation area types yet.</p>';

  document.getElementById('areaCount').textContent = areaTypes.length
    + ' area type' + (areaTypes.length === 1 ? '' : 's');
  const why = areaBlockReason();
  document.getElementById('areaAddBtn').disabled = !!why;
  document.getElementById('areaNewBtn').disabled = !!projectWhy;
  const note = document.getElementById('areaNote');
  note.textContent = projectWhy || why;
  note.classList.toggle('is-missing', !!(projectWhy || why) && !!esxZip);
}

function showAreaDialog(title, button) {
  document.getElementById('aTitle').textContent = title;
  document.getElementById('aSaveBtn').textContent = button;
  const err = document.getElementById('aError');
  err.hidden = true; err.textContent = '';
  document.getElementById('areaModal').classList.add('active');
  document.getElementById('aName').focus();
}

function openAreaModal() {
  if (areaProjectBlock()) return;
  areaEditing = -1;
  document.getElementById('aName').value = '';
  document.getElementById('aColor').value = '#808080';
  document.getElementById('aLower').value = '0';
  document.getElementById('aUpper').value = '';
  ['aTwo', 'aFive', 'aSix'].forEach(id => { document.getElementById(id).value = '1'; });
  showAreaDialog('Add Attenuation Area', 'Add');
}

function editAreaType(i) {
  const t = areaTypes[i];
  if (!t) return;
  areaEditing = i;
  const spec = WDAreas.typeToSpec(t);
  const show = v => (v === null || v === undefined ? '' : String(v));
  document.getElementById('aName').value = spec.name;
  document.getElementById('aColor').value = /^#[0-9a-fA-F]{6}$/.test(spec.color) ? spec.color : '#808080';
  document.getElementById('aLower').value = show(spec.lowerEdgeFt);
  document.getElementById('aUpper').value = show(spec.upperEdgeFt);
  document.getElementById('aTwo').value = show(spec.attenuationDbPerFt.TWO);
  document.getElementById('aFive').value = show(spec.attenuationDbPerFt.FIVE);
  document.getElementById('aSix').value = show(spec.attenuationDbPerFt.SIX);
  showAreaDialog('Edit Attenuation Area', 'Save');
}

function closeAreaModal() {
  document.getElementById('areaModal').classList.remove('active');
}

// An empty box is "not given", never zero: an empty upper edge means Auto.
function areaNumber(id) {
  const raw = document.getElementById(id).value.trim();
  return raw === '' ? null : Number(raw);
}

function areaFormSpec() {
  return {
    name: document.getElementById('aName').value,
    color: document.getElementById('aColor').value,
    lowerEdgeFt: areaNumber('aLower'),
    upperEdgeFt: areaNumber('aUpper'),
    attenuationDbPerFt: {
      TWO: areaNumber('aTwo'), FIVE: areaNumber('aFive'), SIX: areaNumber('aSix'),
    },
  };
}

function areaChanged(types, message) {
  areaTypes = types;
  areaDoc[areaKey] = areaTypes;
  areaDirty = true;
  showToast(message + ' Save the .esx to keep it.', 'success');
  renderAll();
}

function saveAreaType() {
  const spec = areaFormSpec();
  const editing = areaEditing >= 0;
  const plan = editing
    ? WDAreas.updateType(areaTypes, areaEditing, spec)
    : WDAreas.addType(areaTypes, spec, () => crypto.randomUUID());
  if (plan.error) {
    const err = document.getElementById('aError');
    err.textContent = plan.error;
    err.hidden = false;
    return;
  }
  closeAreaModal();
  if (editing && !plan.changed) {
    showToast('Nothing changed on ' + spec.name.trim(), 'success');
    return;
  }
  areaChanged(plan.types, (editing ? 'Updated ' : 'Added ') + spec.name.trim() + '.');
}

function deleteAreaType(i) {
  const t = areaTypes[i];
  if (!t) return;
  const why = areaDeleteBlock(t);
  if (why) { showToast(why, 'error'); return; }
  if (!confirm('Remove "' + (t.name || 'this attenuation area') + '" from this project? '
    + 'No drawn area uses it. Nothing is written until you save the .esx.')) return;
  const next = areaTypes.slice();
  next.splice(i, 1);
  areaChanged(next, 'Removed ' + (t.name || 'the attenuation area') + '.');
}

function applyAreaPresets(list) {
  if (areaProjectBlock()) return;
  const plan = WDAreas.addPresets(areaTypes, list, () => crypto.randomUUID());
  const changed = plan.added.length + plan.updated.length;
  if (!changed) { showToast('Those attenuation areas are already in this project', 'success'); return; }
  const bits = [];
  if (plan.added.length) bits.push('added ' + plan.added.join(', '));
  if (plan.updated.length) bits.push('updated ' + plan.updated.join(', '));
  areaChanged(plan.types, bits.join('; ') + '.');
}

function addAreaPresets() {
  if (areaBlockReason()) return;
  applyAreaPresets(areaPresets);
}

function addOneAreaPreset(i) {
  if (areaPresets[i]) applyAreaPresets([areaPresets[i]]);
}

// Keeping and removing presets go through the server: they live in the user
// directory, not in the project and not in any wall template.
async function keepAreaPreset(i) {
  const made = WDAreas.presetFromType(areaTypes[i]);
  if (made.error) { showToast(made.error, 'error'); return; }
  try {
    const res = await areaPresetCall('area_preset_save', { preset: made.preset });
    if (!res || res.ok === false) { showToast((res && res.error) || 'Could not keep that preset.', 'error'); return; }
    areaPresets = res.presets || areaPresets;
    showToast('Kept "' + made.preset.name + '" as a preset. It is on this tab in every project.', 'success');
    renderAll();
  } catch (e) {
    showToast('Could not keep that preset: ' + e, 'error');
  }
}

async function removeAreaPreset(i) {
  const p = areaPresets[i];
  if (!p || p.builtin) return;
  if (!confirm('Remove the preset "' + p.name + '"? Projects that already have it are not changed.')) return;
  try {
    const res = await areaPresetCall('area_preset_delete', { name: p.name });
    if (!res || res.ok === false) { showToast((res && res.error) || 'Could not remove that preset.', 'error'); return; }
    areaPresets = res.presets || areaPresets;
    showToast('Removed the preset "' + p.name + '".', 'success');
    renderAll();
  } catch (e) {
    showToast('Could not remove that preset: ' + e, 'error');
  }
}

/* The footer says what Save will write, beside the button that writes it -
   the promise the workbench footer makes in every tool that has one. */
function willWriteText(name, types, areaCount) {
  if (!name) return '';
  const keyed = types.filter(wt => wt.keybindNumber >= 1 && wt.keybindNumber <= 9).length;
  const areas = areaCount == null ? '' : ', ' + areaCount + ' attenuation area type'
    + (areaCount === 1 ? '' : 's');
  return 'Saves ' + name.replace('.esx', '_modified.esx') + ' with ' + types.length
    + ' wall type' + (types.length === 1 ? '' : 's') + areas + ' and ' + keyed
    + ' shortcut' + (keyed === 1 ? '' : 's') + '. Your file is not changed.';
}

function renderWillWrite() {
  const note = document.getElementById('wallsWillWrite');
  if (note) note.textContent = willWriteText(fileName, wallTypes, areaDirty ? areaTypes.length : null);
}

function renderHotkeyPanel() {
  const container = document.getElementById('hotkeySlots');
  const map = getKeybindMap();

  let html = '';
  for (let n = 1; n <= 9; n++) {
    const wt = map[n];
    if (wt) {
      html += `
        <div class="hotkey-slot"
             style="--slot-color:${escAttr(safeColor(wt.color))}"
             draggable="true"
             title="Drag to move this shortcut to another slot"
             data-slot="${n}"
             data-action-dragstart="call" data-fn-dragstart="onSlotDragStart"
             data-action-dragend="call" data-fn-dragend="onSlotDragEnd"
             data-action-dragover="call" data-fn-dragover="onSlotDragOver"
             data-action-dragleave="call" data-fn-dragleave="onSlotDragLeave"
             data-action-drop="call" data-fn-drop="onSlotDrop"
             data-arg-event="1" data-arg-this="1">
          <span class="hotkey-swatch"></span>
          <div class="hotkey-num">${n}</div>
          <div class="hotkey-name">${esc(wt.name)}</div>
          <button class="hotkey-clear" data-action="call" data-fn="clearKeybind" data-arg-json="${n}" title="Remove shortcut">&times;</button>
        </div>`;
    } else {
      html += `
        <div class="hotkey-slot"
             data-slot="${n}"
             data-action-dragover="call" data-fn-dragover="onSlotDragOver"
             data-action-dragleave="call" data-fn-dragleave="onSlotDragLeave"
             data-action-drop="call" data-fn-drop="onSlotDrop"
             data-arg-event="1" data-arg-this="1">
          <div class="hotkey-num">${n}</div>
          <div class="hotkey-empty">drag here</div>
          <div></div>
        </div>`;
    }
  }
  container.innerHTML = html;
}

function heightBadge(wt) {
  const upper = parseFloat(wt && wt.upperEdge);
  if (!Number.isFinite(upper) || upper <= 0) {
    return '<span class="wall-height-badge" title="Modelled floor to ceiling">Auto</span>';
  }
  const lower = parseFloat(wt.lowerEdge) || 0;
  const u = heightUnitLabel();
  const range = lower > 0
    ? `${fmtHeight(mToHeight(lower))}–${fmtHeight(mToHeight(upper))}`
    : `${fmtHeight(mToHeight(upper))}`;
  return `<span class="wall-height-badge is-limited" title="Stops short of the ceiling">` +
         `${esc(range)} ${esc(u)}</span>`;
}

function renderWallCard(wt, i) {
  const bands = wt.propagationProperties || [];
  const getBand = (name) => bands.find(b => b.band === name) || {};
  const two = getBand('TWO');
  const five = getBand('FIVE');
  const six = getBand('SIX');
  const att2 = two.attenuationFactor ?? '—';
  const att5 = five.attenuationFactor ?? '—';
  const att6 = six.attenuationFactor ?? '—';
  // A number whatever the file holds: it is written into markup below.
  const kb = Number(wt.keybindNumber) || 0;
  const kbBadge = kb ? `<span class="wall-keybind-badge">[${kb}]</span>` : '';

  /* The button carries the answer, not just the verb.

     It said "Shortcut", and he asked what it was - "wth is shortcut button in
     quick walls?" - which is fair, because the word covers a desktop shortcut,
     a saved filter and a keyboard binding equally well, and none of them was
     ruled out by the label. A label is not automatically self-explanatory; the
     test is whether somebody who has not used it knows what it does, and he
     built this tool.

     So it reads `Key 3` where a key is assigned and `Set key` where none is,
     which answers "what does this do" and "what is it set to" in the same
     glance - and makes the row readable without clicking anything. */
  const kbLabel = kb ? `Key ${kb}` : 'Set key';
  const kbTitle = kb
    ? `Ekahau keyboard shortcut ${kb}. While drawing walls in Ekahau AI Pro, `
      + `press ${kb} to pick this wall type. Click to change it or clear it.`
    : 'No keyboard shortcut yet. Assign 1-9 and that key picks this wall type '
      + 'while you draw in Ekahau AI Pro. Saved in the .esx, so it travels '
      + 'with the project.';

  return `
    <div class="wall-card" draggable="true"
         style="--wall-color:${escAttr(safeColor(wt.color))}"
         data-card-index="${i}"
         data-action-dragstart="call" data-fn-dragstart="onCardDragStart"
         data-action-dragend="call" data-fn-dragend="onCardDragEnd"
         data-arg-event="1" data-arg-this="1">
      <div class="wall-swatch"></div>
      <div class="wall-info">
        <div class="wall-name-row">
          <span class="wall-name">${esc(wt.name)}</span>
          ${kbBadge}
        </div>
        <div class="wall-meta">
          <span><span class="label">2.4:</span> ${esc(att2)}</span>
          <span><span class="label">5:</span> ${esc(att5)}</span>
          <span><span class="label">6:</span> ${esc(att6)}</span>
          <span><span class="label">thick:</span> ${esc(fmtThickness(mToDisplay(parseFloat(wt.thickness) || 0)))}${unitLabel()}</span>
          ${heightBadge(wt)}
        </div>
      </div>
      <div class="wall-actions">
        <button class="btn btn-sm wall-act${kb ? ' is-bound' : ''}"
                data-wall-index="${i}" data-action="call" data-fn="showKeybindMenu"
                data-arg-event="1" data-arg-this="1"
                title="${escAttr(kbTitle)}">${kbLabel}</button>
        <button class="btn btn-sm wall-act" data-action="call" data-fn="openEditModal" data-arg-json="${i}"
                title="Change this wall type's name, colour, thickness, height or attenuation">Edit</button>
        <button class="btn btn-sm wall-act" data-action="call" data-fn="cloneWall" data-arg-json="${i}"
                title="${escAttr(`Start a new wall type copied from this one. It opens the editor with the name set to “${wt.name} (Copy)” and no keyboard shortcut; nothing is added until you press Add.`)}">Clone</button>
        <button class="btn btn-sm wall-act btn-danger" data-action="call" data-fn="deleteWall" data-arg-json="${i}"
                title="Remove this wall type from the list">Delete</button>
      </div>
    </div>`;
}

function renderList() {
  const list = document.getElementById('wallList');
  const sorted = [...wallTypes].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }));
  document.getElementById('wallCount').textContent = wallTypes.length + ' wall type' + (wallTypes.length !== 1 ? 's' : '');

  if (!_ekahauDefaultKeys) {


    list.innerHTML = sorted.map(wt => renderWallCard(wt, wallTypes.indexOf(wt))).join('');
    ensureEkahauDefaultsLoaded().then(() => { if (_ekahauDefaultKeys) renderList(); });
    return;
  }

  const standard = sorted.filter(wt => _ekahauDefaultKeys.has(wt.key));
  const custom = sorted.filter(wt => !_ekahauDefaultKeys.has(wt.key));

  let html = '';
  if (standard.length) {
    html += `<div class="wall-group-header">Standard Ekahau</div>`;
    html += standard.map(wt => renderWallCard(wt, wallTypes.indexOf(wt))).join('');
  }
  if (custom.length) {
    html += `<div class="wall-group-header">Custom Walls</div>`;
    html += custom.map(wt => renderWallCard(wt, wallTypes.indexOf(wt))).join('');
  }

  list.innerHTML = html;
}

let dragCardIndex = -1;
let dragSlotNum = -1;

function onCardDragStart(e, el) {
  const i = Number(el.dataset.cardIndex);
  dragCardIndex = i;
  el.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', i.toString());
}

function onCardDragEnd(e, el) {
  dragCardIndex = -1;
  document.querySelectorAll('.wall-card').forEach(c => c.classList.remove('dragging'));
  document.querySelectorAll('.hotkey-slot').forEach(s => s.classList.remove('dragover'));
}

function onSlotDragStart(e, el) {
  const num = Number(el.dataset.slot);
  dragSlotNum = num;
  el.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'slot:' + num);
}

function onSlotDragEnd(e, el) {
  dragSlotNum = -1;
  document.querySelectorAll('.hotkey-slot').forEach(s => s.classList.remove('dragging', 'dragover'));
}

function onSlotDragOver(e, el) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  el.classList.add('dragover');
}

function onSlotDragLeave(e, el) {
  el.classList.remove('dragover');
}

function onSlotDrop(e, el) {
  const num = Number(el.dataset.slot);
  e.preventDefault();
  el.classList.remove('dragover');
  if (dragSlotNum >= 0) {
    if (dragSlotNum !== num) swapKeybinds(dragSlotNum, num);
    return;
  }
  if (dragCardIndex >= 0) {
    assignKeybind(dragCardIndex, num);
    showToast(`Assigned [${num}] to ${wallTypes[dragCardIndex].name}`, 'success');
  }
}

function swapKeybinds(numA, numB) {
  const map = getKeybindMap();
  const wtA = map[numA];
  const wtB = map[numB];
  if (wtA) wtA.keybindNumber = numB;
  if (wtB) wtB.keybindNumber = numA;
  renderAll();
  if (wtA && wtB) showToast(`Swapped [${numA}] ${wtA.name} ↔ [${numB}] ${wtB.name}`, 'success');
  else if (wtA) showToast(`Moved ${wtA.name} to [${numB}]`, 'success');
}

function showKeybindMenu(e, el) {
  const wallIndex = Number(el.dataset.wallIndex);
  e.stopPropagation();
  closeKeybindMenus();
  const map = getKeybindMap();
  const currentKb = wallTypes[wallIndex].keybindNumber;

  const menu = document.createElement('div');
  menu.className = 'keybind-menu open';
  menu.style.position = 'fixed';
  menu.style.zIndex = '200';

  // The element argument, not e.currentTarget: under WD.actions' delegated
  // dispatch currentTarget is the document, which has no bounding rect.
  const rect = el.getBoundingClientRect();
  menu.style.top = (rect.bottom + 4) + 'px';
  menu.style.right = (window.innerWidth - rect.right) + 'px';

  /* Nine bare numbers do not say what they are for. The menu opens from a
     button that now reads `Key 3` or `Set key`, and this finishes the
     sentence: which key, in which program, doing what. */
  const head = document.createElement('div');
  head.className = 'keybind-menu-head';
  head.textContent = 'Ekahau keyboard shortcut for "' + wallTypes[wallIndex].name
    + '" — press this number while drawing walls to pick it';
  menu.appendChild(head);

  for (let n = 1; n <= 9; n++) {
    const taken = map[n];
    const isCurrent = currentKb === n;
    const btn = document.createElement('button');
    btn.className = 'keybind-option';
    let label = `<span class="num">[${n}]</span>`;
    if (isCurrent) {
      label += ' Current';
    } else if (taken) {
      label += ` <span class="taken">(${esc(taken.name)})</span>`;
      // One type per key, so choosing this one takes it off the other. Say
      // which, rather than leaving him to notice afterwards.
      btn.title = `${taken.name} has ${n} at the moment. Choosing it here moves `
        + `${n} to this wall type and leaves ${taken.name} with no shortcut.`;
    } else {
      label += ' Available';
    }
    btn.innerHTML = label;
    btn.onclick = () => {
      assignKeybind(wallIndex, n);
      closeKeybindMenus();
      showToast(`Assigned [${n}] to ${wallTypes[wallIndex].name}`, 'success');
    };
    menu.appendChild(btn);
  }

  if (currentKb) {
    const sep = document.createElement('div');
    sep.style.borderTop = '1px solid var(--border)';
    sep.style.margin = '4px 0';
    menu.appendChild(sep);
    const clr = document.createElement('button');
    clr.className = 'keybind-option clear-opt';
    clr.textContent = `Remove shortcut [${currentKb}]`;
    clr.onclick = () => {
      assignKeybind(wallIndex, null);
      closeKeybindMenus();
    };
    menu.appendChild(clr);
  }

  document.body.appendChild(menu);
  openMenuIndex = wallIndex;

  setTimeout(() => {
    document.addEventListener('click', closeKeybindMenus, { once: true });
  }, 0);
}

function closeKeybindMenus() {
  document.querySelectorAll('.keybind-menu').forEach(m => m.remove());
  openMenuIndex = -1;
  const dz = document.getElementById('dzMenu');
  if (dz) dz.classList.remove('open');
}

// Removing a type that is drawn leaves those walls pointing at nothing. It
// asks rather than refuses - nothing is written until Save, so reopening the
// file undoes it - but it says how many walls, and where to move them first.
// Counted afresh: Visual Swap rewrites the segments after the counts were
// first read, and a stale count would name walls that have since moved.
async function deleteWall(i) {
  const wt = wallTypes[i];
  const name = wt.name;
  await loadSegmentCounts();
  const used = segmentsUsing(wt);
  const msg = used
    ? '"' + name + '" is used by ' + used + ' drawn wall segment' + (used === 1 ? '' : 's')
      + ' in this project.\n\nRemoving it leaves ' + (used === 1 ? 'that wall' : 'those walls')
      + ' with no wall type. To move them to another type first, use Visual Swap'
      + ' → Quick swap by type.\n\nRemove "' + name + '" anyway?'
    : 'Remove "' + name + '"? No drawn walls use it.';
  if (confirm(msg)) {
    wallTypes.splice(i, 1);
    renderAll();
  }
}

function openAddModal() {
  editingIndex = -1;
  document.getElementById('modalTitle').textContent = 'Add Wall Type';
  document.getElementById('modalSaveBtn').textContent = 'Add';
  document.getElementById('fName').value = '';
  document.getElementById('fColor').value = '#808080';
  document.getElementById('fThickness').value = fmtThickness(mToDisplay(0.1));
  populateVertFields(null);
  syncUnitToggleUI();
  document.getElementById('fTwoAtt').value = '30';
  document.getElementById('fTwoRef').value = '0.1111';
  document.getElementById('fTwoDif').value = '11';
  document.getElementById('fFiveAtt').value = '30';
  document.getElementById('fFiveRef').value = '0.1111';
  document.getElementById('fFiveDif').value = '11';
  document.getElementById('fSixAtt').value = '30';
  document.getElementById('fSixRef').value = '0.1111';
  document.getElementById('fSixDif').value = '11';
  populateKeybindSelect(null);
  document.getElementById('modal').classList.add('active');
  document.getElementById('fName').focus();
}

function cloneWall(sourceIndex) {
  const src = wallTypes[sourceIndex];
  if (!src) return;
  editingIndex = -1;
  document.getElementById('modalTitle').textContent = 'Clone Wall Type';
  document.getElementById('modalSaveBtn').textContent = 'Add';
  document.getElementById('fName').value = (src.name || '') + ' (Copy)';
  document.getElementById('fColor').value = src.color || '#808080';
  document.getElementById('fThickness').value = fmtThickness(mToDisplay(parseFloat(src.thickness) || 0));
  populateVertFields(src);
  syncUnitToggleUI();

  const bands = src.propagationProperties || [];
  const getBand = (name) => bands.find(b => b.band === name) || {};
  const two = getBand('TWO');
  const five = getBand('FIVE');
  const six = getBand('SIX');
  document.getElementById('fTwoAtt').value  = two.attenuationFactor    ?? 0;
  document.getElementById('fTwoRef').value  = two.reflectionCoefficient ?? 0;
  document.getElementById('fTwoDif').value  = two.diffractionCoefficient?? 0;
  document.getElementById('fFiveAtt').value = five.attenuationFactor    ?? 0;
  document.getElementById('fFiveRef').value = five.reflectionCoefficient ?? 0;
  document.getElementById('fFiveDif').value = five.diffractionCoefficient?? 0;
  document.getElementById('fSixAtt').value  = six.attenuationFactor    ?? 0;
  document.getElementById('fSixRef').value  = six.reflectionCoefficient ?? 0;
  document.getElementById('fSixDif').value  = six.diffractionCoefficient?? 0;

  populateKeybindSelect(null);
  document.getElementById('modal').classList.add('active');
  document.getElementById('fName').focus();
  document.getElementById('fName').setSelectionRange(0, 999);
}

function openEditModal(i) {
  editingIndex = i;
  const wt = wallTypes[i];
  document.getElementById('modalTitle').textContent = 'Edit Wall Type';
  document.getElementById('modalSaveBtn').textContent = 'Save';
  document.getElementById('fName').value = wt.name;
  document.getElementById('fColor').value = wt.color || '#808080';
  document.getElementById('fThickness').value = fmtThickness(mToDisplay(parseFloat(wt.thickness) || 0));
  populateVertFields(wt);
  syncUnitToggleUI();

  const bands = wt.propagationProperties || [];
  const getBand = (name) => bands.find(b => b.band === name) || {};
  const two = getBand('TWO');
  const five = getBand('FIVE');
  const six = getBand('SIX');

  document.getElementById('fTwoAtt').value = two.attenuationFactor ?? 0;
  document.getElementById('fTwoRef').value = two.reflectionCoefficient ?? 0;
  document.getElementById('fTwoDif').value = two.diffractionCoefficient ?? 0;
  document.getElementById('fFiveAtt').value = five.attenuationFactor ?? 0;
  document.getElementById('fFiveRef').value = five.reflectionCoefficient ?? 0;
  document.getElementById('fFiveDif').value = five.diffractionCoefficient ?? 0;
  document.getElementById('fSixAtt').value = six.attenuationFactor ?? 0;
  document.getElementById('fSixRef').value = six.reflectionCoefficient ?? 0;
  document.getElementById('fSixDif').value = six.diffractionCoefficient ?? 0;

  populateKeybindSelect(wt.keybindNumber || null);
  document.getElementById('modal').classList.add('active');
  document.getElementById('fName').focus();
}

function populateKeybindSelect(current) {
  const sel = document.getElementById('fKeybind');
  const map = getKeybindMap();
  sel.innerHTML = '<option value="">None</option>';
  for (let n = 1; n <= 9; n++) {
    const taken = map[n];
    const isCurrent = current === n;
    let label = `[${n}]`;
    if (isCurrent) label += ' (current)';
    else if (taken) label += ` (${taken.name})`;
    const opt = document.createElement('option');
    opt.value = n;
    opt.textContent = label;
    if (isCurrent) opt.selected = true;
    sel.appendChild(opt);
  }
}

// --- Vertical extent -------------------------------------------------------
//
// Ekahau stores lowerEdge/upperEdge in metres on the wall *type*. No upperEdge
// at all means Auto: the engine runs the wall from floor to ceiling. That is
// right for a wall and wrong for furniture, which is how 52 segments of
// warehouse shelving end up modelled as 27 dB of solid barrier to the roof.

let _heightMode = 'auto';

window.setHeightMode = function (mode) {
  _heightMode = (mode === 'fixed') ? 'fixed' : 'auto';
  document.querySelectorAll('.wt-vert-mode').forEach(b => {
    b.classList.toggle('active', b.dataset.vmode === _heightMode);
  });
  const fixed = document.getElementById('fVertFixed');
  if (fixed) fixed.hidden = (_heightMode !== 'fixed');
  if (_heightMode === 'fixed') {
    const top = document.getElementById('fUpperEdge');
    // Seed something plausible rather than an empty box the user must decode.
    if (top && !top.value) top.value = fmtHeight(mToHeight(2.0));
  }
  updateVertSummary();
};

function currentVertEdges() {
  if (_heightMode !== 'fixed') return { lower: 0, upper: null };
  const upper = heightToM(document.getElementById('fUpperEdge')?.value);
  const lowerRaw = heightToM(document.getElementById('fLowerEdge')?.value);
  return { lower: Number.isFinite(lowerRaw) ? lowerRaw : 0, upper: upper };
}

window.updateVertSummary = function () {
  const unit = heightUnitLabel();
  const unitEl = document.getElementById('fVertUnit');
  if (unitEl) unitEl.textContent = unit;

  const summary = document.getElementById('fVertSummary');
  const impact = document.getElementById('fVertImpact');
  if (!summary) return;

  const { lower, upper } = currentVertEdges();

  if (_heightMode !== 'fixed') {
    summary.innerHTML = 'Ekahau runs this type from the floor to the ceiling. ' +
      'Right for a real wall — wrong for anything you can see over, which is ' +
      'modelled as a solid barrier all the way up.';
  } else if (!Number.isFinite(upper) || upper <= 0) {
    summary.innerHTML = 'Enter how far above the floor this type reaches.';
  } else if (upper <= lower) {
    summary.innerHTML = '<strong>The top must be above the floor offset.</strong>';
  } else {
    const tall = upper - lower;
    summary.innerHTML =
      `Occupies ${esc(fmtHeight(mToHeight(lower)))}–${esc(fmtHeight(mToHeight(upper)))} ${esc(unit)} ` +
      `above the floor (${esc(fmtHeight(mToHeight(tall)))} ${esc(unit)} tall). ` +
      `Signal passes over the top.`;
  }

  // The per-type consequence, stated with the real number before saving.
  if (!impact) return;
  const existing = editingIndex >= 0 ? wallTypes[editingIndex] : null;
  const count = segmentsUsing(existing);
  const wasAuto = !(existing && Number.isFinite(parseFloat(existing.upperEdge)));
  const nowAuto = (_heightMode !== 'fixed');
  const changed = existing && (wasAuto !== nowAuto ||
    (!nowAuto && parseFloat(existing.upperEdge) !== upper) ||
    (!nowAuto && (parseFloat(existing.lowerEdge) || 0) !== lower));

  if (count > 0 && changed) {
    const what = nowAuto
      ? 'run floor-to-ceiling again'
      : `stop at ${esc(fmtHeight(mToHeight(upper)))} ${esc(unit)}`;
    impact.innerHTML =
      `<strong>Affects ${count} drawn segment${count === 1 ? '' : 's'}.</strong> ` +
      `Height belongs to the wall type, not to individual segments — every ` +
      `segment already drawn as “${esc(existing.name)}” will ${what} once you save.`;
    impact.hidden = false;
  } else if (count > 0) {
    impact.innerHTML = `${count} drawn segment${count === 1 ? '' : 's'} use this type.`;
    impact.hidden = false;
  } else {
    impact.hidden = true;
  }
};

// The one place the vertical extent is written onto a wall type. Kept separate
// from saveWallType so the rule can be tested against real output rather than
// re-stated in a test and hoped to match.
function applyVertExtent(wt, mode, lower, upper) {
  if (mode === 'fixed') {
    wt.lowerEdge = lower;
    wt.upperEdge = upper;
  } else {
    // Auto is the absence of upperEdge, not a zero: writing 0 would tell
    // Ekahau the type has no vertical extent at all rather than a full one.
    wt.lowerEdge = 0;
    delete wt.upperEdge;
  }
  return wt;
}

// Auto is a real answer, not an unset state, so returning to it has to be one
// click and has to survive a save. Anything that treats it as "not yet chosen"
// would leave a type stuck at whatever height it was last given.
function vertExtentError(mode, lower, upper) {
  if (mode !== 'fixed') return null;
  if (!Number.isFinite(upper) || upper <= 0) {
    return 'Enter how far above the floor this type reaches';
  }
  if (upper <= lower) return 'The top must be above the floor offset';
  return null;
}

function populateVertFields(src) {
  const upper = parseFloat(src && src.upperEdge);
  const lower = parseFloat(src && src.lowerEdge) || 0;
  const hasUpper = Number.isFinite(upper) && upper > 0;
  const topEl = document.getElementById('fUpperEdge');
  const lowEl = document.getElementById('fLowerEdge');
  if (topEl) topEl.value = hasUpper ? fmtHeight(mToHeight(upper)) : '';
  if (lowEl) lowEl.value = fmtHeight(mToHeight(lower));
  setHeightMode(hasUpper ? 'fixed' : 'auto');
}

function saveWallType() {
  const name = document.getElementById('fName').value.trim();
  if (!name) { showToast('Name is required'); return; }

  const keybindVal = document.getElementById('fKeybind').value;
  const keybindNum = keybindVal ? parseInt(keybindVal) : null;

  const { lower: vLower, upper: vUpper } = currentVertEdges();
  const vertError = vertExtentError(_heightMode, vLower, vUpper);
  if (vertError) { showToast(vertError); return; }

  const existing = editingIndex >= 0 ? wallTypes[editingIndex] : {};
  const wt = {
    ...existing,
    name: name,
    key: existing.key || customKeyFor(name, existing),
    color: document.getElementById('fColor').value,
    thickness: displayToM(document.getElementById('fThickness').value),
    lowerEdge: vLower,
    id: existing.id || crypto.randomUUID(),
    status: existing.status || 'CREATED',
    propagationProperties: [
      {
        band: 'FIVE',
        attenuationFactor: parseFloat(document.getElementById('fFiveAtt').value) || 0,
        reflectionCoefficient: parseFloat(document.getElementById('fFiveRef').value) || 0,
        diffractionCoefficient: parseFloat(document.getElementById('fFiveDif').value) || 0,
      },
      {
        band: 'SIX',
        attenuationFactor: parseFloat(document.getElementById('fSixAtt').value) || 0,
        reflectionCoefficient: parseFloat(document.getElementById('fSixRef').value) || 0,
        diffractionCoefficient: parseFloat(document.getElementById('fSixDif').value) || 0,
      },
      {
        band: 'TWO',
        attenuationFactor: parseFloat(document.getElementById('fTwoAtt').value) || 0,
        reflectionCoefficient: parseFloat(document.getElementById('fTwoRef').value) || 0,
        diffractionCoefficient: parseFloat(document.getElementById('fTwoDif').value) || 0,
      },
    ],
  };

  applyVertExtent(wt, _heightMode, vLower, vUpper);

  if (keybindNum) {
    wallTypes.forEach(w => {
      if (w.keybindNumber === keybindNum && w !== existing) delete w.keybindNumber;
    });
    wt.keybindNumber = keybindNum;
  } else {
    delete wt.keybindNumber;
  }

  if (editingIndex >= 0) {
    wallTypes[editingIndex] = wt;
  } else {
    wallTypes.push(wt);
  }

  closeModal();
  renderAll();
  showToast(editingIndex >= 0 ? 'Updated' : 'Added "' + name + '"', 'success');
}

async function nativeSave(blob, suggestedName, description, acceptTypes) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description, accept: acceptTypes }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'saved';
    } catch (err) {
      if (err.name === 'AbortError') return 'cancelled';
      console.warn('Save picker failed, falling back:', err);
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName;
  document.body.appendChild(a);
  a.click();
  a.remove();

  await new Promise(resolve => {
    let blurred = false;
    const onBlur = () => { blurred = true; };
    const onFocus = () => {
      if (blurred) {
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('focus', onFocus);
        clearTimeout(timeout);
        resolve();
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    const timeout = setTimeout(() => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      resolve();
    }, 2000);
  });

  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return 'downloaded';
}

async function saveEsx() {
  if (!esxZip) return;

  const saveTypes = wallTypes.map(wt => {
    const copy = { ...wt };
    if (!(copy.keybindNumber >= 1 && copy.keybindNumber <= 9)) {
      delete copy.keybindNumber;
    }
    return copy;
  });
  const wtJson = JSON.stringify({ wallTypes: saveTypes }, null, 2);
  esxZip.file('wallTypes.json', wtJson);
  if (areaDirty && areaMember && areaDoc) {
    esxZip.file(areaMember, JSON.stringify(areaDoc, null, 2));
  }

  await WD.stampEsxSaved(esxZip);
  const blob = await esxZip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  const defaultName = fileName.replace('.esx', '_modified.esx');
  const result = await nativeSave(blob, defaultName, 'Ekahau Project File', { 'application/octet-stream': ['.esx'] });
  if (result === 'saved') {
    showToast('Saved ' + defaultName, 'success');
    revealSourceFolder();
  } else if (result === 'downloaded') {
    showToast('Downloading ' + defaultName + ' — check your browser downloads', 'success');
    revealSourceFolder();
  }
}

/* A dropped file gives the browser no path, so the folder can only be shown
   when the project was opened through "Open from disk" and the server knows
   where it came from. Failing to open a window never means the save failed, so
   nothing here surfaces an error. */
let _openedFromDisk = false;

async function revealSourceFolder() {
  if (!_openedFromDisk) return;
  try {
    const s = await fetch('/api/settings/get', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
      body: '{}',
    }).then(r => r.json());
    const walls = (s && s.settings && s.settings.walls) || {};
    if (walls.reveal_source_after_save === false) return;
    await fetch('/api/walls/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
      body: '{}',
    });
  } catch (e) {
    /* cosmetic - the save already succeeded */
  }
}

// Three outcomes, and they are not the same thing: a file was chosen, the
// dialog was cancelled, or the dialog never opened. The third used to arrive
// as the second and was therefore silent, which left this button doing nothing
// at all. A picker that cannot run falls through to the browser's own file
// input - getting a project in matters more than which dialog did it.
async function openFromDiskImpl(useCurrent) {
  const btn = document.querySelector('.dropzone-open-disk');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Opening…'; }
  const done = () => { if (btn) { btn.disabled = false; btn.textContent = label; } };
  try {
    const res = await fetch('/api/walls/pick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
      body: JSON.stringify(useCurrent ? { useCurrent: true } : {}),
    }).then(r => r.json());
    if (!res || !res.ok) {
      done();
      if (res && res.code === 'picker_unavailable') {
        showToast(res.error + ' Use the drop zone instead.', 'error');
        fileInput.value = '';
        fileInput.click();
        return;
      }
      if (res && res.error && res.error !== 'No file selected') showToast(res.error, 'error');
      return;
    }
    const blob = await fetch('/api/walls/read', {
      method: 'POST',
      headers: { 'X-WD-Wireless-Tools': '1' },
    }).then(r => r.blob());
    _openedFromDisk = true;
    await loadFile(new File([blob], res.name));
    showToast('Opened from ' + res.dir, 'success');
  } catch (e) {
    showToast('Could not open that project: ' + e, 'error');
  }
}
// The page calls this with whatever its dispatcher hands over, so the
// "current project" form is its own function rather than a flag on this one.
const openFromDisk = () => openFromDiskImpl(false);
window.openFromDisk = openFromDisk;
if (window.WD && WD.Project) WD.Project.setLoader(() => openFromDiskImpl(true));

let _tplCache = [];

async function tplApi(action, data = {}) {
  const r = await fetch(`/api/templates/${action}`, {
    method: 'POST',
    headers: {'Content-Type':'application/json', 'X-WD-Wireless-Tools':'1'},
    body: JSON.stringify(data)
  });
  return r.json();
}

async function loadTemplatesFromServer() {
  try {
    const r = await tplApi('scan');
    if (r.ok) { _tplCache = r.templates || []; }
    return _tplCache;
  } catch { return _tplCache; }
}

function getTemplates() {
  return _tplCache;
}

function saveAsTemplate() {
  if (!wallTypes.length) { showToast('No wall types to save'); return; }
  document.getElementById('tplSaveCount').textContent = wallTypes.length;
  document.getElementById('tplSaveName').value = '';
  document.getElementById('saveTplModal').classList.add('active');
  document.getElementById('tplSaveName').focus();
}

function closeSaveTplModal() {
  document.getElementById('saveTplModal').classList.remove('active');
}

// Save a template, asking first when it would replace one already saved.
// The server decides that, not the cached list: two names can sanitise to one
// file name ("A/B" and "A_B"), and an import never looked at all. So the save
// goes out plain, a conflict comes back naming the template in that file, and
// only a confirmed answer resends it with `overwrite`. Null means he said no.
async function saveTemplateAsking(name, types) {
  let r = await tplApi('save', { name: name, wallTypes: types });
  if (r && r.conflict) {
    const what = r.existing === name
      ? `A template named "${name}" is already saved.`
      : `"${name}" would be saved to the same file as the template "${r.existing}".`;
    if (!confirm(`${what}\n\nReplace "${r.existing}" with this one? The template it replaces is not kept.`)) {
      return null;
    }
    r = await tplApi('save', { name: name, wallTypes: types, overwrite: true });
  }
  return r;
}

async function confirmSaveTemplate() {
  const name = document.getElementById('tplSaveName').value.trim();
  if (!name) { showToast('Name is required'); return; }

  const r = await saveTemplateAsking(name, JSON.parse(JSON.stringify(wallTypes)));
  if (r === null) return;

  if (!r.ok) { showToast('Save failed: ' + (r.error || 'unknown error')); return; }

  closeSaveTplModal();
  await loadTemplatesFromServer();
  refreshTemplateBar();
  showToast(`Template "${name}" saved to templates folder (${wallTypes.length} types)`, 'success');
}

async function openTemplateModal() {
  const info = await tplApi('get_folder');
  const el = document.getElementById('tplFolderInfo');
  if (info.ok) {
    el.innerHTML = `<strong>Folder:</strong> ${esc(info.folder)}${info.exists ? '' : ' <em>(will be created on first save)</em>'}`;
  }
  const sel = document.getElementById('templateSelect');
  document.getElementById('tplExportBtn').disabled = !sel.value;
  document.getElementById('tplModal').classList.add('active');
}

async function exportSelectedTemplate() {
  const sel = document.getElementById('templateSelect');
  const name = sel.value;
  if (!name) { showToast('Select a template from the dropdown first'); return; }
  const tpl = _tplCache.find(t => t.name === name);
  if (!tpl) { showToast('Template not found'); return; }

  const exportData = { name: tpl.name, created: tpl.created, wallTypes: tpl.wallTypes };
  const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
  const suggestedName = tpl.name.replace(/[^a-zA-Z0-9_-]/g, '_') + '_walltemplate.json';
  await nativeSave(blob, suggestedName, 'Wall Template', { 'application/json': ['.json'] });
  showToast(`Exported "${tpl.name}"`, 'success');
}

function closeTplModal() {
  document.getElementById('tplModal').classList.remove('active');
  refreshTemplateBar();
}

document.getElementById('tplImportInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const tpl = JSON.parse(text);
    if (!tpl.name || !Array.isArray(tpl.wallTypes)) {
      showToast('Invalid template file — must have "name" and "wallTypes"');
      return;
    }
    const r = await saveTemplateAsking(tpl.name, tpl.wallTypes);
    if (r === null) { showToast(`Not imported - "${tpl.name}" was left as it was`); e.target.value = ''; return; }
    if (!r.ok) { showToast('Import failed: ' + (r.error || 'unknown')); return; }

    await loadTemplatesFromServer();
    refreshTemplateBar();
    showToast(`Imported "${tpl.name}" (${tpl.wallTypes.length} types)`, 'success');
  } catch (err) {
    showToast('Error importing: ' + err.message);
  }
  e.target.value = '';
});

/* Backed by settings.json; loaded once by loadWallsPrefs(), and set on the
   Settings page under Quick Walls. Read here, never written here.

   `setLastTemplate()` used to write it from applySelectedTemplate(), which
   made the default whatever was last applied. That is a side effect nobody
   asked for and nothing reported: pressing Apply on Ekahau Default once, to
   start one project's wall list over, made Ekahau Default the template
   Auto-apply put into every project opened afterwards. There was no control
   anywhere to see it or put it back. */
function getDefaultTemplate() {
  return _defaultTemplate || null;
}

function getAutoApply() {
  return _autoApply === true;
}
function toggleAutoApply() {
  const checked = document.getElementById('autoApplyCheck').checked;
  _autoApply = checked;
  _persistWallsPref({ auto_apply_template: checked });
  if (checked) showToast('Template will auto-apply on next file open', 'success');
}

let _ekahauDefaults = null;
let _ekahauDefaultKeys = null;

async function ensureEkahauDefaultsLoaded() {
  if (_ekahauDefaults) return;
  try {
    const r = await tplApi('defaults');
    if (r.ok) {
      _ekahauDefaults = { name: 'Ekahau Defaults', wallTypes: r.wallTypes };
      _ekahauDefaultKeys = new Set(r.wallTypes.map(wt => wt.key));
    }
  } catch (e) {
    console.warn('Could not load Ekahau defaults:', e);
  }
}

async function refreshTemplateBar() {
  await loadTemplatesFromServer();
  await ensureEkahauDefaultsLoaded();

  const sel = document.getElementById('templateSelect');
  const tpls = _tplCache;

  /* Ordering and selection both come from WD, which is the only copy of the
     rule - his templates first, Ekahau's last, and the saved default chosen
     when it still exists. Prep reads the same two functions. They used to
     decide separately and disagreed: Prep opened on Ekahau Default.

     The synthetic `Ekahau Defaults` option that used to be built here out of
     `ekahau_defaults.json` is gone. It was a fallback for a time when Ekahau's
     stock types were not a real template, and `Ekahau Default` has been a
     seeded file since v2.104.7 - so all it could do now was put a second,
     near-identically named Ekahau row in the same dropdown.

     The **Ekahau Defaults button** is untouched and still does what no option
     here does: it starts the wall list over, and asks first. */
  const ordered = WD.wallTemplateOrder(tpls);
  const chosen = WD.chooseWallTemplate(tpls, getDefaultTemplate());

  let html = ordered.map(t => {
    const selected = (chosen && t.name === chosen.name) ? ' selected' : '';
    const star = WD.isEkahauTemplate(t.name) ? '' : ' ⭐';
    return `<option value="${escAttr(t.name)}"${selected}>`
      + `${esc(WD.wallTemplateLabel(t))}${star}</option>`;
  }).join('');

  sel.innerHTML = html;

  document.getElementById('autoApplyCheck').checked = getAutoApply();
  renderAutoApplyNote(tpls);

  const selected = sel.value;
  const applyBtn = document.getElementById('tplApplyBtn');
  applyBtn.disabled = !selected || selected === '';
}

/* Auto-apply puts a template into every project as it is opened, and which
   template that is now lives on the Settings page. Naming it here is the
   difference between a tick box whose effect can be read off the screen and
   one whose effect has to be remembered - and the state worth saying out loud
   is the third one: a default naming a template that has since been deleted,
   where the tick box is on and nothing happens. */
function renderAutoApplyNote(tpls) {
  const host = document.getElementById('autoApplyNote');
  if (!host) return;
  const def = getDefaultTemplate();
  const where = ' · <a href="/settings#walls">Settings</a>';
  host.classList.remove('is-missing');
  if (!def) {
    host.innerHTML = 'No default template' + where;
    return;
  }
  const known = (tpls || []).some(t => t && t.name === def) || def === 'Ekahau Defaults';
  if (!known) {
    host.classList.add('is-missing');
    host.innerHTML = 'Default “' + esc(def) + '” no longer exists' + where;
    return;
  }
  host.innerHTML = 'Applies “' + esc(def) + '”' + where;
}

// What the toast says about types left as Ekahau ships them. Named rather than
// counted where there are few enough to read, because "left 3 alone" invites
// the question the names answer.
function keptPhrase(kept) {
  if (!kept || !kept.length) return '';
  if (kept.length <= 3) {
    return `left ${kept.map(n => `“${n}”`).join(', ')} as Ekahau ships ${kept.length === 1 ? 'it' : 'them'}`;
  }
  return `left ${kept.length} Ekahau types as Ekahau ships them`;
}

async function applySelectedTemplate() {
  const sel = document.getElementById('templateSelect');
  const name = sel.value;
  if (!name) return;

  let newTypes = null;

  if (name === 'Ekahau Defaults') {
    if (!_ekahauDefaults) {
      showToast('Ekahau defaults not loaded');
      return;
    }
    newTypes = _ekahauDefaults.wallTypes;
  } else {
    const tpls = getTemplates();
    const tpl = tpls.find(t => t.name === name);
    if (!tpl) { showToast('Template not found'); return; }
    newTypes = tpl.wallTypes;
  }

  if (!newTypes || !newTypes.length) {
    showToast('Template has no wall types');
    return;
  }

  const { added, updated, kept } = mergeTemplateTypes(
    newTypes, { fromDefaults: name === 'Ekahau Defaults' });

  renderAll();
  const parts = [];
  if (added) parts.push(`added ${added}`);
  if (updated) parts.push(`updated ${updated}`);
  if (kept.length) parts.push(keptPhrase(kept));
  showToast(parts.length
    ? `Applied "${name}" — ${parts.join(', ')}; nothing removed (${wallTypes.length} types)`
    : `"${name}" is already in this project`, 'success');
  // Applying a template to this project says nothing about what the next
  // project should get. The default is set on the Settings page.
}

async function tryAutoApply() {
  await refreshTemplateBar();

  if (!getAutoApply()) return;

  const def = getDefaultTemplate();
  if (!def) return;

  const tpls = getTemplates();
  let newTypes = null;

  if (def === 'Ekahau Defaults') {
    if (_ekahauDefaults) newTypes = _ekahauDefaults.wallTypes;
  } else {
    const tpl = tpls.find(t => t.name === def);
    if (tpl) newTypes = tpl.wallTypes;
  }

  if (!newTypes || !newTypes.length) return;

  const { added, updated, kept } = mergeTemplateTypes(
    newTypes, { fromDefaults: def === 'Ekahau Defaults' });

  renderAll();
  const parts = [];
  if (added) parts.push(`added ${added}`);
  if (updated) parts.push(`updated ${updated}`);
  if (kept.length) parts.push(keptPhrase(kept));
  showToast(parts.length
    ? `Auto-applied "${def}" — ${parts.join(', ')}; nothing removed`
    : `Auto-apply: "${def}" is already in this project`, 'success');
}

function _isEkahauDefault(wt) {
  return isStockType(wt);
}

function resetToEkahauDefaults() {
  if (!_ekahauDefaults) {
    showToast('Ekahau defaults not loaded yet');
    return;
  }
  // The one place that still replaces the list outright - which is the whole
  // point of it, so it says what it will cost before doing it.
  const own = wallTypes.filter(wt => !_isEkahauDefault(wt));
  const warning = own.length
    ? `\n\n${own.length} wall type${own.length === 1 ? '' : 's'} not in Ekahau's `
      + `defaults will be removed: ${own.slice(0, 6).map(w => w.name).join(', ')}`
      + `${own.length > 6 ? '…' : ''}.\n\nWalls already drawn with them will be `
      + `left without a type.`
    : '';
  if (!confirm('Reset all wall types to Ekahau factory defaults?' + warning)) return;

  wallTypes = _ekahauDefaults.wallTypes.map(wt => ({
    ...JSON.parse(JSON.stringify(wt)),
    id: preserveId(wt)
  }));

  renderAll();
  showToast(`Reset to Ekahau defaults (${wallTypes.length} types)`, 'success');
}

function onTemplateSelectChange() {
  const sel = document.getElementById('templateSelect');
  const applyBtn = document.getElementById('tplApplyBtn');
  applyBtn.disabled = !sel.value || sel.value === '';
}
