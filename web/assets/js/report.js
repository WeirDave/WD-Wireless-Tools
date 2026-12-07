(function () {
  'use strict';

  var showToast = WD.toast;
  var M_TO_FT = 3.28084;
  var DEFAULT_REPORT_ID = 'location';

  var esxZip = null;
  var fileName = '';
  /* The "before" project for the Change / Audit report, and the name it came
     from. Null until one is chosen, which is the report's ordinary starting
     state rather than an error - the page says what it needs and offers the
     picker rather than rendering an empty document. Cleared whenever a new
     main project is opened, because a baseline belongs to the comparison it
     was chosen for and silently carrying it across two projects would be a
     comparison nobody asked for. */
  var baseline = null;
  var baselineName = '';
  var baselineError = '';
  // The name of the folder the .esx was opened from, when that is knowable.
  // Empty on a drag-and-drop or on the hosted build - a browser hands over a
  // bare file name and nothing else - so everything downstream treats it as
  // the best available answer rather than a required one.
  var projectFolder = '';
  // Why the folder is not in the name, when it is not: '' once one is
  // known, otherwise the reason locate_project_folder gave back.
  var folderLookup = '';
  // How the server finds the open project again, for the heat map folder
  // beside it: the path the picker returned, or the name and size of a drop.
  var projectSource = null;
  var proj = {
    accessPoints: [],
    radios: [],
    antennas: {},
    floorPlans: [],
    buildings: {},
    buildingFloors: {},
    images: {},
    imageUrls: {},
    measurements: [],
    measuredRadios: [],
    surveys: [],
    projectName: '',
  };
  var apDisabled = new Set();
  /* Floors left out of the report, by floor plan id, with '_none' standing for
     the APs that sit on no floor plan. A set of what is OFF rather than of what
     is on, so a floor added to the project later is in the report by default
     instead of silently missing from it. */
  var floorOff = new Set();
  // True only while a report that reads the project directly is rendering.
  var floorScopedRender = false;
  var currentReportId = DEFAULT_REPORT_ID;
  var currentOpts = {};
  var optsSeededFor = null;     // the report whose saved options currentOpts holds

  var apGroupBy = 'none';
  var apSearch = '';
  var collapsedGroups = new Set();

  var currentStage = 'template';
  var templateConfirmed = false;
  var configureDirty = true;

  // ── Report settings: organisation defaults, and per-report overrides ───────
  // These belong to the install, not to a browser. The same company, the same
  // person preparing the work and the same cover image go on every report this
  // machine produces, so they live on disk beside the wall templates in
  // ~/.wd_wireless_tools -- outside the install tree, where no update can reach
  // them. Browser storage was the wrong home: it is per-browser and per-profile,
  // so clearing site data or opening Edge instead of Chrome lost the lot.
  var SETTING_IDS = ['clientName', 'preparedBy', 'projectRef', 'revision'];
  // The server speaks snake_case; the option ids are camelCase.
  var SETTING_FIELD = {
    clientName: 'client_name',
    preparedBy: 'prepared_by',
    projectRef: 'project_ref',
    revision: 'revision',
  };
  var LEGACY_DETAILS_KEY = 'wd-report-details';   // pre-2.17 text defaults
  var LEGACY_SETTINGS_KEY = 'wd-report-settings'; // 2.17 text defaults
  var LEGACY_LOGO_KEY = 'wd-report-logo';         // pre-2.17 cover image
  var LEGACY_IDB_NAME = 'wd-report';              // 2.17 cover image

  var DEFAULT_REVISION = 'v1';
  var reportSettings = {};      // camelCase view of the stored defaults
  var includeRevisionInName = true;
  var optOverrides = {};        // id -> true once this report deliberately differs
  var coverImage = null;        // { url, name, bytes } once one is stored
  var settingsAvailable = false; // false when there is no server behind the page
  var settingsReady = null;      // settles when the first settings/get has been dealt with
  // The AP Labeler stores the Structured naming pattern it last used. The
  // label reference page uses it to say what each segment of a name means -
  // and only when a real name actually matches that pattern, so it never
  // guesses at a name that came from somewhere else.
  var labelerPattern = null;
  // Feet or metres. Stored with the rest of the suite settings rather than per
  // report, because it describes how this person works, not this document.
  var unitsPref = 'feet';

  function settingDefault(id) { return reportSettings[id] || ''; }

  function applySettingsPayload(rep) {
    rep = rep || {};
    SETTING_IDS.forEach(function (id) {
      var v = rep[SETTING_FIELD[id]];
      if (typeof v === 'string' && v) reportSettings[id] = v;
      else delete reportSettings[id];
    });
    /* A report always carries a revision. Left blank it dropped out of the
       saved name without a word, which read as the naming scheme not working;
       v1 is there to be changed, and "Include the revision in the saved file
       name" in Settings -> Report is how it is left off. Applied here, to the
       one copy every consumer reads, so the file name, the cover, the footer,
       the sidebar and the preview cannot disagree about it. */
    if (!reportSettings.revision) reportSettings.revision = DEFAULT_REVISION;
    includeRevisionInName = rep.include_revision_in_filename !== false;
    if (rep.report_defaults && typeof rep.report_defaults === 'object') {
      savedReportDefaults = rep.report_defaults;
      /* Saved options for a retired template are folded into its survivor
         rather than left orphaned - he would otherwise silently lose settings
         he had deliberately saved. Only options the survivor actually has are
         carried, and anything it already has wins. */
      Object.keys(RETIRED_REPORTS).forEach(function (old) {
        var from = savedReportDefaults[old];
        if (!from) return;
        var to = RETIRED_REPORTS[old];
        var survivor = REPORTS[to];
        if (survivor) {
          var known = {};
          (survivor.sidebar || []).forEach(function (o) { known[o.id] = true; });
          savedReportDefaults[to] = savedReportDefaults[to] || {};
          Object.keys(from).forEach(function (k) {
            if (known[k] && !(k in savedReportDefaults[to])) {
              savedReportDefaults[to][k] = from[k];
            }
          });
        }
        delete savedReportDefaults[old];
      });
    }
    // A page turned on purpose should still be turned tomorrow.
    if (rep.page_orient && typeof rep.page_orient === 'object') {
      savedPageOrient = rep.page_orient;
    }
  }
  var savedPageOrient = {};
  /* Sidebar options this person has saved, per report type. Seeded into
     currentOpts when a report is chosen, so the same boxes do not have to be
     ticked on every single report - which is the whole complaint this
     answers. */
  var savedReportDefaults = {};
  function reportOptionDefaults(id) {
    var d = savedReportDefaults && savedReportDefaults[id];
    return (d && typeof d === 'object') ? d : {};
  }

  function fetchSettings() {
    return WD.api('settings/get').then(function (r) {
      if (!r || !r.ok) throw new Error('settings unavailable');
      settingsAvailable = true;
      applySettingsPayload(r.settings && r.settings.report);
      var ar = r.settings && r.settings.aprename;
      labelerPattern = (ar && ar.defaults) || null;
      var u = r.settings && r.settings.report && r.settings.report.units;
      if (u === 'feet' || u === 'meters') unitsPref = u;
      var sg = r.settings && r.settings.report && r.settings.report.segment_granularity;
      if (sg && SEG_GRANULARITY[sg]) segGranularityPref = sg;
      /* The banner is rendered by the template gallery, which paints before
         this fetch comes back, and nothing repainted it afterwards - so it
         read "Not set" for four values that were saved. It was survivable
         while the only way to change them was a modal on this page, because
         saving there repainted it. They are set on the Settings page now, so
         the first thing anyone sees on returning is this banner, and a banner
         saying "Not set" about a value that is set reads as a save that did
         not work. */
      renderSettingsBanner();
      /* The saved revision (or the v1 default) is part of the file name. A
         project opened before these arrive was named without it, and nothing
         named it again. Only with a project open: before one is, the tab keeps
         its own title rather than becoming "Report - AP Installation - v1".
         Not while the folder lookup is still out: fileName is set before it,
         so a settings answer landing in that gap named the report after the
         .esx alone, and the site only joined the name when loadFile finished. */
      if (fileName && folderLookup !== 'pending') syncDocTitle();
    });
  }

  function pushSettings(patch) {
    return WD.api('settings/update', { patch: { report: patch } }).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.error) || 'could not save settings');
      applySettingsPayload(r.settings && r.settings.report);
      return r;
    });
  }

  // Seeds the fields this report has not deliberately changed, so a settings
  // edit shows up in an open Configure stage.
  function seedSettingDefaults() {
    SETTING_IDS.forEach(function (id) {
      if (!optOverrides[id]) {
        var d = settingDefault(id);
        if (d) currentOpts[id] = d;
        else delete currentOpts[id];
      }
    });
  }

  // ── Cover image ───────────────────────────────────────────────────────────
  var COVER_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml';

  function humanBytes(n) {
    if (!(n > 0)) return '0 KB';
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function refreshCoverInfo() {
    return fetch('/api/report/cover/info', { headers: { 'X-WD-Wireless-Tools': '1' } })
      .then(function (r) { return r.json(); })
      .then(function (info) {
        coverImage = (info && info.exists)
          // The version token is the file's mtime, so a replacement is fetched
          // rather than served from cache.
          ? { url: '/api/report/cover?v=' + info.version, name: info.name, bytes: info.bytes }
          : null;
        return coverImage;
      })
      .catch(function () { coverImage = null; return null; });
  }

  function uploadCover(file) {
    var fd = new FormData();
    fd.append('file', file, file.name || 'cover');
    return fetch('/api/report/cover', {
      method: 'POST',
      headers: { 'X-WD-Wireless-Tools': '1' },
      body: fd,
    }).then(function (r) {
      return r.json().then(function (body) {
        if (!r.ok || !body || !body.ok) {
          throw new Error((body && body.error) || 'The image could not be saved.');
        }
        return body;
      });
    });
  }

  function deleteCover() {
    return fetch('/api/report/cover', {
      method: 'DELETE',
      headers: { 'X-WD-Wireless-Tools': '1' },
    }).then(function (r) {
      return r.json().then(function (body) {
        if (!r.ok || !body || !body.ok) throw new Error((body && body.error) || 'Could not remove the image.');
        return body;
      });
    });
  }

  // ── Migration off browser storage ─────────────────────────────────────────
  // Two earlier homes to clear: the pre-2.17 localStorage keys and the 2.17
  // IndexedDB blob. Anything already typed or uploaded moves to disk once, then
  // the old copies go so they cannot come back and shadow the real settings.
  function readLegacyText() {
    var out = {};
    [LEGACY_SETTINGS_KEY, LEGACY_DETAILS_KEY].forEach(function (key) {
      var raw = null;
      try { raw = localStorage.getItem(key); } catch (e) {}
      if (!raw) return;
      try {
        var parsed = JSON.parse(raw);
        SETTING_IDS.forEach(function (id) {
          if (!out[id] && typeof parsed[id] === 'string' && parsed[id]) out[id] = parsed[id];
        });
      } catch (e) {}
    });
    return out;
  }

  function clearLegacyText() {
    [LEGACY_SETTINGS_KEY, LEGACY_DETAILS_KEY].forEach(function (k) {
      try { localStorage.removeItem(k); } catch (e) {}
    });
  }

  function readLegacyIdbCover() {
    if (!window.indexedDB) return Promise.resolve(null);
    // Opening by name creates the database when it does not exist, which would
    // leave an empty one behind on every install that never ran 2.17 -- and an
    // empty database at version 1 then blocks a real one being made later. Ask
    // first where the browser can say.
    var known = indexedDB.databases
      ? indexedDB.databases().catch(function () { return null; })
      : Promise.resolve(null);
    return known.then(function (list) {
      if (list && !list.some(function (d) { return d.name === LEGACY_IDB_NAME; })) return null;
      return new Promise(function (resolve) {
        var rq;
        try { rq = indexedDB.open(LEGACY_IDB_NAME); } catch (e) { resolve(null); return; }
        rq.onerror = function () { resolve(null); };
        rq.onsuccess = function () {
          var db = rq.result;
          if (!db.objectStoreNames.contains('assets')) { db.close(); dropLegacyIdb(); resolve(null); return; }
          try {
            var g = db.transaction('assets', 'readonly').objectStore('assets').get('coverImage');
            g.onsuccess = function () { db.close(); resolve(g.result || null); };
            g.onerror = function () { db.close(); resolve(null); };
          } catch (e) { db.close(); resolve(null); }
        };
      });
    });
  }

  function dropLegacyIdb() {
    try { indexedDB.deleteDatabase(LEGACY_IDB_NAME); } catch (e) {}
  }

  function dataUrlToBlob(dataUrl) {
    try {
      var parts = String(dataUrl).split(',');
      var meta = parts[0] || '';
      var type = (meta.match(/data:([^;]+)/) || [])[1] || 'image/png';
      if (meta.indexOf('base64') === -1) return null;
      var bin = atob(parts[1] || '');
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return new Blob([arr], { type: type });
    } catch (e) { return null; }
  }

  function migrateBrowserStorage() {
    var text = readLegacyText();
    var chain = Promise.resolve();
    if (Object.keys(text).length) {
      // Only fills gaps: whatever is already on disk wins.
      var patch = {};
      SETTING_IDS.forEach(function (id) {
        if (text[id] && !settingDefault(id)) patch[SETTING_FIELD[id]] = text[id];
      });
      chain = Object.keys(patch).length ? pushSettings(patch) : chain;
      chain = chain.then(clearLegacyText, clearLegacyText);
    }
    return chain.then(function () {
      if (coverImage) { dropLegacyIdb(); return null; }   // disk already has one
      return readLegacyIdbCover().then(function (rec) {
        if (rec && rec.blob) {
          return uploadCover(new File([rec.blob], rec.name || 'cover', { type: rec.type || rec.blob.type }))
            .then(function () { dropLegacyIdb(); });
        }
        var legacy = null;
        try { legacy = localStorage.getItem(LEGACY_LOGO_KEY); } catch (e) {}
        if (!legacy) return null;
        var blob = dataUrlToBlob(legacy);
        if (!blob) { try { localStorage.removeItem(LEGACY_LOGO_KEY); } catch (e) {} return null; }
        return uploadCover(new File([blob], 'cover', { type: blob.type }))
          .then(function () { try { localStorage.removeItem(LEGACY_LOGO_KEY); } catch (e) {} });
      }).then(refreshCoverInfo);
    }).catch(function () { /* a failed migration must not block the tool */ });
  }

  /* Settings are changed in a panel over this page now, so this page is still
     here when they change - and has to notice. Without this he changes the
     units, closes the panel, and the report he is configuring still renders in
     the unit he just stopped using, which is worse than the navigation the
     panel replaced: at least a reload picked the new value up.

     Everything here is a re-read and a repaint. The project, the stage and any
     option he set for this report are untouched. */
  if (window.WD && WD.onSettingsChanged) {
    WD.onSettingsChanged(function () {
      return fetchSettings().then(function () {
        seedSettingDefaults();     // options inheriting a default, not overridden
        configureDirty = true;     // the preview is rebuilt from the new values
        renderReportOpts();
        renderSettingsBanner();
        renderFilenamePreview();
      }).catch(function () { /* the tool keeps the values it already had */ });
    });
  }

  function initReportSettings() {
    settingsReady = fetchSettings()
      .then(refreshCoverInfo)
      .then(migrateBrowserStorage)
      .catch(function () {
        // No server behind this page: the tool still works, the panel says why.
        settingsAvailable = false;
      })
      .then(function () {
        if (typeof renderReportOpts === 'function') renderReportOpts();
        renderCoverSummary();
      });
    return settingsReady;
  }

  // ── Settings panel ────────────────────────────────────────────────────────
  function renderCoverSummary() {
    var host = document.getElementById('coverSummary');
    if (host) {
      host.innerHTML = coverImage
        ? '<img class="rep-cover-thumb" src="' + WD.escAttr(coverImage.url) + '" alt="Cover image">'
          + '<span class="rep-cover-thumb-meta">' + WD.esc(coverImage.name)
          + ' · ' + humanBytes(coverImage.bytes) + '</span>'
        : '<span class="rep-cover-thumb-empty">No cover image set</span>';
    }
    var prev = document.getElementById('setCoverPreview');
    if (prev) {
      prev.innerHTML = coverImage
        ? '<img src="' + WD.escAttr(coverImage.url) + '" alt="Cover image">'
        : '<span class="rep-cover-thumb-empty">No cover image set</span>';
    }
    var meta = document.getElementById('setCoverMeta');
    if (meta) {
      meta.textContent = coverImage
        ? coverImage.name + ' · ' + humanBytes(coverImage.bytes)
        : 'PNG, JPEG, WebP, GIF or SVG, up to 25 MB. Stored with your wall templates.';
    }
    var rm = document.getElementById('setCoverRemove');
    if (rm) rm.hidden = !coverImage;
  }

  function setCoverStatus(msg, kind) {
    var el = document.getElementById('setCoverStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'rep-set-status' + (kind ? ' is-' + kind : '');
    el.hidden = !msg;
  }

  // ── Saved filename ────────────────────────────────────────────────────────
  // Windows and macOS both refuse a handful of characters outright, and a
  // trailing dot or space is silently dropped by Explorer, so the pieces are
  // cleaned before they are joined rather than after.
  function fileSafe(part) {
    return String(part == null ? '' : part)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .trim();
  }

  /* Report - <report name> - <site> - [<revision>].

     The site follows the report name directly. That is the whole point of the
     name and it took three asks to arrive: the revision used to sit third, so
     typing one pushed the site away from the name it is supposed to follow,
     and the .esx stem used to be appended after the folder so the name ran on
     past the site into a repeat of most of it. The revision is a suffix on a
     finished name now, and the folder is the whole site.

     "Report" leads, and it is deliberate rather than left over. v2.140.0 took
     it off, reading "the report name and then a dash and then the folder" as
     the whole name; asked directly, he wants it kept - it says what the file
     is before it says which report, which is the clarification someone handed
     the PDF needs. It also matches how Ekahau names its own, which is where
     the convention came from in the first place (v1.7.1).

     Empty pieces drop out entirely, so turning the revision off - or leaving
     it blank - leaves no dangling separator behind. */
  function buildDocTitle(docName, revision, siteLabel, withRevision) {
    return ['Report', docName, siteLabel, withRevision ? revision : '']
      .map(fileSafe)
      .filter(Boolean)
      .join(' - ');
  }

  /* Folder names that are where a file happens to sit rather than what the
     job is called. Matched whole, so "Downloads" is rejected and "Downtown
     Campus" is not. */
  var GENERIC_FOLDER = new RegExp('^(' + [
    'downloads?', 'desktop', 'documents', 'onedrive', 'dropbox', 'box',
    'google ?drive', 'icloud ?drive', 'temp', 'tmp',
    'new folder( \\(\\d+\\))?', 'esx', 'files?', 'projects?',
    'surveys?', 'ekahau( projects)?', 'work', 'stuff', 'misc'
  ].join('|') + ')$', 'i');

  // The same test the file stem has always used: a name that says nothing
  // about the job.
  var GENERIC_STEM = /^(untitled|copy|new|final|draft|test|temp|project|report)([ _-]*\d*)$/i;

  /* The site segment of the file name, and where it came from.

     The folder is the site, and when it is known it is the whole answer. A job
     is kept in a folder named for the client, the building and the address,
     and the .esx inside it is called whatever the site or the discipline is -
     so the folder is the one that names the report.

     It used to return the folder *and* the .esx stem joined together, on the
     reading that the stem carried a discipline worth keeping. Asked for
     directly, the wanted name is "<report name> - <site>" and nothing else:
     the stem repeats most of the folder, and the part it does not repeat
     belongs to the file rather than to the sheet someone is handed. So the
     folder wins outright now, and the stem is a fallback rather than an
     addition.

     The stem is the answer whenever the folder is unknown, and it is kept
     whole - "ACME2 - SITE-03 - 100 Example St, Springfield, IL 62701 - B01 -
     PD" stays as it is.

     project.json's own name catches a file renamed to something that says
     nothing. The typed Client / Company setting is the last resort, and with
     nothing at all the segment drops out rather than leaving a dangling
     separator behind. */
  function projectNameSource() {
    var folderRaw = fileSafe(projectFolder || '');
    var folderIsGeneric = !!folderRaw && GENERIC_FOLDER.test(folderRaw);
    var folder = (folderRaw && !folderIsGeneric) ? folderRaw : '';

    var stemRaw = fileSafe(String(fileName || '').replace(/[.]esx$/i, ''));
    var stem = (stemRaw && !GENERIC_STEM.test(stemRaw)) ? stemRaw : '';

    if (folder) return { name: folder, from: 'the folder it was opened from' };
    if (stem) {
      return { name: stem, from: 'the .esx file name',
               skippedFolder: folderIsGeneric ? folderRaw : '' };
    }
    var fromFile = fileSafe(proj.projectName || '');
    if (fromFile) return { name: fromFile, from: 'the name inside the project' };
    if (stemRaw) return { name: stemRaw, from: 'the .esx file name' };
    var client = fileSafe(settingDefault('clientName') || '');
    if (client) return { name: client, from: 'the Client / company setting' };
    return { name: '', from: '' };
  }

  function projectName() {
    return projectNameSource().name;
  }

  function currentRevisionValue() {
    var v = ('revision' in currentOpts) ? currentOpts.revision : settingDefault('revision');
    return v || '';
  }

  // *docName* names something saved beside the report, such as the AP
  // schedule, so that it is named the same way from the same place.
  function reportDocTitle(docName) {
    return buildDocTitle(docName || currentReport().docName, currentRevisionValue(),
                         projectName(), includeRevisionInName);
  }

  /* The saved file name is whatever document.title says at the moment the
     print dialog opens, so it has to be right whenever that can happen - not
     only at the end of a successful render. It was set in one place, after the
     report body was built, which left it stale or unwritten on every path that
     returned early or never re-rendered. */
  function syncDocTitle() {
    try { document.title = reportDocTitle(); } catch (e) {}
  }
  window.syncDocTitle = syncDocTitle;

  /* Why the site is not in the name. A drop cannot tell the browser where the
     file came from, so the server is asked instead — and each way that can come
     back empty needs a different thing done about it. Saying "no folder" and
     stopping is what made this read as broken rather than as unanswered. */
  function folderMissingReason() {
    if (folderLookup === 'no_root') {
      return 'This file was dragged in, so its folder had to be looked up — and '
           + 'no Local project folder is set. Set one in Settings → General, or '
           + 'open the file with “Open another…” instead.';
    }
    if (folderLookup === 'not_found') {
      return 'This file was dragged in and was not found under the Local project '
           + 'folder, so which folder it came from is unknown. Open it with '
           + '“Open another…” and the folder comes with it.';
    }
    if (folderLookup === 'ambiguous') {
      return 'This file was dragged in and more than one project of that name was '
           + 'found, so which folder it came from would be a guess. Open it with '
           + '“Open another…” and the folder comes with it.';
    }
    if (folderLookup === 'too_big') {
      return 'This file was dragged in and the Local project folder was too large '
           + 'to search. Open it with “Open another…” and the folder comes with it.';
    }
    return 'No folder is in the name because this file was dragged in — a drop '
         + 'hands the browser a bare file name. Open it with “Open another…” and '
         + 'the folder comes with it.';
  }

  // Shows both spellings at once so the effect of the switch is settled by
  // looking rather than by describing it.
  /* Which destination keeps the file name, said in the Print step.

     The name comes from `document.title`, and only the destinations that read
     the page use it: Firefox's own "Save to PDF", and "Save as PDF" in Chrome
     and Edge. **A Windows printer driver does not** - "Microsoft Print to PDF"
     and "Adobe PDF" are printers, and the Save dialog a printer puts up names
     the file from the Windows print job rather than from the page. He printed
     through Microsoft Print to PDF and reported exactly that: the document was
     right and the name was not filled in.

     It is stated rather than worked around because it cannot be worked around
     from inside a page - the page does not get to name a printer's output
     file. Telling him which destination keeps the name is the whole fix, and
     it is worth more than silence about a difference he will otherwise meet
     after saving.

     Not measured here, and that is recorded rather than glossed: driving a
     Windows printer needs a real print dialog on his desktop, and Firefox's
     silent-print preferences hang the driver - which CLAUDE.md already warned
     about and which this session confirmed again. The claim above rests on his
     report of the behaviour, not on a measurement. */
  function renderPrintHint() {
    var host = document.getElementById('repPrintHint');
    if (!host) return;
    host.innerHTML = sheetSizeHint() +
      'Choosing <b>Save to PDF</b> in Firefox, or <b>Save as PDF</b> in Chrome '
      + 'or Edge, offers the file name above. Printing to <b>Microsoft Print to '
      + 'PDF</b> or <b>Adobe PDF</b> produces the same document, but those are '
      + 'printers and leave the File name box empty — Print / Save PDF copies '
      + 'the name to the clipboard, so press <b>Ctrl+V</b> in that box.';
  }
  window.renderPrintHint = renderPrintHint;

  /* Which paper the sheets come out on, said where the report is printed.

     Only where the browser cannot turn sheets one at a time (see
     sheetsFollowTheDialog): there the print dialog's Orientation sets every
     sheet, so the reader has to set it to match what the report was laid out
     for. Said wrongly, or not at all, the failure is a page cut off at the
     right with nothing to say why. */
  function sheetSizeHint() {
    if (!sheetsFollowTheDialog()) return '';
    return '<p><b>This version of Firefox prints every sheet the same way round.</b> '
      + 'Set <b>Orientation</b> in the print dialog to match the report: '
      + '<b>Portrait</b> unless <b>Landscape</b> is chosen on a page, which turns '
      + 'every page. Turning pages one at a time works in Chrome, Edge and '
      + 'Firefox 161 or later.</p>';
  }

  function renderFilenamePreview() {
    var host = document.getElementById('setNamePreview');
    if (!host) return;
    var docName = (typeof currentReportId !== 'undefined' && currentReportId)
      ? currentReport().docName : 'AP Installation';
    // The revision is set on the Settings page now, so this reads the saved
    // value rather than a field beside it.
    var rev = settingDefault('revision');
    // The real project name once one is open, so the preview is the actual
    // file name rather than a shape.
    var site = '', from = '', why = '';
    try {
      var picked = projectNameSource();
      site = picked.name || '';
      from = picked.from || '';
      /* The rule that decides this has been invisible, and "I can't get you
         to include the folder name" is what that costs. Every reason a folder
         is missing is printed where the name is. */
      if (picked.skippedFolder) {
        why = 'The folder it is in, \u201c' + picked.skippedFolder + '\u201d, is a place '
            + 'rather than a job, so it is left out.';
      } else if (!projectFolder) {
        why = folderMissingReason();
      }
    } catch (e) {}
    if (!site) { site = 'Project name'; from = ''; }
    var on = buildDocTitle(docName, rev, site, true);
    var off = buildDocTitle(docName, rev, site, false);
    var withRev = includeRevisionInName;
    host.innerHTML =
      '<div class="rep-set-name-row' + (withRev ? ' is-active' : '') + '">'
      + '<span class="rep-set-name-tag">With version</span>'
      + '<code>' + WD.esc(on) + '.pdf</code></div>'
      + '<div class="rep-set-name-row' + (withRev ? '' : ' is-active') + '">'
      + '<span class="rep-set-name-tag">Without</span>'
      + '<code>' + WD.esc(off) + '.pdf</code></div>'
      // Which of the four sources supplied the last segment. Worth saying:
      // the answer changes with how the file was opened, and that is not
      // something anyone would guess from looking at the name.
      + (from ? '<div class="rep-set-name-src">Project name taken from '
                + WD.esc(from) + '.'
                + (why ? ' ' + WD.esc(why) : '') + '</div>' : '');
  }
  window.renderFilenamePreview = renderFilenamePreview;
  renderPrintHint();

  function renderSettingsBanner() {
    var host = document.getElementById('settingsBanner');
    if (!host) return;
    var fields = [
      { key: 'clientName', label: 'Client / company' },
      { key: 'preparedBy', label: 'Prepared by' },
      { key: 'projectRef', label: 'Project reference' },
      { key: 'revision',   label: 'Revision' },
    ];
    var coverHtml = coverImage
      ? '<img class="rep-sb-thumb" src="' + WD.escAttr(coverImage.url) + '" alt="">'
      : '<span class="rep-sb-empty">No image</span>';
    var fieldsHtml = '';
    fields.forEach(function (f) {
      var val = settingDefault(f.key);
      fieldsHtml += '<div class="rep-sb-field">'
        + '<b>' + WD.esc(f.label) + '</b>'
        + (val ? '<span class="val">' + WD.esc(val) + '</span>'
               : '<span class="empty">Not set</span>')
        + '</div>';
    });
    /* Two actions, because the two halves of this banner are now edited in
       two places. The four values beside it are on the Settings page; the
       cover image and the file-name preview are still here, because the
       preview names the project that is open. One button for each, each
       saying where it goes - a single button reading "Edit report settings"
       would open the panel that no longer holds four of the five things
       above it. */
    host.innerHTML =
      '<div class="rep-sb-cover">' + coverHtml + '</div>'
      + '<div class="rep-sb-fields">' + fieldsHtml + '</div>'
      + '<div class="rep-sb-actions">'
      + '<a class="btn btn-secondary btn-sm" href="/settings#report">'
      + '⚙ Report settings…</a>'
      + '<button type="button" class="btn btn-secondary btn-sm" data-action="call" data-fn="openReportSettings">'
      + 'Cover image…</button></div>';
  }

  /* The four identity defaults and the file-name switch moved to the Settings
     page in v2.150.0, so this holds the cover image and the file-name preview -
     the preview stays because it names the project that is open, which the
     Settings page cannot know. */
  window.openReportSettings = function () {
    var modal = document.getElementById('reportSettingsModal');
    if (!modal) return;
    var warn = document.getElementById('setNoServer');
    if (warn) warn.hidden = settingsAvailable;
    setCoverStatus('');
    renderCoverSummary();
    renderFilenamePreview();
    modal.hidden = false;
  };

  window.closeReportSettings = function () {
    var modal = document.getElementById('reportSettingsModal');
    if (modal) modal.hidden = true;
  };

  /* `saveReportSettings` was removed in v2.150.0 along with the fields it read.
     The Settings page writes those five now, and the cover image has always
     saved itself the moment it is chosen rather than waiting for a button. */

  window.pickCoverImage = function () {
    var picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = COVER_ACCEPT;
    picker.onchange = function () {
      var f = picker.files && picker.files[0];
      if (!f) return;
      setCoverStatus('Uploading ' + f.name + '…');
      uploadCover(f)
        .then(refreshCoverInfo)
        .then(function () {
          renderCoverSummary();
          renderSettingsBanner();
          configureDirty = true;
          setCoverStatus('Saved to ' + (coverImage ? coverImage.name : 'disk'), 'ok');
        })
        .catch(function (err) {
          setCoverStatus(err && err.message ? err.message : 'That image could not be saved.', 'err');
        });
    };
    picker.click();
  };

  window.removeCoverImage = function () {
    deleteCover()
      .then(refreshCoverInfo)
      .then(function () {
        renderCoverSummary();
        renderSettingsBanner();
        configureDirty = true;
        setCoverStatus('Cover image removed', 'ok');
      })
      .catch(function (err) {
        setCoverStatus(err && err.message ? err.message : 'Could not remove the image.', 'err');
      });
  };

  /* Capture the sidebar as it stands, for this report type only.

     One button rather than a saved default per control: he configures a
     report the way he wants it once and presses this, instead of visiting a
     settings page forty-one times. A sidebar change on its own stays with
     this document - the same split the Cloud Manager owner filter settled on,
     for the same reason. A stray click must not become permanent. */
  /* Person-level preferences that happen to be shown in the sidebar. They are
     saved once, for the person, and must not also be copied into the
     per-report store - a setting living in two places is how the Settings page
     came to display a value that was not in force. */
  var PERSON_LEVEL_OPTS = ['units', 'segGranularity'];

  function collectSidebarValues() {
    var r = currentReport();
    var out = {};
    (r.sidebar || []).forEach(function (opt) {
      if (opt.id.charAt(0) === '_') return;              // grid button, not a value
      if (SETTING_IDS.indexOf(opt.id) !== -1) return;    // shared, stored globally
      if (PERSON_LEVEL_OPTS.indexOf(opt.id) !== -1) return;
      if (opt.type === 'text') return;
      out[opt.id] = (opt.id in currentOpts) ? currentOpts[opt.id]
                  : optStartValue(opt);
    });
    return out;
  }

  /* Units and section size are suite settings with a per-report override, so
     "what this option starts at" is the setting rather than the value shipped
     in the option definition. Everything else starts at its own default.

     This existed implicitly and only by accident: `setOpt` wrote the suite
     setting at the same time as the per-report value, so the two agreed for
     the rest of the session. With that write gone, a panel reading the
     shipped default would have shown "Feet" while the report rendered in
     metres - the render path has always used the setting (see `buildOpts`). */
  function suitePrefFor(id) {
    if (id === 'units') return unitsPref;
    if (id === 'segGranularity') return segGranularityPref;
    return undefined;
  }
  function optStartValue(opt) {
    // `suitePrefFor` is the whole gate. A separate list of which ids are
    // suite-backed was tried and removed: it agreed with this function by
    // hand, so the two could disagree, and adding an id to it changed nothing
    // - which a mutation proved by passing.
    var pref = suitePrefFor(opt.id);
    if (pref !== undefined && pref !== null && pref !== '') return pref;
    return opt.type === 'select' ? (opt.default || '') : !!opt.default;
  }

  window.clearReportOptionDefaults = function () {
    if (!settingsAvailable) return;
    var next = {};
    Object.keys(savedReportDefaults || {}).forEach(function (k) {
      if (k !== currentReportId) next[k] = savedReportDefaults[k];
    });
    // A pending autosave would write the values being reset straight back.
    if (_autoSaveTimer) { clearTimeout(_autoSaveTimer); _autoSaveTimer = null; }
    pushSettings({ report_defaults: next })
      .then(function () {
        /* Only what the button saves goes back - the panel's options. The
           grid, crop and combined sections, a typed client name and a page
           turned this session are not defaults, and `currentOpts = {}` used
           to throw them away with the rest. */
        (currentReport().sidebar || []).forEach(function (opt) {
          if (opt.id.charAt(0) === '_' || opt.type === 'text') return;
          delete currentOpts[opt.id];
          delete optOverrides[opt.id];
        });
        // Review was still showing the document built from the old values.
        configureDirty = true;
        renderReportOpts();
        showToast('Back to the shipped defaults for this report', 'success');
      })
      .catch(function (e) { showToast(e.message || 'Could not save', 'error'); });
  };

  // ── Auto-save per-report options ─────────────────────────────────────────
  var _autoSaveTimer = null;
  var AUTO_SAVE_DELAY = 1500;

  function scheduleAutoSave() {
    if (!settingsAvailable) return;
    if (_autoSaveTimer) clearTimeout(_autoSaveTimer);
    _autoSaveTimer = setTimeout(flushAutoSave, AUTO_SAVE_DELAY);
  }

  /* Reads the current report when it runs, so `selectReport` runs it before
     switching rather than letting the timer save one report's change under
     the next one's name. */
  function flushAutoSave() {
    if (_autoSaveTimer) clearTimeout(_autoSaveTimer);
    _autoSaveTimer = null;
    var next = {};
    Object.keys(savedReportDefaults || {}).forEach(function (k) { next[k] = savedReportDefaults[k]; });
    next[currentReportId] = collectSidebarValues();
    // Resolves true once the write has landed, false if it did not: the
    // compact layout's "Save this as my setup" must not fold the options away
    // over a save that failed. The autosave caller ignores it.
    return pushSettings({ report_defaults: next })
      .then(function () {
        savedReportDefaults = next;
        refreshRememberedState();
        var dot = document.getElementById('autoSaveIndicator');
        if (dot) {
          dot.textContent = 'Saved';
          dot.classList.add('is-saved');
          setTimeout(function () { dot.classList.remove('is-saved'); }, 1200);
        }
        return true;
      })
      .catch(function () { return false; });
  }

  // ── Report preview (what this report produces) ─────────────────────────
  function renderReportPreview() {
    var host = document.getElementById('reportPreviewCard');
    if (!host) return;
    var r = currentReport();
    var sections = r.sections || [];
    if (!sections.length) { host.hidden = true; return; }
    host.hidden = false;
    /* A disclosure, closed: the sentence is enough to confirm the right
       report was picked, and the list of what it prints is also on the
       Template step's card. Open, it took a full screen above any option. */
    var html = '<summary class="rep-preview-summary">'
      + '<span class="rep-config-icon">📄</span>'
      + '<span class="rep-preview-title">What this report produces</span>'
      + '<span class="rep-preview-desc">' + WD.esc(r.description || '') + '</span>'
      + '<span class="rep-preview-more">' + sections.length + ' part'
      +   (sections.length === 1 ? '' : 's') + '</span>'
      + '</summary>'
      + '<ul class="rep-preview-sections">';
    sections.forEach(function (s) {
      html += '<li class="rep-preview-section">'
        + '<span class="rep-preview-icon">' + (s.icon || '') + '</span>'
        + '<span class="rep-preview-body">'
        + '<b>' + WD.esc(s.title) + '</b>'
        + '<span>' + WD.esc(s.description || '') + '</span>'
        + '</span></li>';
    });
    html += '</ul>';
    if (r.readBy) {
      html += '<div class="rep-preview-meta">'
        + '<b>For:</b> ' + WD.esc(r.readBy)
        + (r.output ? ' · <b>You get:</b> ' + WD.esc(r.output) : '')
        + '</div>';
    }
    host.innerHTML = html;
  }

  // Per-report override controls -------------------------------------------
  function settingState(id) {
    var def = settingDefault(id);
    var val = (id in currentOpts) ? (currentOpts[id] || '') : '';
    if (optOverrides[id] && val !== def) return 'overridden';
    if (def) return 'inherited';
    return 'unset';
  }

  function settingBadgeHtml(id) {
    var state = settingState(id);
    var label = state === 'overridden' ? 'Changed for this report'
              : state === 'inherited' ? 'From settings'
              : 'No default saved';
    return '<span class="rep-set-state" data-state="' + state + '" data-for="' + WD.escAttr(id) + '">'
      + '<span class="rep-set-badge">' + label + '</span>'
      + (state === 'overridden'
          ? '<button type="button" class="rep-set-revert" data-action="call" data-fn="revertOptToDefault" data-arg="' + WD.escAttr(id) + '">Use default</button>'
          : '')
      + '</span>';
  }

  // Updated in place rather than by re-rendering, because these fields update on
  // every keystroke and a re-render would take the caret with it.
  function refreshSettingBadge(id) {
    var host = document.querySelector('.rep-set-state[data-for="' + id + '"]');
    if (!host) return;
    var wrap = document.createElement('div');
    wrap.innerHTML = settingBadgeHtml(id);
    host.replaceWith(wrap.firstChild);
  }

  window.revertOptToDefault = function (id) {
    delete optOverrides[id];
    var def = settingDefault(id);
    if (def) currentOpts[id] = def; else delete currentOpts[id];
    var input = document.getElementById('opt-' + id);
    if (input) input.value = def;
    refreshSettingBadge(id);
    configureDirty = true;
  };

  var STAGE_ORDER = ['template', 'configure', 'review'];
  var STAGE_ELS = {};

  window.goStage = function (name) {
    if (STAGE_ORDER.indexOf(name) === -1) return;
    if (name === 'configure' && !templateConfirmed) return;
    if (name === 'review' && !templateConfirmed) return;
    showStage(name);
  };

  function showStage(name) {
    currentStage = name;
    STAGE_ORDER.forEach(function (s) {
      var el = STAGE_ELS[s] || (STAGE_ELS[s] = document.getElementById('stage' + s.charAt(0).toUpperCase() + s.slice(1)));
      if (!el) return;
      if (s === name) el.removeAttribute('hidden');
      else el.setAttribute('hidden', '');
    });
    updateStepper();
    if (name === 'review') {
      if (configureDirty) renderReport();
      syncDocTitle();
      configureDirty = false;
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
    syncFloatActions();
  }

  /* The review bar (Print, Back to configure) sits above the first sheet. Once
     it has scrolled off-screen, floating Back to top and Print buttons stand in. */
  var TO_TOP_AFTER_PX = 400;
  function syncFloatActions() {
    var bar = document.getElementById('repFloatActions');
    if (!bar) return;
    bar.hidden = !(currentStage === 'review' && window.scrollY > TO_TOP_AFTER_PX);
  }
  window.scrollReportToTop = function () {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  window.addEventListener('scroll', syncFloatActions, { passive: true });

  function updateStepper() {
    var stepper = document.getElementById('stepper');
    if (!stepper) return;
    var currentIdx = STAGE_ORDER.indexOf(currentStage);
    STAGE_ORDER.forEach(function (s, i) {
      var pill = stepper.querySelector('[data-stage="' + s + '"]');
      if (!pill) return;
      pill.classList.remove('active', 'done');
      if (i < currentIdx) pill.classList.add('done');
      else if (i === currentIdx) pill.classList.add('active');
      var reachable = (s === 'template')
        || (s === 'configure' && templateConfirmed)
        || (s === 'review' && templateConfirmed);
      if (reachable) pill.removeAttribute('disabled');
      else pill.setAttribute('disabled', '');
    });
  }

  window.markConfigDirty = function () {
    configureDirty = true;
    // "Include cover page" is the one control that calls this; the side
    // panel lists the cover among what prints.
    renderOptsOnSummary();
  };
  window.toggleAllAps = function (checked) {
    /* With a search typed in, All and None act on the APs the search leaves
       showing - the same as a group's Toggle all. None used to clear every AP
       in the project while the list showed three, so the report quietly lost
       APs nobody could see. With no search it is the whole project, as ever. */
    var targets = apSearch.trim() ? apFilterLists().filtered : proj.accessPoints;
    targets.forEach(function (ap) {
      if (checked) apDisabled.delete(ap.id); else apDisabled.add(ap.id);
    });
    renderApFilter();
    configureDirty = true;
  };

  var dropzone = document.getElementById('dropzone');
  var fileInput = document.getElementById('fileInput');
  dropzone.addEventListener('click', function () { window.loadNewFile(); });
  dropzone.addEventListener('dragover', function (e) { e.preventDefault(); dropzone.classList.add('dragover'); });
  dropzone.addEventListener('dragleave', function () { dropzone.classList.remove('dragover'); });
  dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', function (e) {
    if (e.target.files.length) loadFile(e.target.files[0]);
  });
  var baselineInput = document.getElementById('baselineInput');
  if (baselineInput) {
    baselineInput.addEventListener('change', function (e) {
      if (e.target.files.length) loadBaselineFile(e.target.files[0]);
    });
  }
  /* Opening from disk, in the one way that knows which folder the file is in.

     A browser file input cannot answer that - File carries a name and no path
     - so on the desktop app the native picker runs instead and the bytes come
     back through the server. Anything that fails or is unavailable falls
     through to the plain input: the hosted build has no server at all, and a
     cancelled picker must not leave the page doing nothing. */
  async function openViaNativePicker() {
    if (!settingsAvailable) return false;       // hosted build, no server
    var picked;
    try {
      picked = await WD.api('organizer/pick_esx_file', {});
    } catch (e) { return false; }
    if (!picked || !picked.ok || !picked.path) {
      /* A picker that could not open is not a cancel, and until the server
         started saying which was which, every failure arrived here looking
         like one - so the fall-through promised in the comment above could
         never fire and the click did nothing at all. Returning false hands the
         caller back to the plain file input. */
      if (picked && picked.code === 'picker_unavailable') {
        showToast(picked.error + ' Use the drop zone instead.', 'error');
        return false;
      }
      return true;                                          // cancelled: done
    }

    return openEsxPath(picked.path);
  }

  /* Read a project the person chose - in the picker just now, or earlier and
     still current - through the server, which also says which folder it is in. */
  async function openEsxPath(path) {
    var resp;
    try {
      resp = await fetch('/api/report/open_esx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
        body: JSON.stringify({ path: path })
      });
    } catch (e) { return false; }
    if (!resp.ok) {
      var why = '';
      try { why = (await resp.json()).error || ''; } catch (e) {}
      showToast(why || 'That file could not be opened', 'error');
      return true;
    }
    var dec = function (h) {
      try { return decodeURIComponent(resp.headers.get(h) || ''); } catch (e) { return ''; }
    };
    var folder = dec('X-WD-Project-Folder');
    var name = dec('X-WD-File-Name') || 'project.esx';
    var blob = await resp.blob();
    await loadFile(new File([blob], name), folder, path);
    return true;
  }

  if (window.WD && WD.Project) {
    WD.Project.setLoader(function (p) { return openEsxPath(p.path); });
  }

  window.loadNewFile = async function () {
    if (await openViaNativePicker()) return;
    fileInput.value = '';
    fileInput.click();
  };

  /* The folder for a file that arrived without one.

     A drop hands the browser a name and some bytes, never a path, so this asks
     the server to look the file up under the Local project folder. It answers
     only for a single match on name *and* byte size: two buildings surveyed
     from one template is a real shape, and a wrong site printed on an
     installer's drawing is worse than no site at all.

     Anything that fails leaves the name exactly as it was before this existed
     - the .esx stem - so a missing setting, a moved file or no server at all
     costs nothing. The reason is kept so the settings preview can say it out
     loud rather than leaving him looking at a name with no site in it and no
     way to find out why. */
  async function recoverProjectFolder(file) {
    /* settingsAvailable is only true once settings/get has answered, so a
       file dropped before that was told "no server" and never looked up: the
       report kept the .esx name for good. On a slow machine that is the
       ordinary order of events. Wait for the answer, but not for ever - a
       server that never replies is the no-server case it always was. */
    if (!settingsAvailable && settingsReady) {
      var gaveUp;
      await Promise.race([settingsReady,
                          new Promise(function (done) { gaveUp = setTimeout(done, 8000); })]);
      clearTimeout(gaveUp);
    }
    if (!settingsAvailable) { folderLookup = 'no_server'; return; }
    var res;
    try {
      res = await WD.api('report/find_folder',
                         { name: file.name, size: file.size });
    } catch (e) { folderLookup = 'failed'; return; }
    if (res && res.ok && res.folder) {
      projectFolder = res.folder;
      folderLookup = '';
      return;
    }
    folderLookup = (res && res.reason) || 'failed';
  }

  var PER_PROJECT_OPTS = ['segCols', 'segRows', 'segGrids', 'cropBoxes', 'segMerges'];

  async function loadFile(file, folderName, filePath) {
    if (!file.name.toLowerCase().endsWith('.esx')) {
      showToast('Not an .esx file', 'error'); return;
    }
    try {
      var data = await file.arrayBuffer();
      esxZip = await JSZip.loadAsync(data);
      fileName = file.name;
      /* Only the native picker hands this over. A drop or a plain file input
         leaves it empty, and the drop zone is the front page - so most reports
         were named without their site in them. The file is on this machine
         either way, so when the folder did not arrive with it the server is
         asked to find it. */
      projectFolder = folderName || '';
      projectSource = { path: filePath || '', name: file.name, size: file.size };
      folderLookup = folderName ? '' : 'pending';
      if (!projectFolder) await recoverProjectFolder(file);
      await parseEsx();
      // Needs proj.projectId, so it cannot run before the parse. Coming back
      // with nothing is the ordinary state, not a failure.
      await loadFloorGrids();
      await loadSectionMemory();
      await loadHeatmapChoices();

      templateConfirmed = false;
      configureDirty = true;
      currentStage = 'template';
      // A baseline belongs to the comparison it was chosen for. Carrying it
      // across to a different project would silently compare two files nobody
      // put together.
      baseline = null; baselineName = ''; baselineError = '';
      // The grid, crop and combined sections were drawn on the last
      // project's plans, and are keyed by floor id - so they are dropped, and
      // this project's own remembered grid (see "Section grid memory") is
      // put in their place. The report's ordinary options stay as they were.
      PER_PROJECT_OPTS.forEach(function (k) { delete currentOpts[k]; });
      applySectionMemory();

      dropzone.hidden = true;
      document.getElementById('dzTopbar').hidden = true;
      document.getElementById('workspace').classList.add('active');
      syncDocTitle();
      var badge = document.getElementById('fileBadge');
      badge.textContent = fileName;
      badge.style.display = 'inline-block';

      var sub = proj.accessPoints.length + ' APs across '
        + proj.floorPlans.length + ' floor plan'
        + (proj.floorPlans.length === 1 ? '' : 's');
      var tSub = document.getElementById('templateStageSub');
      if (tSub) tSub.textContent = siteName() + ' — ' + sub;
      var cSub = document.getElementById('configStageSub');
      if (cSub) cSub.textContent = siteName() + ' — ' + sub;

      renderTemplateGallery();
      renderApFilter();
      renderReportOpts();
      showStage('template');
    } catch (err) {
      showToast('Error reading file: ' + err.message, 'error');
      console.error(err);
    }
  }

  /* Floor-plan sizes and AP coordinates go into SVG and style attributes by
     concatenation all through this file (`viewBox`, `--w`, `cx`, `x1`...). In
     a real project they are numbers; in a crafted one they can be a string
     holding a quote, which closes the attribute and lets the file write markup
     and CSS into the report. The strict CSP stops script, so this is spoofed
     report content rather than code execution - but it is fixed once, here,
     where the values enter, instead of escaping every one of the places that
     draw them. Anything that is not a finite number becomes 0. */
  function finiteOrZero(v) {
    var n = (typeof v === 'number') ? v : Number(v);
    return isFinite(n) ? n : 0;
  }
  function coerceDrawingNumbers(target) {
    (target.floorPlans || []).forEach(function (f) {
      if (!f || typeof f !== 'object') return;
      ['width', 'height', 'metersPerUnit'].forEach(function (k) {
        if (k in f) f[k] = finiteOrZero(f[k]);
      });
    });
    (target.accessPoints || []).forEach(function (a) {
      var c = a && a.location && a.location.coord;
      if (c && typeof c === 'object') { c.x = finiteOrZero(c.x); c.y = finiteOrZero(c.y); }
    });
  }

  /* *zip* defaults to the open project. The Change / Audit report reads a
     second .esx through the same parser, and one parser reading two files is
     the point: an extraction that drifts between two copies is how the same
     project comes to have two different AP counts depending on which code
     path asked. */
  async function readJson(name, zip) {
    var f = (zip || esxZip).file(name);
    if (!f) return null;
    return JSON.parse(await f.async('string'));
  }

  async function readImageAsUrl(imageId) {
    if (!imageId) return null;
    if (proj.imageUrls[imageId]) return proj.imageUrls[imageId];
    var entry = esxZip.file('image-' + imageId);
    if (!entry) return null;
    var bytes = await entry.async('uint8array');
    var meta = proj.images[imageId] || {};
    // What the file is wins over what images.json calls it - a plan labelled
    // PNG that is really an SVG is refused outright when typed image/png.
    var mime = WD.imageMime(bytes, meta.imageFormat);
    var typed = new Blob([bytes], mime ? { type: mime } : undefined);
    var url = URL.createObjectURL(typed);
    proj.imageUrls[imageId] = url;
    return url;
  }

  /* Read one .esx into *proj*, the open project, loading its floor plan
     images ready to draw. */
  async function parseEsx() {
    await parseInto(proj, esxZip, { images: true });
  }

  /* Choose the "before" .esx for the Change / Audit report.

     Its own input, not the drop zone: the drop zone replaces the project being
     reported on, and a wrong drop there would throw away the work of setting
     the report up. A file that is not an .esx, or that carries no access
     points, is refused *here* with the reason on the control, rather than
     accepted and then rendered as a comparison against nothing. */
  window.chooseBaseline = async function () {
    var input = document.getElementById('baselineInput');
    if (!input) return;
    input.value = '';
    input.click();
  };

  async function loadBaselineFile(file) {
    baselineError = '';
    if (!file) return;
    if (!/\.esx$/i.test(file.name)) {
      baselineError = 'That is not an .esx file.';
      baseline = null; baselineName = '';
      renderReportOpts(); window.renderReport(); return;
    }
    try {
      var zip = await JSZip.loadAsync(await file.arrayBuffer());
      var parsed = await parseInto({}, zip, { images: false });
      if (!parsed.accessPoints.length) {
        baselineError = 'That .esx has no access points in it, so there is '
          + 'nothing to compare against.';
        baseline = null; baselineName = '';
      } else {
        baseline = parsed;
        baselineName = file.name;
      }
    } catch (err) {
      baseline = null; baselineName = '';
      baselineError = 'Could not read that file: ' + err.message;
    }
    baselineChanged();
  }

  window.clearBaseline = function () {
    baseline = null; baselineName = ''; baselineError = '';
    baselineChanged();
  };

  /* Redraw the control, and the document if it is the thing on screen.

     Choosing a file from the Configure step must still leave the Review step
     correct when it is reached, which is what ``configureDirty`` is for -
     ``showStage`` re-renders on it. Rendering unconditionally would build the
     whole document into a hidden canvas on every pick, and on a project with
     floor plans that is real work for something nobody is looking at. */
  function baselineChanged() {
    configureDirty = true;
    renderReportOpts();
    if (currentStage === 'review') {
      window.renderReport();
      configureDirty = false;
    }
  }

  /* Read one .esx into *target*.

     The Change / Audit report needs a second project parsed the same way, and
     only the same way: a baseline whose AP list was built by slightly
     different code would report differences that are the parser's rather than
     the design's. Images are the one part it does not need - the overlay is
     drawn on the *current* floor plan, with the old positions marked on it -
     so ``opts.images`` is off for a baseline and a 40 MB before-file costs no
     object URLs. */
  async function parseInto(target, zip, popts) {
    var ap = await readJson('accessPoints.json', zip);
    var rad = await readJson('simulatedRadios.json', zip);
    var ant = await readJson('antennaTypes.json', zip);
    var fp = await readJson('floorPlans.json', zip);
    var img = await readJson('images.json', zip);
    var bld = await readJson('buildings.json', zip);
    var bf = await readJson('buildingFloors.json', zip);
    var nts = await readJson('notes.json', zip);
    var apm = await readJson('accessPointMeasurements.json', zip);
    var mr = await readJson('measuredRadios.json', zip);
    var sv = await readJson('surveys.json', zip);
    var perSurveyFiles = zip.file(/^survey-[a-f0-9\-]+\.json$/);
    var perSurveyArrays = [];
    for (var psi = 0; psi < perSurveyFiles.length; psi++) {
      try {
        var body = JSON.parse(await perSurveyFiles[psi].async('string'));
        if (body && Array.isArray(body.surveys)) perSurveyArrays.push(body.surveys);
      } catch (e) {}
    }

    // Only used when the .esx has been renamed to something that says nothing
    // about the job, so a report never ends up named after "final.esx".
    var pj = null;
    try { pj = await readJson('project.json', zip); } catch (e) {}
    target.projectName = (pj && pj.project && (pj.project.name || pj.project.title)) || '';
    /* Ekahau's own id for this project. It survives every rename, upload and
       download, which is why the column grid calibration is filed under it -
       renaming the file, or the project inside it, must not cost the two
       clicks that set the grid up. */
    target.projectId = (pj && pj.project && pj.project.id) || '';

    target.accessPoints = (ap && ap.accessPoints) || [];
    target.radios = (rad && rad.simulatedRadios) || [];
    target.antennas = {};
    ((ant && ant.antennaTypes) || []).forEach(function (a) { target.antennas[a.id] = a; });
    target.floorPlans = (fp && fp.floorPlans) || [];
    coerceDrawingNumbers(target);
    target.images = {};
    ((img && img.images) || []).forEach(function (i) { target.images[i.id] = i; });
    target.buildings = {};
    ((bld && bld.buildings) || []).forEach(function (b) { target.buildings[b.id] = b; });
    target.buildingFloors = {};
    ((bf && bf.buildingFloors) || []).forEach(function (x) { target.buildingFloors[x.floorPlanId] = x; });
    // Notes hang off an AP by id. There is no separate pictureNotes.json in a
    // real project - verified against one carrying both a text note and a
    // photo note: a note is a picture note when its imageIds is non-empty, and
    // such a note can carry no text at all.
    target.notes = {};
    ((nts && nts.notes) || []).forEach(function (n) {
      if (n && n.id) target.notes[n.id] = n;
    });
    target.measurements = (apm && apm.accessPointMeasurements) || [];
    target.measuredRadios = (mr && mr.measuredRadios) || [];
    target.surveys = (sv && sv.surveys) ? sv.surveys.slice() : [];
    for (var psj = 0; psj < perSurveyArrays.length; psj++) {
      for (var psk = 0; psk < perSurveyArrays[psj].length; psk++) {
        target.surveys.push(perSurveyArrays[psj][psk]);
      }
    }
    target.imageUrls = {};

    if (popts && popts.images) {
      apDisabled = new Set();
      floorOff = new Set();
      for (var i = 0; i < target.floorPlans.length; i++) {
        var f = target.floorPlans[i];
        await readImageAsUrl(f.bitmapImageId || f.imageId);
      }
    }
    return target;
  }

  /* The "#" column is 0.58in wide because it holds a number. When a name
     carries no "APnn" this used to return the whole name, so the map marker
     printed "Access Point" while the table printed "Access Poi" - the marker
     pill grows to fit and a table cell clips. Both surfaces call this
     function, so the disagreement was never in the derivation; it was that
     the derivation could return something no "#" column can hold.

     A trailing number anywhere in the name is used if there is one. Failing
     that the name is cut here, once, so that every surface shows the same
     cut - and the full name is beside it in the AP name column. */
  var SHORT_LABEL_MAX = 7;

  function apLabel(ap, mode) {
    var n = (ap && ap.name) || '';
    if (mode === 'full') return n;
    // Ekahau appends "-001" when an AP is duplicated, so the number is not
    // always the last thing in the name. Anchoring on end-of-string made
    // ACME1-01-00-01-AP05-001 fail to match and fall through to the whole
    // name - in a column sized for two characters, and on the map marker.
    var m = n.match(/AP[\-_\s]?(\d+[A-Za-z]?)(?:[\-_](\d+))?\s*$/i);
    if (m) return m[2] ? m[1] + '-' + m[2] : m[1];
    // No "APnn" at all. A trailing number is still a number somebody wrote.
    var t = n.match(/(\d+)\s*$/);
    if (t) return t[1];
    var trimmed = n.trim();
    return trimmed.length > SHORT_LABEL_MAX
      ? trimmed.slice(0, SHORT_LABEL_MAX - 1) + '\u2026'
      : trimmed;
  }

  /* A floor plan imported from CAD carries a generated name like
     "200 Sample TF_Overall Plan background_2026-08-14". The full name
     belongs in the floor heading, which has a whole line for it; repeating it
     in a table cell sized for a few characters is what made rows explode. */
  function shortFloorLabel(name) {
    var s = String(name || '').trim();
    if (!s) return '';
    s = s.replace(/[_\s]*\d{4}-\d{2}-\d{2}\s*$/, '');   // trailing export date
    var cut = s.indexOf('_');
    if (cut > 2) s = s.slice(0, cut);
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > 24 ? s.slice(0, 23) + '\u2026' : s;
  }
  /* What an antenna's stored radiation pattern says about it.

     An .esx antenna type carries `hplane` (the pattern seen from above) and
     `eplane` (from the side) as `{ alignmentAngle, gains: [{angle, gain}] }`.
     It does not carry a beam width, and its `directional` flag is Ekahau's
     library label rather than a measurement: the Aruba AP-679 Wide is flagged
     `directional: false` with a 9 dBi peak, about 20 dB of front-to-back and a
     half-power beam near 100 degrees. Trusting the flag alone filed that AP
     under omni, so it never reached the Aim Sheet and never got a cone.

     `spread` is the gap between the loudest and quietest direction in the
     horizontal plane, `h3` / `v3` the arc around the peak that stays within
     3 dB of it. An omni is flat to within a few dB and its arc is the whole
     circle. Cached per antenna, since every table row asks. */
  var patternCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function planeArc3dB(plane) {
    var g = plane && plane.gains;
    if (!Array.isArray(g) || g.length < 8) return null;
    var pts = g.filter(function (e) {
      return e && typeof e.angle === 'number' && typeof e.gain === 'number';
    }).sort(function (x, y) { return x.angle - y.angle; });
    var n = pts.length;
    if (n < 8) return null;
    var step = 360 / n, peak = 0, lo = Infinity;
    pts.forEach(function (e, i) {
      if (e.gain > pts[peak].gain) peak = i;
      if (e.gain < lo) lo = e.gain;
    });
    var top = pts[peak].gain, floor = top - 3, count = 1, i;
    for (i = 1; i < n && pts[(peak + i) % n].gain >= floor; i++) count++;
    var back = 0;
    for (i = 1; i < n - count + 1 && pts[(peak - i + n) % n].gain >= floor; i++) back++;
    count += back;
    return { arc: Math.min(360, count * step), spread: top - lo };
  }
  function patternSummary(ant) {
    if (!ant || typeof ant !== 'object') return null;
    if (patternCache && patternCache.has(ant)) return patternCache.get(ant);
    var h = planeArc3dB(ant.hplane), v = planeArc3dB(ant.eplane);
    var out = h ? { h3: h.arc, spread: h.spread, v3: v ? v.arc : null } : null;
    if (patternCache) patternCache.set(ant, out);
    return out;
  }
  function antennaIsDirectional(ant) {
    if (!ant) return false;
    if (ant.directional === true) return true;
    var byLabel = ant.directional === false ? false : !/omni/i.test(ant.name || '');
    if (byLabel) return true;
    // Ekahau's label says omni; the pattern may disagree.
    var p = patternSummary(ant);
    return !!(p && p.spread >= 10 && p.h3 <= 200);
  }
  /* The beam widths to print: the figures the file states, else, for a
     directional antenna, the 3 dB arcs of its pattern. `derivedH` / `derivedV`
     say which were measured here, so the table can mark them as approximate. */
  function antennaBeam(a) {
    var h = a.beamWidthHorizontal, v = a.beamWidthVertical, dh = false, dv = false;
    if ((h == null || v == null) && antennaIsDirectional(a)) {
      var p = patternSummary(a);
      if (p) {
        if (h == null && p.h3 != null) { h = Math.round(p.h3); dh = true; }
        if (v == null && p.v3 != null) { v = Math.round(p.v3); dv = true; }
      }
    }
    return { h: h, v: v, derivedH: dh, derivedV: dv };
  }
  // `antennas`: the project the radio belongs to, when it is not the open one.
  function radioIsDirectional(r, antennas) {
    if (!r || r.antennaDirection == null) return false;
    return antennaIsDirectional((antennas || proj.antennas)[r.antennaTypeId]);
  }
  function apIsOmniOnly(ap) {
    var rs = proj.radios.filter(function (r) { return r.accessPointId === ap.id; });
    /* An AP with no radio has no antenna to aim. It used to count as
       directional, so the Aim Sheet listed it as "omni" under a cover that
       counted it among the directional APs. */
    if (!rs.length) return true;
    return rs.every(function (r) {
      if (!r.antennaTypeId) return true;
      var a = proj.antennas[r.antennaTypeId];
      if (!a) return true;
      return !antennaIsDirectional(a);
    });
  }
  /* The antennas the design actually uses, not the project's whole antenna
     library: Ekahau keeps every type in the file, so one library entry with a
     beam width kept "Antenna specs reference" switched on for a project whose
     APs are all integrated, and the page it printed listed nothing to read. */
  function hasAnyBeamWidth(p) {
    var used = {};
    (p.radios || []).forEach(function (r) {
      if (r.antennaTypeId && drIsLiveWifi(r)) used[r.antennaTypeId] = true;
    });
    return Object.keys(used).some(function (id) {
      var a = (p.antennas || {})[id];
      if (!a) return false;
      var b = antennaBeam(a);
      return b.h != null || b.v != null;
    });
  }

  /* The radios an AP is on the air with. A radio switched off in the design,
     and a Bluetooth or other non-Wi-Fi radio, carries no channel and no Wi-Fi
     antenna; the Installation table printed them as live ("15 dBm, 20 dBm",
     "2402 (2.4 GHz)"), and the BOM and Summary counted their antennas. */
  function liveRadiosOf(apId) {
    return proj.radios.filter(function (r) {
      return r.accessPointId === apId && drIsLiveWifi(r);
    });
  }

  /* One spelling of a mount for every report: Ekahau stores CEILING and
     WALL_MOUNT, the BOM printed "Ceiling" and the Installation table the raw
     "CEILING". */
  function humanMount(m) {
    if (!m) return '';
    var t = String(m).replace(/_/g, ' ').toLowerCase();
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  /* An .esx band code as people say it. */
  var BAND_WORDS = { TWO: '2.4 GHz', FIVE: '5 GHz', SIX: '6 GHz' };

  /* A height below zero is a data error, not a mount height: printing
     "-3.3 ft" tells an installer to dig. A dash says nothing was usable. */
  function fmtMountHeight(m, opts) {
    return (typeof m === 'number' && m < 0) ? '\u2014' : fmtLength(m, opts);
  }

  /* Azimuth is a bearing; 450 is 90. */
  function normBearing(deg) {
    return ((deg % 360) + 360) % 360;
  }

  /* One definition of "floors" for the cover, the overview tile and the
     header: the real floor plans the APs it covers sit on. "(No floor plan)"
     is a heading for APs with nowhere to be, not a floor plan, and counting it
     made a project with none claim one. */
  function floorCountOf(aps, ctx) {
    var seen = {};
    (aps || []).forEach(function (ap) {
      var fp = ctx.floorPlanForAp(ap);
      if (fp) seen[fp.id] = true;
    });
    return Object.keys(seen).length;
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function primaryRadio(apId) {
    var rs = proj.radios.filter(function (r) { return r.accessPointId === apId; });
    /* A radio switched off in the design is not what the AP is mounted as, and
       a disabled first radio was supplying the height, mount and antenna of an
       AP whose live radio is somewhere else entirely. */
    var live = rs.filter(function (r) { return r.enabled !== false; });
    if (live.length) rs = live;
    return rs.find(function (r) { return r.radioTechnology === 'IEEE802_11'; }) || rs[0] || null;
  }
  /* The radio an antenna is aimed from.

     primaryRadio answers "which radio describes this AP" and returns the first
     Wi-Fi one. On an AP with a 2.4 GHz omni radio listed ahead of a 5 GHz
     sector radio that is the omni, so the Aim Sheet printed "omni" for an AP
     with a 135 degree azimuth and the Placement Map drew no cone for it. Aim
     and cones ask a different question - which radio has something to point -
     so they take the first live radio on a directional antenna, preferring
     one that actually has an azimuth. */
  function aimRadio(apId) {
    var rs = proj.radios.filter(function (r) { return r.accessPointId === apId; });
    var live = rs.filter(function (r) { return r.enabled !== false; });
    if (live.length) rs = live;
    var wifi = rs.filter(function (r) { return r.radioTechnology === 'IEEE802_11'; });
    if (wifi.length) rs = wifi;
    var directional = rs.filter(function (r) {
      return antennaIsDirectional(proj.antennas[r.antennaTypeId]);
    });
    if (directional.length) {
      return directional.find(function (r) { return r.antennaDirection != null; })
        || directional[0];
    }
    return primaryRadio(apId);
  }
  /* The directional APs a map cannot draw a cone for: the antenna is
     directional and the project holds no azimuth for it. The marker is still
     the directional one, so a map with all of these on it read as "cones are
     broken" - nothing on the sheet said the cone was missing because the
     design never recorded which way the antenna points. Sorted the way an
     installer reads names. */
  function aimlessApNames(aps) {
    var names = [];
    (aps || []).forEach(function (ap) {
      var r = aimRadio(ap.id);
      if (r && antennaIsDirectional(proj.antennas[r.antennaTypeId]) && r.antennaDirection == null) {
        names.push(ap.name || '(unnamed)');
      }
    });
    return names.sort(function (x, y) { return x.localeCompare(y, undefined, { numeric: true }); });
  }
  /* The note under a map that is meant to carry cones, for the APs that
     cannot. Empty when cones are off or every directional AP has an azimuth. */
  function noConeNote(aps, opts) {
    if (opts.showCones === false) return '';
    var names = aimlessApNames(aps);
    if (!names.length) return '';
    var shown = names.slice(0, 12).map(WD.esc).join(', ');
    var more = names.length > 12 ? ' and ' + (names.length - 12) + ' more' : '';
    return '<div class="rep-overview-note">' + names.length + ' directional AP'
      + (names.length === 1 ? ' has' : 's have')
      + ' no azimuth saved in the project, so no aiming cone is drawn for '
      + (names.length === 1 ? 'it' : 'them') + ': ' + shown + more
      + '. Set the antenna direction in Ekahau and run the report again.</div>';
  }
  /* An azimuth as it should be read: 0 to 359.9, however the file stored it.
     A design can carry 450 or -45; printing those raw sent an installer to
     "-45 (NW)" with a compass that has no negative side. */
  function normAzimuth(deg) {
    var n = ((Number(deg) % 360) + 360) % 360;
    n = Math.round(n * 10) / 10;
    return n >= 360 ? 0 : n;
  }
  function compass(deg) {
    var dirs =['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
    var norm = ((deg % 360) + 360) % 360;
    return dirs[Math.floor((norm + 11.25) / 22.5) % 16];
  }
  function metersToFt(m) { return m * M_TO_FT; }

  /* Every length in an .esx is stored in metres - metersPerUnit is the only
     scale the file carries - so metric leaks into the output unless something
     converts it deliberately. The project file has no display-unit field of
     its own (projectConfiguration.displayOptions carries one unrelated key),
     so Ekahau keeps that preference in the application and the report cannot
     read it. It is a setting here instead, defaulting to feet.

     One unit, not two. These pages are read on a ladder, and "7.62 m (25 ft)"
     is two numbers to scan where one will do. */
  function fmtLength(meters, opts, digits) {
    if (meters == null || isNaN(meters)) return '—';
    // A foot is a small enough step that one decimal is plenty; a metre is
    // three feet, so metric needs two to say the same thing. 3.048 m is
    // "10 ft" or "3.05 m", never a bare "3 m".
    if (unitsOf(opts) === 'meters') return fmtFixed(meters, digits == null ? 2 : digits) + ' m';
    return fmtFixed(meters * M_TO_FT, digits == null ? 1 : digits) + ' ft';
  }

  function unitsOf(opts) {
    opts = opts || {};
    if (opts.units === 'meters' || opts.units === 'feet') return opts.units;
    // Pre-2.32 reports carried a boolean "show both units" flag; anyone who
    // had turned it off wanted metric only.
    if (opts.imperial === false) return 'meters';
    // A report with no units option of its own (the Placement Map) prints in
    // the unit chosen in Settings, not in feet regardless.
    return unitsPref === 'meters' ? 'meters' : 'feet';
  }
  /* Drop a trailing zero that says nothing - 12.50 is 12.5 - but only after a
     decimal point.

     The old form was `toFixed(dp).replace(/\.?0+$/, '')`, which with no
     decimals to work on ate the number's own digits: `fmt(20, 0)` returned
     "2" and `fmt(180, 0)` returned "18". One caller did that in shipped
     output - the transmit power on an AP Placement Map label - so a design
     carrying 20 dBm printed "2 dBm" on the drawing an installer works from,
     and 10 dBm printed "1 dBm". Every other call asks for a decimal, where
     the point stops the match early, which is why this survived. */
  function fmt(n, dp) {
    var s = Number(n).toFixed(dp);
    return s.indexOf('.') === -1 ? s : s.replace(/0+$/, '').replace(/\.$/, '');
  }
  // Same, but keeps the decimal it was asked for. A column of heights reads as
  // a column when they all have one.
  function fmtFixed(n, dp) { return Number(n).toFixed(dp); }
  function formatReadableDate(d) {
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  }
  function freqToChannel(freqMHz) {
    if (!freqMHz) return '—';
    if (Number(freqMHz) === 2484) return 14;   // Japan's channel 14 is off the 5 MHz step
    if (freqMHz >= 2412 && freqMHz <= 2484) return Math.round((freqMHz - 2407) / 5);
    if (freqMHz >= 5170 && freqMHz <= 5885) return Math.round((freqMHz - 5000) / 5);
    if (freqMHz >= 5955 && freqMHz <= 7115) return Math.round((freqMHz - 5950) / 5);
    return freqMHz;
  }
  function floorPlanForAp(ap) {
    if (!ap.location) return null;
    return proj.floorPlans.find(function (f) { return f.id === ap.location.floorPlanId; }) || null;
  }


  function groupApsByFloor(aps, ctx) {
    var byFloor = {};
    aps.forEach(function (ap) {
      var fp = ctx.floorPlanForAp(ap);
      var key = fp ? fp.id : '_none';
      (byFloor[key] = byFloor[key] || []).push(ap);
    });
    return byFloor;
  }

  /* Building, then storey, then name - the order the building is climbed in.
     By name alone "Floor 2 Mezzanine" printed before "Floor 1 Warehouse
     Level 1", in the maps, the label pages, the notes and every table, while
     the Summary kept the file's order, so two reports of one project listed
     its floors differently. A floor with no storey number sorts after the
     numbered ones in its building, by name. */
  function sortedFloorOrder(byFloor) {
    function buildingOf(fp) {
      var bf = proj.buildingFloors && proj.buildingFloors[fp.id];
      var b = bf && proj.buildings && proj.buildings[bf.buildingId];
      return (b && b.name) || '';
    }
    var order = proj.floorPlans.slice().sort(function (a, b) {
      var ba = buildingOf(a), bb = buildingOf(b);
      if (ba !== bb) {
        if (!ba) return 1;
        if (!bb) return -1;
        return ba.localeCompare(bb, undefined, { numeric: true });
      }
      var na = floorNumberFor(a), nb = floorNumberFor(b);
      if (na !== nb) {
        if (na == null) return 1;
        if (nb == null) return -1;
        return na - nb;
      }
      return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
    });
    if (byFloor['_none']) order.push({ id: '_none', name: '(No floor plan)' });
    return order;
  }

  /* ══ Comparing two projects ═══════════════════════════════════════════════

     What the Change / Audit report rests on. Kept as plain functions over two
     parsed projects, with no DOM and no module state, because the awkward
     parts here are arithmetic and they are worth being able to test directly.

     **Matching is by id first and name second, and never by position.**
     Ekahau's AP id survives every edit, so where the after-file is a
     descendant of the before-file - somebody opened the design, moved things
     and saved, which is the ordinary case - every AP matches exactly and the
     name is free to have changed. Name matching is the fallback for an AP that
     was deleted and re-added, and for two files with no shared lineage.
     Position is deliberately not a key: a moved AP is the thing being looked
     for, so matching on where it is would hide exactly what the report is for.

     **The trap this has to survive is a re-cropped floor plan.** Coordinates
     live in full image pixel space, so trimming a plan between the two saves
     - which is what PlanTrim is for, and he uses it - shifts every coordinate
     on that floor by the crop offset. Reported naively that is seventy APs
     that all moved, which is worse than useless: it buries the two that really
     did. So where a floor's image has changed size the two coordinate spaces
     are known not to be comparable, the shift is measured as the median
     displacement of the matched APs, and it is taken out and *said on the
     page*. Where the image is the same size the spaces are the same and a
     displacement is a real move. */

  // Below this, a difference is a nudge in the design rather than a decision
  // to put the AP somewhere else. In metres, because that is what an .esx
  // stores; the option that sets it names both units.
  var DEFAULT_MOVE_THRESHOLD_M = 0.5;
  // A floor with no scale has no metres to threshold in; a move there counts
  // at this many image pixels, and the report says so.
  var NO_SCALE_MOVE_PX = 10;

  function apCoord(ap) {
    var loc = ap && ap.location;
    return (loc && loc.coord) || null;
  }

  function normName(ap) {
    return String((ap && ap.name) || '').trim().toLowerCase();
  }

  /* Pair the APs of two projects. Returns matched pairs plus what is left over
     on each side. *byName* carries the fallback so a caller can report how a
     pair was found - an id match and a name match do not deserve equal trust,
     and the report says which it was. */
  function matchAccessPoints(beforeAps, afterAps) {
    var matched = [];
    var afterById = {};
    afterAps.forEach(function (a) { if (a && a.id) afterById[a.id] = a; });

    var usedAfter = {};
    var leftoverBefore = [];
    beforeAps.forEach(function (b) {
      var a = b && b.id ? afterById[b.id] : null;
      if (a && !usedAfter[a.id]) {
        usedAfter[a.id] = true;
        matched.push({ before: b, after: a, by: 'id' });
      } else {
        leftoverBefore.push(b);
      }
    });

    /* Name is a weaker key and is only allowed to match one-to-one. Two APs
       called "AP" on either side must not pair off arbitrarily: an ambiguous
       name is treated as no match, so they surface as one removed and one
       added, which is true, rather than as a pair that silently invented a
       relationship. */
    var freeAfter = afterAps.filter(function (a) { return !usedAfter[a.id]; });
    var afterByName = {};
    freeAfter.forEach(function (a) {
      var k = normName(a);
      if (!k) return;
      afterByName[k] = afterByName[k] === undefined ? a : null;   // null = ambiguous
    });
    var beforeNameCount = {};
    leftoverBefore.forEach(function (b) {
      var k = normName(b);
      if (k) beforeNameCount[k] = (beforeNameCount[k] || 0) + 1;
    });

    var removed = [];
    leftoverBefore.forEach(function (b) {
      var k = normName(b);
      var a = k && beforeNameCount[k] === 1 ? afterByName[k] : null;
      if (a && !usedAfter[a.id]) {
        usedAfter[a.id] = true;
        matched.push({ before: b, after: a, by: 'name' });
      } else {
        removed.push(b);
      }
    });

    var added = afterAps.filter(function (a) { return !usedAfter[a.id]; });
    return { matched: matched, added: added, removed: removed };
  }

  /* Pair the floors of two projects: by id, then by name. A floor whose id
     changed but whose name did not is the same floor to everyone except the
     file. */
  function matchFloors(beforeFloors, afterFloors) {
    var pairs = [];
    var usedAfter = {};
    var byId = {};
    afterFloors.forEach(function (f) { if (f && f.id) byId[f.id] = f; });
    beforeFloors.forEach(function (b) {
      var a = b && b.id ? byId[b.id] : null;
      if (a && !usedAfter[a.id]) { usedAfter[a.id] = true; pairs.push({ before: b, after: a }); }
    });
    var freeAfter = afterFloors.filter(function (f) { return !usedAfter[f.id]; });
    beforeFloors.forEach(function (b) {
      if (pairs.some(function (p) { return p.before === b; })) return;
      var a = freeAfter.find(function (f) {
        return !usedAfter[f.id]
          && String(f.name || '').trim().toLowerCase() === String(b.name || '').trim().toLowerCase()
          && String(f.name || '').trim() !== '';
      });
      if (a) { usedAfter[a.id] = true; pairs.push({ before: b, after: a }); }
    });
    return pairs;
  }

  function median(values) {
    if (!values.length) return 0;
    var s = values.slice().sort(function (a, b) { return a - b; });
    var m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /* The offset to take out of one floor's before-coordinates, or null.

     Only ever non-null when the floor plan image has *changed size*, which is
     the observable fact that says the two coordinate spaces are different.
     Where it has not, a displacement is a real move and must not be explained
     away - a compensation that fired on an ordinary floor would hide every
     move on it, which is the more dangerous of the two failures. */
  function cropShiftFor(pair, pairsOnFloor) {
    var b = pair.before, a = pair.after;
    if (!b || !a) return null;
    var sameSize = Number(b.width) === Number(a.width)
                && Number(b.height) === Number(a.height);
    if (sameSize) return null;
    /* A plan re-imported at another resolution doubles every coordinate and
       halves metersPerUnit, so the two spaces differ by a *scale* as well as
       an offset. Taking only the offset reported thirty-odd APs as moved by
       up to 76 ft, and a 810 px "crop", over a building nobody had touched.
       The scale is known exactly from the two metersPerUnit values, so it is
       applied first and the median offset is measured after it. */
    var mb = Number(b.metersPerUnit), ma = Number(a.metersPerUnit);
    var scale = mb > 0 && ma > 0 && isFinite(mb) && isFinite(ma) ? mb / ma : 1;
    if (Math.abs(scale - 1) < 1e-6) scale = 1;
    var dxs = [], dys = [];
    pairsOnFloor.forEach(function (p) {
      var cb = apCoord(p.before), ca = apCoord(p.after);
      if (cb && ca) { dxs.push(ca.x - cb.x * scale); dys.push(ca.y - cb.y * scale); }
    });
    // Two points cannot tell a shift from a pair of moves.
    if (dxs.length < 3) {
      return scale === 1 ? null : { scale: scale, dx: 0, dy: 0, count: dxs.length };
    }
    return { scale: scale, dx: median(dxs), dy: median(dys), count: dxs.length };
  }

  /* Where a before-coordinate lands in the after plan's pixel space. */
  function shiftPoint(c, shift) {
    if (!shift) return { x: c.x, y: c.y };
    var k = shift.scale || 1;
    return { x: c.x * k + shift.dx, y: c.y * k + shift.dy };
  }

  function deg(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  /* How far apart two angles are, the short way round. 359 and 1 are two
     degrees apart, not three hundred and fifty eight - and an antenna nudged
     across north is the case that gets this wrong. */
  function angleDelta(a, b) {
    if (a === null || b === null) return null;
    var d = ((a - b) % 360 + 360) % 360;
    return d > 180 ? 360 - d : d;
  }

  /* The radio a comparison reads, for either project. ``primaryRadio`` above
     answers the same question for the open project only, off module state; a
     baseline has its own radio list and cannot use it. */
  function radioIndexFor(project) {
    var byAp = {};
    ((project && project.radios) || []).forEach(function (r) {
      if (!r || !r.accessPointId) return;
      var cur = byAp[r.accessPointId];
      /* A switched-off radio is not what the AP is mounted as: it is skipped
         for an enabled one, as ``primaryRadio`` does for the open project. */
      var rLive = r.enabled !== false, curLive = !cur || cur.enabled !== false;
      if (!cur || (rLive && !curLive)
          || (rLive === curLive && r.radioTechnology === 'IEEE802_11'
              && cur.radioTechnology !== 'IEEE802_11')) {
        byAp[r.accessPointId] = r;
      }
    });
    return byAp;
  }

  function radiosByAp(project) {
    var byAp = {};
    ((project && project.radios) || []).forEach(function (r) {
      if (!r || !r.accessPointId) return;
      (byAp[r.accessPointId] = byAp[r.accessPointId] || []).push(r);
    });
    return byAp;
  }

  /* What the radios of one AP did between the two files: channel, width and
     transmit power, a radio switched on or off, a radio added or removed.
     These are the settings a change-control review is about, and the report
     used to compare none of them while saying "same hardware". Frequencies
     are compared as stored - the channel *number* is a display matter and is
     worked out where it is printed. */
  function airFreqs(r) {
    return ((r && r.channelByCenterFrequencyDefinedNarrowChannels) || [])
      .map(Number).filter(function (x) { return isFinite(x) && x > 0; })
      .sort(function (x, y) { return x - y; });
  }
  function bandLabelOf(freqs) {
    if (!freqs.length) return '';
    return freqs[0] < 3000 ? '2.4 GHz' : freqs[0] < 5925 ? '5 GHz' : '6 GHz';
  }
  function isWifiRadio(r) {
    return !r.radioTechnology || r.radioTechnology === 'IEEE802_11';
  }
  function radioSlot(r) {
    return (r.radioTechnology || 'IEEE802_11') + '|' + bandLabelOf(airFreqs(r));
  }
  function radioChanges(rbs, ras) {
    var out = [], pairs = [], usedA = {}, leftB = [];
    rbs.forEach(function (b, i) {
      var j = -1;
      if (b.id) {
        for (var k = 0; k < ras.length; k++) {
          if (!usedA[k] && ras[k].id === b.id) { j = k; break; }
        }
      }
      if (j >= 0) { usedA[j] = true; pairs.push([b, ras[j]]); } else { leftB.push(b); }
    });
    // Radios without a shared id pair by technology and band, one to one.
    leftB.forEach(function (b) {
      var j = -1;
      for (var k = 0; k < ras.length; k++) {
        if (!usedA[k] && radioSlot(ras[k]) === radioSlot(b)) { j = k; break; }
      }
      if (j >= 0) { usedA[j] = true; pairs.push([b, ras[j]]); }
      else {
        out.push({ kind: 'radio', action: 'removed', band: bandLabelOf(airFreqs(b)),
                   wifi: isWifiRadio(b) });
      }
    });
    ras.forEach(function (a, k) {
      if (!usedA[k]) {
        out.push({ kind: 'radio', action: 'added', band: bandLabelOf(airFreqs(a)),
                   wifi: isWifiRadio(a) });
      }
    });
    pairs.forEach(function (pr) {
      var b = pr[0], a = pr[1];
      var fb = airFreqs(b), fa = airFreqs(a);
      var band = bandLabelOf(fa) || bandLabelOf(fb);
      var onB = b.enabled !== false, onA = a.enabled !== false;
      if (onB !== onA) {
        out.push({ kind: 'radio', action: onA ? 'enabled' : 'disabled', band: band,
                   wifi: isWifiRadio(a) });
        return;
      }
      // Off, or not Wi-Fi: it has no channel plan to compare.
      if (!onA || !isWifiRadio(a) || !isWifiRadio(b)) return;
      var sameList = fb.length === fa.length && fb.every(function (f, i) { return f === fa[i]; });
      if (!sameList && (fb.length || fa.length)) {
        if (!fb.length || !fa.length || fb[0] !== fa[0]
            || (fb.length === fa.length)) {
          out.push({ kind: 'channel', band: band, fromBand: bandLabelOf(fb),
                     toBand: bandLabelOf(fa), from: fb, to: fa });
        }
        if (fb.length && fa.length && fb.length !== fa.length) {
          out.push({ kind: 'width', band: band, from: fb.length * 20, to: fa.length * 20 });
        }
      }
      var tb = typeof b.transmitPower === 'number' && isFinite(b.transmitPower) ? b.transmitPower : null;
      var ta = typeof a.transmitPower === 'number' && isFinite(a.transmitPower) ? a.transmitPower : null;
      if ((tb === null) !== (ta === null) || (tb !== null && Math.abs(ta - tb) >= 0.05)) {
        out.push({ kind: 'power', band: band, from: tb, to: ta });
      }
    });
    return out;
  }

  /* What is different about one matched pair. An empty list means the AP is
     unchanged, which is most of them on a real comparison and is why the
     report leads with the changes rather than the inventory. */
  function changesFor(pair, ctxInfo) {
    var b = pair.before, a = pair.after;
    var rb = ctxInfo.beforeRadios[b.id] || null;
    var ra = ctxInfo.afterRadios[a.id] || null;
    var out = [];

    if (String(b.name || '') !== String(a.name || '')) {
      out.push({ kind: 'renamed', from: b.name || '(unnamed)', to: a.name || '(unnamed)' });
    }
    if (String(b.model || '') !== String(a.model || '')) {
      out.push({ kind: 'model', from: b.model || '—', to: a.model || '—' });
    }
    if (String(b.vendor || '') !== String(a.vendor || '')) {
      out.push({ kind: 'vendor', from: b.vendor || '—', to: a.vendor || '—' });
    }

    var lb = b.location || {}, la = a.location || {};
    var floorChanged = ctxInfo.floorKeyOf(lb.floorPlanId, 'before')
                    !== ctxInfo.floorKeyOf(la.floorPlanId, 'after');
    if (floorChanged) {
      out.push({ kind: 'floor',
                 from: ctxInfo.floorNameOf(lb.floorPlanId, 'before'),
                 to: ctxInfo.floorNameOf(la.floorPlanId, 'after') });
    }

    var cb = apCoord(b), ca = apCoord(a);
    if (cb && ca && !floorChanged) {
      var pb = shiftPoint(cb, ctxInfo.shiftFor(la.floorPlanId));
      var dx = ca.x - pb.x;
      var dy = ca.y - pb.y;
      var px = Math.sqrt(dx * dx + dy * dy);
      var mpu = ctxInfo.metersPerUnitOf(la.floorPlanId);
      if (mpu) {
        var metres = px * mpu;
        /* ``> 1e-6`` as well as ``>= threshold``: at "any distance" the
           threshold is 0, and 0 >= 0 reported every AP that had not moved. */
        if (metres > 1e-6 && metres >= ctxInfo.threshold) {
          out.push({ kind: 'moved', metres: metres, px: px, dx: dx, dy: dy });
        }
      } else if (px > 1e-6 && (ctxInfo.threshold === 0 || px >= NO_SCALE_MOVE_PX)) {
        /* No scale on this floor: dropping the comparison hid every move on
           it. It is measured in pixels instead, and the page says so. */
        out.push({ kind: 'moved', metres: null, px: px, dx: dx, dy: dy });
      }
    } else if ((cb && !ca) || (!cb && ca)) {
      out.push({ kind: cb ? 'unplaced' : 'placed' });
    }

    var azB = deg(rb && rb.antennaDirection), azA = deg(ra && ra.antennaDirection);
    /* Unset to set, or set to unset, is a change too: it used to be skipped
       because the comparison needed a number on both sides. Not when one side
       has no radio at all - that is the radio being added or removed, said
       once below. */
    var bothRadios = !!(rb && ra);
    var dAz = angleDelta(azA, azB);
    if (dAz !== null && dAz >= 1) {
      out.push({ kind: 'azimuth', from: azB, to: azA, delta: dAz });
    } else if (bothRadios && (azA === null) !== (azB === null)) {
      out.push({ kind: 'azimuth', from: azB, to: azA, delta: null });
    }
    var tB = deg(rb && rb.antennaTilt), tA = deg(ra && ra.antennaTilt);
    if (tB !== null && tA !== null && Math.abs(tA - tB) >= 1) {
      out.push({ kind: 'tilt', from: tB, to: tA });
    } else if (bothRadios && (tA === null) !== (tB === null)) {
      out.push({ kind: 'tilt', from: tB, to: tA });
    }
    var hB = deg(rb && rb.antennaHeight), hA = deg(ra && ra.antennaHeight);
    if (hB !== null && hA !== null && Math.abs(hA - hB) >= 0.05) {
      out.push({ kind: 'height', from: hB, to: hA });
    } else if (bothRadios && (hA === null) !== (hB === null)) {
      out.push({ kind: 'height', from: hB, to: hA });
    }
    var mB = (rb && rb.antennaMounting) || '', mA = (ra && ra.antennaMounting) || '';
    if (String(mB) !== String(mA)) {
      out.push({ kind: 'mount', from: mB || '—', to: mA || '—' });
    }
    var atB = (rb && rb.antennaTypeId) || '', atA = (ra && ra.antennaTypeId) || '';
    if (String(atB) !== String(atA)) {
      out.push({ kind: 'antenna',
                 from: ctxInfo.antennaNameOf(atB, 'before'),
                 to: ctxInfo.antennaNameOf(atA, 'after') });
    }
    return out.concat(radioChanges(
      (ctxInfo.beforeRadioList || {})[b.id] || [],
      (ctxInfo.afterRadioList || {})[a.id] || []));
  }

  /* Compare two parsed projects.

     Pure: it reads the two objects it is handed and nothing else, which is what
     makes it testable without a browser. *opts.threshold* is in metres. */
  function compareProjects(before, after, opts) {
    opts = opts || {};
    var threshold = typeof opts.threshold === 'number'
      ? opts.threshold : DEFAULT_MOVE_THRESHOLD_M;

    var beforeFloors = (before.floorPlans || []);
    var afterFloors = (after.floorPlans || []);
    var floorPairs = matchFloors(beforeFloors, afterFloors);

    // One key per floor, shared by both sides, so "did it change floor" is
    // asked of the building rather than of two unrelated id spaces.
    var keyByBefore = {}, keyByAfter = {};
    floorPairs.forEach(function (p, i) {
      keyByBefore[p.before.id] = 'pair-' + i;
      keyByAfter[p.after.id] = 'pair-' + i;
    });
    function floorKeyOf(id, side) {
      if (!id) return '_none';
      var m = side === 'before' ? keyByBefore[id] : keyByAfter[id];
      return m || (side + ':' + id);
    }
    function floorObj(id, side) {
      var list = side === 'before' ? beforeFloors : afterFloors;
      return list.find(function (f) { return f.id === id; }) || null;
    }
    function floorNameOf(id, side) {
      var f = floorObj(id, side);
      return (f && f.name) || '(no floor plan)';
    }
    function antennaNameOf(id, side) {
      if (!id) return '—';
      var map = (side === 'before' ? before.antennas : after.antennas) || {};
      return (map[id] && map[id].name) || id;
    }
    function metersPerUnitOf(id) {
      var f = floorObj(id, 'after');
      var v = f && Number(f.metersPerUnit);
      if (v && isFinite(v) && v > 0) return v;
      // The after plan lost its scale: the before plan's still describes it.
      var fp = floorPairs.find(function (p) { return p.after.id === id; });
      v = fp && Number(fp.before.metersPerUnit);
      return v && isFinite(v) && v > 0 ? v : null;
    }

    var paired = matchAccessPoints(before.accessPoints || [], after.accessPoints || []);

    /* Crop shifts are worked out per floor, and they need the pairs on that
       floor, so this runs before the per-AP comparison rather than inside it. */
    var shifts = {};
    var floorNotes = [];
    var onByFloor = {};
    floorPairs.forEach(function (fp) {
      var on = paired.matched.filter(function (m) {
        var la = (m.after.location || {}).floorPlanId;
        var lb = (m.before.location || {}).floorPlanId;
        return la === fp.after.id && lb === fp.before.id;
      });
      onByFloor[fp.after.id] = on;
      var shift = cropShiftFor(fp, on);
      if (shift && (Math.abs(shift.dx) > 0.5 || Math.abs(shift.dy) > 0.5
                    || (shift.scale || 1) !== 1)) {
        shifts[fp.after.id] = shift;
        floorNotes.push({
          floorId: fp.after.id,
          name: fp.after.name || '(unnamed)',
          beforeSize: [Number(fp.before.width) || 0, Number(fp.before.height) || 0],
          afterSize: [Number(fp.after.width) || 0, Number(fp.after.height) || 0],
          dx: shift.dx, dy: shift.dy, count: shift.count, scale: shift.scale || 1,
        });
      }
    });

    var info = {
      beforeRadios: radioIndexFor(before),
      afterRadios: radioIndexFor(after),
      beforeRadioList: radiosByAp(before),
      afterRadioList: radiosByAp(after),
      floorKeyOf: floorKeyOf,
      floorNameOf: floorNameOf,
      antennaNameOf: antennaNameOf,
      metersPerUnitOf: metersPerUnitOf,
      shiftFor: function (id) { return shifts[id] || null; },
      threshold: threshold,
    };

    var changed = [];
    var unchanged = [];
    paired.matched.forEach(function (m) {
      var ch = changesFor(m, info);
      var rec = { before: m.before, after: m.after, by: m.by, changes: ch,
                  floorId: (m.after.location || {}).floorPlanId || '_none' };
      if (ch.length) changed.push(rec); else unchanged.push(rec);
    });

    /* A plan shifted as a whole *without* changing size cannot be told from a
       real move of every AP, so the moves stay in the table - hiding them is
       the dangerous failure - but a floor where most of the matched APs moved
       by the same vector is named, because that pattern is a re-imported
       image far more often than thirty separate decisions. */
    var uniformShifts = [];
    floorPairs.forEach(function (fp) {
      if (shifts[fp.after.id]) return;
      var total = (onByFloor[fp.after.id] || []).length;
      var movedRecs = changed.filter(function (rec) {
        return rec.floorId === fp.after.id
          && rec.changes.some(function (c) { return c.kind === 'moved'; });
      }).map(function (rec) {
        return rec.changes.find(function (c) { return c.kind === 'moved'; });
      });
      if (movedRecs.length < 3) return;
      var mdx = median(movedRecs.map(function (c) { return c.dx; }));
      var mdy = median(movedRecs.map(function (c) { return c.dy; }));
      var len = Math.sqrt(mdx * mdx + mdy * mdy);
      var tol = Math.max(2, len * 0.03);
      var same = movedRecs.filter(function (c) {
        return Math.sqrt((c.dx - mdx) * (c.dx - mdx) + (c.dy - mdy) * (c.dy - mdy)) <= tol;
      });
      if (same.length < 3 || same.length * 2 < total) return;
      var ms = same.map(function (c) { return c.metres; });
      uniformShifts.push({
        floorId: fp.after.id, name: fp.after.name || '(unnamed)',
        count: same.length, total: total, dx: mdx, dy: mdy, px: len,
        metres: ms.every(function (m) { return m !== null; }) ? median(ms) : null,
      });
    });

    var noScaleFloors = [];
    floorPairs.forEach(function (fp) {
      if (metersPerUnitOf(fp.after.id)) return;
      var any = (onByFloor[fp.after.id] || []).some(function (m) {
        return apCoord(m.before) && apCoord(m.after);
      });
      if (any) noScaleFloors.push({ floorId: fp.after.id, name: fp.after.name || '(unnamed)' });
    });

    return {
      threshold: threshold,
      uniformShifts: uniformShifts,
      noScaleFloors: noScaleFloors,
      renamedFloors: floorPairs.filter(function (p) {
        return String(p.before.name || '') !== String(p.after.name || '');
      }).map(function (p) {
        return { from: p.before.name || '(unnamed)', to: p.after.name || '(unnamed)' };
      }),
      matched: paired.matched.length,
      matchedByName: paired.matched.filter(function (m) { return m.by === 'name'; }).length,
      added: paired.added,
      removed: paired.removed,
      changed: changed,
      unchanged: unchanged,
      floorPairs: floorPairs,
      floorNotes: floorNotes,
      addedFloors: afterFloors.filter(function (f) {
        return !floorPairs.some(function (p) { return p.after.id === f.id; });
      }),
      removedFloors: beforeFloors.filter(function (f) {
        return !floorPairs.some(function (p) { return p.before.id === f.id; });
      }),
    };
  }

  window.WDCompare = {
    match: matchAccessPoints,
    matchFloors: matchFloors,
    compare: compareProjects,
    angleDelta: angleDelta,
  };

  // Null when neither the plan's name nor Ekahau's building gives a number, so
  // callers fall back to the plain section label. See WD.storeyNumber for why
  // buildingFloors' value is not printed as it stands.
  function floorNumberFor(fp) {
    if (!fp || fp.id === '_none') return null;
    var bf = proj.buildingFloors && proj.buildingFloors[fp.id];
    return WD.storeyNumber(fp.name, bf || null, proj.buildingFloors);
  }

  function floorPlanImageUrl(fp) {
    var imgId = fp.bitmapImageId || fp.imageId;
    return proj.imageUrls[imgId] || null;
  }

  /* Antenna types in use, by live Wi-Fi radio, and only ones the project
     defines: an id with no entry in the antenna library has nothing to list,
     and counting it made "Antenna types" say five over a table of four. */
  function collectUsedAntennas(aps, ctx) {
    var used = {};
    function note(x) {
      if (x.antennaTypeId && proj.antennas[x.antennaTypeId] && drIsLiveWifi(x)) {
        used[x.antennaTypeId] = true;
      }
    }
    if (aps && ctx) {
      aps.forEach(function (ap) {
        if (!ctx.primaryRadio(ap.id)) return;
        proj.radios.filter(function (x) { return x.accessPointId === ap.id; }).forEach(note);
      });
    } else {
      proj.radios.forEach(note);
    }
    return Object.keys(used);
  }

  /* How many access points use each antenna type. The column is headed Qty
     and read "64 APs" while counting radios - a dual-radio AP counted twice -
     so 150 APs added up to 182. One AP is one, however many of its radios
     carry the same antenna. */
  function antennaApCounts(aps) {
    var counts = {};
    (aps || []).forEach(function (ap) {
      var seen = {};
      liveRadiosOf(ap.id).forEach(function (x) {
        if (x.antennaTypeId && proj.antennas[x.antennaTypeId]) seen[x.antennaTypeId] = true;
      });
      Object.keys(seen).forEach(function (id) { counts[id] = (counts[id] || 0) + 1; });
    });
    return counts;
  }

  /* An antenna code, and why the table does not print the name.

     A real external antenna is called something like "Vendor ANT-4x4-D1314
     Dual-Band Narrow Sector 13.5 dBi" - around fifty characters. The AP
     installation table has eleven columns on a portrait sheet, and there is
     no width at which that string fits on one line. It was truncated with an
     ellipsis, which on screen has a tooltip behind it and on paper has
     nothing: "Aruba ANT-4x4-D13\u2026" does not identify a part to order or to
     check against what is in the box.

     Letting it wrap was measured and is worse. With eleven columns Firefox
     cannot satisfy `width: 100%` once a cell may wrap, so it shrinks the
     whole sheet to 75% - every value on the page smaller, to widen one
     column.

     So the column carries a code and "Antennas in use" carries the code
     beside the full name, which is what a drawing does with anything too long
     for the field it belongs in. The code is assigned in the order the
     legend lists them, from the same list, so the two cannot drift. */
  function antennaKeys(ids) {
    var map = {};
    (ids || []).forEach(function (id, i) { map[id] = 'A' + (i + 1); });
    return map;
  }

  function renderAntennaTable(ids, apCountMap) {
    if (!ids.length) return '';
    var hasCount = apCountMap && Object.keys(apCountMap).length > 0;
    var keys = antennaKeys(ids);
    var rows = '';
    ids.forEach(function (id) {
      var a = proj.antennas[id]; if (!a) return;
      var bits = [];
      if (a.frequencyBand) bits.push(BAND_WORDS[a.frequencyBand] || a.frequencyBand);
      if (a.apCoupling) bits.push(a.apCoupling.replace(/_/g, ' ').toLowerCase());
      if (a.maxGain != null) bits.push(a.maxGain + ' dBi max gain');
      var beam = antennaBeam(a);
      if (beam.h != null) bits.push((beam.derivedH ? '~' : '') + beam.h + '° h-beam');
      if (beam.v != null) bits.push((beam.derivedV ? '~' : '') + beam.v + '° v-beam');
      var countCell = hasCount
        ? '<td class="rep-num">' + plural(apCountMap[id] || 0, 'AP', 'APs') + '</td>'
        : '';
      rows += '<tr><td class="rep-az">' + WD.esc(keys[id] || '') + '</td>'
        + '<td class="rep-name">' + WD.esc(a.name || id) + '</td><td>'
        + WD.esc(bits.join(' · ')) + '</td>' + countCell + '</tr>';
    });
    var countHeader = hasCount ? '<th class="rep-num">Qty</th>' : '';
    /* The antenna name is the longest value on any of these sheets, so it is
       given the room explicitly rather than an even share. */
    var cols = hasCount
      ? '<colgroup><col style="width:8%"><col style="width:47%"><col style="width:32%">'
        + '<col style="width:13%"></colgroup>'
      : '<colgroup><col style="width:9%"><col style="width:53%"><col style="width:38%"></colgroup>';
    return '<table class="rep-ap-table">' + cols
      + '<thead><tr><th class="rep-num">Code</th><th>Antenna</th><th>Specs</th>'
      + countHeader + '</tr></thead>'
      + '<tbody>' + rows + '</tbody></table>';
  }

  /* The name on the cover, the header strip and the footer: the same one the
     file name carries. It used to cut the last " - x" off the .esx stem (v1.7.1,
     to drop a qualifier such as "EXT PD"), which was then also what the file
     name did, so the two agreed. The file name moved to `projectNameSource` -
     folder first, the stem kept whole, generic stems refused - and this did
     not follow: "Main Campus - Building C.esx" covered as "Main Campus" and
     "final.esx" as "final" under a file named for the folder. */
  function siteName() {
    return projectName() || String(fileName || '').replace(/\.esx$/i, '');
  }

  /* An AP with no model recorded goes after every one that has one, in each
     list of models - the cover, the Summary's Top AP models and the Bill of
     Materials. Sorted by vendor, the BOM put it first, as "—  Unknown", ahead
     of every part that can be ordered, while the cover listed it last. */
  function modelMissingLast(aKnown, bKnown) {
    return (aKnown ? 0 : 1) - (bKnown ? 0 : 1);
  }

  function apModelDesignator(ap) {
    var v = ap.vendor || '';
    var m = ap.model || '';
    if (v && m) return v + ' · ' + m;
    // A vendor and no model is an unknown model of that vendor's, as the
    // Summary and the BOM write it - not a model named after the vendor.
    if (v) return v + ' · Unknown model';
    return m || 'Unknown model';
  }

  function apGroupKey(ap, dim) {
    // Keyed on the palette key, not the stored value: '#6D6D6D' and
    // '#6B6B6B' are both Gray, and '#ff0000' is '#FF0000', so keying on the
    // raw value made two groups with the same heading.
    if (dim === 'color') return ap.color ? WD.ekahauColorKey(ap.color) : '__nocolor';
    if (dim === 'model') return (ap.vendor || 'Unknown') + '|' + (ap.model || 'Unknown');
    if (dim === 'floor') return (ap.location && ap.location.floorPlanId) || '__nofloor';
    if (dim === 'building') {
      var floorId = ap.location && ap.location.floorPlanId;
      var bf = proj.buildingFloors && proj.buildingFloors[floorId];
      return (bf && bf.buildingId) || '__nobuilding';
    }
    return '__none';
  }
  function apGroupLabel(key, dim) {
    if (dim === 'color') {
      /* The stored value is a hex, so this printed "#6B6B6B" as a section
         heading where Ekahau says "Gray". He reported seeing a hex code
         instead of a name and it was still here, because the fix went into
         the Labeler and this is a second place that renders a colour to the
         reader. Both go through the shared table now. */
      if (key === '__nocolor') return WD.ekahauColorName(WD.CLEAR_KEY);
      return WD.ekahauColorName(WD.ekahauColorKey(key));
    }
    if (dim === 'model') {
      if (key === 'Unknown|Unknown') return 'Unknown model';
      var cut = key.indexOf('|');       // vendor|model; a model may itself hold a '|'
      return key.slice(0, cut) + ' · ' + key.slice(cut + 1);
    }
    if (dim === 'floor') {
      if (key === '__nofloor') return 'No floor';
      var fp = proj.floorPlans.find(function (f) { return f.id === key; });
      return (fp && fp.name) || 'Unnamed floor';
    }
    if (dim === 'building') {
      if (key === '__nobuilding') return 'No building';
      var b = proj.buildings && proj.buildings[key];
      return (b && b.name) || 'Unnamed building';
    }
    return key;
  }

  /* ── Floors to include ─────────────────────────────────────────────────────
     A building is built up a floor at a time, so one project holds plans for
     floors that are live now and floors that were surveyed or planned for
     another phase. A report of "the building" is wrong for either: the floors
     are chosen here, once, and every report follows.

     Reports that list APs get it through the AP list (an AP on an unticked
     floor is not in it, so its floor has no section, and the cover counts only
     the floors that remain). Summary, Bill of Materials and Interference read
     the project itself, so they are handed a copy of it holding only the ticked
     floors (see scopedProject). Change / Audit compares two files whose floors
     are paired by name, which a subset would break, so it does not offer this. */
  var NO_FLOOR_KEY = '_none';

  function apFloorKey(ap) {
    var fp = floorPlanForAp(ap);
    return fp ? fp.id : NO_FLOOR_KEY;
  }

  // Every floor the AP list has a reason to name, in the order reports print them.
  function floorRows() {
    var count = {};
    proj.accessPoints.forEach(function (ap) {
      var k = apFloorKey(ap);
      count[k] = (count[k] || 0) + 1;
    });
    return sortedFloorOrder(count).map(function (f) {
      var bf = proj.buildingFloors && proj.buildingFloors[f.id];
      var b = bf && proj.buildings && proj.buildings[bf.buildingId];
      return {
        key: f.id,
        name: f.id === NO_FLOOR_KEY ? '(No floor plan)' : (f.name || 'Unnamed floor'),
        building: (b && b.name) || '',
        count: count[f.id] || 0,
      };
    });
  }

  function floorScopeApplies(r) { return !!r && !r.noFloorScope; }

  function floorScopeActive(r) {
    return floorScopeApplies(r) && floorRows().some(function (row) { return floorOff.has(row.key); });
  }

  function floorsAllOff() {
    var rows = floorRows();
    return rows.length > 0 && rows.every(function (row) { return floorOff.has(row.key); });
  }

  /* The floor plans this report is about, as {fp, idx} where idx is the plan's
     place in proj.floorPlans - every picker below keeps indexing that array,
     so an option's value stays a real index. A floor left out of the report is
     not offered anywhere further down the Configure step: there is nothing to
     set up on a floor that will not be printed. Once any floor is left out, a
     floor holding no APs is out too - it has no row in the floor list, so it
     could never have been ticked. */
  function floorsInScope() {
    var all = proj.floorPlans || [];
    var active = floorScopeActive(currentReport());
    var listed = {};
    if (active) floorRows().forEach(function (row) { listed[row.key] = true; });
    var out = [];
    all.forEach(function (fp, idx) {
      if (active && (!listed[fp.id] || floorOff.has(fp.id))) return;
      out.push({ fp: fp, idx: idx });
    });
    return out;
  }

  // "Level 2, Level 3" for a few floors, "2 of 9 floors" for many.
  function floorScopeLabel() {
    var rows = floorRows();
    var on = rows.filter(function (row) { return !floorOff.has(row.key); });
    var joined = on.map(function (row) { return row.name; }).join(', ');
    if (on.length <= 3 && joined.length <= 60) return joined;
    return on.length + ' of ' + rows.length + ' floors';
  }

  /* A copy of the project holding only the ticked floors: their plans, the APs
     and radios on them, the surveys walked on them and the buildings they
     belong to. Nothing in `full` is changed. */
  function scopedProject(full) {
    var keepFloor = {};
    full.floorPlans.forEach(function (fp) { if (!floorOff.has(fp.id)) keepFloor[fp.id] = true; });
    var aps = full.accessPoints.filter(function (ap) { return !floorOff.has(apFloorKey(ap)); });
    var apIds = {};
    aps.forEach(function (ap) { apIds[ap.id] = true; });
    var surveys = (full.surveys || []).filter(function (sv) { return keepFloor[sv.floorPlanId]; });
    var buildings = {};
    full.floorPlans.forEach(function (fp) {
      var bf = full.buildingFloors && full.buildingFloors[fp.id];
      if (keepFloor[fp.id] && bf && full.buildings && full.buildings[bf.buildingId]) {
        buildings[bf.buildingId] = full.buildings[bf.buildingId];
      }
    });
    return Object.assign({}, full, {
      accessPoints: aps,
      radios: (full.radios || []).filter(function (r) { return apIds[r.accessPointId]; }),
      floorPlans: full.floorPlans.filter(function (fp) { return keepFloor[fp.id]; }),
      surveys: surveys,
      /* A measured radio is a design AP's radio as heard in a survey: its
         accessPointId is always a design AP (checked against real projects),
         and its accessPointMeasurementIds are the measurements, which sit on
         several floors. It goes with its AP. */
      measuredRadios: (full.measuredRadios || []).filter(function (m) { return apIds[m.accessPointId]; }),
      buildings: buildings,
    });
  }

  function renderFloorFilter() {
    var card = document.getElementById('floorFilterCard');
    var host = document.getElementById('floorFilterList');
    if (!card || !host) return;
    var rows = floorRows();
    // One floor is not a choice; the card would be a tick box with nothing to decide.
    card.hidden = !floorScopeApplies(currentReport()) || rows.length < 2;
    if (card.hidden) return;

    var onCount = rows.filter(function (row) { return !floorOff.has(row.key); }).length;
    var countHost = document.getElementById('floorCount');
    if (countHost) countHost.textContent = onCount + ' of ' + rows.length + ' included';

    host.innerHTML = '<div class="rep-ap-grid rep-floor-grid">' + rows.map(function (row) {
      var detail = (row.building ? row.building + ' · ' : '')
        + row.count + ' AP' + (row.count === 1 ? '' : 's');
      return '<label class="rep-ap-row rep-floor-row">'
        + '<input type="checkbox" data-floor-key="' + WD.escAttr(row.key) + '" '
        + (floorOff.has(row.key) ? '' : 'checked')
        + ' data-action-change="call" data-fn="toggleFloor" data-arg-this="1">'
        + '<span class="rep-ap-row-body">'
        +   '<span class="rep-ap-row-name">' + WD.esc(row.name) + '</span>'
        +   '<span class="rep-ap-row-model">' + WD.esc(detail) + '</span>'
        + '</span>'
        + '<button type="button" class="btn btn-secondary btn-sm rep-floor-only" '
        +   'title="Include this floor and leave every other floor out" '
        +   'data-action="call" data-fn="onlyFloor" data-stop="1" data-prevent="1" '
        +   'data-arg="' + WD.escAttr(row.key) + '">Only</button>'
        + '</label>';
    }).join('') + '</div>';
  }

  function floorsChanged() {
    configureDirty = true;
    renderFloorFilter();
    renderApFilter();
    // The grid buttons count and offer floors, so they follow the choice.
    renderReportOpts();
  }

  window.toggleFloor = function (cb) {
    var key = cb.getAttribute('data-floor-key');
    if (cb.checked) floorOff.delete(key); else floorOff.add(key);
    floorsChanged();
  };

  window.setAllFloors = function (checked) {
    floorRows().forEach(function (row) {
      if (checked) floorOff.delete(row.key); else floorOff.add(row.key);
    });
    floorsChanged();
  };

  window.onlyFloor = function (key) {
    floorRows().forEach(function (row) {
      if (row.key === key) floorOff.delete(row.key); else floorOff.add(row.key);
    });
    floorsChanged();
  };

  /* What the AP panel lists: `eligible` passes the report's omni/directional
     filter, `filtered` is what the search leaves of that. The count, the
     group badges and Toggle all read these, so none of them can act on or
     count an AP the panel is not showing. */
  function apFilterLists() {
    var r = currentReport();
    var sidebarDefaults = {};
    (r.sidebar || []).forEach(function (o) { sidebarDefaults[o.id] = !!o.default; });
    var inclDirectional = ('inclDirectional' in currentOpts) ? currentOpts.inclDirectional
      : ('inclDirectional' in sidebarDefaults) ? sidebarDefaults.inclDirectional : true;
    var inclOmni = ('inclOmni' in currentOpts) ? currentOpts.inclOmni
      : ('inclOmni' in sidebarDefaults) ? sidebarDefaults.inclOmni : false;
    var eligible = proj.accessPoints.filter(function (ap) {
      if (floorOff.has(apFloorKey(ap))) return false;
      var omni = apIsOmniOnly(ap);
      if (omni && !inclOmni) return false;
      if (!omni && !inclDirectional) return false;
      return true;
    });

    var q = apSearch.trim().toLowerCase();
    var filtered = q
      ? eligible.filter(function (ap) { return (ap.name || '').toLowerCase().indexOf(q) !== -1; })
      : eligible.slice();
    return { eligible: eligible, filtered: filtered };
  }

  function apCountText(eligible) {
    var eligibleChecked = eligible.filter(function (a) { return !apDisabled.has(a.id); }).length;
    var suffix = (eligible.length !== proj.accessPoints.length)
      ? ' (' + (proj.accessPoints.length - eligible.length) + ' hidden by filter)'
      : '';
    return eligibleChecked + ' of ' + eligible.length + ' checked' + suffix;
  }

  // The list, then the one-line summary of it above the options.
  function renderApFilter() {
    renderApFilterList();
    refreshScopeSummary();
  }

  function renderApFilterList() {
    var host = document.getElementById('apFilterList');
    var countHost = document.getElementById('apCount');
    if (!host) return;
    if (!proj.accessPoints.length) {
      host.innerHTML = '<div class="rep-ap-empty">No APs found in this .esx.</div>';
      if (countHost) countHost.textContent = '0 APs';
      return;
    }

    var lists = apFilterLists();
    var eligible = lists.eligible, filtered = lists.filtered;
    if (countHost) countHost.textContent = apCountText(eligible);

    if (!filtered.length) {
      host.innerHTML = '<div class="rep-ap-empty">No APs match "' + WD.esc(apSearch) + '"</div>';
      return;
    }

    filtered.sort(function (a, b) { return (a.name || '').localeCompare(b.name || ''); });

    if (apGroupBy === 'none') {
      host.innerHTML = '<div class="rep-ap-grid">' + filtered.map(apRowHtml).join('') + '</div>';
      return;
    }

    var groups = {};
    var groupOrder = [];
    filtered.forEach(function (ap) {
      var k = apGroupKey(ap, apGroupBy);
      if (!groups[k]) { groups[k] = []; groupOrder.push(k); }
      groups[k].push(ap);
    });
    groupOrder.sort(function (a, b) {
      var la = apGroupLabel(a, apGroupBy), lb = apGroupLabel(b, apGroupBy);
      return la.localeCompare(lb);
    });

    var autoCollapse = proj.accessPoints.length > 30;

    var html = '<div class="rep-ap-groups">';
    groupOrder.forEach(function (k) {
      var aps = groups[k];
      var label = apGroupLabel(k, apGroupBy);
      var checkedInGroup = aps.filter(function (a) { return !apDisabled.has(a.id); }).length;
      var collapsed = collapsedGroups.has(k) || (autoCollapse && !collapsedGroups.has('__expanded:' + k));
      var swatch = '';
      if (apGroupBy === 'color') {
        swatch = (k !== '__nocolor')
          ? '<span class="rep-ap-group-swatch" style="--swatch:' + WD.escAttr(WD.EKAHAU_COLORS[k] || k) + '"></span>'
          : '<span class="rep-ap-group-swatch rep-ap-group-swatch--empty"></span>';
      }
      html += '<div class="rep-ap-group' + (collapsed ? ' is-collapsed' : '') + '" data-group-key="' + WD.escAttr(k) + '">'
        +   '<div class="rep-ap-group-head" data-action="call" data-fn="toggleGroupCollapse" data-arg="' + WD.escAttr(k) + '">'
        +     '<span class="rep-ap-group-chevron">▾</span>'
        +     swatch
        +     '<span class="rep-ap-group-label">' + WD.esc(label) + '</span>'
        +     '<span class="rep-ap-group-count">' + checkedInGroup + ' of ' + aps.length + '</span>'
        +     '<button type="button" class="rep-ap-group-toggle" '
        +       'data-action="call" data-fn="toggleGroupAll" data-stop="1" data-arg="' + WD.escAttr(k) + '">Toggle all</button>'
        +   '</div>'
        +   '<div class="rep-ap-group-body">' + aps.map(apRowHtml).join('') + '</div>'
        + '</div>';
    });
    html += '</div>';
    host.innerHTML = html;
  }

  function apRowHtml(ap) {
    return '<label class="rep-ap-row">'
      + '<input type="checkbox" data-ap-id="' + WD.escAttr(ap.id) + '" '
      + (apDisabled.has(ap.id) ? '' : 'checked')
      + ' data-action-change="call" data-fn="toggleAp" data-arg-this="1">'
      + '<span class="rep-ap-row-body">'
      +   '<span class="rep-ap-row-name">' + WD.esc(ap.name) + '</span>'
      +   '<span class="rep-ap-row-model">' + WD.esc(apModelDesignator(ap)) + '</span>'
      + '</span></label>';
  }

  window.toggleAp = function (cb) {
    var id = cb.getAttribute('data-ap-id');
    if (cb.checked) apDisabled.delete(id); else apDisabled.add(id);
    var lists = apFilterLists();
    var countHost = document.getElementById('apCount');
    if (countHost) countHost.textContent = apCountText(lists.eligible);
    refreshScopeSummary();
    if (apGroupBy !== 'none') {
      var ap = proj.accessPoints.find(function (a) { return a.id === id; });
      if (ap) {
        var k = apGroupKey(ap, apGroupBy);
        var group = document.querySelector('.rep-ap-group[data-group-key="' + CSS.escape(k) + '"]');
        if (group) {
          var apsInGroup = lists.filtered.filter(function (a) { return apGroupKey(a, apGroupBy) === k; });
          var checkedInGroup = apsInGroup.filter(function (a) { return !apDisabled.has(a.id); }).length;
          var badge = group.querySelector('.rep-ap-group-count');
          if (badge) badge.textContent = checkedInGroup + ' of ' + apsInGroup.length;
        }
      }
    }
    configureDirty = true;
  };

  window.setGroupBy = function (dim) {
    apGroupBy = dim;
    collapsedGroups = new Set();
    document.querySelectorAll('.rep-groupby-pill').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-group') === dim);
    });
    renderApFilter();
  };

  window.setApSearch = function (v) {
    apSearch = v || '';
    renderApFilter();
  };

  window.toggleGroupCollapse = function (key) {
    if (collapsedGroups.has(key)) {
      collapsedGroups.delete(key);
      collapsedGroups.add('__expanded:' + key);
    } else if (collapsedGroups.has('__expanded:' + key)) {
      collapsedGroups.delete('__expanded:' + key);
      collapsedGroups.add(key);
    } else {
      var autoCollapsed = proj.accessPoints.length > 30;
      if (autoCollapsed) collapsedGroups.add('__expanded:' + key);
      else collapsedGroups.add(key);
    }
    renderApFilter();
  };

  window.toggleGroupAll = function (key) {
    var apsInGroup = apFilterLists().filtered
      .filter(function (ap) { return apGroupKey(ap, apGroupBy) === key; });
    var anyChecked = apsInGroup.some(function (a) { return !apDisabled.has(a.id); });
    apsInGroup.forEach(function (a) {
      if (anyChecked) apDisabled.add(a.id); else apDisabled.delete(a.id);
    });
    configureDirty = true;
    renderApFilter();
  };

  initReportSettings();

  var REPORT_CATEGORIES = [
    { key: 'install', label: 'Installation & Placement',
      ids: ['placement', 'antenna', 'aim', 'location'] },
    { key: 'analysis', label: 'Site Analysis',
      ids: ['summary', 'coverage', 'interference', 'bom'] },
    { key: 'audit', label: 'Audit & Change',
      ids: ['design', 'audit'] },
  ];

  var expandedTemplateId = null;

  /* Why a report cannot be made from the open project, or '' when it can.

     The tool knows this before anyone clicks: Interference reads survey
     measurements, and a design-only project has none, so the card said
     "Available" and the report was a page saying there is nothing to report on.
     The card stays, named and greyed, with the reason on it - a card that
     vanishes would leave the question of where it went. Nothing is refused
     that could have worked: the Aim Sheet on an all-omni project is not here,
     because its own "Include omni APs" option lists them. */
  var NEEDS_ACCESS_POINTS = ['placement', 'aim', 'location', 'bom', 'coverage', 'design'];
  function reportUnavailableReason(id) {
    if (!fileName) return '';                       // nothing open yet
    if (id === 'interference' && !proj.measurements.length) {
      return 'This project holds a design and no survey walk, so there are no measured '
        + 'devices to report on. Open an .esx that includes an Ekahau Survey.';
    }
    if (NEEDS_ACCESS_POINTS.indexOf(id) !== -1 && !proj.accessPoints.length) {
      return 'This project has no access points in it.';
    }
    return '';
  }

  function renderTemplateGallery() {
    var host = document.getElementById('templateGallery');
    if (!host) return;
    var html = '';
    REPORT_CATEGORIES.forEach(function (cat) {
      var catReports = cat.ids.filter(function (id) { return REPORTS[id]; });
      if (!catReports.length) return;
      html += '<div class="rep-cat-group">'
        + '<h3 class="rep-cat-heading">' + WD.esc(cat.label) + '</h3>'
        + '<div class="rep-cat-list">';
      catReports.forEach(function (id) {
        var r = REPORTS[id];
        var isSoon = r.status === 'coming-soon';
        var whyNot = isSoon ? '' : reportUnavailableReason(id);
        var isSelected = templateConfirmed && id === currentReportId && !whyNot;
        var isExpanded = expandedTemplateId === id;
        var pill = isSoon
          ? '<span class="rep-template-pill soon">Coming soon</span>'
          : whyNot
          ? '<span class="rep-template-pill unavailable">Not for this project</span>'
          : (isSelected
            ? '<span class="rep-template-pill selected">Selected</span>'
            : '<span class="rep-template-pill available">Available</span>');

        var sections = (r.sections || []).map(function (s) {
          return '<li class="rep-template-section">'
            + '<span class="rep-template-section-icon">' + WD.esc(s.icon || '·') + '</span>'
            + '<span class="rep-template-section-body">'
            +   '<b>' + WD.esc(s.title) + '</b>'
            +   '<span>' + WD.esc(s.description || '') + '</span>'
            + '</span></li>';
        }).join('');

        var bestFor = r.bestFor
          ? '<div class="rep-template-best-for"><b>Best for:</b> ' + WD.esc(r.bestFor) + '</div>'
          : '';

        var cta = isSoon
          ? '<div class="rep-template-soon-note">In progress — check back soon</div>'
          : whyNot
          ? '<div class="rep-template-soon-note">' + WD.esc(whyNot) + '</div>'
          : '<div class="rep-template-cta"><button type="button" class="btn btn-blue" '
            + 'data-action="call" data-fn="selectReport" data-stop="1" data-arg="' + WD.escAttr(id) + '">'
            + (isSelected ? 'Continue with this template' : 'Use this template')
            + '</button></div>';

        var detailToggle = '<button type="button" class="rep-template-expand" data-action="call" data-fn="toggleTemplateDetail" data-stop="1" data-arg="' + WD.escAttr(id) + '">'
          + (isExpanded ? '▾ Less' : '▸ Details') + '</button>';

        html += '<div class="rep-template-card tpl-' + WD.escAttr(id)
          + (isSoon ? ' is-coming-soon' : '')
          + (whyNot ? ' is-unavailable' : '')
          + (isSelected ? ' is-selected' : '')
          + (isExpanded ? ' is-expanded' : '')
          + '"' + (isSoon || whyNot ? '' : ' data-action="call" data-fn="selectReport" data-arg="' + WD.escAttr(id) + '"')
          + '>'
          +   '<div class="rep-template-card-top">'
          +     '<div class="rep-template-preview">' + (r.preview || '') + '</div>'
          +     '<div class="rep-template-titles">'
          +       pill
          +       '<h3 class="rep-template-title">' + WD.esc(r.label) + '</h3>'
          +       '<p class="rep-template-subtitle">' + WD.esc(r.description || '') + '</p>'
          +       (whyNot ? '<p class="rep-template-why">' + WD.esc(whyNot) + '</p>' : '')
          /* Who it is for and how many pages land on the desk, on the face of
             the card rather than behind the Details toggle. Nine reports that
             all put APs on a floor plan cannot be told apart by expanding nine
             cards one at a time - and the thing that separates them is not
             what they contain, it is who reads the sheet. */
          +       (r.readBy ? '<p class="rep-template-facts">'
                + '<span class="rep-template-fact"><b>For</b> ' + WD.esc(r.readBy) + '</span>'
                + (r.output ? '<span class="rep-template-fact"><b>You get</b> '
                    + WD.esc(r.output) + '</span>' : '')
                + '</p>' : '')
          +     '</div>'
          +     '<div class="rep-template-actions">'
          +       detailToggle
          +     '</div>'
          +   '</div>'
          +   '<div class="rep-template-detail"' + (isExpanded ? '' : ' hidden') + '>'
          +     (sections ? '<div class="rep-template-sections-head">What\'s inside</div>'
            + '<ul class="rep-template-sections">' + sections + '</ul>' : '')
          +     bestFor
          +     cta
          +   '</div>'
          + '</div>';
      });
      html += '</div></div>';
    });

    var uncategorized = Object.keys(REPORTS).filter(function (id) {
      return !REPORT_CATEGORIES.some(function (cat) { return cat.ids.indexOf(id) !== -1; });
    });
    if (uncategorized.length) {
      html += '<div class="rep-cat-group"><h3 class="rep-cat-heading">Other</h3><div class="rep-cat-list">';
      uncategorized.forEach(function (id) {
        var r = REPORTS[id];
        html += '<div class="rep-template-card tpl-' + WD.escAttr(id) + '" data-action="call" data-fn="selectReport" data-arg="' + WD.escAttr(id) + '">'
          + '<div class="rep-template-card-top"><div class="rep-template-preview">' + (r.preview || '') + '</div>'
          + '<div class="rep-template-titles"><span class="rep-template-pill available">Available</span>'
          + '<h3 class="rep-template-title">' + WD.esc(r.label) + '</h3>'
          + '<p class="rep-template-subtitle">' + WD.esc(r.description || '') + '</p>'
          + '</div></div></div>';
      });
      html += '</div></div>';
    }

    host.innerHTML = html;
    renderSettingsBanner();
  }

  window.toggleTemplateDetail = function (id) {
    expandedTemplateId = expandedTemplateId === id ? null : id;
    renderTemplateGallery();
  };

  /* Predictive Design and the AP Placement Map were two templates whose only
     real difference was whether large floors got split - which is a setting,
     not a template. They are one now, and anything still asking for the old id
     lands on the survivor rather than on an error.

     Worth recording what former Predictive users gain: its floor sections were
     plain blocks with no page key, so they never had per-page orientation, a
     key plan or match lines. All three come with the merge. The one thing it
     had that the map did not - the summary strip - came across as an option. */
  var RETIRED_REPORTS = { predictive: 'placement' };

  window.selectReport = function (id) {
    id = RETIRED_REPORTS[id] || id;
    if (!REPORTS[id]) return;
    if (REPORTS[id].status === 'coming-soon') return;
    var whyNot = reportUnavailableReason(id);
    if (whyNot) { showToast(whyNot, 'error'); return; }
    // A change made in the last 1.5 s belongs to the report it was made on;
    // left to the timer it was saved under whichever report was current then.
    if (_autoSaveTimer) flushAutoSave();
    /* `currentReportId` starts as the default report, so "is this a different
       report" alone skipped the seeding on the first pick of that one: the
       panel said "Your saved defaults" over shipped values, and the first
       change autosaved the shipped values over the saved ones. */
    if (id !== currentReportId || optsSeededFor !== id) {
      optsSeededFor = id;
      currentReportId = id;
      currentOpts = {};
      optOverrides = {};
      // Saved options are inherited, not overrides, so optOverrides stays
      // empty - the card footer is what says they came from settings.
      var saved = reportOptionDefaults(id);
      Object.keys(saved).forEach(function (k) {
        // `collectSidebarValues` stops these two being written here, but a
        // settings file from before that guard can still hold them - and a
        // stored copy that is read is a second store however it got there.
        // Skipping them on the way in is what makes "one copy" true of the
        // data rather than only of the code that writes it.
        if (PERSON_LEVEL_OPTS.indexOf(k) !== -1) return;
        currentOpts[k] = saved[k];
      });
      // The line above emptied the grid along with everything else.
      applySectionMemory(true);
    }
    templateConfirmed = true;
    configureDirty = true;
    renderTemplateGallery();
    renderReportPreview();
    renderReportOpts();
    renderCoverSummary();
    renderApFilter();
    /* The tab name is the file name the print dialog offers, so it follows the
       report you have picked rather than the one you last rendered. Measured
       before this line existed: picking a report left the title naming the
       previous one until a render replaced it, so the whole select and
       configure stage sat under a stale name. The app's own Print button syncs
       first and was never wrong - this is the tab, and Ctrl+P. */
    syncDocTitle();
    goStage('configure');
  };

  /* Every option row says what it is and explains itself in the side panel
     when the pointer or the keyboard reaches it. Declared, like every other
     control here: focus and mouseenter are delegated by WD.actions. */
  function optRowAttrs(opt) {
    return ' data-opt-row="' + WD.escAttr(opt.id || '') + '"'
      + ' data-action-focus="call" data-action-mouseenter="call"'
      + ' data-fn="explainOpt" data-arg-this="1"';
  }

  function renderOptHtml(opt) {
    var disabled = typeof opt.disabledWhen === 'function' ? !!opt.disabledWhen(proj) : false;
    var desc = opt.description || '';
    var reason = disabled && opt.disabledReason ? opt.disabledReason(proj) : '';
    if (reason) desc = (desc ? desc + ' ' : '') + '— ' + reason;
    if (opt.type === 'grid-button') {
      var scopeIds = {};
      floorsInScope().forEach(function (x) { scopeIds[x.fp.id] = true; });
      /* One size on every floor reads as that size, none set reads as Auto,
         and anything between is "Per floor": the button cannot name one
         number for floors that have several. */
      var sizes = Object.keys(scopeIds).map(function (id) {
        return floorGridSize(currentOpts, id);
      });
      var fixed = sizes.filter(Boolean);
      var gridLabel = !fixed.length ? 'Auto'
        : (fixed.length === sizes.length && fixed.every(function (z) {
            return z.cols === fixed[0].cols && z.rows === fixed[0].rows;
          })) ? fixed[0].cols + ' × ' + fixed[0].rows
        : 'Per floor';
      var inScope = function (map) {
        return Object.keys(map || {}).some(function (id) { return scopeIds[id]; });
      };
      if (inScope(currentOpts.cropBoxes)) gridLabel += ' (cropped)';
      if (inScope(currentOpts.segMerges)) gridLabel += ' (combined)';
      if (_gridMemoryNote) desc = (desc ? desc + ' ' : '') + _gridMemoryNote;
      return '<div class="rep-check with-desc"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<span class="rep-check-label">' + WD.esc(opt.label) + '</span>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        + '</span>'
        + '<button type="button" class="btn btn-secondary btn-sm rep-btn-right" '
        + 'data-action="call" data-fn="openGridConfig">' + gridLabel + '</button>'
        + '</div>';
    }
    if (opt.gridSetup) return gridRefOptionHtml(opt, desc);
    /* Says how many floors have a heat map, for the same reason as the column
       grid above: "is this on for this project?" is the only question here. */
    if (opt.type === 'heatmap-button') {
      var hmFloors = heatmapFloors();
      var hmWith = hmFloors.filter(function (x) { return heatmapRefsFor(x.fp.id).length; }).length;
      var hmLabel = hmWith
        ? hmWith + ' of ' + hmFloors.length + ' floor' + (hmFloors.length === 1 ? '' : 's')
        : 'Choose images…';
      return '<div class="rep-check with-desc"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<span class="rep-check-label">' + WD.esc(opt.label) + '</span>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        + '</span>'
        + '<button type="button" class="btn btn-secondary btn-sm rep-btn-right" '
        + 'data-action="call" data-fn="openHeatmaps">' + WD.esc(hmLabel) + '</button>'
        + '</div>';
    }
    /* The before-file. The button carries the chosen file's name rather than
       a fixed word, because "which file am I comparing against" is the only
       question at this control and reading it off the button beats opening a
       dialog to find out. A refusal is shown here too, in the sentence the
       loader wrote - a file rejected silently reads as a picker that does
       nothing. */
    if (opt.type === 'baseline-button') {
      var chosen = !!baseline;
      var btnLabel = chosen ? baselineName : 'Choose the earlier .esx…';
      return '<div class="rep-check with-desc"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<span class="rep-check-label">' + WD.esc(opt.label) + '</span>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        +   (baselineError
              ? '<span class="rep-check-desc rep-check-note rep-warn">' + WD.esc(baselineError) + '</span>'
              : '')
        +   (chosen
              ? '<span class="rep-check-desc rep-check-note">Comparing <b>' + WD.esc(fileName)
                + '</b> against <b>' + WD.esc(baselineName) + '</b>, in that order: '
                + 'the file open in this tool is the "after".</span>'
              : '')
        + '</span>'
        + '<span class="rep-btn-right">'
        + '<button type="button" class="btn btn-secondary btn-sm" '
        + 'data-action="call" data-fn="chooseBaseline">' + WD.esc(btnLabel) + '</button>'
        + (chosen
            ? ' <button type="button" class="btn btn-secondary btn-sm" '
              + 'data-action="call" data-fn="clearBaseline">Clear</button>'
            : '')
        + '</span>'
        + '</div>';
    }
    if (opt.type === 'text') {
      var textVal = (opt.id in currentOpts) ? (currentOpts[opt.id] || '') : (opt.default || '');
      var isSetting = SETTING_IDS.indexOf(opt.id) !== -1;
      return '<div class="rep-check with-desc"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<label class="rep-check-label" for="opt-' + WD.escAttr(opt.id) + '">' + WD.esc(opt.label) + '</label>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        +   (isSetting ? settingBadgeHtml(opt.id) : '')
        + '</span>'
        + '<input type="text" id="opt-' + WD.escAttr(opt.id) + '" data-opt-id="' + WD.escAttr(opt.id) + '" data-opt-type="text" '
        + 'value="' + WD.escAttr(textVal) + '" placeholder="' + WD.escAttr(opt.placeholder || '') + '" '
        + 'class="rep-input-text" '
        + 'data-action-change="call" data-action-input="call" data-fn="setOpt" data-arg-this="1">'
        + '</div>';
    }
    if (opt.type === 'select') {
      var selVal = (opt.id in currentOpts) ? currentOpts[opt.id] : optStartValue(opt);
      return '<div class="rep-check with-desc"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<label class="rep-check-label" for="opt-' + WD.escAttr(opt.id) + '">' + WD.esc(opt.label) + '</label>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        + '</span>'
        + '<select id="opt-' + WD.escAttr(opt.id) + '" data-opt-id="' + WD.escAttr(opt.id) + '" '
        + 'data-opt-type="select" class="rep-input-text" data-action-change="call" data-fn="setOpt" data-arg-this="1">'
        + (opt.options || []).map(function (o) {
            return '<option value="' + WD.escAttr(o.value) + '"'
              + (String(o.value) === String(selVal) ? ' selected' : '') + '>'
              + WD.esc(o.label) + '</option>';
          }).join('')
        + '</select>'
        + '</div>';
    }
    if (opt.type === 'number') {
      var numVal = (opt.id in currentOpts) ? currentOpts[opt.id] : (opt.default || '');
      return '<div class="rep-check with-desc' + (disabled ? ' is-disabled' : '') + '"' + optRowAttrs(opt) + '>'
        + '<span class="rep-check-body">'
        +   '<label class="rep-check-label" for="opt-' + WD.escAttr(opt.id) + '">' + WD.esc(opt.label) + '</label>'
        +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
        + '</span>'
        + '<input type="number" id="opt-' + WD.escAttr(opt.id) + '" data-opt-id="' + WD.escAttr(opt.id) + '" data-opt-type="number" '
        + 'value="' + WD.escAttr(String(numVal)) + '" min="' + (opt.min || 1) + '" max="' + (opt.max || 20) + '" '
        + 'class="rep-input-sm" '
        + (disabled ? 'disabled' : '')
        + ' data-action-change="call" data-action-input="call" data-fn="setOpt" data-arg-this="1">'
        + '</div>';
    }
    var checked = (opt.id in currentOpts) ? currentOpts[opt.id] : !!opt.default;
    return '<label class="rep-check with-desc' + (disabled ? ' is-disabled' : '') + '"'
      + (disabled ? ' title="' + WD.escAttr(reason || 'Not available for this project') + '"' : '')
      + optRowAttrs(opt) + '>'
      + '<input type="checkbox" data-opt-id="' + WD.escAttr(opt.id) + '" '
      + (checked ? 'checked' : '') + (disabled ? ' disabled' : '')
      + ' data-action-change="call" data-fn="setOpt" data-arg-this="1">'
      + '<span class="rep-check-body">'
      +   '<span class="rep-check-label">' + WD.esc(opt.label) + '</span>'
      +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
      + '</span></label>';
  }

  /* The headings the Configure step files each option under, in the order
     they are shown. Some reports have two dozen options, and in one list in
     sidebar order a label option sat between a footer option and a page
     option, so finding one meant reading all of them.

     Keyed by option id, because one id means one thing in every report.
     **A setup button goes with the option before it** (`optionGroupKey`) -
     "Heat map images" with "Heat map pages", "Set up column grid…" with the
     grid option it serves, which is a label on the Placement Map and a table
     column on the Aim Sheet - so buttons are not listed here, except the
     comparison file, which opens the Change / Audit report and has nothing
     before it. An option in none of these lands under "Other options";
     tests/test_report_configure_is_grouped.py fails on one that does. */
  var OPTION_GROUPS = [
    { key: 'compare', title: 'Comparison',
      ids: ['_baseline', 'moveThreshold'] },
    { key: 'checks', title: 'Design checks',
      ids: ['cciDistance', 'plan24', 'txCeiling', 'bandBalance'] },
    { key: 'content', title: 'What prints',
      ids: ['summary', 'perFloor', 'bandBreakdown', 'topModels', 'antennas',
            'overview', 'channelTable', 'channelMap', 'mapBand', 'showNotes',
            'primaryCells', 'signalRings', 'bandColors', 'legend', 'overlay',
            'showChannelPower', 'gridRef', 'signOff', 'compass', 'units'] },
    { key: 'plan', title: 'On the floor plan',
      ids: ['shortLabels', 'labelModel', 'labelRadio', 'labelHeight', 'labelGrid',
            'showCones', 'showApLabels', 'channel', 'autocrop'] },
    { key: 'aps', title: 'Which APs and devices',
      ids: ['inclDirectional', 'inclOmni', 'externalOnly', 'catIphone',
            'catAndroid', 'catCarrier', 'catAtt', 'catWide'] },
    { key: 'sections', title: 'Large floors',
      ids: ['segmented', 'segGranularity'] },
    { key: 'pages', title: 'Extra pages',
      ids: ['nameKey', 'specs', 'nameAudit', 'heatmaps', 'compassRef', 'apNotes'] },
  ];
  var OTHER_OPTION_GROUP = { key: 'other', title: 'Other options' };
  // Printed on the cover or in the footer: the card under the options.
  var COVER_FOOTER_IDS = SETTING_IDS.concat(['confidential']);

  function isSetupButton(opt) { return /-button$/.test(opt.type || ''); }

  function optionGroupKey(sidebar, index) {
    var opt = sidebar[index];
    for (var g = 0; g < OPTION_GROUPS.length; g++) {
      if (OPTION_GROUPS[g].ids.indexOf(opt.id) !== -1) return OPTION_GROUPS[g].key;
    }
    if (isSetupButton(opt) && index > 0) return optionGroupKey(sidebar, index - 1);
    return OTHER_OPTION_GROUP.key;
  }

  /* The options of one report under their headings, in heading order and,
     within a heading, in the report's own order. The cover and footer fields
     are left out: they have their own card. */
  function groupedReportOptions(r) {
    var sidebar = r.sidebar || [];
    var byKey = {};
    sidebar.forEach(function (opt, i) {
      if (COVER_FOOTER_IDS.indexOf(opt.id) !== -1) return;
      var key = optionGroupKey(sidebar, i);
      (byKey[key] = byKey[key] || []).push(opt);
    });
    return OPTION_GROUPS.concat([OTHER_OPTION_GROUP])
      .filter(function (g) { return byKey[g.key]; })
      .map(function (g) { return { key: g.key, title: g.title, options: byKey[g.key] }; });
  }

  /* An option and the setup button after it are one block, so the two cannot
     land in different columns - "Heat map pages" in one and its "Choose
     images…" at the top of the next. */
  function optionRowsHtml(options) {
    var html = '';
    for (var i = 0; i < options.length; i++) {
      var next = options[i + 1];
      if (next && isSetupButton(next) && !isSetupButton(options[i])) {
        html += '<div class="rep-opt-pair">' + renderOptHtml(options[i])
          + renderOptHtml(next) + '</div>';
        i++;
      } else {
        html += renderOptHtml(options[i]);
      }
    }
    return html;
  }

  /* ── The compact Configure layout ──────────────────────────────────────

     Off by default and switched on from the Configure step, so the layout in
     use stays what it was until someone chooses otherwise. It exists because
     almost everything on this step is set once and then left alone: the
     report type and the audience fix the options, and what changes from one
     project to the next is how a large floor is cut into sections.

     * A report with no saved defaults is being set up: the full editor is
       open, with a button that saves it as the setup.
     * A report with saved defaults shows the layout controls (sections and
       the grid) and one line of what is on; every other option is folded.
     * "Edit options…" unfolds them.

     **The folded options are still in the page**, hidden, not left out of
     the markup: the "Chosen for this report" list reads its rows, setOpt and
     the dependent-option logic find them by id, and a report built from the
     page must see the same values whether or not the section is open. */
  var COMPACT_KEY = 'wd-report-compact';
  var LAYOUT_GROUP = 'sections';
  var compactOpenFor = null;      // report id whose options are unfolded

  function compactOn() { return readFlag(COMPACT_KEY); }

  // A report is set up once defaults have been saved for it: the autosave
  // writes them on the first change, and "Save this as my setup" writes them
  // for someone who changed nothing.
  function reportIsSetUp(id) {
    var d = savedReportDefaults && savedReportDefaults[id];
    return !!(d && typeof d === 'object');
  }

  function compactOptionsHtml(groups, setUp, folded, groupHtml) {
    var layout = groups.filter(function (g) { return g.key === LAYOUT_GROUP; });
    var rest = groups.filter(function (g) { return g.key !== LAYOUT_GROUP; });
    var html = '';
    layout.forEach(function (g) { html += groupHtml(g); });
    if (!setUp) {
      html += '<div class="rep-compact-bar rep-compact-first">'
        + '<span class="rep-compact-text"><b>Set this report up once.</b> '
        + 'Choose what it should print below. After you save it, only the '
        + 'layout is shown here and the rest stays tucked away.</span>'
        + '<button type="button" class="btn btn-blue btn-sm" '
        + 'data-action="call" data-fn="saveCompactSetup">Save this as my setup</button>'
        + '</div>';
    } else {
      html += '<div class="rep-compact-bar">'
        + '<span class="rep-compact-text" id="compactBrief"></span>'
        + '<button type="button" class="btn btn-secondary btn-sm" '
        + 'aria-expanded="' + (folded ? 'false' : 'true') + '" aria-controls="compactFold" '
        + 'data-action="call" data-fn="toggleCompactEdit">'
        + (folded ? 'Edit options\u2026' : 'Done') + '</button>'
        + '</div>';
    }
    html += '<div class="rep-compact-fold" id="compactFold"' + (folded ? ' hidden' : '') + '>';
    rest.forEach(function (g) { html += groupHtml(g); });
    html += '</div>';
    return html;
  }

  window.toggleCompactConfigure = function () {
    writeFlag(COMPACT_KEY, !compactOn());
    compactOpenFor = null;
    renderReportOpts();
    applyConfigViewState();
  };

  window.toggleCompactEdit = function () {
    compactOpenFor = (compactOpenFor === currentReportId) ? null : currentReportId;
    renderReportOpts();
  };

  window.saveCompactSetup = function () {
    if (!settingsAvailable) {
      showToast('Settings can’t be saved right now, so this stays open', 'warn');
      return;
    }
    flushAutoSave().then(function (ok) {
      if (!ok) {
        showToast('Could not save this setup', 'error');
        return;
      }
      compactOpenFor = null;
      renderReportOpts();
    });
  };

  function renderReportOpts() {
    var host = document.getElementById('reportOptsSlot');
    var detailsHost = document.getElementById('reportDetailsSlot');
    if (!host) return;
    seedSettingDefaults();
    var r = currentReport();
    var apCard = document.getElementById('apFilterCard');
    if (apCard) apCard.hidden = !!r.noApFilter;
    renderFloorFilter();

    var sidebar = r.sidebar || [];
    var settingItems = sidebar.filter(function (o) { return SETTING_IDS.indexOf(o.id) !== -1; });
    var footerItems = sidebar.filter(function (o) { return o.id === 'confidential'; });
    var groups = groupedReportOptions(r);

    // ── Cover & footer: who the report is for, the cover, the footer ──
    if (detailsHost) {
      var dHtml = '<div class="rep-config-card-head">'
        + '<span class="rep-config-icon">📝</span>'
        + '<span>Cover &amp; footer</span></div>';
      if (settingItems.length) {
        dHtml += '<div class="rep-opt-fields">';
        settingItems.forEach(function (opt) { dHtml += renderOptHtml(opt); });
        dHtml += '</div>'
          + '<div class="rep-opts-subhead-note">'
          + 'From your report settings. Changing one here affects this report only. '
          + '<button type="button" class="rep-remembered-clear" data-action="call" data-fn="openReportSettings">Edit defaults…</button>'
          + '</div>';
      }
      dHtml += '<div class="rep-opt-rows rep-cover-row">'
        + '<label class="rep-check">'
        + '<input type="checkbox" id="optCover" checked data-action-change="call" data-fn="markConfigDirty">'
        + '<span class="rep-check-label">Include cover page</span></label>'
        + footerItems.map(renderOptHtml).join('')
        + '</div>'
        + '<div class="rep-cover-line">'
        + '<div class="rep-cover-summary" id="coverSummary"></div>'
        + '<button class="btn btn-secondary btn-sm rep-logo-btn" data-action="call" data-fn="openReportSettings">Cover image &amp; defaults…</button>'
        + '</div>';
      detailsHost.innerHTML = dHtml;
    }

    // ── The report's own options, under their headings ──
    var html = '<div class="rep-config-card-head">'
      + '<span class="rep-config-icon">📋</span>'
      + '<span>' + WD.esc(r.docName) + ' options</span></div>';
    if (!groups.length) {
      html += '<div class="rep-empty-small">No extra options for this report.</div>';
    }
    var hasReportOpts = sidebar.some(function (o) {
      return o.id.charAt(0) !== '_' && o.type !== 'text';
    });
    var compact = compactOn() && hasReportOpts;
    var setUp = reportIsSetUp(currentReportId);
    var folded = compact && setUp && compactOpenFor !== currentReportId;
    var groupHtml = function (g) {
      return '<section class="rep-opt-group" data-group="' + WD.escAttr(g.key) + '">'
        + '<h3 class="rep-opt-group-title">' + WD.esc(g.title) + '</h3>'
        + '<div class="rep-opt-rows">' + optionRowsHtml(g.options) + '</div>'
        + '</section>';
    };
    if (compact) {
      html += compactOptionsHtml(groups, setUp, folded, groupHtml);
    } else {
      groups.forEach(function (g) { html += groupHtml(g); });
    }
    var stageEl = document.getElementById('stageConfigure');
    if (stageEl && stageEl.classList) stageEl.classList.toggle('rep-config-folded', folded);
    // Folded, the saved-defaults line goes with the options it describes.
    if (hasReportOpts && !folded) {
      var savedCount = Object.keys(reportOptionDefaults(currentReportId)).length;
      html += '<div class="rep-remembered rep-remembered-opts">'
        + '<span class="rep-remembered-state">'
        + (savedCount ? 'Your saved defaults.' : 'Using the shipped defaults.')
        + '</span>'
        + '<span id="autoSaveIndicator" class="rep-autosave-dot"></span>'
        + (savedCount ? '<button type="button" class="rep-remembered-clear" '
            + 'data-action="call" data-fn="clearReportOptionDefaults">Reset to shipped defaults</button>' : '')
        + '</div>';
    }

    host.innerHTML = html;
    resetOptHelp();
    applyConfigViewState();
    renderOptsOnSummary();
    refreshScopeSummary();
  }

  /* ── The side panel and the scope line ─────────────────────────────────

     Two things here are per-browser view state, not settings (both are in
     settings-registry.json under browser_only): whether every explanation
     is shown under its option, and whether the floor and AP lists are open. */
  var EXPLAIN_KEY = 'wd-report-explain';
  var SCOPE_OPEN_KEY = 'wd-report-scope-open';

  function readFlag(key) {
    try { return localStorage.getItem(key) === '1'; } catch (e) { return false; }
  }
  function writeFlag(key, on) {
    try { localStorage.setItem(key, on ? '1' : '0'); } catch (e) { /* view state only */ }
  }

  function applyConfigViewState() {
    var explain = readFlag(EXPLAIN_KEY);
    var stage = document.getElementById('stageConfigure');
    if (stage) stage.classList.toggle('rep-opts-explained', explain);
    var box = document.getElementById('explainAll');
    if (box) box.checked = explain;
    var cbtn = document.getElementById('compactToggle');
    if (cbtn) {
      cbtn.textContent = compactOn() ? 'Back to the full layout' : 'Try the compact layout';
      cbtn.setAttribute('aria-pressed', compactOn() ? 'true' : 'false');
    }
    var open = readFlag(SCOPE_OPEN_KEY);
    var body = document.getElementById('scopeBody');
    if (body) body.hidden = !open;
    var btn = document.getElementById('scopeToggle');
    if (btn) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.textContent = open ? 'Done' : 'Change…';
    }
  }

  window.setExplainAll = function (on) {
    writeFlag(EXPLAIN_KEY, !!on);
    applyConfigViewState();
  };

  window.toggleScope = function () {
    writeFlag(SCOPE_OPEN_KEY, !readFlag(SCOPE_OPEN_KEY));
    applyConfigViewState();
  };

  function resetOptHelp() {
    var help = document.getElementById('optHelp');
    if (!help) return;
    help.removeAttribute('data-for');
    help.innerHTML = '<div class="rep-opt-help-title">What an option does</div>'
      + '<p class="rep-opt-help-text">Point at an option, or move to it with Tab, '
      + 'and its explanation appears here.</p>';
  }

  /* The explanation of the option under the pointer or the keyboard, read
     off the row itself, so what is explained is what that row says -
     including a reason it is unavailable and the file a comparison is
     against. */
  window.explainOpt = function (row) {
    var help = document.getElementById('optHelp');
    if (!help || !row || !row.querySelector) return;
    var labelEl = row.querySelector('.rep-check-label');
    var id = row.getAttribute('data-opt-row') || '';
    var texts = Array.prototype.map.call(row.querySelectorAll('.rep-check-desc'),
      function (d) { return (d.textContent || '').trim(); }).filter(Boolean);
    if (!texts.length && SETTING_IDS.indexOf(id) !== -1) {
      texts.push('Printed on the cover. The starting value comes from Settings, under Report.');
    }
    help.setAttribute('data-for', id);
    help.innerHTML = '<div class="rep-opt-help-title">'
      + WD.esc(labelEl ? labelEl.textContent : '') + '</div>'
      + texts.map(function (t) { return '<p class="rep-opt-help-text">' + WD.esc(t) + '</p>'; }).join('');
  };

  /* What the report will carry, as the controls stand: every ticked option
     and every dropdown's choice, in the order they are shown. Read off the
     controls rather than the stored values, so it cannot disagree with what
     is on screen. */
  function renderOptsOnSummary() {
    var host = document.getElementById('optsOnSummary');
    if (!host) return;
    var items = [];
    var cover = document.getElementById('optCover');
    if (cover && cover.checked) items.push('Cover page');
    var rows = document.querySelectorAll('#reportOptsSlot [data-opt-row], #reportDetailsSlot [data-opt-row]');
    Array.prototype.forEach.call(rows, function (row) {
      var label = row.querySelector('.rep-check-label');
      if (!label) return;
      var cb = row.querySelector('input[type="checkbox"][data-opt-id]');
      var sel = row.querySelector('select[data-opt-id]');
      if (cb) {
        if (cb.checked && !cb.disabled) items.push(label.textContent);
      } else if (sel && sel.selectedIndex >= 0) {
        // "Auto", not "Auto — when the plan shows numbers": the dropdown
        // says the rest.
        var choice = sel.options[sel.selectedIndex].textContent.split(' — ')[0];
        items.push(label.textContent + ': ' + choice);
      }
    });
    host.innerHTML = items.length
      ? items.map(function (t) { return '<li>' + WD.esc(t) + '</li>'; }).join('')
      : '<li class="rep-opts-on-none">The report pages only</li>';
    // The compact layout's one line: the same list, joined.
    var brief = document.getElementById('compactBrief');
    if (brief) {
      var line = items.length ? items.join(' \u00b7 ') : 'The report pages only';
      brief.textContent = line;
      brief.setAttribute('title', line);
    }
  }

  /* "All 70 APs on Level 1, Level 2" - what the report covers, in one line
     above the options, with the floor and AP lists behind "Change…". The
     line has to tell the whole truth, because the lists are closed: APs the
     type options leave out are counted, and so is an unticked AP. */
  function scopeSummaryHtml() {
    var r = currentReport();
    var floorsApply = floorScopeApplies(r) && floorRows().length >= 2;
    var apsApply = !r.noApFilter;
    if (!floorsApply && !apsApply) return '';
    var floors = floorsApply ? (floorScopeLabel() || 'no floors') : '';
    if (!apsApply) return '<b>' + WD.esc(floors) + '</b>';
    var eligible = apFilterLists().eligible;
    var n = eligible.length;
    var on = eligible.filter(function (a) { return !apDisabled.has(a.id); }).length;
    var aps = !n ? 'No APs'
      : on === n ? (n === 1 ? 'The one AP' : 'All ' + n + ' APs')
      : on + ' of ' + n + ' APs';
    var onFloors = proj.accessPoints.filter(function (ap) { return !floorOff.has(apFloorKey(ap)); }).length;
    var html = '<b>' + WD.esc(aps) + '</b>'
      + (floorsApply ? ' on <b>' + WD.esc(floors) + '</b>' : '');
    if (onFloors > n) {
      html += ' <span class="rep-scope-note">· ' + (onFloors - n)
        + ' left out by the AP type options</span>';
    }
    return html;
  }

  function refreshScopeSummary() {
    var card = document.getElementById('scopeCard');
    var line = document.getElementById('scopeSummary');
    if (!card || !line || !proj || !proj.accessPoints) return;
    var html = scopeSummaryHtml();
    card.hidden = !html;
    line.innerHTML = html;
  }

  window.setOpt = function (cb) {
    var id = cb.getAttribute('data-opt-id');
    var optType = cb.getAttribute('data-opt-type');
    if (optType === 'number') {
      currentOpts[id] = cb.value === '' ? '' : parseInt(cb.value, 10);
    } else if (optType === 'select') {
      /* Just this report. Units and section size used to write the suite-wide
         preference from here as well, so switching one report to metres made
         metres the starting point for every report afterwards - the same
         implicit write that made the default wall template whatever was last
         applied. Both are set on the Settings page now, under Report. */
      currentOpts[id] = cb.value;
    } else if (optType === 'text') {
      currentOpts[id] = cb.value;
      if (SETTING_IDS.indexOf(id) !== -1) {
        if (cb.value === settingDefault(id)) delete optOverrides[id];
        else optOverrides[id] = true;
        refreshSettingBadge(id);
      }
    } else {
      currentOpts[id] = cb.checked;
    }
    configureDirty = true;
    if (id.charAt(0) !== '_' && SETTING_IDS.indexOf(id) === -1 && optType !== 'text') {
      scheduleAutoSave();
    }
    // Re-rendering the whole card would take the focus off the control that
    // was just clicked, so only the sentence that went stale is rewritten.
    refreshRememberedState();
    renderOptsOnSummary();
    if (id === 'inclOmni' || id === 'inclDirectional') renderApFilter();
    // Turning heat map pages on is the moment to say which image is which
    // floor; with none chosen the option would print nothing.
    if (id === 'heatmaps' && currentOpts.heatmaps && !heatmapCountInScope()) {
      window.openHeatmaps();
    }
    // The same for the column grid: with no floor set up it would add nothing.
    if (id === gridRefOptionId() && currentOpts[id] && !anyFloorHasGrid()) {
      window.openGridRef();
    }
  };

  function refreshRememberedState() {
    var wrap = document.querySelector('.rep-remembered-opts');
    if (!wrap || !currentReportId) return;
    var savedCount = Object.keys(reportOptionDefaults(currentReportId)).length;
    var el = wrap.querySelector('.rep-remembered-state');
    if (el) el.textContent = savedCount ? 'Your saved defaults.' : 'Using the shipped defaults.';
    var existing = wrap.querySelector('.rep-remembered-clear');
    if (savedCount && !existing) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rep-remembered-clear';
      btn.textContent = 'Reset to shipped defaults';
      // Declared, not an onclick: the page's script-src has no
      // 'unsafe-inline', so an onclick attribute is simply never run.
      btn.setAttribute('data-action', 'call');
      btn.setAttribute('data-fn', 'clearReportOptionDefaults');
      wrap.appendChild(btn);
    } else if (!savedCount && existing) {
      existing.remove();
    }
  }

  /* ── Column grid references ────────────────────────────────────────────

     A warehouse section page shows an AP floating in empty slab with nothing
     to locate it against. Construction crews locate everything off the column
     grid - lettered one way, numbered the other, bubbled on the drawing - so a
     grid reference is the coordinate system the person on the ladder already
     has. This is the third of the three AEC conventions, after the Key Plan
     (v2.60.0) and match lines (v2.62.0).

     **Nothing is read off the drawing.** Finding the bubbles automatically
     needs circle detection, OCR of the letters and numbers, and line tracing.
     There is no OCR in this stack, and a mis-read bubble produces a
     confidently wrong reference - which is worse than none, because the
     installer has no way to tell. So the grid is *declared*: two clicks and
     two labels.

     Two is enough because a column grid is regular by construction - that is
     what a structural bay is. Given intersection A-1 here and G-7 there, the
     spacing and the origin follow, and the grid extends across the plan.

     **What two points cannot settle is which axis the letters run along.**
     A-1 and G-7 is six letter-steps and six number-steps, and that is equally
     consistent with letters running across the plan or down it. Rather than
     guess, the picker draws the grid it derived over the floor plan and offers
     one switch. Being able to see it is also what covers the cases this
     deliberately cannot model - an interrupted bay, a skewed or rotated grid,
     a building with two grids of its own - because a grid that does not sit on
     the drawn columns is obvious on sight, and the answer there is to turn the
     reference off for that floor rather than print something plausible. */

  // A, B ... Z, AA, AB ... - the spreadsheet sequence, which is what drawings
  // use once a building runs past 26 lines.
  function gridColumnIndex(label) {
    var s = String(label == null ? '' : label).trim().toUpperCase();
    if (!/^[A-Z]+$/.test(s)) return null;
    var n = 0;
    for (var i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64);
    return n - 1;
  }

  function gridColumnLabel(index) {
    var n = Math.round(index);
    if (!isFinite(n) || n < 0) return '';
    var out = '';
    n += 1;
    while (n > 0) {
      var rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  /* Split "A-1", "A1", "a 1" into its two halves. Drawings are written every
     one of those ways and the difference is not meaningful. */
  function parseGridLabel(text) {
    var m = /^\s*([A-Za-z]+)\s*[-_/ ]?\s*(\d+)\s*$/.exec(String(text || ''));
    if (!m) return null;
    var col = gridColumnIndex(m[1]);
    if (col == null) return null;
    return { col: col, row: parseInt(m[2], 10) };
  }

  /* Turn two labelled intersections into something that can answer "which
     grid square is this point in".

     Returns `{ok: false, reason}` rather than throwing, because every reason
     is something to say on screen: a reference that is quietly wrong is the
     failure this whole feature is written around. */
  function buildGridSolver(a, b, lettersAxis, span) {
    if (!a || !b) return { ok: false, reason: 'Two intersections are needed.' };
    var dCol = b.col - a.col;
    var dRow = b.row - a.row;
    if (!dCol) {
      return { ok: false, reason: 'Both points are on the same lettered line, '
        + 'so there is nothing to measure the letter spacing against. Pick two '
        + 'intersections that differ in both directions.' };
    }
    if (!dRow) {
      return { ok: false, reason: 'Both points are on the same numbered line, '
        + 'so there is nothing to measure the number spacing against. Pick two '
        + 'intersections that differ in both directions.' };
    }

    var lettersAlongX = lettersAxis !== 'y';
    var dx = b.x - a.x, dy = b.y - a.y;
    // Letters along x means the letter step is an x distance and the number
    // step is a y distance; along y it is the other way round.
    var colStep = lettersAlongX ? dx / dCol : dy / dCol;
    var rowStep = lettersAlongX ? dy / dRow : dx / dRow;

    if (!isFinite(colStep) || !isFinite(rowStep) || !colStep || !rowStep) {
      return { ok: false, reason: 'Those two points do not describe a grid.' };
    }
    /* Two clicks almost on top of each other, which is a mis-click rather than
       a building: any error in either one is then multiplied across the whole
       plan.

       **Measured against the plan rather than in plan units.** A floor plan is
       in whatever units it was authored in - a raster is in thousands of
       pixels, a vector import can be in single figures - so "less than one
       unit" means something different on every drawing, and on some of them it
       means nothing at all. `span` is the floor's own width and height, and
       the two points have to be at least a fiftieth of it apart on each axis.
       Without a span there is no guard, because a number that cannot be
       interpreted is worse than none. */
    if (span && span.w && span.h) {
      var minX = Math.abs(span.w) / 50, minY = Math.abs(span.h) / 50;
      if (Math.abs(dx) < minX || Math.abs(dy) < minY) {
        return { ok: false, reason: 'Those two points are too close together to '
          + 'measure a bay from. Pick intersections further apart.' };
      }
    }

    return {
      ok: true,
      lettersAlongX: lettersAlongX,
      colStep: colStep,
      rowStep: rowStep,
      // Where line "A" and line "1" sit, in plan units.
      colOrigin: (lettersAlongX ? a.x : a.y) - a.col * colStep,
      rowOrigin: (lettersAlongX ? a.y : a.x) - (a.row - 1) * rowStep,
    };
  }

  /* The nearest intersection, which is how a grid reference is spoken: "it is
     at C-4" sends somebody to a column they can see and stand under. A bay is
     forty-odd feet, so the worst case is half a bay of walking - against no
     reference at all, which is what the section pages give them today. */
  function gridRefForPoint(solver, x, y) {
    if (!solver || !solver.ok) return '';
    var along = solver.lettersAlongX ? x : y;
    var across = solver.lettersAlongX ? y : x;
    var col = Math.round((along - solver.colOrigin) / solver.colStep);
    var row = Math.round((across - solver.rowOrigin) / solver.rowStep) + 1;
    if (col < 0 || row < 1) return '';
    var label = gridColumnLabel(col);
    return label ? label + '-' + row : '';
  }

  /* The calibrations for the open project, and the solvers built from them.

     Loaded once when a project opens and kept in memory: a report redraws on
     every option change, and a disk round trip per redraw would be felt. The
     picker replaces this map when it saves, so nothing has to be re-fetched. */
  var _floorGrids = {};
  var _floorSolvers = {};

  function resetFloorGrids(map) {
    _floorGrids = map || {};
    _floorSolvers = {};
  }

  async function loadFloorGrids() {
    resetFloorGrids({});
    if (!settingsAvailable || !proj.projectId) return;
    try {
      var res = await WD.api('report/grid/get', { projectId: proj.projectId });
      if (res && res.ok) resetFloorGrids(res.floors || {});
    } catch (e) { /* uncalibrated is a legal state, not an error */ }
  }

  /* The solver for one floor, or null. Built on first use and cached, because
     an AP table asks per row and a large floor is several hundred rows. */
  function gridSolverForFloor(floorId) {
    if (!floorId) return null;
    if (Object.prototype.hasOwnProperty.call(_floorSolvers, floorId)) {
      return _floorSolvers[floorId];
    }
    var saved = _floorGrids[floorId];
    var solver = null;
    if (saved && saved.a && saved.b) {
      var built = buildGridSolver(saved.a, saved.b, saved.lettersAxis);
      solver = built.ok ? built : null;
    }
    _floorSolvers[floorId] = solver;
    return solver;
  }

  function anyFloorHasGrid() {
    return floorsInScope().some(function (x) { return !!_floorGrids[x.fp.id]; });
  }

  /* The reference for one access point, or '' - never a placeholder that could
     be mistaken for a bay. An AP with no coordinates, on a floor with no
     calibration, or outside the lettered area all give nothing, and the table
     prints a dash. */
  function gridRefForAp(ap) {
    var loc = ap && ap.location;
    var c = loc && loc.coord;
    if (!c) return '';
    var solver = gridSolverForFloor(loc.floorPlanId);
    if (!solver) return '';
    return gridRefForPoint(solver, c.x, c.y);
  }

  /* Whether the Grid column appears at all. Both have to be true: the option
     is on, and at least one floor in this project has been calibrated. A
     column of dashes on every row of every table is worse than no column,
     because it reads as a broken feature rather than an unused one. */
  function showsGridColumn(opts) {
    return !!(opts && opts.gridRef) && anyFloorHasGrid();
  }

  /* Which floors in this report have a grid, and which do not. */
  function gridRefScope() {
    var scoped = floorsInScope();
    var name = function (x) { return x.fp.name || ('Floor ' + (x.idx + 1)); };
    return {
      floors: scoped.length,
      set: scoped.filter(function (x) { return !!_floorGrids[x.fp.id]; }).map(name),
      unset: scoped.filter(function (x) { return !_floorGrids[x.fp.id]; }).map(name),
    };
  }

  function nameList(names) {
    if (names.length <= 3) {
      return names.length < 2 ? names.join('')
        : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    }
    return names.slice(0, 3).join(', ') + ' and ' + (names.length - 3) + ' more';
  }

  /* The option and the way to set it up, in one row.

     They used to be two rows: the checkbox, and a separate "Set up column
     grid…" row whose button was labelled with a state ("Not set up", "2 of 2
     floors") rather than what it does. The options card flows into columns,
     so the two landed in different columns - the checkbox at the foot of one,
     the button at the head of the next - while the checkbox's description
     said "the button below". Ticking the box with no grid then printed
     nothing at all and said nothing about why, which reads as a feature that
     does not work.

     So the row now says, in words, which floors have a grid, and the button
     beneath says what it does. With no grid anywhere, ticking the box opens
     the setup, the same way turning on heat map pages opens the chooser. */
  function gridRefOptionHtml(opt, desc) {
    var checked = (opt.id in currentOpts) ? !!currentOpts[opt.id] : !!opt.default;
    var sc = gridRefScope();
    var state, warn = false, unavailable = '';
    if (!settingsAvailable) {
      unavailable = 'Not available here: the column grid is saved on this computer, '
        + 'and this page has no server behind it.';
      state = unavailable;
      warn = true;
    } else if (!sc.floors) {
      state = 'No floors are included in this report.';
      warn = true;
    } else if (!sc.set.length) {
      state = 'No floor has a column grid yet, so this adds nothing. Set one up first.';
      warn = true;
    } else if (!sc.unset.length) {
      state = sc.floors === 1
        ? 'Set up for ' + sc.set[0] + '.'
        : 'Set up for all ' + sc.floors + ' floors.';
    } else {
      state = 'Set up for ' + nameList(sc.set) + '. Not set up for ' + nameList(sc.unset)
        + ', so APs there get no reference.';
      warn = true;
    }
    var id = 'opt-' + opt.id;
    return '<div class="rep-check with-desc rep-gridref' + (unavailable ? ' is-disabled' : '') + '"'
      + (unavailable ? ' title="' + WD.escAttr(unavailable) + '"' : '') + optRowAttrs(opt) + '>'
      + '<input type="checkbox" id="' + WD.escAttr(id) + '" data-opt-id="' + WD.escAttr(opt.id) + '" '
      + (checked ? 'checked' : '') + (unavailable ? ' disabled' : '')
      + ' data-action-change="call" data-fn="setOpt" data-arg-this="1">'
      + '<span class="rep-check-body">'
      +   '<label class="rep-check-label" for="' + WD.escAttr(id) + '">' + WD.esc(opt.label) + '</label>'
      +   (desc ? '<span class="rep-check-desc">' + WD.esc(desc) + '</span>' : '')
      // A note, not an explanation: it says what this project has, so it
      // stays on screen when explanations are off.
      +   '<span class="rep-check-desc rep-check-note rep-gridref-state' + (warn ? ' is-attn' : ' is-ok') + '">'
      +     WD.esc(state) + '</span>'
      +   '<span class="rep-gridref-setup">'
      +     '<button type="button" class="btn btn-secondary btn-sm" data-action="call" '
      +     'data-fn="openGridRef"' + (unavailable ? ' disabled' : '') + '>Set up column grid…</button>'
      +   '</span>'
      + '</span></div>';
  }

  /* The option on the report that is open, if it has one. */
  function gridRefOptionId() {
    var r = currentReport && currentReport();
    var hit = r && (r.sidebar || []).filter(function (o) { return o.gridSetup; })[0];
    return hit ? hit.id : '';
  }

  window.WDGrid = {
    columnIndex: gridColumnIndex,
    columnLabel: gridColumnLabel,
    parseLabel: parseGridLabel,
    solver: buildGridSolver,
    refFor: gridRefForPoint,
  };

  // ── Column grid picker ──
  //
  // Two clicks and two labels per floor. It shares the section-grid modal's
  // canvas idiom - same container classes, same wheel-zoom and space-pan
  // helpers - rather than growing a fourth way of looking at a floor plan.
  //
  // **The check is the drawing, not a dialog.** Once both points have labels
  // the derived grid is drawn over the plan, so a grid that does not sit on
  // the columns is obvious on sight. That is what covers the cases two points
  // cannot describe - an interrupted bay, a rotated plan, a building with two
  // grids of its own - without pretending to detect them.

  var _grFloorIdx = 0;
  var _grZoom = 1, _grPanX = 0, _grPanY = 0;
  var _grPanState = null, _grSpaceUnsub = null;
  var _grPicking = '';                 // 'a', 'b' or '' when not picking
  var _grPoints = { a: null, b: null };
  var _grAxis = 'x';

  /* ── Heat map pages ───────────────────────────────────────────────────────

     AP Installation can print a heat map exported from Ekahau after each
     floor. The image is Ekahau's own, printed as it is: an .esx holds no heat
     map, and one worked out here would disagree with the design the crew is
     building to (tools/report_heatmaps.py has the reasoning). The server lists
     the PNGs in the project's heat map folder - "images" beside the .esx
     unless Settings → Report → "Heat map folder" says otherwise - and
     remembers which go with which floor, by project id and floor id.

     A PNG picked with "Choose a file…" from somewhere else prints for as long
     as the page is open. It has no name in the folder to be found by next
     time, and the chooser says so beside it. */
  var _hmChosen = {};      // floor id -> [ref]: what prints
  var _hmKnown = {};       // floor id -> true once a choice is saved, empty or not
  var _hmListing = null;   // the folder's answer: {ok, label, reason, images}
  var _hmImages = {};      // ref -> {url, w, h} or {error}
  var _hmLoading = {};     // ref -> promise
  var _hmDraft = null;     // the chooser's working copy, floor id -> [ref]
  var _hmBrowseFloor = '';
  var _hmBrowsedCount = 0;
  var HM_CHOSEN = 'chosen:';   // prefix of a ref that is not a file in the folder

  function hmIsChosenFile(ref) { return String(ref).indexOf(HM_CHOSEN) === 0; }
  function hmName(ref) {
    ref = String(ref);
    return hmIsChosenFile(ref) ? ref.slice(ref.indexOf(':', HM_CHOSEN.length) + 1) : ref;
  }

  function hmForget() {
    Object.keys(_hmImages).forEach(function (ref) {
      var url = _hmImages[ref] && _hmImages[ref].url;
      if (url && typeof URL !== 'undefined' && URL.revokeObjectURL) URL.revokeObjectURL(url);
    });
    _hmChosen = {}; _hmKnown = {}; _hmListing = null;
    _hmImages = {}; _hmLoading = {}; _hmDraft = null;
  }

  async function loadHeatmapChoices() {
    hmForget();
    if (!settingsAvailable || !proj.projectId) return;
    try {
      var res = await WD.api('report/heatmaps/get', { projectId: proj.projectId });
      if (res && res.ok && res.floors) {
        Object.keys(res.floors).forEach(function (fid) {
          _hmChosen[fid] = (res.floors[fid] || []).slice();
          _hmKnown[fid] = true;
        });
      }
    } catch (e) { /* nothing chosen yet is a legal state, not an error */ }
  }

  async function listHeatmapFolder() {
    try {
      var res = await WD.api('report/heatmaps/list', projectSource || {});
      _hmListing = res || { ok: false, reason: 'no_server' };
    } catch (e) {
      _hmListing = { ok: false, reason: 'no_server' };
    }
    return _hmListing;
  }

  function measureHeatmap(url, name) {
    return new Promise(function (done) {
      var img = new Image();
      img.onload = function () { done({ url: url, w: img.naturalWidth, h: img.naturalHeight }); };
      img.onerror = function () { done({ error: name + ' could not be read as an image.' }); };
      img.src = url;
    });
  }

  function loadHeatmapImage(ref) {
    if (_hmImages[ref]) return Promise.resolve(_hmImages[ref]);
    if (_hmLoading[ref]) return _hmLoading[ref];
    if (hmIsChosenFile(ref)) {
      // Its bytes were kept when it was picked; once the page reloads they
      // are gone, and this is what the page says about it.
      return Promise.resolve({ error: hmName(ref) + ' was chosen from outside the heat map '
        + 'folder and is no longer open. Choose it again, or put it in the folder.' });
    }
    _hmLoading[ref] = (async function () {
      var got;
      try {
        var resp = await fetch('/api/report/heatmaps/image', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
          body: JSON.stringify(Object.assign({}, projectSource || {}, { file: ref }))
        });
        if (resp.ok) {
          got = await measureHeatmap(URL.createObjectURL(await resp.blob()), ref);
        } else {
          var why = '';
          try { why = (await resp.json()).error || ''; } catch (e) { /* no sentence */ }
          got = { error: why || (ref + ' could not be read.') };
        }
      } catch (e) {
        got = { error: ref + ' could not be read.' };
      }
      _hmImages[ref] = got;
      delete _hmLoading[ref];
      return got;
    })();
    return _hmLoading[ref];
  }

  /* An image arrived: the chooser shows its thumbnail, and a report already
     on screen gets its page. A render in progress elsewhere waits for the
     review stage, the way every other change does (configureDirty). */
  var _hmRedraw = null;
  function heatmapArrived() {
    if (_hmRedraw) return;
    _hmRedraw = setTimeout(function () {
      _hmRedraw = null;
      if (_hmDraft) renderHeatmapChooser();
      if (!currentOpts.heatmaps) return;
      configureDirty = true;
      if (currentStage === 'review') {
        window.renderReport();
        configureDirty = false;
      }
    }, 0);
  }

  function heatmapRefsFor(fpId) { return _hmChosen[fpId] || []; }

  /* The pages for one floor: one sheet per image, in the order chosen. The
     page is a plan page, so it is sized to the sheet and turned the way the
     image is shaped, with the same orientation control as the map before it. */
  function renderHeatmapPages(fp, opts) {
    if (!opts || !opts.heatmaps || !fp || fp.id === '_none') return '';
    var refs = heatmapRefsFor(fp.id);
    var out = '';
    refs.forEach(function (ref, i) {
      var got = _hmImages[ref];
      if (!got) loadHeatmapImage(ref).then(heatmapArrived);
      var title = floorTitle(fp) + ' — Heat map'
        + (refs.length > 1 ? ' ' + (i + 1) + ' of ' + refs.length : '');
      var body;
      if (!got) {
        body = '<div class="rep-overview-note">Loading ' + WD.esc(hmName(ref)) + '…</div>';
      } else if (got.error) {
        body = '<div class="rep-overview-note">' + WD.esc(got.error) + '</div>';
      } else {
        body = '<div class="rep-overview-plan rep-heatmap-plan" style="--w:' + got.w
          + ';--h:' + got.h + '"><img src="' + WD.escAttr(got.url) + '" alt="'
          + WD.escAttr(title) + '"></div>';
      }
      out += planPageOpen('heatmap-' + i, fp.id, opts)
        + '<h2 class="rep-floor-title">' + WD.esc(title) + '</h2>'
        + body
        + '<div class="rep-overview-note">Exported from Ekahau: ' + WD.esc(hmName(ref))
        + '. The colour scale, and the signal level each colour stands for, are as they '
        + 'were set in Ekahau when the image was exported.</div>'
        + '</section>';
    });
    return out;
  }

  /* Every report but AP Installation prints its heat maps together, floor by
     floor in the report's floor order, after its own pages and before the
     reference and notes pages that close it. AP Installation puts each one
     after that floor's table instead (renderApLocationReport). */
  function heatmapSection(opts) {
    if (!opts || !opts.heatmaps) return '';
    var inScope = {};
    floorsInScope().forEach(function (x) { inScope[x.fp.id] = true; });
    return sortedFloorOrder({}).filter(function (fp) { return inScope[fp.id]; })
      .map(function (fp) { return renderHeatmapPages(fp, opts); }).join('');
  }

  /* The two sidebar entries, the same in every report but for where the
     pages land. */
  function heatmapOptions(where) {
    return [
      { id: 'heatmaps', label: 'Heat map pages', default: false,
        description: 'Prints a heat map exported from Ekahau, such as Signal Strength, on a page of its own ' + where
          + '. Export it from Ekahau as PNG into the project’s images folder (Settings → Report → Heat map folder). '
          + 'Turning this on asks which image goes with which floor.' },
      { id: '_heatmapSetup', type: 'heatmap-button', label: 'Heat map images',
        description: 'Which PNG goes with which floor. Images whose name contains the floor’s name are suggested; '
          + 'a floor can carry more than one, one page each.' },
    ];
  }
  var HEATMAPS_AT_END = 'for each floor, after the report’s own pages';

  /* Which images look like which floor, for floors with nothing saved yet.

     A file goes to the floor whose name appears in it as whole words -
     "Level 2 - Signal Strength.png" to "Level 2" - and to the longest such
     name, so it lands on "Level 12" and not also on "Level 1". A file two
     floors claim equally is left for the person. Only a suggestion: nothing
     is saved until they press Save. */
  function suggestHeatmaps(floors, names, known) {
    function words(s) {
      return ' ' + String(s || '').toLowerCase().replace(/\.png$/, '')
        .replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
    }
    var out = {};
    (names || []).forEach(function (name) {
      var w = words(name), best = null, bestLen = 0, tie = false;
      floors.forEach(function (f) {
        var fw = words(f.name);
        if (fw === '  ' || w.indexOf(fw) === -1) return;
        if (fw.length > bestLen) { best = f; bestLen = fw.length; tie = false; }
        else if (fw.length === bestLen) tie = true;
      });
      if (!best || tie || (known && known[best.id])) return;
      (out[best.id] = out[best.id] || []).push(name);
    });
    return out;
  }

  function heatmapFloors() {
    return floorsInScope().filter(function (x) { return x.fp && x.fp.id !== '_none'; });
  }

  window.openHeatmaps = async function () {
    var modal = document.getElementById('heatmapModal');
    if (!modal) return;
    var scoped = heatmapFloors();
    if (!scoped.length) { showToast('No floors are included in this report.', 'warn'); return; }
    _hmDraft = {};
    scoped.forEach(function (x) { _hmDraft[x.fp.id] = heatmapRefsFor(x.fp.id).slice(); });
    _hmListing = null;
    modal.hidden = false;
    renderHeatmapChooser();
    await listHeatmapFolder();
    if (!_hmDraft) return;                          // closed while it looked
    if (_hmListing && _hmListing.ok) {
      var picks = suggestHeatmaps(scoped.map(function (x) { return x.fp; }),
        (_hmListing.images || []).map(function (im) { return im.name; }), _hmKnown);
      Object.keys(picks).forEach(function (fid) {
        if (_hmDraft[fid] && !_hmDraft[fid].length) _hmDraft[fid] = picks[fid];
      });
    }
    renderHeatmapChooser();
  };

  window.closeHeatmaps = function () {
    var modal = document.getElementById('heatmapModal');
    if (modal) modal.hidden = true;
    _hmDraft = null;
    if (typeof renderReportOpts === 'function') renderReportOpts();
  };

  /* Where it looked, in words: the folder and how many PNGs, or why there is
     nothing to list and what to do about it. */
  function heatmapWhereHtml() {
    var L = _hmListing;
    var setting = 'Settings → Report → <b>Heat map folder</b>';
    if (!L) return 'Looking in the heat map folder…';
    var label = '<b>' + WD.esc(L.label || 'images') + '</b>';
    if (L.ok) {
      var n = (L.images || []).length;
      return 'Looking in ' + label + ': '
        + (n ? n + ' PNG image' + (n === 1 ? '' : 's') + '.'
             : 'no PNG images yet. Export the heat maps from Ekahau as PNG into it, then '
               + 'open this again.')
        + ' The folder is set in ' + setting + '.';
    }
    switch (L.reason) {
      case 'no_folder':
        return 'There is no folder ' + label + '. Export the heat maps from Ekahau as PNG '
          + 'into it, or name another folder in ' + setting + '.';
      case 'bad_setting':
        return setting + ' cannot lead out of the project folder with <b>..</b>. Use a '
          + 'folder name, or a full path.';
      case 'no_server':
        return 'No local server is answering, so the folder cannot be read. Use '
          + '<b>Choose a file…</b> below.';
      default:
        return 'The folder this project was opened from is not known: it was dropped onto '
          + 'the page and could not be found under the Local project folder. Open it with '
          + '<b>Change file</b> instead, or use <b>Choose a file…</b> below.';
    }
  }

  function renderHeatmapChooser() {
    var where = document.getElementById('heatmapWhere');
    var body = document.getElementById('heatmapFloors');
    if (!where || !body || !_hmDraft) return;
    where.innerHTML = heatmapWhereHtml();
    var listed = (_hmListing && _hmListing.ok && _hmListing.images) || [];
    var html = '';
    heatmapFloors().forEach(function (x) {
      var fid = x.fp.id;
      var refs = _hmDraft[fid] || [];
      html += '<div class="rep-set-group"><h4 class="rep-set-group-title">'
        + WD.esc(x.fp.name || ('Floor ' + (x.idx + 1))) + '</h4>';
      if (!refs.length) {
        html += '<div class="rep-set-cover-meta">No heat map: this floor prints without one.</div>';
      }
      refs.forEach(function (ref, i) {
        var got = _hmImages[ref];
        if (!got) loadHeatmapImage(ref).then(heatmapArrived);
        var thumb = got && got.url ? '<img src="' + WD.escAttr(got.url) + '" alt="">' : '';
        var state = !got ? 'Loading…'
          : got.error ? got.error
          : got.w + ' × ' + got.h + ' pixels';
        if (hmIsChosenFile(ref) && got && !got.error) {
          state += '. Chosen from outside the folder, so it prints until this page is '
            + 'closed and is not remembered.';
        }
        html += '<div class="rep-set-cover">'
          + '<div class="rep-set-cover-preview">' + thumb + '</div>'
          + '<div class="rep-set-cover-side">'
          +   '<div class="rep-set-cover-meta"><b>' + WD.esc(hmName(ref)) + '</b><br>'
          +     WD.esc(state) + '</div>'
          +   '<div class="rep-set-cover-actions">'
          +     '<button type="button" class="btn btn-secondary btn-sm" data-action="call" '
          +       'data-fn="heatmapRemove" data-args-json="' + WD.escAttr(JSON.stringify([fid, i]))
          +       '">Remove</button>'
          +   '</div>'
          + '</div></div>';
      });
      var options = listed.filter(function (im) { return refs.indexOf(im.name) === -1; });
      html += '<div class="rep-set-cover-actions">';
      if (options.length) {
        html += '<select aria-label="Add a heat map to this floor" data-action-change="call" '
          + 'data-fn="heatmapAdd" data-arg="' + WD.escAttr(fid) + '" data-arg-value="1">'
          + '<option value="">Add a PNG from the folder…</option>'
          + options.map(function (im) {
              return '<option value="' + WD.escAttr(im.name) + '">' + WD.esc(im.name) + '</option>';
            }).join('')
          + '</select>';
      }
      html += '<button type="button" class="btn btn-secondary btn-sm" data-action="call" '
        + 'data-fn="heatmapBrowse" data-arg="' + WD.escAttr(fid) + '">Choose a file…</button>'
        + '</div></div>';
    });
    body.innerHTML = html;
  }

  window.heatmapAdd = function (fid, name) {
    if (!_hmDraft || !name) return;
    var list = _hmDraft[fid] || (_hmDraft[fid] = []);
    if (list.indexOf(name) === -1) list.push(name);
    renderHeatmapChooser();
  };

  window.heatmapRemove = function (fid, i) {
    if (!_hmDraft || !_hmDraft[fid]) return;
    _hmDraft[fid].splice(i, 1);
    renderHeatmapChooser();
  };

  window.heatmapBrowse = function (fid) {
    var input = document.getElementById('heatmapFileInput');
    if (!input) return;
    _hmBrowseFloor = fid;
    input.value = '';
    input.click();
  };

  async function heatmapFilePicked(file) {
    var fid = _hmBrowseFloor;
    if (!_hmDraft || !fid || !file) return;
    if (!/\.png$/i.test(file.name) && file.type !== 'image/png') {
      showToast(file.name + ' is not a PNG. Export the heat map from Ekahau as PNG.', 'error');
      return;
    }
    _hmBrowsedCount++;
    var ref = HM_CHOSEN + _hmBrowsedCount + ':' + file.name;
    _hmImages[ref] = await measureHeatmap(URL.createObjectURL(file), file.name);
    (_hmDraft[fid] = _hmDraft[fid] || []).push(ref);
    renderHeatmapChooser();
  }

  /* Save writes what the folder can find again; a file chosen from elsewhere
     is kept on this page only, beside what was saved. Every floor in the
     chooser is written, an empty one included, so a floor the person cleared
     is not offered a suggestion again next time. */
  window.saveHeatmaps = async function () {
    if (!_hmDraft) return;
    var draft = _hmDraft;
    var toSave = {};
    Object.keys(draft).forEach(function (fid) {
      toSave[fid] = draft[fid].filter(function (ref) { return !hmIsChosenFile(ref); });
    });
    if (settingsAvailable && proj.projectId) {
      var res = null;
      try {
        res = await WD.api('report/heatmaps/save', { projectId: proj.projectId, floors: toSave });
      } catch (e) { res = null; }
      if (!res || !res.ok) {
        showToast((res && res.error) || 'The heat map choice could not be saved.', 'error');
        return;
      }
      Object.keys(toSave).forEach(function (fid) { _hmKnown[fid] = true; });
    }
    Object.keys(draft).forEach(function (fid) { _hmChosen[fid] = draft[fid].slice(); });
    var n = 0;
    Object.keys(draft).forEach(function (fid) { n += draft[fid].length; });
    // Choosing images is what the option is for, so choosing some turns it on.
    if (n && !currentOpts.heatmaps) {
      currentOpts.heatmaps = true;
      scheduleAutoSave();
    }
    window.closeHeatmaps();
    configureDirty = true;
    showToast(n ? n + ' heat map page' + (n === 1 ? '' : 's') + ' will print.'
                : 'No heat map pages will print.', 'success');
  };

  function heatmapCountInScope() {
    var n = 0;
    heatmapFloors().forEach(function (x) { n += heatmapRefsFor(x.fp.id).length; });
    return n;
  }

  (function () {
    var input = document.getElementById('heatmapFileInput');
    if (input && input.addEventListener) {
      input.addEventListener('change', function (e) {
        if (e.target.files && e.target.files.length) heatmapFilePicked(e.target.files[0]);
      });
    }
  })();

  window.openGridRef = function () {
    var modal = document.getElementById('gridRefModal');
    if (!modal) return;
    if (!settingsAvailable) {
      showToast('The column grid is saved on this machine, and there is no '
                + 'server behind this page.', 'warn');
      return;
    }
    if (!(proj.floorPlans || []).length) { showToast('No floor plans in this project.', 'warn'); return; }
    var scoped = floorsInScope();
    if (!scoped.length) { showToast('No floors are included in this report.', 'warn'); return; }

    var sel = document.getElementById('gridRefFloorSelect');
    sel.innerHTML = '';
    scoped.forEach(function (x) {
      var opt = document.createElement('option');
      opt.value = x.idx;
      opt.textContent = gridRefOptionLabel(x.fp, x.idx);
      sel.appendChild(opt);
    });
    _grFloorIdx = scoped[0].idx;
    sel.value = String(scoped[0].idx);
    loadGridRefFloor();
    _gridPickFloors.ref = scoped;
    drawGridFloorPicker('ref');
    modal.hidden = false;
  };

  function gridRefOptionLabel(f, i) {
    return (f.name || ('Floor ' + (i + 1))) + (_floorGrids[f.id] ? '  ✓' : '  (not set up)');
  }

  function gridRefFloorName(fp) {
    return (fp && fp.name) || 'this floor';
  }

  /* Whether what is on screen differs from what is saved for the floor. The
     dialog has no other way of telling him his two clicks have not been kept:
     the save toast is gone in four seconds, and the drawn grid looks the same
     saved or not. */
  function gridRefDirty() {
    var fp = proj.floorPlans[_grFloorIdx];
    var saved = fp && _floorGrids[fp.id];
    if (!saved) return !!(_grPoints.a || _grPoints.b);
    var same = function (p, q) {
      if (!p || !q) return !p && !q;
      return p.x === q.x && p.y === q.y && p.col === q.col && p.row === q.row;
    };
    return !same(_grPoints.a, saved.a) || !same(_grPoints.b, saved.b)
      || _grAxis !== (saved.lettersAxis === 'y' ? 'y' : 'x');
  }

  /* Points placed on this floor and not saved are lost by leaving it. That is
     two clicks to redo, so it asks rather than refuses. */
  function gridRefMayLeave() {
    if (!gridRefDirty()) return true;
    return confirm('The column grid for "' + gridRefFloorName(proj.floorPlans[_grFloorIdx])
      + '" has not been saved.\n\nLeave it without saving?');
  }

  window.closeGridRef = function () {
    var modal = document.getElementById('gridRefModal');
    if (modal && !modal.hidden && !gridRefMayLeave()) return;
    if (modal) modal.hidden = true;
    releaseGridRefKeys();
    _grPicking = '';
    // The button under the checkbox counts calibrated floors, so it is stale
    // the moment one is saved or cleared.
    if (typeof renderReportOpts === 'function') renderReportOpts();
  };

  /* Put the floor's saved calibration back on screen, or clear the fields. */
  function loadGridRefFloor() {
    var fp = proj.floorPlans[_grFloorIdx];
    _grPicking = '';
    _grPoints = { a: null, b: null };
    _grAxis = 'x';
    var saved = fp && _floorGrids[fp.id];
    if (saved) {
      /* Copies. Handing over the saved objects themselves let a label typed
         and never saved rewrite the stored calibration in memory, and left
         nothing to compare against to say "not saved yet". */
      var copy = function (p) {
        return p ? { x: p.x, y: p.y, col: p.col, row: p.row } : null;
      };
      _grPoints = { a: copy(saved.a), b: copy(saved.b) };
      _grAxis = saved.lettersAxis === 'y' ? 'y' : 'x';
    }
    var axisSel = document.getElementById('gridRefAxis');
    if (axisSel) axisSel.value = _grAxis;
    ['a', 'b'].forEach(function (k) {
      var input = document.getElementById('gridRefLabel' + k.toUpperCase());
      if (!input) return;
      var pt = _grPoints[k];
      input.value = pt ? (gridColumnLabel(pt.col) + '-' + pt.row) : '';
    });
    _grZoom = 1; _grPanX = 0; _grPanY = 0;
    updateGridRefPreview();
  }

  window.gridRefFloorChanged = function (sel) {
    var next = parseInt(sel.value, 10) || 0;
    if (next !== _grFloorIdx && !gridRefMayLeave()) {
      sel.value = String(_grFloorIdx);
      return;
    }
    _grFloorIdx = next;
    loadGridRefFloor();
    drawGridFloorPicker('ref');
  };

  window.gridRefFloorPick = function (idx) {
    var sel = document.getElementById('gridRefFloorSelect');
    sel.value = String(idx);
    window.gridRefFloorChanged(sel);
  };

  /* The tick beside a floor, in the dropdown and in the list, follows what is
     saved - so it is redrawn after a save and after a floor is turned off. */
  function refreshGridRefFloorMarks() {
    var sel = document.getElementById('gridRefFloorSelect');
    if (sel && sel.options) {
      Array.prototype.forEach.call(sel.options, function (o) {
        var i = parseInt(o.value, 10);
        var f = (proj.floorPlans || [])[i];
        if (f) o.textContent = gridRefOptionLabel(f, i);
      });
    }
    drawGridFloorPicker('ref');
  }

  window.gridRefAxisChanged = function (sel) {
    _grAxis = sel.value === 'y' ? 'y' : 'x';
    updateGridRefPreview();
  };

  window.gridRefPick = function (which) {
    _grPicking = which;
    updateGridRefPreview();
  };

  window.gridRefLabelChanged = function (which, input) {
    var parsed = parseGridLabel(input.value);
    var pt = _grPoints[which];
    if (pt && parsed) { pt.col = parsed.col; pt.row = parsed.row; }
    else if (pt) { pt.col = null; pt.row = null; }
    updateGridRefPreview();
  };

  /* Both points placed, both labelled, and the two labels differ in both
     directions. Returns the solver or the reason there isn't one. */
  /* The next step, in the order a person does it: place a point, name it,
     place the other, name that. It used to ask for the second click while the
     first point still had no name, and then say "both intersections need a
     label" when one of them already had one. */
  function currentGridRefSolver() {
    var a = _grPoints.a, b = _grPoints.b;
    var unnamed = function (k) {
      var pt = _grPoints[k];
      if (!pt || pt.col != null) return '';
      var n = k === 'a' ? '1' : '2';
      var input = document.getElementById('gridRefLabel' + k.toUpperCase());
      var typed = input ? String(input.value || '').trim() : '';
      return typed
        ? 'Point ' + n + ' is named "' + typed + '", which is not an intersection. '
          + 'Write a letter and a number, such as ' + (k === 'a' ? 'A-1' : 'G-7') + '.'
        : 'Type what the drawing calls point ' + n + ', such as '
          + (k === 'a' ? 'A-1' : 'G-7') + '.';
    };
    if (!a && !b) {
      return { ok: false, reason: 'Click an intersection on the plan whose name you can read '
        + 'on the drawing.' };
    }
    var why = unnamed('a') || unnamed('b');
    if (why) return { ok: false, reason: why };
    if (!a || !b) {
      return { ok: false, reason: 'Now click a second intersection, as far from the first '
        + 'as the plan allows.' };
    }
    var fp = proj.floorPlans[_grFloorIdx];
    return buildGridSolver(a, b, _grAxis,
                           fp ? { w: fp.width, h: fp.height } : null);
  }

  function updateGridRefPreview() {
    var fp = proj.floorPlans[_grFloorIdx];
    if (!fp) return;
    var url = floorPlanImageUrl(fp) || '';
    var W = fp.width || 1, H = fp.height || 1;
    var vw = 1000, vh = 1000 * (H / W);
    var toView = function (v, span) { return v / span * (span === W ? vw : vh); };

    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + vw + ' ' + vh + '" '
      + 'class="grid-svg-fill" id="gridRefSvg" '
      + 'data-dw="' + vw + '" data-dh="' + vh + '">';
    svg += '<image href="' + WD.escAttr(url) + '" width="' + vw + '" height="' + vh + '" />';

    var solved = currentGridRefSolver();

    /* The derived grid, drawn so it can be compared with the columns in the
       drawing underneath. Lines are extended across the whole sheet rather
       than only between the two picked points, because the question being
       answered is "does this grid fit the building", not "did the two clicks
       land". */
    if (solved.ok) {
      var lineW = Math.max(1.5, vw * 0.0022);
      var fontSize = Math.max(10, vw * 0.016);
      var lines = '', labels = '';
      var alongSpan = solved.lettersAlongX ? W : H;
      var acrossSpan = solved.lettersAlongX ? H : W;

      /* Which lines fall on the sheet, worked out rather than searched for.

         The first version walked a fixed range with a tangle of continue and
         break conditions, and drew any line within one bay of the edge - so a
         spacing that does not divide the sheet evenly put columns outside the
         drawing. Photographed on a 1600-unit plan with 183-unit bays: it drew
         A..J, and I and J were off the plan entirely. */
      var lineIndexes = function (origin, step, span) {
        var first = Math.ceil((0 - origin) / step);
        var last = Math.floor((span - origin) / step);
        if (step < 0) { var t = first; first = last; last = t; }
        first = Math.max(0, first);
        // A mis-calibration must not ask for ten thousand lines.
        last = Math.min(last, first + 200);
        return { first: first, last: last };
      };

      var colRange = lineIndexes(solved.colOrigin, solved.colStep, alongSpan);
      for (var ci = colRange.first; ci <= colRange.last; ci++) {
        var at = solved.colOrigin + ci * solved.colStep;
        var lx = solved.lettersAlongX ? toView(at, W) : 0;
        var ly = solved.lettersAlongX ? 0 : toView(at, H);
        lines += solved.lettersAlongX
          ? '<line x1="' + lx + '" y1="0" x2="' + lx + '" y2="' + vh + '"/>'
          : '<line x1="0" y1="' + ly + '" x2="' + vw + '" y2="' + ly + '"/>';
        labels += '<text x="' + (solved.lettersAlongX ? lx + 4 : 4) + '" '
          + 'y="' + (solved.lettersAlongX ? fontSize : ly - 4) + '" '
          + 'font-size="' + fontSize + '">' + WD.esc(gridColumnLabel(ci)) + '</text>';
      }

      var rowRange = lineIndexes(solved.rowOrigin, solved.rowStep, acrossSpan);
      for (var ri = rowRange.first; ri <= rowRange.last; ri++) {
        var rat = solved.rowOrigin + ri * solved.rowStep;
        var rx = solved.lettersAlongX ? 0 : toView(rat, W);
        var ry = solved.lettersAlongX ? toView(rat, H) : 0;
        lines += solved.lettersAlongX
          ? '<line x1="0" y1="' + ry + '" x2="' + vw + '" y2="' + ry + '"/>'
          : '<line x1="' + rx + '" y1="0" x2="' + rx + '" y2="' + vh + '"/>';
        labels += '<text x="' + (solved.lettersAlongX ? 4 : rx + 4) + '" '
          + 'y="' + (solved.lettersAlongX ? ry - 4 : fontSize) + '" '
          + 'font-size="' + fontSize + '">' + (ri + 1) + '</text>';
      }
      svg += '<g class="grid-ref-lines" stroke-width="' + lineW + '">' + lines + '</g>'
           + '<g class="grid-ref-labels">' + labels + '</g>';
    }

    /* The two picked intersections, on top of the grid so they stay findable,
       each carrying its number and its name. Two identical crosshairs left no
       way to tell which was point 1, or what it had been called. */
    var pinFont = Math.max(10, vw * 0.018);
    ['a', 'b'].forEach(function (k) {
      var pt = _grPoints[k];
      if (!pt) return;
      var px = toView(pt.x, W), py = toView(pt.y, H);
      var r = Math.max(6, vw * 0.008);
      var tag = (k === 'a' ? '1' : '2')
        + (pt.col != null ? ' · ' + gridColumnLabel(pt.col) + '-' + pt.row : '');
      // Labels flip to the left near the right edge so they stay on the plan.
      var flip = px > vw * 0.85;
      svg += '<g class="grid-ref-pin' + (_grPicking === k ? ' is-picking' : '') + '">'
        + '<circle cx="' + px + '" cy="' + py + '" r="' + r + '"/>'
        + '<line x1="' + (px - r * 2) + '" y1="' + py + '" x2="' + (px + r * 2) + '" y2="' + py + '"/>'
        + '<line x1="' + px + '" y1="' + (py - r * 2) + '" x2="' + px + '" y2="' + (py + r * 2) + '"/>'
        + '<text x="' + (flip ? px - r * 2.4 : px + r * 2.4) + '" y="' + (py - r * 1.2) + '"'
        + (flip ? ' text-anchor="end"' : '') + ' font-size="' + pinFont + '">'
        + WD.esc(tag) + '</text>'
        + '</g>';
    });

    svg += '</svg>';
    document.getElementById('gridRefPreviewImage').innerHTML = svg;

    /* A plain click on the plan places the next point that is missing, so
       pressing "1." first is not a step anyone can skip by mistake: it was,
       and the click did nothing. The buttons remain for moving a point. */
    var target = gridRefClickTarget();
    var container = document.getElementById('gridRefPreviewContainer');
    if (container) container.classList.toggle('is-picking', !!target);

    /* What the two buttons say, so the step you are on is on the control.
       While a placed point still has no name, naming it is the step, so
       neither button claims the next click. */
    var awaitingName = !_grPicking && ['a', 'b'].some(function (k) {
      return _grPoints[k] && _grPoints[k].col == null;
    });
    var shown = awaitingName ? '' : target;
    ['a', 'b'].forEach(function (k) {
      var btn = document.getElementById('gridRefPick' + k.toUpperCase());
      if (!btn) return;
      var n = k === 'a' ? '1' : '2';
      btn.textContent = shown === k
        ? n + '. Click the plan…'
        : (_grPoints[k] ? n + '. Move this point'
                        : n + (k === 'a' ? '. Click an intersection' : '. Click another'));
      btn.classList.toggle('is-active', shown === k);
    });

    var status = document.getElementById('gridRefStatus');
    if (status) {
      status.textContent = solved.ok
        ? 'Grid drawn. Check that its lines run through the columns on the drawing. '
          + 'If they cross them instead, switch "Letters run".'
        : (solved.reason || '');
      status.classList.toggle('is-warn', !solved.ok);
    }

    /* Saved, not saved, or not set up: the one fact the dialog could not
       tell him. It sits beside the floor so it changes with it. */
    var dirty = gridRefDirty();
    var saved = !!_floorGrids[fp.id];
    var stateEl = document.getElementById('gridRefFloorState');
    if (stateEl) {
      var name = gridRefFloorName(fp);
      stateEl.textContent = dirty
        ? (saved ? name + ': changed, not saved yet.' : name + ': not saved yet.')
        : (saved ? name + ': saved.' : name + ': not set up.');
      stateEl.className = 'grid-ref-state ' + (dirty ? 'is-attn' : (saved ? 'is-ok' : ''));
    }
    var save = document.getElementById('gridRefSaveBtn');
    if (save) {
      save.disabled = !solved.ok || !dirty;
      save.title = !solved.ok ? (solved.reason || '')
        : (!dirty ? 'This floor is saved as shown.' : '');
    }
    var off = document.getElementById('gridRefClearBtn');
    if (off) {
      off.disabled = !saved;
      off.title = saved ? '' : 'Nothing is saved for this floor.';
    }

    applyGridRefZoom();
    bindGridRefCanvas();
  }

  /* Which point a click on the plan places: the one being moved, or else the
     first that has not been placed. '' once both are down. */
  function gridRefClickTarget() {
    if (_grPicking) return _grPicking;
    if (!_grPoints.a) return 'a';
    if (!_grPoints.b) return 'b';
    return '';
  }

  function applyGridRefZoom() {
    var svgEl = document.getElementById('gridRefSvg');
    if (!svgEl) return;
    svgEl.style.transform = 'translate(' + _grPanX + 'px,' + _grPanY + 'px) scale(' + _grZoom + ')';
    svgEl.style.transformOrigin = '0 0';
  }

  window.resetGridRefZoom = function () {
    _grZoom = 1; _grPanX = 0; _grPanY = 0;
    applyGridRefZoom();
  };

  function bindGridRefCanvas() {
    var container = document.getElementById('gridRefPreviewContainer');
    if (!container || container._grBound) return;
    container._grBound = true;

    container.addEventListener('wheel', function (e) {
      e.preventDefault();
      var svgEl = document.getElementById('gridRefSvg');
      if (!svgEl) return;
      var rect = svgEl.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var sx = (mx - _grPanX) / _grZoom, sy = (my - _grPanY) / _grZoom;
      var newZoom = Math.max(1, Math.min(8, _grZoom + (e.deltaY > 0 ? -0.15 : 0.15) * _grZoom));
      if (newZoom <= 1.01) newZoom = 1;
      _grPanX = mx - sx * newZoom;
      _grPanY = my - sy * newZoom;
      _grZoom = newZoom;
      if (_grZoom === 1) { _grPanX = 0; _grPanY = 0; }
      applyGridRefZoom();
    }, { passive: false });

    container.addEventListener('mousedown', function (e) {
      /* Space, middle-drag and right-drag pan, exactly as on the section grid.
         Zoomed in to place a point precisely, panning is the whole job.

         Plain left-drag pans too, but only once both points are down and
         neither is being moved - until then a left click places a point, and
         a drag starting there would consume it. */
      if (WD.PanZoom.isPanGesture(e) || e.button !== 0 || !gridRefClickTarget()) {
        e.preventDefault();
        startGridRefPan(e);
      }
    });
    container.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    /* A plain left click places the point being picked. It is a click rather
       than a drag so that a click landing during a pan does not move a point:
       the pan path above returns before this fires. */
    container.addEventListener('click', function (e) {
      var target = gridRefClickTarget();
      if (!target) return;
      if (WD.PanZoom.isHeld()) return;
      var svgEl = document.getElementById('gridRefSvg');
      if (!svgEl) return;
      var fp = proj.floorPlans[_grFloorIdx];
      if (!fp) return;
      /* Screen point to plan coordinate, through the SVG's own matrix.

         Doing this by hand needs three things at once: the viewBox scale, the
         letterbox offset where the plan's aspect does not match the box it is
         drawn in, and the CSS transform carrying the pan and zoom. The first
         attempt used getBoundingClientRect and subtracted the pan - which
         double-counts, because the rect is already transformed - and ignored
         the letterbox entirely. Measured, that put a click at 20% of the plan
         at 39% in Firefox, 74% in Chrome and 67% in Edge: wrong, and wrong by
         a different amount in each, which is the signature of an aspect-ratio
         assumption rather than an arithmetic slip.

         getScreenCTM accounts for all three and is what the browser itself
         uses, so there is nothing left to get wrong per engine. */
      var ctm = svgEl.getScreenCTM();
      if (!ctm) return;
      var pt = svgEl.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      var loc = pt.matrixTransform(ctm.inverse());
      // The viewBox is 1000 wide for a plan that is fp.width across.
      var vbW = parseFloat(svgEl.getAttribute('data-dw')) || 1;
      var vbH = parseFloat(svgEl.getAttribute('data-dh')) || 1;
      var x = loc.x / vbW * (fp.width || 1);
      var y = loc.y / vbH * (fp.height || 1);
      var existing = _grPoints[target];
      _grPoints[target] = {
        x: x, y: y,
        col: existing ? existing.col : null,
        row: existing ? existing.row : null,
      };
      // A point placed before its label is typed keeps whatever is in the box.
      var input = document.getElementById('gridRefLabel' + target.toUpperCase());
      if (input) {
        var parsed = parseGridLabel(input.value);
        if (parsed) {
          _grPoints[target].col = parsed.col;
          _grPoints[target].row = parsed.row;
        }
      }
      _grPicking = '';
      updateGridRefPreview();
      if (input && !input.value) input.focus();
    });

    _grSpaceUnsub = WD.PanZoom.onChange(function (isHeld) {
      var el = document.getElementById('gridRefPreviewContainer');
      if (!el) return;
      el.classList.toggle('space-pan', isHeld);
      if (!isHeld && _grPanState && _grPanState.viaSpace) endGridRefPan();
    });
  }

  function startGridRefPan(e) {
    var container = document.getElementById('gridRefPreviewContainer');
    if (container) container.classList.add('pan-active');
    _grPanState = {
      startX: e.clientX, startY: e.clientY,
      origPX: _grPanX, origPY: _grPanY,
      viaSpace: WD.PanZoom.isHeld(),
    };
    document.addEventListener('mousemove', onGridRefPan);
    document.addEventListener('mouseup', endGridRefPan);
  }

  function onGridRefPan(e) {
    if (!_grPanState) return;
    _grPanX = _grPanState.origPX + (e.clientX - _grPanState.startX);
    _grPanY = _grPanState.origPY + (e.clientY - _grPanState.startY);
    applyGridRefZoom();
  }

  function endGridRefPan() {
    _grPanState = null;
    var container = document.getElementById('gridRefPreviewContainer');
    if (container) container.classList.remove('pan-active');
    document.removeEventListener('mousemove', onGridRefPan);
    document.removeEventListener('mouseup', endGridRefPan);
  }

  // Closing hands Space back to the page; without this the key stays swallowed
  // for the rest of the session.
  function releaseGridRefKeys() {
    if (_grSpaceUnsub) { _grSpaceUnsub(); _grSpaceUnsub = null; }
    var container = document.getElementById('gridRefPreviewContainer');
    if (container) {
      container.classList.remove('space-pan', 'pan-active', 'is-picking');
      container._grBound = false;
    }
    endGridRefPan();
  }

  window.saveGridRefFloor = async function () {
    var fp = proj.floorPlans[_grFloorIdx];
    var solved = currentGridRefSolver();
    if (!fp || !solved.ok) { showToast(solved.reason || 'Not ready to save.', 'warn'); return; }
    var res;
    try {
      res = await WD.api('report/grid/save', {
        projectId: proj.projectId, floorId: fp.id,
        grid: { a: _grPoints.a, b: _grPoints.b, lettersAxis: _grAxis },
      });
    } catch (e) { showToast('That could not be saved.', 'error'); return; }
    if (!res || !res.ok) { showToast((res && res.error) || 'That could not be saved.', 'error'); return; }
    resetFloorGrids(res.floors || {});
    configureDirty = true;
    /* Setting a grid up is asking for the reference, so the report that is
       open starts printing it. Leaving the option off would make the next
       thing he sees - a report with no reference in it - look like the save
       did nothing. */
    var optId = gridRefOptionId();
    var turnedOn = false;
    if (optId && !currentOpts[optId]) {
      currentOpts[optId] = true;
      turnedOn = true;
      scheduleAutoSave();
    }
    showToast('Column grid saved for ' + gridRefFloorName(fp) + '.'
      + (turnedOn ? ' The reference is now on for this report.' : ''), 'success');
    // The tick in the floor list, the saved state and the option's row all
    // just changed.
    refreshGridRefFloorMarks();
    updateGridRefPreview();
  };

  window.clearGridRefFloor = async function () {
    var fp = proj.floorPlans[_grFloorIdx];
    if (!fp) return;
    if (!_floorGrids[fp.id]) {
      // Nothing saved, so this is the field-clearing button rather than a
      // delete. Say nothing and just reset.
      _grPoints = { a: null, b: null };
      loadGridRefFloor();
      return;
    }
    if (!confirm('Turn the column grid reference off for "'
                 + (fp.name || 'this floor') + '"?\n\n'
                 + 'APs on this floor will show a dash instead of a grid '
                 + 'reference. Other floors are not affected.')) return;
    var res;
    try {
      res = await WD.api('report/grid/clear', {
        projectId: proj.projectId, floorId: fp.id });
    } catch (e) { showToast('That could not be cleared.', 'error'); return; }
    if (!res || !res.ok) { showToast((res && res.error) || 'That could not be cleared.', 'error'); return; }
    resetFloorGrids(res.floors || {});
    configureDirty = true;
    loadGridRefFloor();
    refreshGridRefFloorMarks();
    showToast('Column grid turned off for ' + (fp.name || 'this floor') + '.', 'info');
  };


  /* ── Section grid memory ────────────────────────────────────────────────
     The grid (columns by rows), the crop on each floor and the combined cells
     are kept per project, in the user directory beside the column grids, so
     they survive switching report type and reopening the file. A project that
     was never set up starts from the size last set on any project; its crops
     and combined cells are never carried to another project, because they are
     drawn on one project's plans.

     A remembered crop is applied only if it leaves no AP off the sheets. The
     project id survives a revision in Ekahau, and a revision moves APs, so a
     crop that was right last time can cut one off without anyone looking at
     that floor. */
  var _sectionMemory = { project: null, last: null };
  // What the options panel tells the person was filled in without their asking.
  var _gridMemoryNote = '';

  async function loadSectionMemory() {
    _sectionMemory = { project: null, last: null };
    if (!proj || !proj.projectId) return;
    try {
      var res = await WD.api('report/sections/get', { projectId: proj.projectId });
      if (res && res.ok) _sectionMemory = { project: res.project || null, last: res.last || null };
    } catch (e) { /* nothing remembered is the ordinary state */ }
  }

  function applySectionMemory(quiet) {
    _gridMemoryNote = '';
    if (!proj || !(proj.floorPlans || []).length) return;
    var mine = _sectionMemory.project, last = _sectionMemory.last;
    var size = mine ? (mine.cols > 0 ? mine : null) : last;
    if (size && size.cols > 0 && size.rows > 0 && !(currentOpts.segCols > 0)) {
      currentOpts.segCols = size.cols;
      currentOpts.segRows = size.rows;
      _gridMemoryNote = mine ? 'Remembered for this project.'
                             : 'Starts from the last grid size you set.';
    }
    if (!mine) return;
    var floors = {};
    proj.floorPlans.forEach(function (f) { floors[f.id] = f; });
    if (mine.segGrids && !currentOpts.segGrids) {
      var grids = {};
      Object.keys(mine.segGrids).forEach(function (id) {
        var g = mine.segGrids[id];
        if (!floors[id] || !g) return;
        grids[id] = { cols: g.cols, rows: g.rows };
      });
      if (Object.keys(grids).length) {
        currentOpts.segGrids = grids;
        _gridMemoryNote = 'Remembered for this project.';
      }
    }
    var skipped = [];
    if (mine.cropBoxes && !currentOpts.cropBoxes) {
      var crops = {};
      Object.keys(mine.cropBoxes).forEach(function (id) {
        var fp = floors[id], c = mine.cropBoxes[id];
        if (!fp || !c) return;
        var left = apsOutsideCrop(filterApsForFloor(fp), fp.width, fp.height, c);
        if (left.length) { skipped.push(fp.name || 'a floor'); return; }
        crops[id] = { x: c.x, y: c.y, w: c.w, h: c.h };
      });
      if (Object.keys(crops).length) {
        currentOpts.cropBoxes = crops;
        _gridMemoryNote = 'Remembered for this project.';
      }
    }
    if (mine.segMerges && !currentOpts.segMerges) {
      var merges = {};
      Object.keys(mine.segMerges).forEach(function (id) {
        var m = mine.segMerges[id];
        if (!floors[id] || !m) return;
        var own = floorGridSize(currentOpts, id);
        if (!own || m.cols !== own.cols || m.rows !== own.rows) return;
        if (!segMergeGroups(m, m.cols, m.rows).length) return;
        merges[id] = JSON.parse(JSON.stringify(m));
      });
      if (Object.keys(merges).length) {
        currentOpts.segMerges = merges;
        _gridMemoryNote = 'Remembered for this project.';
      }
    }
    if (skipped.length && !quiet) {
      showToast('The saved crop for ' + skipped.join(', ') + ' was not applied: '
        + 'it would leave APs off the section sheets.', 'warn');
    }
  }

  /* Called when the grid dialog is closed with Done, which is the only place
     the grid is decided. The local copy is updated first, so switching report
     type straight afterwards sees it even if the write is still on its way. */
  function saveSectionMemory() {
    if (!proj || !proj.projectId) return;
    var o = currentOpts;
    var entry = {};
    if (o.segCols > 0 && o.segRows > 0) {
      entry.cols = o.segCols;
      entry.rows = o.segRows;
      _sectionMemory.last = { cols: o.segCols, rows: o.segRows };
    }
    if (o.segGrids) entry.segGrids = JSON.parse(JSON.stringify(o.segGrids));
    if (o.cropBoxes) entry.cropBoxes = JSON.parse(JSON.stringify(o.cropBoxes));
    if (o.segMerges) entry.segMerges = JSON.parse(JSON.stringify(o.segMerges));
    _sectionMemory.project = Object.keys(entry).length ? entry
      : (_sectionMemory.last ? { auto: true } : null);
    WD.api('report/sections/save', {
      projectId: proj.projectId,
      segCols: o.segCols, segRows: o.segRows, segGrids: o.segGrids,
      cropBoxes: o.cropBoxes, segMerges: o.segMerges,
    }).then(function (res) {
      if (res && res.ok) _sectionMemory = { project: res.project || null, last: res.last || null };
      else showToast('The grid could not be remembered for next time.', 'info');
    }).catch(function () {
      showToast('The grid could not be remembered for next time.', 'info');
    });
  }

  // ── Grid configuration modal ──

  /* Both grid dialogs pick a floor the way AP Labeler does: the floors down the
     left, one click each. A project with a great many floors would be a wall of
     buttons, so past this many the "Floor plan" dropdown is shown instead. The
     dropdown is filled either way and is what the current floor is read from;
     the list only sets it and calls the same change handler. */
  var GRID_FLOOR_LIST_MAX = 20;
  var _gridPickFloors = { seg: [], ref: [] };
  var GRID_PICKER_IDS = {
    seg: { rail: 'gridFloorRail', wrap: 'gridFloorSelectWrap', list: 'gridFloorList',
           select: 'gridFloorSelect', pick: 'gridFloorPick' },
    ref: { rail: 'gridRefFloorRail', wrap: 'gridRefFloorSelectWrap', list: 'gridRefFloorList',
           select: 'gridRefFloorSelect', pick: 'gridRefFloorPick' },
  };

  function drawGridFloorPicker(kind) {
    var ids = GRID_PICKER_IDS[kind];
    var scoped = _gridPickFloors[kind] || [];
    var asList = scoped.length <= GRID_FLOOR_LIST_MAX;
    document.getElementById(ids.rail).hidden = !asList;
    document.getElementById(ids.wrap).hidden = asList;
    if (!asList) return;
    var cur = kind === 'seg' ? _gridFloorIdx : _grFloorIdx;
    var host = document.getElementById(ids.list);
    host.innerHTML = scoped.map(function (x) {
      var name = x.fp.name || ('Floor ' + (x.idx + 1));
      var note = '';
      if (kind === 'seg') {
        var n = filterApsForFloor(x.fp).length;
        note = '<span class="grid-floor-count">(' + n + ')</span>';
      } else if (_floorGrids[x.fp.id]) {
        note = '<span class="grid-floor-check" title="Column grid set up">✓</span>';
      } else {
        // Said in words: an absent tick is not a state anyone reads.
        note = '<span class="grid-floor-count">Not set up</span>';
      }
      var on = x.idx === cur;
      return '<button type="button" class="grid-floor-tab' + (on ? ' is-current' : '') + '"'
        + ' data-action="call" data-fn="' + ids.pick + '" data-arg="' + x.idx + '"'
        + (on ? ' aria-current="true"' : '') + ' title="' + WD.escAttr(name) + '">'
        + '<span class="grid-floor-name">' + WD.esc(name) + '</span>' + note + '</button>';
    }).join('');
    // Floor 47 chosen some other way stays in sight in the list.
    var here = host.querySelector && host.querySelector('.is-current');
    if (here && here.scrollIntoView) here.scrollIntoView({ block: 'nearest' });
  }

  var _gridCols = 0, _gridRows = 0, _gridFloorIdx = 0;
  /* Columns and rows belong to a floor. A mezzanine over part of the slab is
     not cut the way the floor under it is, so the dialog keeps each floor's
     own size here, {cols, rows}. A floor with no entry is automatic.
     `_gridCols` / `_gridRows` are the numbers on screen for the floor being
     shown.

     A project can still arrive with one size for every floor - saved by an
     earlier version, or started from the last size set elsewhere. Opening the
     dialog turns that into each floor's own size, so nothing changes on any
     floor until the person changes it, and Done then writes only per-floor
     sizes. Without that, "Reset to Auto" on one floor would have had to mean
     "on this floor, but not on the others the old size still covers". */
  var _segGrids = {};
  var _cropBox = { x: 0, y: 0, w: 1, h: 1 };
  var _cropBoxes = {};
  var _dragState = null;
  var _gridZoom = 1, _gridPanX = 0, _gridPanY = 0;
  var _spaceUnsub = null;
  var _panState = null;
  // Combined sections, per floor id, and the cells picked in Combine mode.
  // While Combine mode is on the crop box is not draggable: a click on the
  // plan picks a cell instead.
  var _segMerges = {};
  var _mergeMode = false;
  var _mergeSel = {};
  var _panMoved = false;

  window.openGridConfig = function () {
    var modal = document.getElementById('gridConfigModal');
    if (!modal) return;
    if (!(proj.floorPlans || []).length) { alert('No floor plans in this project.'); return; }
    var scoped = floorsInScope();
    if (!scoped.length) { alert('No floors are included in this report.'); return; }
    _gridFloorIdx = scoped[0].idx;
    var fp = scoped[0].fp;
    _segGrids = JSON.parse(JSON.stringify(currentOpts.segGrids || {}));
    var projectWide = floorGridSize({ segCols: currentOpts.segCols, segRows: currentOpts.segRows });
    if (projectWide) {
      (proj.floorPlans || []).forEach(function (f) {
        if (!_segGrids[f.id]) _segGrids[f.id] = { cols: projectWide.cols, rows: projectWide.rows };
      });
    }
    showFloorGrid(fp);
    _cropBoxes = {};
    var saved = currentOpts.cropBoxes || {};
    (proj.floorPlans || []).forEach(function (f) {
      if (saved[f.id]) _cropBoxes[f.id] = { x: saved[f.id].x, y: saved[f.id].y, w: saved[f.id].w, h: saved[f.id].h };
    });
    var fc = _cropBoxes[fp.id];
    _cropBox = fc ? { x: fc.x, y: fc.y, w: fc.w, h: fc.h } : { x: 0, y: 0, w: 1, h: 1 };
    _segMerges = JSON.parse(JSON.stringify(currentOpts.segMerges || {}));
    _mergeMode = false;
    _mergeSel = {};

    var sel = document.getElementById('gridFloorSelect');
    sel.innerHTML = '';
    scoped.forEach(function (x) {
      var opt = document.createElement('option');
      opt.value = x.idx;
      opt.textContent = x.fp.name || ('Floor ' + (x.idx + 1));
      sel.appendChild(opt);
    });
    sel.value = String(scoped[0].idx);
    _gridPickFloors.seg = scoped;
    drawGridFloorPicker('seg');

    _gridZoom = 1; _gridPanX = 0; _gridPanY = 0;
    updateGridPreview();
    modal.hidden = false;
  };

  function floorById(id) {
    return (proj.floorPlans || []).filter(function (f) { return f.id === id; })[0] || null;
  }

  // What the plan would be cut into with nobody having said.
  function autoGridFor(fp) {
    return computeAntennaGrid(fp.width, fp.height, filterApsForFloor(fp), {}, fp.metersPerUnit);
  }

  // What a floor is cut into as the dialog stands.
  function dialogGridFor(fp) {
    return floorGridSize({ segGrids: _segGrids }, fp.id) || autoGridFor(fp);
  }

  function showFloorGrid(fp) {
    var g = dialogGridFor(fp);
    _gridCols = g.cols;
    _gridRows = g.rows;
  }

  /* Called after the numbers on screen were changed by the person. A size that
     is the same as what the floor would get anyway is not a choice and is not
     stored, so opening the dialog, nudging a number and putting it back leaves
     the floor automatic rather than frozen at today's count. */
  function recordGridChange(fp) {
    var base = autoGridFor(fp);
    if (base.cols === _gridCols && base.rows === _gridRows) delete _segGrids[fp.id];
    else _segGrids[fp.id] = { cols: _gridCols, rows: _gridRows };
  }

  /* A combined section is cut from one particular grid, so a floor that has
     any is held at the size it was combined on rather than left to follow
     the automatic count, which moves when APs do. */
  function pinMergedFloors() {
    Object.keys(_segMerges).forEach(function (id) {
      var fp = floorById(id);
      if (!fp || _segGrids[id]) return;
      var g = dialogGridFor(fp);
      if (segMergeGroups(_segMerges[id], g.cols, g.rows).length) {
        _segGrids[id] = { cols: g.cols, rows: g.rows };
      }
    });
  }

  function filterApsForFloor(fp) {
    return (proj.accessPoints || []).filter(function (ap) {
      return ap.location && ap.location.floorPlanId === fp.id;
    });
  }

  window.gridFloorChanged = function (sel) {
    saveCurrentFloorCrop();
    _gridFloorIdx = parseInt(sel.value, 10) || 0;
    _mergeSel = {};
    _gridZoom = 1; _gridPanX = 0; _gridPanY = 0;
    var newFp = proj.floorPlans[_gridFloorIdx];
    if (newFp) showFloorGrid(newFp);
    var fc = newFp && _cropBoxes[newFp.id];
    _cropBox = fc ? { x: fc.x, y: fc.y, w: fc.w, h: fc.h } : { x: 0, y: 0, w: 1, h: 1 };
    updateGridPreview();
    drawGridFloorPicker('seg');
  };

  window.gridFloorPick = function (idx) {
    var sel = document.getElementById('gridFloorSelect');
    sel.value = String(idx);
    window.gridFloorChanged(sel);
  };

  window.adjustGridCols = function (delta) {
    _gridCols = Math.max(1, Math.min(20, _gridCols + delta));
    recordGridChange(proj.floorPlans[_gridFloorIdx]);
    updateGridPreview();
  };

  window.adjustGridRows = function (delta) {
    _gridRows = Math.max(1, Math.min(20, _gridRows + delta));
    recordGridChange(proj.floorPlans[_gridFloorIdx]);
    updateGridPreview();
  };

  window.resetCropBox = function () {
    _cropBox = { x: 0, y: 0, w: 1, h: 1 };
    rebalanceGridForCrop();
  };

  function updateGridPreview() {
    var fp = proj.floorPlans[_gridFloorIdx];
    if (!fp) return;
    var url = floorPlanImageUrl(fp) || '';
    var W = fp.width, H = fp.height;
    var aps = filterApsForFloor(fp);

    if (pruneStaleMerges()) {
      showToast('Combined sections cleared \u2014 the grid now has a different '
        + 'number of columns or rows, so they no longer cover the same ground.', 'info');
    }
    var groups = segMergeGroups(_segMerges[fp.id], _gridCols, _gridRows);
    var sectionCount = _gridCols * _gridRows - groups.reduce(function (n, g) {
      return n + (g.c1 - g.c0 + 1) * (g.r1 - g.r0 + 1) - 1;
    }, 0);

    document.getElementById('gridColsVal').textContent = _gridCols;
    document.getElementById('gridRowsVal').textContent = _gridRows;
    document.getElementById('gridCellCount').textContent =
      _gridCols + ' \u00d7 ' + _gridRows + ' grid on this floor: '
      + _gridCols * _gridRows + ' cells'
      + (groups.length ? ' in ' + sectionCount + ' sections' : '')
      + ', ' + aps.length + ' APs';
    var cropWarn = document.getElementById('gridCropWarn');
    if (cropWarn) {
      var left = outsideCropNames(apsOutsideCrop(aps, W, H, _cropBox));
      cropWarn.textContent = left.length
        ? 'The crop leaves out ' + left.length + ' AP' + (left.length === 1 ? '' : 's')
          + ', which will not be on any section sheet: ' + left.join(', ')
        : '';
      cropWarn.hidden = !left.length;
    }
    updateMergeControls(groups);

    var vw = 1000, vh = 1000 * (H / W);

    var bx = _cropBox.x * vw, by = _cropBox.y * vh;
    var bw = _cropBox.w * vw, bh = _cropBox.h * vh;

    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + vw + ' ' + vh + '" '
      + 'class="grid-svg-fill" '
      + 'id="gridSvg" data-dw="' + vw + '" data-dh="' + vh + '">';
    svg += '<image href="' + WD.escAttr(url) + '" width="' + vw + '" height="' + vh + '" />';

    // dim area outside crop box
    svg += '<path d="M0,0 H' + vw + ' V' + vh + ' H0 Z '
      + 'M' + bx + ',' + by + ' V' + (by + bh) + ' H' + (bx + bw) + ' V' + by + ' Z" '
      + 'fill="rgba(0,0,0,0.45)" fill-rule="evenodd" pointer-events="none"/>';

    /* The same grid the printed section index draws, from the same classes.

       It used to be a second implementation: inline rgba(59,130,246,0.7) at
       1.5 units in a 1000-unit viewBox, with labels at half opacity. Over a
       white CAD plan that is very nearly nothing, so the one view where the
       division is actually being decided was the one view where the divisions
       could not be seen - while the printed index, which is only reference
       furniture, came out bold.

       Weight is the single deliberate difference between the two, and it is in
       the stylesheet under #gridSvg rather than duplicated here. Each cell also
       gets a white halo underneath, because a CAD plan is white paper *and*
       black linework and a single colour loses against one of them - the same
       fix the AP labels needed. */
    var cw = bw / _gridCols, ch = bh / _gridRows;
    var glw = Math.max(2.5, vw * 0.0035);

    // Which sections will actually produce a page, so the choice can be made
    // with that visible rather than discovered afterwards.
    var hasApsAt = {};
    aps.forEach(function (ap) {
      var c = ap.location && ap.location.coord;
      if (!c) return;
      var px = c.x / W * vw, py = c.y / H * vh;
      if (px < bx || px > bx + bw || py < by || py > by + bh) return;
      var ci3 = Math.min(_gridCols - 1, Math.max(0, Math.floor((px - bx) / cw)));
      var ri3 = Math.min(_gridRows - 1, Math.max(0, Math.floor((py - by) / ch)));
      hasApsAt[ci3 + ',' + ri3] = true;
    });

    // A combined section is drawn once, as the rectangle it prints as, from
    // the same list of sections the printed index is built from.
    var baseCells = [];
    for (var ri = 0; ri < _gridRows; ri++) {
      for (var ci = 0; ci < _gridCols; ci++) {
        baseCells.push({ col: ci, row: ri, x0: bx + ci * cw, y0: by + ri * ch,
          x1: bx + (ci + 1) * cw, y1: by + (ri + 1) * ch,
          aps: hasApsAt[ci + ',' + ri] ? [1] : [] });
      }
    }
    var cells = '', cellLabels = '', picked = '', hits = '';
    segSections(baseCells, _gridCols, _gridRows, _segMerges[fp.id]).forEach(function (sec) {
      var cxr = sec.x0, cyr = sec.y0, sw2 = sec.x1 - sec.x0, sh2 = sec.y1 - sec.y0;
      var used = sec.aps.length > 0;
      cells += '<rect x="' + cxr + '" y="' + cyr + '" width="' + sw2 + '" height="' + sh2
        + '" class="rep-grid-halo" stroke-width="' + (glw * 2.6) + '" pointer-events="none"/>';
      cells += '<rect x="' + cxr + '" y="' + cyr + '" width="' + sw2 + '" height="' + sh2
        + '" class="rep-grid-cell' + (used ? '' : ' rep-grid-cell--empty')
        + (sec.members > 1 ? ' rep-grid-cell--combined' : '')
        + '" stroke-width="' + glw + '" pointer-events="none"/>';
      cellLabels += '<text x="' + (cxr + sw2 / 2) + '" y="' + (cyr + sh2 / 2) + '"'
        + ' text-anchor="middle" dominant-baseline="central"'
        + ' class="rep-grid-label' + (used ? '' : ' rep-grid-label--empty') + '"'
        + ' font-size="' + Math.max(12, Math.min(30, cw * 0.32)) + '"'
        + ' pointer-events="none">' + WD.esc(sec.label) + '</text>';
    });
    if (_mergeMode) {
      baseCells.forEach(function (c) {
        var key = c.col + ',' + c.row;
        if (_mergeSel[key]) {
          picked += '<rect x="' + c.x0 + '" y="' + c.y0 + '" width="' + (c.x1 - c.x0)
            + '" height="' + (c.y1 - c.y0) + '" class="grid-cell-picked" stroke-width="'
            + (glw * 1.4) + '" pointer-events="none"/>';
        }
        hits += '<rect data-cell="' + key + '" x="' + c.x0 + '" y="' + c.y0
          + '" width="' + (c.x1 - c.x0) + '" height="' + (c.y1 - c.y0)
          + '" fill="transparent" cursor="pointer"/>';
      });
    }
    svg += cells + picked + cellLabels;

    // AP dots
    aps.forEach(function (ap) {
      var c = ap.location && ap.location.coord;
      if (!c) return;
      var px = c.x / W * vw, py = c.y / H * vh;
      svg += '<circle cx="' + px + '" cy="' + py + '" r="3" fill="rgba(239,68,68,0.8)" stroke="#fff" stroke-width="0.5" pointer-events="none"/>';
    });

    // crop box border - haloed for the same reason as the cells
    svg += '<rect x="' + bx + '" y="' + by + '" width="' + bw + '" height="' + bh
      + '" class="rep-grid-halo" stroke-width="' + (glw * 3) + '" pointer-events="none"/>';
    svg += '<rect x="' + bx + '" y="' + by + '" width="' + bw + '" height="' + bh
      + '" class="grid-crop-border" stroke-width="' + (glw * 1.2) + '" pointer-events="none"/>';

    // Combine mode: the cells take the clicks, and the box stays where it is.
    if (_mergeMode) {
      svg += hits + '</svg>';
      document.getElementById('gridPreviewImage').innerHTML = svg;
      applyGridZoom();
      bindGridZoomPan();
      return;
    }

    // move area rendered FIRST so edges and corners sit on top in SVG z-order
    svg += '<rect data-edge="move" x="' + bx + '" y="' + by + '" width="' + bw + '" height="' + bh
      + '" fill="transparent" cursor="move"/>';

    // drag handles — edges (wide hit areas for easy grabbing)
    var ht = 20;
    var cs = 18;
    svg += '<rect class="crop-handle" data-edge="left" x="' + (bx - ht / 2) + '" y="' + (by + cs) + '" width="' + ht + '" height="' + (bh - cs * 2) + '" fill="transparent" cursor="ew-resize"/>';
    svg += '<rect class="crop-handle" data-edge="right" x="' + (bx + bw - ht / 2) + '" y="' + (by + cs) + '" width="' + ht + '" height="' + (bh - cs * 2) + '" fill="transparent" cursor="ew-resize"/>';
    svg += '<rect class="crop-handle" data-edge="top" x="' + (bx + cs) + '" y="' + (by - ht / 2) + '" width="' + (bw - cs * 2) + '" height="' + ht + '" fill="transparent" cursor="ns-resize"/>';
    svg += '<rect class="crop-handle" data-edge="bottom" x="' + (bx + cs) + '" y="' + (by + bh - ht / 2) + '" width="' + (bw - cs * 2) + '" height="' + ht + '" fill="transparent" cursor="ns-resize"/>';

    // drag handles — corners (visible blue squares, on top of everything)
    svg += '<rect class="crop-handle" data-edge="tl" x="' + (bx - cs / 2) + '" y="' + (by - cs / 2) + '" width="' + cs + '" height="' + cs + '" fill="#3b82f6" rx="2" cursor="nwse-resize"/>';
    svg += '<rect class="crop-handle" data-edge="tr" x="' + (bx + bw - cs / 2) + '" y="' + (by - cs / 2) + '" width="' + cs + '" height="' + cs + '" fill="#3b82f6" rx="2" cursor="nesw-resize"/>';
    svg += '<rect class="crop-handle" data-edge="bl" x="' + (bx - cs / 2) + '" y="' + (by + bh - cs / 2) + '" width="' + cs + '" height="' + cs + '" fill="#3b82f6" rx="2" cursor="nesw-resize"/>';
    svg += '<rect class="crop-handle" data-edge="br" x="' + (bx + bw - cs / 2) + '" y="' + (by + bh - cs / 2) + '" width="' + cs + '" height="' + cs + '" fill="#3b82f6" rx="2" cursor="nwse-resize"/>';

    svg += '</svg>';
    document.getElementById('gridPreviewImage').innerHTML = svg;
    applyGridZoom();
    bindCropHandles();
    bindGridZoomPan();
  }

  function applyGridZoom() {
    var svgEl = document.getElementById('gridSvg');
    if (!svgEl) return;
    svgEl.style.transform = 'translate(' + _gridPanX + 'px,' + _gridPanY + 'px) scale(' + _gridZoom + ')';
    svgEl.style.transformOrigin = '0 0';
  }

  function bindGridZoomPan() {
    var container = document.getElementById('gridPreviewContainer');
    if (!container || container._zoomBound) return;
    container._zoomBound = true;

    container.addEventListener('wheel', function (e) {
      e.preventDefault();
      var svgEl = document.getElementById('gridSvg');
      if (!svgEl) return;
      var rect = svgEl.getBoundingClientRect();
      var mx = e.clientX - rect.left, my = e.clientY - rect.top;
      var svgX = (mx - _gridPanX) / _gridZoom;
      var svgY = (my - _gridPanY) / _gridZoom;
      var delta = e.deltaY > 0 ? -0.15 : 0.15;
      var newZoom = Math.max(1, Math.min(8, _gridZoom + delta * _gridZoom));
      if (newZoom <= 1.01) { newZoom = 1; }
      _gridPanX = mx - svgX * newZoom;
      _gridPanY = my - svgY * newZoom;
      _gridZoom = newZoom;
      if (_gridZoom === 1) { _gridPanX = 0; _gridPanY = 0; }
      applyGridZoom();
    }, { passive: false });

    container.addEventListener('mousedown', function (e) {
      // Space, middle-drag and right-drag pan over anything, crop handles
      // included -- that is what makes them a modifier rather than a mode.
      // Plain left-drag still pans the empty parts of the map as it always has.
      var forced = WD.PanZoom.isPanGesture(e);
      if (!forced) {
        if (e.button !== 0) return;
        if (e.target.closest('[data-edge]')) return;
      }
      e.preventDefault();
      startGridPan(e);
    });

    // Right-drag pans, so the context menu would only ever land mid-gesture.
    container.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    // In Combine mode a click picks a cell. A drag that happened to start on
    // one was a pan, and must not also pick it.
    if (!container._mergeClickBound) {
      container._mergeClickBound = true;
      container.addEventListener('click', function (e) {
        if (!_mergeMode || _panMoved) return;
        var hit = e.target.closest && e.target.closest('[data-cell]');
        if (hit) gridMergePick(hit.getAttribute('data-cell'));
      });
    }

    // Held Space shows the open hand before the drag starts, and letting go
    // mid-drag drops the map where it is instead of leaving it stuck to the
    // pointer.
    _spaceUnsub = WD.PanZoom.onChange(function (isHeld) {
      var el = document.getElementById('gridPreviewContainer');
      if (!el) return;
      el.classList.toggle('space-pan', isHeld);
      if (!isHeld && _panState && _panState.viaSpace) endGridPan();
    });
  }

  function startGridPan(e) {
    _panMoved = false;
    var container = document.getElementById('gridPreviewContainer');
    if (container) container.classList.add('pan-active');
    _panState = {
      startX: e.clientX, startY: e.clientY,
      origPX: _gridPanX, origPY: _gridPanY,
      viaSpace: WD.PanZoom.isHeld(),
    };
    document.addEventListener('mousemove', onGridPan);
    document.addEventListener('mouseup', endGridPan);
  }

  window.resetGridZoom = function () {
    _gridZoom = 1; _gridPanX = 0; _gridPanY = 0;
    applyGridZoom();
  };

  function onGridPan(e) {
    if (!_panState) return;
    var dx = e.clientX - _panState.startX;
    var dy = e.clientY - _panState.startY;
    if (Math.abs(dx) + Math.abs(dy) > 4) _panMoved = true;
    _gridPanX = _panState.origPX + dx;
    _gridPanY = _panState.origPY + dy;
    applyGridZoom();
  }

  function endGridPan() {
    _panState = null;
    var container = document.getElementById('gridPreviewContainer');
    if (container) container.classList.remove('pan-active');
    document.removeEventListener('mousemove', onGridPan);
    document.removeEventListener('mouseup', endGridPan);
  }

  // Closing the modal hands Space back to the page; without this the key would
  // stay swallowed for the rest of the session.
  function releaseGridPanKeys() {
    if (_spaceUnsub) { _spaceUnsub(); _spaceUnsub = null; }
    var container = document.getElementById('gridPreviewContainer');
    if (container) {
      container.classList.remove('space-pan', 'pan-active');
      container._zoomBound = false;
    }
    endGridPan();
  }

  function bindCropHandles() {
    var svgEl = document.getElementById('gridSvg');
    if (!svgEl) return;
    var handles = svgEl.querySelectorAll('[data-edge]');
    for (var i = 0; i < handles.length; i++) {
      handles[i].addEventListener('mousedown', startCropDrag);
    }
  }

  function getSvgScale(svgEl) {
    var dw = parseFloat(svgEl.getAttribute('data-dw'));
    var dh = parseFloat(svgEl.getAttribute('data-dh'));
    var rect = svgEl.getBoundingClientRect();
    var imgAspect = dw / dh;
    var boxAspect = rect.width / rect.height;
    var renderedW, renderedH;
    if (imgAspect > boxAspect) {
      renderedW = rect.width;
      renderedH = rect.width / imgAspect;
    } else {
      renderedH = rect.height;
      renderedW = rect.height * imgAspect;
    }
    return { dw: dw, dh: dh, scaleX: dw / renderedW, scaleY: dh / renderedH };
  }

  function startCropDrag(e) {
    // Space makes the whole map a pan surface. These handles stop propagation,
    // so unless they stand down here the gesture dies on them: the container
    // never sees the mousedown and nothing pans.
    if (WD.PanZoom.isHeld()) return;
    e.preventDefault();
    e.stopPropagation();
    var edge = e.target.getAttribute('data-edge');
    var svgEl = document.getElementById('gridSvg');
    var s = getSvgScale(svgEl);

    _dragState = {
      edge: edge,
      startX: e.clientX, startY: e.clientY,
      origBox: { x: _cropBox.x, y: _cropBox.y, w: _cropBox.w, h: _cropBox.h },
      scaleX: s.scaleX, scaleY: s.scaleY, dw: s.dw, dh: s.dh
    };

    document.addEventListener('mousemove', onCropDrag);
    document.addEventListener('mouseup', endCropDrag);
  }

  function onCropDrag(e) {
    if (!_dragState) return;
    var ds = _dragState;
    var dx = (e.clientX - ds.startX) * ds.scaleX / ds.dw;
    var dy = (e.clientY - ds.startY) * ds.scaleY / ds.dh;
    var ob = ds.origBox;
    var minSize = 0.05;

    var nx = ob.x, ny = ob.y, nw = ob.w, nh = ob.h;

    switch (ds.edge) {
      case 'left':
        nx = Math.max(0, Math.min(ob.x + ob.w - minSize, ob.x + dx));
        nw = ob.w - (nx - ob.x);
        break;
      case 'right':
        nw = Math.max(minSize, Math.min(1 - ob.x, ob.w + dx));
        break;
      case 'top':
        ny = Math.max(0, Math.min(ob.y + ob.h - minSize, ob.y + dy));
        nh = ob.h - (ny - ob.y);
        break;
      case 'bottom':
        nh = Math.max(minSize, Math.min(1 - ob.y, ob.h + dy));
        break;
      case 'tl':
        nx = Math.max(0, Math.min(ob.x + ob.w - minSize, ob.x + dx));
        nw = ob.w - (nx - ob.x);
        ny = Math.max(0, Math.min(ob.y + ob.h - minSize, ob.y + dy));
        nh = ob.h - (ny - ob.y);
        break;
      case 'tr':
        nw = Math.max(minSize, Math.min(1 - ob.x, ob.w + dx));
        ny = Math.max(0, Math.min(ob.y + ob.h - minSize, ob.y + dy));
        nh = ob.h - (ny - ob.y);
        break;
      case 'bl':
        nx = Math.max(0, Math.min(ob.x + ob.w - minSize, ob.x + dx));
        nw = ob.w - (nx - ob.x);
        nh = Math.max(minSize, Math.min(1 - ob.y, ob.h + dy));
        break;
      case 'br':
        nw = Math.max(minSize, Math.min(1 - ob.x, ob.w + dx));
        nh = Math.max(minSize, Math.min(1 - ob.y, ob.h + dy));
        break;
      case 'move':
        nx = Math.max(0, Math.min(1 - ob.w, ob.x + dx));
        ny = Math.max(0, Math.min(1 - ob.h, ob.y + dy));
        break;
    }

    _cropBox = { x: nx, y: ny, w: nw, h: nh };
    updateGridPreview();
  }

  function endCropDrag() {
    var edge = _dragState && _dragState.edge;
    _dragState = null;
    document.removeEventListener('mousemove', onCropDrag);
    document.removeEventListener('mouseup', endCropDrag);
    if (edge && edge !== 'move') rebalanceGridForCrop();
  }

  function rebalanceGridForCrop() {
    var fp = proj.floorPlans[_gridFloorIdx];
    var cropW = _cropBox.w * fp.width;
    var cropH = _cropBox.h * fp.height;
    if (cropW <= 0 || cropH <= 0) return;
    var totalCells = _gridCols * _gridRows;
    var aspect = cropW / cropH;
    var newCols = Math.max(1, Math.round(Math.sqrt(totalCells * aspect)));
    var newRows = Math.max(1, Math.round(totalCells / newCols));
    _gridCols = newCols;
    _gridRows = newRows;
    recordGridChange(fp);
    updateGridPreview();
  }

  function saveCurrentFloorCrop() {
    var curFp = proj.floorPlans[_gridFloorIdx];
    if (!curFp) return;
    var full = _cropBox.x < 0.001 && _cropBox.y < 0.001 && _cropBox.w > 0.999 && _cropBox.h > 0.999;
    if (full) delete _cropBoxes[curFp.id];
    else _cropBoxes[curFp.id] = { x: _cropBox.x, y: _cropBox.y, w: _cropBox.w, h: _cropBox.h };
  }

  window.applyGridFloor = function (allFloors) {
    if (allFloors) {
      var full = _cropBox.x < 0.001 && _cropBox.y < 0.001 && _cropBox.w > 0.999 && _cropBox.h > 0.999;
      var crop = full ? null : { x: _cropBox.x, y: _cropBox.y, w: _cropBox.w, h: _cropBox.h };
      /* Only the floors this report covers. A floor that is left out keeps
         whatever was set on it, so ticking it again later finds it as it was. */
      var fps = floorsInScope().map(function (x) { return x.fp; });
      var inScope = {};
      fps.forEach(function (f) { inScope[f.id] = true; });
      Object.keys(_cropBoxes).forEach(function (id) { if (inScope[id]) delete _cropBoxes[id]; });
      if (crop) {
        fps.forEach(function (f) {
          _cropBoxes[f.id] = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
        });
      }
      var here = (proj.floorPlans[_gridFloorIdx] || {}).id;
      var merge = here && _segMerges[here];
      /* Columns and rows go with it. They are each floor's own, so a copy of
         this floor's combined sections is only worth anything on a floor cut
         the same way, and "apply to all" is read as "make them all like this
         one". A floor with no size of its own passes that on too. */
      pinMergedFloors();
      var size = here && _segGrids[here];
      Object.keys(_segMerges).forEach(function (id) { if (inScope[id]) delete _segMerges[id]; });
      fps.forEach(function (f) {
        if (size) _segGrids[f.id] = JSON.parse(JSON.stringify(size));
        else delete _segGrids[f.id];
      });
      if (merge) {
        fps.forEach(function (f) {
          _segMerges[f.id] = JSON.parse(JSON.stringify(merge));
        });
      }
      var what = ['Crop'];
      if (size) what.push('columns and rows');
      if (merge) what.push('combined sections');
      var msg = (what.length < 3 ? what.join(' and ')
          : what[0] + ', ' + what[1] + ' and ' + what[2])
        + ' applied to all ' + fps.length + ' floor' + (fps.length === 1 ? '' : 's') + '.';
      if (fps.length > 1) msg += ' Check each floor — images may not be aligned.';
      // The crop was drawn on one floor; on the others it can cut APs off
      // their sheets without anyone looking at those floors.
      var cut = [];
      if (crop) {
        fps.forEach(function (f) {
          var left = outsideCropNames(apsOutsideCrop(filterApsForFloor(f), f.width, f.height, crop));
          if (left.length) cut.push((f.name || 'Floor') + ': ' + left.join(', '));
        });
      }
      if (cut.length) {
        msg += ' The crop leaves APs off the section sheets — ' + cut.join('; ') + '.';
        showToast(msg, 'warn');
      } else {
        showToast(msg);
      }
    } else {
      saveCurrentFloorCrop();
      var name = (proj.floorPlans[_gridFloorIdx] || {}).name || 'Floor';
      showToast('Crop applied to ' + name + '.');
    }
  };

  window.doneGridConfig = function () {
    saveCurrentFloorCrop();
    /* Only a size the person changed is stored, and only for the floor they
       changed it on (see _segGrids). Writing the numbers on screen back
       unconditionally turned opening the dialog and pressing Done into a
       decision: a floor the automatic count kept to one sheet became six
       sections. Combined sections are cut from a grid, so they pin it. */
    pinMergedFloors();
    currentOpts.segGrids = Object.keys(_segGrids).length ? _segGrids : null;
    // Carried into segGrids when the dialog opened; kept, it would be a second
    // answer to the same question for any floor that Reset to Auto cleared.
    delete currentOpts.segCols;
    delete currentOpts.segRows;
    currentOpts.cropBoxes = Object.keys(_cropBoxes).length ? _cropBoxes : null;
    pruneStaleMerges();
    currentOpts.segMerges = Object.keys(_segMerges).length ? _segMerges : null;
    _mergeMode = false;
    _mergeSel = {};
    _gridMemoryNote = '';
    configureDirty = true;
    saveSectionMemory();
    releaseGridPanKeys();
    document.getElementById('gridConfigModal').hidden = true;
    renderReportOpts();
  };

  window.resetGridToAuto = function () {
    var fp = proj.floorPlans[_gridFloorIdx];
    var auto = autoGridFor(fp);
    _gridCols = auto.cols;
    _gridRows = auto.rows;
    // Nothing is stored for an automatic floor, so it is not remembered as
    // the numbers Auto happened to give.
    delete _segGrids[fp.id];
    _cropBox = { x: 0, y: 0, w: 1, h: 1 };
    if (fp) delete _cropBoxes[fp.id];
    if (fp) delete _segMerges[fp.id];
    _mergeSel = {};
    updateGridPreview();
  };

  // A floor's combined sections are cut from that floor's own grid, so a
  // change of shape retires that floor's and leaves every other floor's alone.
  function pruneStaleMerges() {
    var dropped = false;
    Object.keys(_segMerges).forEach(function (id) {
      var m = _segMerges[id];
      var fp = floorById(id);
      var g = fp && dialogGridFor(fp);
      if (!m || !g || m.cols !== g.cols || m.rows !== g.rows
          || !segMergeGroups(m, g.cols, g.rows).length) {
        if (m && m.groups && m.groups.length) dropped = true;
        delete _segMerges[id];
      }
    });
    if (dropped) _mergeSel = {};
    return dropped;
  }

  function selectedMergeKeys() {
    return Object.keys(_mergeSel).filter(function (k) { return _mergeSel[k]; });
  }

  /* Picking a cell that belongs to a combined section picks the whole
     section, so Split has something to act on and Combine cannot be asked to
     cut one in half by accident. */
  function gridMergePick(key) {
    var fp = proj.floorPlans[_gridFloorIdx];
    if (!fp || !key) return;
    var p = key.split(',');
    var c = parseInt(p[0], 10), r = parseInt(p[1], 10);
    var keys = [key];
    segMergeGroups(_segMerges[fp.id], _gridCols, _gridRows).forEach(function (g) {
      if (c < g.c0 || c > g.c1 || r < g.r0 || r > g.r1) return;
      keys = [];
      for (var rr = g.r0; rr <= g.r1; rr++) for (var cc = g.c0; cc <= g.c1; cc++) keys.push(cc + ',' + rr);
    });
    var allOn = keys.every(function (k) { return _mergeSel[k]; });
    keys.forEach(function (k) { if (allOn) delete _mergeSel[k]; else _mergeSel[k] = true; });
    updateGridPreview();
  }
  window.gridMergePick = gridMergePick;

  // Every control stays on screen and says why it cannot be used yet, rather
  // than appearing only once it can.
  function updateMergeControls(groups) {
    var fp = proj.floorPlans[_gridFloorIdx];
    var modeBtn = document.getElementById('gridMergeModeBtn');
    var combineBtn = document.getElementById('gridCombineBtn');
    var splitBtn = document.getElementById('gridSplitBtn');
    var hint = document.getElementById('gridMergeHint');
    if (!modeBtn || !combineBtn || !splitBtn || !hint || !fp) return;
    modeBtn.textContent = _mergeMode ? 'Finish combining' : 'Combine cells';
    modeBtn.setAttribute('aria-pressed', _mergeMode ? 'true' : 'false');
    modeBtn.classList.toggle('is-on', _mergeMode);
    var keys = selectedMergeKeys();
    var why;
    if (!_mergeMode) {
      why = 'Turn on Combine cells, then click the cells to join into one section.';
      combineBtn.disabled = true; splitBtn.disabled = true;
      combineBtn.title = splitBtn.title = why;
      // Said on screen, not only in the disabled buttons' tooltips: a
      // greyed-out Combine selected with no visible reason reads as broken.
      hint.textContent = (groups.length
        ? groups.length + ' combined section' + (groups.length === 1 ? '' : 's') + ' on this floor. '
        : '') + why;
      return;
    }
    var merge = _segMerges[fp.id];
    var comb = segMergeCombine(merge, _gridCols, _gridRows, keys);
    var split = segMergeSplit(merge, _gridCols, _gridRows, keys);
    combineBtn.disabled = !!comb.error;
    combineBtn.title = comb.error || ('Combine into section ' + comb.label);
    splitBtn.disabled = !!split.error;
    splitBtn.title = split.error || 'Split back into single cells';
    hint.textContent = comb.error
      ? (keys.length ? comb.error : 'Click cells on the plan to pick them. ' + comb.error)
      : 'Ready: these cells become section ' + comb.label + '.';
  }

  window.toggleGridMergeMode = function () {
    _mergeMode = !_mergeMode;
    _mergeSel = {};
    updateGridPreview();
  };

  window.combineGridCells = function () {
    var fp = proj.floorPlans[_gridFloorIdx];
    if (!fp) return;
    var res = segMergeCombine(_segMerges[fp.id], _gridCols, _gridRows, selectedMergeKeys());
    if (res.error) { showToast(res.error, 'info'); return; }
    _segMerges[fp.id] = res.merge;
    _mergeSel = {};
    showToast('Combined into section ' + res.label + '.', 'success');
    updateGridPreview();
  };

  window.splitGridCells = function () {
    var fp = proj.floorPlans[_gridFloorIdx];
    if (!fp) return;
    var res = segMergeSplit(_segMerges[fp.id], _gridCols, _gridRows, selectedMergeKeys());
    if (res.error) { showToast(res.error, 'info'); return; }
    if (res.merge) _segMerges[fp.id] = res.merge; else delete _segMerges[fp.id];
    _mergeSel = {};
    showToast('Split back into single cells.', 'success');
    updateGridPreview();
  };

  window.closeGridConfig = function () {
    _dragState = null;
    _mergeMode = false;
    _mergeSel = {};
    document.removeEventListener('mousemove', onCropDrag);
    document.removeEventListener('mouseup', endCropDrag);
    releaseGridPanKeys();
    document.getElementById('gridConfigModal').hidden = true;
  };

  function currentReport() { return REPORTS[currentReportId] || REPORTS[DEFAULT_REPORT_ID]; }

  function collectOpts() {
    var opts = {};
    var coverEl = document.getElementById('optCover');
    opts.cover = coverEl ? coverEl.checked : true;
    var r = currentReport();
    (r.sidebar || []).forEach(function (o) {
      if (o.id === 'units') {
        // the remembered preference wins over the option's built-in default
        opts.units = (o.id in currentOpts) ? currentOpts[o.id] : unitsPref;
      } else if (o.type === 'text' || o.type === 'select') {
        opts[o.id] = (o.id in currentOpts) ? (currentOpts[o.id] || '') : (o.default || '');
      } else {
        opts[o.id] = (o.id in currentOpts) ? currentOpts[o.id] : !!o.default;
      }
    });
    opts.segGranularity = ('segGranularity' in currentOpts)
      ? currentOpts.segGranularity : segGranularityPref;
    if (currentOpts.segCols > 0) opts.segCols = currentOpts.segCols;
    if (currentOpts.segRows > 0) opts.segRows = currentOpts.segRows;
    if (currentOpts.segGrids) opts.segGrids = currentOpts.segGrids;
    if (currentOpts.cropBoxes) opts.cropBoxes = currentOpts.cropBoxes;
    if (currentOpts.segMerges) opts.segMerges = currentOpts.segMerges;
    // Whatever was saved, with anything changed this session on top.
    if (!currentOpts.pageOrient) {
      currentOpts.pageOrient = Object.assign({}, savedPageOrient);
    }
    opts.pageOrient = currentOpts.pageOrient;
    return opts;
  }

  // extraRows: [[label, value], ...] for what only one report knows, such as
  // the two files a change report compares.
  //
  // count is the list of APs the cover counts, or a plain number when the
  // headline is something else (interferers). A list prints its total with
  // a line per model beneath it; a number keeps its headline and the cover
  // states the report's APs beside it, so every cover carries both.
  //
  // The headline is the report, not the project. Nine covers that led with the
  // same project name in the same type differed only by a line of small rose
  // capitals, so a stack of them had to be read to be sorted. The project is
  // the line beneath.
  //
  // lead: { n, label, parts: [[label, n], ...] } - the figure this report is
  // about (findings, changes, external antennas), printed first. Without one
  // every cover's figures were the same APs and floor plans.
  function renderCover(count, dateStr, r, countLabel, opts, ctx, extraRows, lead) {
    var apList = Array.isArray(count) ? count : null;
    var logo = (coverImage && coverImage.url)
      ? '<div class="rep-cover-logo-wrap"><img class="rep-cover-logo" src="' + WD.escAttr(coverImage.url) + '" alt="Cover image"></div>'
      : '';
    var floorCount = coverFloorCount(r, ctx);
    var floorLabel = floorCount === 1 ? 'Floor plan' : 'Floor plans';
    var meta = '';
    if (opts) {
      var metaRows = [];
      if (opts.clientName) metaRows.push('<div><b>Client:</b> ' + WD.esc(opts.clientName) + '</div>');
      if (opts.preparedBy) metaRows.push('<div><b>Prepared by:</b> ' + WD.esc(opts.preparedBy) + '</div>');
      if (opts.projectRef) metaRows.push('<div><b>Project ref:</b> ' + WD.esc(opts.projectRef) + '</div>');
      if (opts.revision)   metaRows.push('<div><b>Revision:</b> ' + WD.esc(opts.revision) + '</div>');
      (extraRows || []).forEach(function (row) {
        if (row[1]) metaRows.push('<div><b>' + WD.esc(row[0]) + ':</b> ' + WD.esc(row[1]) + '</div>');
      });
      // A report of some floors says so; its name is the building's either way.
      if (floorScopeActive(r)) metaRows.push('<div><b>Floors:</b> ' + WD.esc(floorScopeLabel()) + '</div>');
      if (metaRows.length) meta = '<div class="rep-cover-meta">' + metaRows.join('') + '</div>';
    }
    var displayDate = (ctx && ctx.dateReadable) ? ctx.dateReadable : dateStr;
    return '<section class="rep-cover rep-oriented" data-page-key="cover" data-page-kind="cover">'
      + orientPickerHtml('cover', opts || {})
      + logo
      + '<div class="rep-cover-brand"><img class="rep-brand-icon" src="../assets/report-v8.0-560x560.png" alt=""> WD Report</div>'
      + '<h1 class="rep-cover-title">' + WD.esc(r.docName) + '</h1>'
      + '<div class="rep-cover-project">' + WD.esc(siteName()) + '</div>'
      + meta
      + '<div class="rep-cover-stats">'
      +   (lead ? coverLeadStat(lead) : '')
      +   (apList
            ? coverApStat(apList, countLabel)
            : '<div class="rep-cover-stat"><b>' + count + '</b><span>' + WD.esc(coverCountLabel(count, countLabel)) + '</span></div>'
              + coverApStat(coverApList(r, ctx), 'Access points'))
      +   '<div class="rep-cover-stat"><b>' + floorCount + '</b><span>' + floorLabel + '</span></div>'
      + '</div>'
      + '<div class="rep-cover-date">Generated ' + WD.esc(displayDate) + '</div>'
      + '</section>';
  }
  /* The floors a cover or header states. A report that covers a filtered
     list of APs counts the floors of that list - with omni APs off, a project
     whose only directional AP is on one floor said "3 floor plans" over a
     report of one. A report with no AP filter, or no list, states the
     project's own floor plans. */
  /* The APs a report covers: the filtered list, or the project's own for a
     report with no AP filter - the list Summary and BOM count. */
  function coverApList(r, ctx) {
    if (ctx && ctx.aps && r && !r.noApFilter) return ctx.aps;
    return proj.accessPoints;
  }

  /* The total, and directly beneath it each model with how many of it, most
     first. Keyed on vendor and model apart, so two vendors' same-named part
     stay two lines, and never cut short: a list that stops at N has to be
     added up by hand to find out what it left out. */
  function coverApStat(aps, countLabel) {
    var counts = {}, labels = {}, keys = [];
    aps.forEach(function (ap) {
      var k = (ap.vendor || '') + '\u0000' + (ap.model || '');
      if (!(k in counts)) { counts[k] = 0; labels[k] = apModelDesignator(ap); keys.push(k); }
      counts[k]++;
    });
    keys.sort(function (a, b) {
      return modelMissingLast(a.split('\u0000')[1], b.split('\u0000')[1])
        || (counts[b] - counts[a]) || labels[a].localeCompare(labels[b]);
    });
    var models = keys.length
      ? '<table class="rep-cover-models"><tbody>' + keys.map(function (k) {
          return '<tr><td class="rep-cover-model">' + WD.esc(labels[k]) + '</td>'
            + '<td class="rep-cover-model-n">' + counts[k] + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '';
    return '<div class="rep-cover-stat rep-cover-stat--aps"><b>' + aps.length + '</b><span>'
      + WD.esc(coverCountLabel(aps.length, countLabel)) + '</span>' + models + '</div>';
  }

  /* A report's own figure, laid out like the AP total: the number, its label,
     and what it is made of beneath. A part of nought is still listed - "Fix 0"
     is the news on a design review. */
  function coverLeadStat(lead) {
    var parts = (lead.parts || []).length
      ? '<table class="rep-cover-models"><tbody>' + lead.parts.map(function (p) {
          return '<tr><td class="rep-cover-model">' + WD.esc(p[0]) + '</td>'
            + '<td class="rep-cover-model-n">' + p[1] + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '';
    return '<div class="rep-cover-stat rep-cover-stat--lead"><b>' + lead.n + '</b><span>'
      + WD.esc(lead.label) + '</span>' + parts + '</div>';
  }

  /* The line every printed sheet carries, so a sheet taken out of the stack
     still says which report, which project and which revision it belongs to.
     Chromium prints it in the page margin from --rep-running, with the sheet
     number beside it; Firefox has no margin boxes, and prints the fixed-
     position copy appended here on every sheet instead (wd-tools.css,
     "running line"). */
  function runningLineParts(r, opts) {
    var right = [];
    if (opts && opts.revision) right.push('Revision ' + opts.revision);
    if (opts && opts.confidential) right.push('Confidential');
    return { left: r.docName + ' \u00b7 ' + siteName(), right: right.join(' \u00b7 ') };
  }
  function cssString(s) {
    return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ') + '"';
  }
  function seatRunningLine(host, r, opts) {
    var p = runningLineParts(r, opts);
    var line = document.createElement('div');
    line.className = 'rep-running-line';
    line.setAttribute('aria-hidden', 'true');
    line.innerHTML = '<span>' + WD.esc(p.left) + '</span><span>' + WD.esc(p.right) + '</span>';
    host.appendChild(line);
    // The page context inherits from the root, so that is where it has to be.
    var rootStyle = document.documentElement && document.documentElement.style;
    if (rootStyle && rootStyle.setProperty) rootStyle.setProperty('--rep-running',
      cssString(p.right ? p.left + ' \u00b7 ' + p.right : p.left));
  }

  /* "1 ACCESS POINTS" - the label is a plural noun and the count is one. */
  function coverCountLabel(count, label) {
    var l = label || 'Access points';
    if (String(count) === '1') l = l.replace(/^Access points\b/, 'Access point').replace(/^Interferers\b/, 'Interferer');
    return l;
  }

  function coverFloorCount(r, ctx) {
    if (ctx && ctx.aps && r && !r.noApFilter) return floorCountOf(ctx.aps, ctx);
    return proj.floorPlans.length;
  }

  /* Client, preparer, reference and revision, when the cover is off. They
     are the four things a reader of a printed sheet asks "whose is this" of,
     and turning the cover off took them with it; only Revision survived, in
     the footer. */
  function renderInlineHeader(count, dateStr, r, countLabel, opts, ctx, lead) {
    var rows = [];
    if (opts) {
      if (opts.clientName) rows.push('<span><b>Client:</b> ' + WD.esc(opts.clientName) + '</span>');
      if (opts.preparedBy) rows.push('<span><b>Prepared by:</b> ' + WD.esc(opts.preparedBy) + '</span>');
      if (opts.projectRef) rows.push('<span><b>Project ref:</b> ' + WD.esc(opts.projectRef) + '</span>');
      if (opts.revision)   rows.push('<span><b>Revision:</b> ' + WD.esc(opts.revision) + '</span>');
    }
    if (floorScopeActive(r)) rows.push('<span><b>Floors:</b> ' + WD.esc(floorScopeLabel()) + '</span>');
    return '<header class="rep-doc-head">'
      + '<div class="rep-doc-brand"><img class="rep-brand-icon" src="../assets/report-v8.0-560x560.png" alt=""> WD Report</div>'
      + '<h1 class="rep-doc-title">' + WD.esc(r.docName) + '</h1>'
      + '<div class="rep-doc-meta">'
      + '<span class="rep-doc-project"><b>Project:</b> ' + WD.esc(siteName()) + '</span>'
      + (lead ? '<span><b>' + WD.esc(lead.label) + ':</b> ' + lead.n + '</span>' : '')
      + '<span><b>' + WD.esc(countLabel || 'APs') + ':</b> ' + count + '</span>'
      + '<span><b>Floor plans:</b> ' + coverFloorCount(r, ctx) + '</span>'
      + '<span><b>Generated:</b> ' + WD.esc(dateStr) + '</span>'
      + rows.join('')
      + '</div></header>';
  }

  window.renderReport = function () {
    var host = document.getElementById('reportCanvas');
    var r = currentReport();
    syncDocTitle();
    // A page that says why there is no report has no report to name in its margin.
    var rootStyle = document.documentElement && document.documentElement.style;
    if (rootStyle && rootStyle.removeProperty) rootStyle.removeProperty('--rep-running');
    if (!proj.accessPoints.length && !r.noApFilter) {
      /* "Drop an .esx" is for when none is open. With one open and no APs in
         it, that sent someone to re-open the file they had just opened. */
      host.innerHTML = '<div class="rep-empty">' + (fileName
        ? WD.esc(emptyApReason(true, true))
        : 'Drop an .esx to render a report.') + '</div>';
      return;
    }

    var scoped = floorScopeActive(r);
    if (scoped && floorsAllOff()) {
      host.innerHTML = '<div class="rep-empty">Every floor is unticked in the Floors to include '
        + 'card. Tick the floors this report should cover.</div>';
      return;
    }

    var opts = collectOpts();
    var inclDirectional = ('inclDirectional' in opts) ? opts.inclDirectional : true;
    var inclOmni        = ('inclOmni'        in opts) ? opts.inclOmni        : false;
    var aps = proj.accessPoints.filter(function (a) {
      if (apDisabled.has(a.id)) return false;
      if (scoped && floorOff.has(apFloorKey(a))) return false;
      var omni = apIsOmniOnly(a);
      if (omni && !inclOmni) return false;
      if (!omni && !inclDirectional) return false;
      return true;
    });
    if (!aps.length && !r.noApFilter) {
      host.innerHTML = '<div class="rep-empty">'
        + WD.esc(emptyApReason(inclOmni, inclDirectional)) + '</div>';
      return;
    }
    var today = new Date();
    var dateStr = today.toISOString().slice(0, 10);
    var dateReadable = formatReadableDate(today);
    var fullProj = proj;
    var renderProj = (scoped && r.floorScope === 'project') ? scopedProject(fullProj) : fullProj;
    var ctx = {
      report: r,
      dateStr: dateStr,
      dateReadable: dateReadable,
      proj: renderProj,
      aps: aps,
      coverImage: coverImage,
      /* Six reports called this without their options, so their cover never
         printed Client, Prepared by or Project ref and its orientation
         picker read an empty set. A cover always belongs to this render. */
      cover: function (count, ds, label, opts2, ctx2, extraRows, lead) {
        return renderCover(count, ds, r, label, opts2 || opts, ctx2 || ctx, extraRows, lead);
      },
      inlineHeader: function (count, ds, label, opts2, ctx2, lead) {
        return renderInlineHeader(count, ds, r, label, opts2 || opts, ctx2 || ctx, lead);
      },
      primaryRadio: primaryRadio,
      compass: compass, metersToFt: metersToFt, fmt: fmt,
      fmtLength: fmtLength, unitsOf: unitsOf,
      floorPlanForAp: floorPlanForAp,
    };
    /* Summary, Bill of Materials and Interference read the project directly, so
       for the length of their render the project is the ticked floors. Put back
       in `finally`: a report that throws must not leave the next one looking at
       a subset. */
    proj = renderProj;
    floorScopedRender = renderProj !== fullProj;
    try {
      host.innerHTML = r.render(aps, opts, ctx);
    } finally {
      proj = fullProj;
      floorScopedRender = false;
    }
    dropPrintWhitespace(host);
    seatRunningLine(host, r, opts);
    // Every report, not only the one whose postRender happened to ask.
    applyPageOrientation(host, opts);
    document.title = reportDocTitle();
    /* A heat map page is a plan page, sized and turned to fit its image. The
       reports that print plans already do that in their postRender; these
       two print none, so they are given it here. */
    if (typeof r.postRender !== 'function' && host.querySelector('.rep-heatmap-plan')) {
      fitPlanPages(host, opts);
    }
    if (typeof r.postRender === 'function') {
      try {
        Promise.resolve(r.postRender(host, opts, ctx)).catch(function (e) { console.error('postRender', e); });
      } catch (e) { console.error('postRender', e); }
    }
  };

  /* Firefox gives a whitespace-only text node its own box in print when it
     sits beside a display:none sibling - the review bar, the print hint, the
     modals and scripts after the workspace. That box belongs to no named
     page, so the sheet it lands on takes the default paper: one before the
     cover made page one portrait whatever the cover asked for, and one after
     the last section added a blank trailing sheet. Chromium draws neither.
     Measured in Firefox 153 through geckodriver's Print Page: an all-landscape
     report printed P L L L L L + blank before this, L L L L L L after.

     Only the chain from the canvas up to the root matters, and every child on
     it is a block or hidden, so the text removed here renders as nothing on
     screen either. */
  function dropPrintWhitespace(host) {
    for (var el = host; el; el = el.parentElement) {
      var nodes = el.childNodes;
      for (var i = nodes.length - 1; i >= 0; i--) {
        var n = nodes[i];
        if (n.nodeType === 3 && !/\S/.test(n.nodeValue)) el.removeChild(n);
      }
    }
  }

  // Label text is composable so one report can show just the name while another
  // carries the detail an installer needs without a second lookup.
  /* Why the AP list came out empty, naming the thing to change.

     "No APs selected - check the AP filter panel" was printed for every cause,
     including the two where the panel was never touched and the report's own
     option did the hiding. On an all-omni project the Antenna Aim Sheet said it
     in front of 44 access points, telling him to go and fix a panel that was
     correct. Found by printing the same report in Chrome, Edge and Firefox and
     reading what came out. */
  function emptyApReason(inclOmni, inclDirectional) {
    var all = proj.accessPoints || [];
    if (!all.length) return 'This project has no access points in it.';

    var ticked = all.filter(function (a) { return !apDisabled.has(a.id); });
    if (!ticked.length) {
      return 'Every access point is unticked in the AP filter panel below. '
        + 'Tick the ones this report should cover.';
    }
    var enabled = ticked.filter(function (a) { return !floorOff.has(apFloorKey(a)); });
    if (!enabled.length) {
      return 'Every ticked access point is on a floor that is unticked in the Floors to '
        + 'include card. Tick a floor that has them, or tick more access points.';
    }

    var omni = enabled.filter(apIsOmniOnly).length;
    var dir = enabled.length - omni;
    if (!inclOmni && omni && !dir) {
      return 'All ' + omni + ' access point' + (omni === 1 ? ' here is' : 's here are')
        + ' omni, and this report is set to leave omni units out. '
        + 'Turn on "Include omni APs" to list them.';
    }
    if (!inclDirectional && dir && !omni) {
      return 'All ' + dir + ' access point' + (dir === 1 ? ' here is' : 's here are')
        + ' directional, and this report is set to leave directional units out. '
        + 'Turn on "Include directional APs" to list them.';
    }
    return 'No access point matches the current options. Check "Include omni APs" '
      + 'and "Include directional APs", and the AP filter panel below.';
  }

  function apMarkerLabel(ap, opts, ctx) {
    var main = apLabel(ap, opts.shortLabels === false ? 'full' : 'short');
    var extra = [];
    // What each extra is called, so a note about dropped detail can say which.
    var kinds = [];
    /* First of the extras on purpose. The others describe the AP; this one
       says where to stand to find it, which is the question somebody holding
       the drawing is actually asking. An AP with no coordinates, on a floor
       with no calibration, or outside the lettered area contributes nothing
       rather than a placeholder - a bare dash printed on a plan reads as a
       grid reference somebody failed to fill in. */
    if (opts.labelGrid) {
      var gref = gridRefForAp(ap);
      if (gref) { extra.push(gref); kinds.push('grid reference'); }
    }
    if (opts.labelModel && ap.model) { extra.push(ap.model); kinds.push('model'); }
    if (opts.labelRadio && ctx) {
      /* Every radio on the air, in band order, written as the AP Installation
         table writes it: "ch 1, 36/40, 37 · 10, 18 dBm". The label printed the
         first radio alone - on a tri-band AP the 2.4 GHz one, "ch 11 · 10 dBm"
         - and spelled a bonded channel "36+40" beside a table that says
         "36/40". Ekahau stores centre frequencies; drChannelText turns them
         into the channel number an installer reads. */
      var live = liveRadiosOf(ap.id).map(drRadioInfo)
        .filter(function (x) { return x.channel != null || x.tx != null; })
        .sort(function (x, y) { return (x.freqs[0] || 0) - (y.freqs[0] || 0); });
      var chs = live.filter(function (x) { return x.channel != null; }).map(drChannelText);
      if (chs.length) { extra.push('ch ' + chs.join(', ')); kinds.push('channel'); }
      /* One decimal where there is one: 14.5 dBm is not 15. A power per radio,
         in the channels' order, or one figure when every radio has the same. */
      var txs = live.map(function (x) { return x.tx == null ? '\u2014' : fmt(x.tx, 1); });
      var same = txs.every(function (t) { return t === txs[0]; });
      if (txs.length && !(same && txs[0] === '\u2014')) {
        extra.push((same ? txs[0] : txs.join(', ')) + ' dBm'); kinds.push('TX power');
      }
    }
    if (opts.labelHeight && ctx) {
      var rh = ctx.primaryRadio(ap.id);
      if (rh && typeof rh.antennaHeight === 'number') {
        extra.push(fmtLength(rh.antennaHeight, opts));
        kinds.push('mount height');
      }
    }
    return { main: main, sub: extra.join(' · '), kinds: kinds };
  }

  function buildAntennaMarkers(aps, scaleW, scaleH, opts, ctx, cellBounds, stats, cutBack, pass) {
    var aps0 = aps;
    var minDim = Math.min(scaleW, scaleH);
    var edgeMargin = minDim * 0.06;
    var sw = minDim * 0.0025;
    var coneSw = sw * 0.67;
    var dotSize = minDim * 0.018;
    var pillH = minDim * 0.028;
    var gap = minDim * 0.008;
    var cornerR = minDim * 0.005;
    var dotR = dotSize * 0.25;
    var padX = minDim * 0.006;
    var showCones = opts.showCones !== false;
    /* A share of the long edge, shared with every other report's map numbers
       (MAP_FONT_FLOOR_FRAC): it is sized for the worst sheet, a tall plan turned
       to landscape, where the long edge prints 5.75in and 1.35% came out at
       5.6pt. Anything smaller is not worth printing. */
    var legibleFloor = Math.max(scaleW, scaleH) * MAP_FONT_FLOOR_FRAC;

    /* An AP whose coordinates are off the plan has no place on this drawing.
       It used to get no dot - the SVG clips - but a label, which the placement
       pulled onto the nearest corner, so it looked like an AP standing there.
       It is left off and named instead (stats.offPlan); the sectioned path
       already does the same for the APs outside a crop. A zoomed cell is
       handed only the APs inside it, so only a whole-floor map checks. */
    var offPlan = [];
    if (!cellBounds) {
      aps = aps.filter(function (ap) {
        var c = ap.location && ap.location.coord;
        if (!c) return true;
        if (c.x < 0 || c.y < 0 || c.x > scaleW || c.y > scaleH) {
          offPlan.push(ap.name || 'an unnamed AP');
          return false;
        }
        return true;
      });
    }

    // Reading order keeps placement deterministic: the same project renders the
    // same way every time, and the top-left AP gets first claim on its space.
    var ordered = aps.filter(function (ap) { return ap.location && ap.location.coord; })
      .slice()
      .sort(function (a, b) {
        var d = a.location.coord.y - b.location.coord.y;
        return d !== 0 ? d : a.location.coord.x - b.location.coord.x;
      });

    /* What makes a pill wide is the second line, not the number: "42" is two
       characters and "Catalyst 9166 · 9.8 ft" is twenty-two, so a pill carrying
       model and height is about ten times the width of one carrying the number.
       On an open floor that is fine. Where six APs sit within a pill's width of
       each other it is not: there is no arrangement of six room-wide boxes that
       leaves all six readable, so no amount of cleverness in the placement
       search below can rescue it.

       So in a crowded neighbourhood the marker keeps its number and drops the
       rest. The number is what ties it to the AP table and to the name key
       page, both of which carry the model and the height in full. The
       reduction is counted and said under the map rather than done quietly.

       "Both" was never true: the name key page lists number and name only, and
       the Placement Map has no AP table of its own. The AP Installation report
       is where model, height, channel and TX power are, and the note under the
       map says so (placementNotes). */
    /* The label's own size sets how near is too near: on a 600 x 6000 corridor
       a 7.5%-of-the-short-edge radius is 45 units against a label 80 units
       tall, so nothing ever counted as crowded and every pill kept its second
       line. */
    var crowdRadius = Math.max(minDim * 0.075, legibleFloor * 2.5);
    var crowded = {};
    var reduced = 0;
    var droppedFields = [];
    aps.forEach(function (ap) {
      if (!ap.location || !ap.location.coord) return;
      var near = 0;
      aps.forEach(function (other) {
        if (other === ap || !other.location || !other.location.coord) return;
        var dx = other.location.coord.x - ap.location.coord.x;
        var dy = other.location.coord.y - ap.location.coord.y;
        if (Math.sqrt(dx * dx + dy * dy) < crowdRadius) near++;
      });
      if (near >= 2) crowded[ap.id] = true;
    });
    // Anything a previous pass could not find room for is cut back as well.
    Object.keys(cutBack || {}).forEach(function (id) { crowded[id] = true; });
    var stackedIds = {};

    // Labels already placed, in plan units. A label is never dropped -- on an
    // installer's map an unlabelled AP is worse than a crowded one -- so when
    // every near position is taken the pill moves further out and a leader line
    // is drawn back to the dot.
    var placed = [];
    var stacked = 0;

    /* Every dot's own square is reserved before any label is placed, not as
       each marker is reached. Reserving them as we went meant a label could be
       put down on ground where a later AP's dot was going to be drawn - legal
       at the time, covered by the time the map was finished. In a tight group
       that is what buried two of the numbers: the pills did not overlap each
       other at all, they were behind dots. */
    aps.forEach(function (ap) {
      if (!ap.location || !ap.location.coord) return;
      placed.push({ x: ap.location.coord.x - dotSize / 2,
                    y: ap.location.coord.y - dotSize / 2,
                    w: dotSize, h: dotSize });
    });
    function collides(r) {
      return placed.some(function (q) {
        return r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y;
      });
    }

    /* The aiming cones, as points. A label drawn over its own cone hides the
       one thing the cone is there to show - the label for the AP at 180 degrees
       sat across the arrow pointing 180 degrees - so a label prefers ground
       that is clear of every cone, and only when none is left does it give
       that up. Sampled rather than intersected: the cone is 6% of the short
       edge long and a label is wider than the spacing between samples. */
    // Never shorter than a couple of label heights: on a corridor 600 wide the
    // plain 6% was a 36-unit arrow beside an 80-unit label.
    var coneLen = Math.max(minDim * 0.06, legibleFloor * 2.2);
    var conePts = [];
    if (showCones) {
      aps.forEach(function (ap) {
        var c0 = ap.location && ap.location.coord;
        if (!c0 || !ctx) return;
        var rr = aimRadio(ap.id);
        if (!radioIsDirectional(rr)) return;
        var th = rr.antennaDirection * Math.PI / 180;
        var ax = Math.sin(th), ay = -Math.cos(th);
        for (var t = 0.1; t <= 1.001; t += 0.1) {
          for (var u = -1; u <= 1; u++) {
            var along = t * coneLen, across = u * t * coneLen * 0.35;
            conePts.push({ x: c0.x + ax * along - ay * across,
                           y: c0.y + ay * along + ax * across });
          }
        }
      });
    }
    function hitsCone(r) {
      return conePts.some(function (q) {
        return q.x > r.x && q.x < r.x + r.w && q.y > r.y && q.y < r.y + r.h;
      });
    }

    /* The edge of the map, which a placement has to respect as much as it
       respects the other labels.

       collides() only ever asked whether a label sat on another label or on a
       dot. Nothing asked whether it was still on the plan. The search below
       walks outwards in sixteen directions over three rings looking for clear
       ground, so a tight group near an edge would find its first unoccupied
       position off the side of the map - and the SVG clips at its viewBox, so
       the label did not spill onto the sheet where someone would notice it. It
       silently vanished, and an AP with no number on a drawing an installer
       works from is the worst thing this renderer can produce.

       Segmented maps already had these bounds and used them, but only to nudge
       a preference. They are a constraint, not a preference, and on a
       full-plan map there were no bounds at all. */
    /* Inset by half a stroke. An SVG stroke straddles the shape's edge, so a
       pill sitting exactly on the boundary still has half its outline outside
       it and loses that hairline to the clip. */
    var edgeInset = sw / 2;
    var labelBounds = cellBounds
      ? { x0: cellBounds.x0 + edgeInset, y0: cellBounds.y0 + edgeInset,
          x1: cellBounds.x1 - edgeInset, y1: cellBounds.y1 - edgeInset }
      : { x0: edgeInset, y0: edgeInset,
          x1: scaleW - edgeInset, y1: scaleH - edgeInset };
    function onPlan(r) {
      return r.x >= labelBounds.x0 && r.y >= labelBounds.y0
          && r.x + r.w <= labelBounds.x1 && r.y + r.h <= labelBounds.y1;
    }
    function pullOntoPlan(r) {
      r.x = Math.min(Math.max(r.x, labelBounds.x0), labelBounds.x1 - r.w);
      r.y = Math.min(Math.max(r.y, labelBounds.y0), labelBounds.y1 - r.h);
      return r;
    }

    var markers = '';
    /* Leader lines go under every marker, not beside their own. Drawn with the
       marker they belong to, a line from one AP ran across the face of a pill
       placed after it and struck through the number. */
    var leaders = '';
    ordered.forEach(function (ap) {
      var c = ap.location.coord;
      var r = ctx ? aimRadio(ap.id) : null;
      /* A directional antenna with no azimuth is still a directional marker -
         it just has nothing to point a cone along. */
      var isDirectional = ctx ? radioIsDirectional(r) : false;
      var dirAntenna = !!(r && antennaIsDirectional(proj.antennas[r.antennaTypeId]));
      var cls = !ctx ? 'rep-mark rep-mark--loc'
        : dirAntenna ? 'rep-mark rep-mark--dir' : 'rep-mark rep-mark--omni';
      /* Resolve to hex before anything is painted or measured. An .esx may
         store "GREEN", and a browser reads that as CSS green (#008000), not
         Ekahau's #00FF00 - so the printed marker was the wrong colour, and the
         contrast helper, handed a word it cannot parse, put white lettering on
         all of them. */
      var apColor = WD.resolveApColor(ap.color) || '';
      var dir = (isDirectional && r) ? r.antennaDirection : null;

      var parts = apMarkerLabel(ap, opts, ctx);
      var label = parts.main;
      var sub = parts.sub;
      if (sub && crowded[ap.id]) {
        sub = ''; reduced++;
        (parts.kinds || []).forEach(function (k) {
          if (droppedFields.indexOf(k) < 0) droppedFields.push(k);
        });
      }
      // The old rule shrank the type in proportion to the name, which put a
      // ten-character AP name at roughly 3pt on a printed page -- unreadable,
      // and on this report the name is the whole point. Shrink only to a floor
      // that still prints legibly, and let the pill grow instead; crowding is
      // what the placement search below is for.
      var labelFont = Math.max(legibleFloor,
                               minDim * 0.02 * Math.min(1, 4 / Math.max(4, label.length)));
      // The second line (model, height, channel) is read off the same sheet,
      // so it gets the same floor. At 72% of the name it printed at 5.8pt.
      var subFont = Math.max(labelFont * 0.72, legibleFloor);
      var textW = Math.max(label.length * labelFont * 0.62, sub.length * subFont * 0.6);
      var pillW = Math.max(minDim * 0.03, textW) + padX * 2;
      /* The pill is as tall as its type needs, not as tall as a fraction of the
         short edge: on a plan more elongated than about 2.8:1 the type floor
         (a share of the LONG edge) outgrew the pill (a share of the short one),
         so the number straddled the pill's top edge and printed as white
         fragments on the plan. 1.5 x the font is the idiom the mini maps use. */
      var markH = Math.max(pillH, labelFont * 1.5);
      var boxH = sub ? markH + subFont * 1.25 : markH;

      // The preferred side still follows the antenna and the page edge; the
      // fallbacks fan out from there.
      var preferAbove = false, preferSide = 0;
      if (dir != null) {
        var norm = ((dir % 360) + 360) % 360;
        if (norm > 90 && norm < 270) preferAbove = true;
        if (norm > 180 && norm < 360) preferSide = 1;
        else if (norm > 0 && norm < 180) preferSide = -1;
      }
      if (cellBounds) {
        if ((cellBounds.y1 - c.y) < edgeMargin && (c.y - cellBounds.y0) >= edgeMargin) preferAbove = true;
        if ((cellBounds.x1 - c.x) < edgeMargin + pillW / 2) preferSide = -1;
        else if ((c.x - cellBounds.x0) < edgeMargin + pillW / 2) preferSide = 1;
      }

      var near = dotSize / 2 + gap;
      var cands = [];
      function push(dx, dy, lead) { cands.push({ x: dx, y: dy, lead: !!lead }); }
      var vFirst = preferAbove ? -(near + boxH) : near;
      var vSecond = preferAbove ? near : -(near + boxH);
      var hFirst = preferSide >= 0 ? 0 : -pillW;
      push(-pillW / 2 + hFirst * 0.5, vFirst);
      push(-pillW / 2 + hFirst * 0.5, vSecond);
      push(near, -boxH / 2);
      push(-(near + pillW), -boxH / 2);
      push(near * 0.6, vFirst);
      push(-(pillW + near * 0.6), vFirst);
      push(near * 0.6, vSecond);
      push(-(pillW + near * 0.6), vSecond);
      // Further out, with a leader line so the pill still reads as this AP's.
      var far = near + boxH * 1.1;
      push(-pillW / 2, preferAbove ? -(far + boxH) : far, true);
      push(far, -boxH / 2, true);
      push(-(far + pillW), -boxH / 2, true);
      push(-pillW / 2, preferAbove ? far : -(far + boxH), true);

      /* Rings of positions around the dot, widening. Overlapping two labels
         makes both unreadable, so it is worth walking a long way out first -
         a leader line costs a reader one glance, a covered label costs them the
         AP. Sixteen angles over three rings is a few hundred rectangle tests
         for a floor of this size, which is nothing. */
      for (var ring = 1; ring <= 8; ring++) {
        var rad = far + ring * (boxH * 1.6 + gap);
        for (var a = 0; a < 16; a++) {
          var ang = (a / 16) * Math.PI * 2 + (preferAbove ? Math.PI : 0);
          push(Math.cos(ang) * rad - pillW / 2,
               Math.sin(ang) * rad - boxH / 2, true);
        }
      }

      var chosen = null;
      for (var pass = 0; pass < 2 && !chosen; pass++) {
        for (var i = 0; i < cands.length; i++) {
          var rect = { x: c.x + cands[i].x, y: c.y + cands[i].y, w: pillW, h: boxH };
          if (onPlan(rect) && !collides(rect) && (pass === 1 || !hitsCone(rect))) {
            chosen = cands[i]; placed.push(rect); break;
          }
        }
      }
      if (!chosen) {
        stacked++;
        stackedIds[ap.id] = true;
        /* Every clear position on the map is taken, so this one doubles up -
           but it doubles up *on the map*. Off the edge is not a worse-looking
           label, it is no label, which is the one outcome worth ruling out. */
        var rect = pullOntoPlan({ x: c.x - pillW / 2, y: c.y + vFirst,
                                  w: pillW, h: boxH });
        chosen = { x: rect.x - c.x, y: rect.y - c.y, lead: true };
        placed.push(rect);
      }

      markers += '<g class="' + cls + '" transform="translate(' + c.x + ',' + c.y + ')">';
      if (isDirectional && showCones) {
        var len = coneLen;
        var coneFill = apColor ? ' fill="' + WD.escAttr(apColor) + '" fill-opacity="0.35" stroke="' + WD.escAttr(apColor) + '"' : '';
        markers += '<g transform="rotate(' + dir + ')">'
          + '<path class="rep-mark-cone" d="M 0 0 L ' + (-len * 0.35) + ' ' + (-len) + ' L ' + (len * 0.35) + ' ' + (-len) + ' Z" stroke-width="' + coneSw + '"' + coneFill + '/></g>';
      }
      if (chosen.lead) {
        var lx = chosen.x + pillW / 2;
        var ly = chosen.y + (chosen.y > 0 ? 0 : boxH);
        var leadStroke = apColor ? ' stroke="' + WD.escAttr(apColor) + '"' : '';
        leaders += '<g transform="translate(' + c.x + ',' + c.y + ')">'
          + '<line class="rep-mark-lead" x1="0" y1="0" x2="' + lx + '" y2="' + ly
          + '" stroke-width="' + (sw * 0.9) + '"' + leadStroke + '/></g>';
      }
      var dotFill = apColor ? ' fill="' + WD.escAttr(apColor) + '"' : '';
      var pillFill = apColor ? ' fill="' + WD.escAttr(apColor) + '"' : '';
      var darkText = apColor && WD.needsDarkText(apColor);
      var labelFill = darkText ? ' style="fill:#111"' : '';
      var subFill   = darkText ? ' style="fill:#333"' : '';
      /* These print. The stylesheet strokes both shapes white, which reads on
         screen and vanishes on paper as soon as the AP colour is pale - a
         yellow pill outlined in white on a white sheet is not a marker. Darken
         the stroke in proportion to how close the fill is to the page. */
      var edge = apColor ? ' stroke="' + WD.escAttr(WD.outlineOn(apColor)) + '"' : '';
      markers += '<rect class="rep-mark-dot" x="' + (-dotSize / 2) + '" y="' + (-dotSize / 2) + '" width="' + dotSize + '" height="' + dotSize + '" rx="' + dotR + '" ry="' + dotR + '" stroke-width="' + sw + '"' + dotFill + edge + '/>'
        + '<rect class="rep-mark-pill" x="' + chosen.x + '" y="' + chosen.y + '" width="' + pillW + '" height="' + boxH + '" rx="' + cornerR + '" ry="' + cornerR + '" stroke-width="' + sw + '"' + pillFill + edge + '/>'
        + '<text class="rep-mark-label" x="' + (chosen.x + pillW / 2) + '" y="' + (chosen.y + markH / 2 + labelFont * 0.35) + '" text-anchor="middle" font-size="' + labelFont + '"' + labelFill + '>' + WD.esc(label) + '</text>';
      if (sub) {
        markers += '<text class="rep-mark-sub" x="' + (chosen.x + pillW / 2) + '" y="' + (chosen.y + markH + subFont * 0.55) + '" text-anchor="middle" font-size="' + subFont + '"' + subFill + '>' + WD.esc(sub) + '</text>';
      }
      markers += '</g>';
    });
    /* A label that found no clear ground even after the search is the sign that
       the second line was too much for that neighbourhood. Those APs are cut
       back to the number and the whole map is laid out again, so the labels
       they were crowding out get room. A few passes at most; whatever is still
       stacked after that is counted and said under the map. */
    if (stacked && (pass || 0) < 3) {
      var more = Object.assign({}, cutBack || {});
      var added = false;
      ordered.forEach(function (ap) {
        if (stackedIds[ap.id] && !more[ap.id] && apMarkerLabel(ap, opts, ctx).sub) {
          more[ap.id] = true; added = true;
        }
      });
      if (added) return buildAntennaMarkers(aps0, scaleW, scaleH, opts, ctx, cellBounds, stats, more, (pass || 0) + 1);
    }
    if (stats) {
      stats.reduced = reduced;
      stats.stacked = stacked;
      stats.offPlan = offPlan;
      stats.dropped = droppedFields;
    }
    return leaders + markers;
  }

  function antennaLabelHint(opts) {
    return opts.shortLabels === false
      ? 'Labels: full AP name.'
      : 'Labels: trailing "APnn" from each AP name (e.g. "42" for "…AP42"). Names without that suffix show the full name.';
  }

  // Distinct marker colours in the order they first appear, plus whether any
  // marker is falling back to the brand colour because its AP has none.
  function markerColours(aps) {
    var seen = {}, out = [], anyDefault = false;
    (aps || []).forEach(function (ap) {
      var raw = ap && ap.color;
      if (!raw) { anyDefault = true; return; }
      /* Through the same resolver the markers use. safeColor alone knows only
         hex and rgb(), so "red" - how an .esx may spell it - became grey, and
         the key showed grey dots for a map of red, green and orange ones. */
      var c = WD.safeColor(WD.resolveApColor(raw));
      if (!seen[c]) { seen[c] = 1; out.push(c); }
    });
    return { colours: out, anyDefault: anyDefault };
  }

  // One colour on the map means one swatch in that colour. Several means the
  // legend shows all of them: a single swatch would be picking one AP's colour
  // to stand for the rest, which is worse than the mismatch it replaced.
  function keySwatch(cls, aps) {
    var info = markerColours(aps);
    var swatches = info.colours.slice(0, 6).map(function (c) {
      return '<span class="rep-key-swatch ' + cls + '" style="background:' + WD.escAttr(c) + '"></span>';
    });
    if (info.anyDefault || !swatches.length) {
      swatches.unshift('<span class="rep-key-swatch ' + cls + '"></span>');
    }
    var extra = info.colours.length - 6;
    return swatches.join('') + (extra > 0 ? '<span class="rep-key-more">+' + extra + '</span>' : '');
  }

  /* The AP's own colour as a small square beside its number in the
     installation table, matching its marker on the plan. An AP with no colour
     gets an empty square of the same size, so the numbers stay in one line. */
  function apColorChip(ap) {
    if (!ap.color) return '<span class="rep-ap-chip rep-ap-chip--none"></span>';
    var fill = WD.safeColor(WD.resolveApColor(ap.color));
    var name = WD.ekahauColorName(WD.ekahauColorKey(ap.color));
    return '<span class="rep-ap-chip" role="img" aria-label="' + WD.escAttr(name)
      + '" title="' + WD.escAttr(name) + '" style="background:' + WD.escAttr(fill)
      + ';border-color:' + WD.escAttr(WD.outlineOn(fill)) + '"></span>';
  }

  function antennaKeyHtml(opts, aps, ctx) {
    var dirAps = [], omniAps = [];
    /* Sorted by the radio the marker is drawn from, with the marker's own
       test: a directional antenna is a directional marker whether or not the
       design recorded an azimuth for it. The key asked primaryRadio and
       needed the azimuth, so those APs were drawn as directional markers and
       keyed under the omni swatch. */
    (aps || []).forEach(function (ap) {
      var r = ctx ? aimRadio(ap.id) : null;
      if (r && antennaIsDirectional(proj.antennas[r.antennaTypeId])) dirAps.push(ap); else omniAps.push(ap);
    });
    var coneHint = (opts.showCones !== false && dirAps.some(function (ap) {
      var r = aimRadio(ap.id); return r && r.antennaDirection != null;
    })) ? ' (the cone points the way it is aimed)' : '';
    return keySwatch('dir', dirAps) + ' Directional antenna' + coneHint + ' &nbsp;·&nbsp; '
      + keySwatch('omni', omniAps) + ' Omni / ceiling &nbsp;·&nbsp; ' + WD.esc(antennaLabelHint(opts));
  }

  /* What a whole-floor map has to say about itself, under the key.

     Three things can be wrong with a map that is otherwise drawn, and each is
     said in words rather than left for the reader to find: an AP that is not
     on the plan at all, markers that were cut back to the number, and labels
     that could not be put clear of one another. */
  function placementNotes(stats) {
    var out = '';
    var off = (stats && stats.offPlan) || [];
    if (off.length) {
      out += '<div class="rep-seg-note rep-seg-note--outside">' + off.length
        + (off.length === 1 ? ' AP lies' : ' APs lie')
        + ' outside the floor plan and ' + (off.length === 1 ? 'is' : 'are')
        + ' not on this sheet: ' + WD.esc(off.slice().sort(function (x, y) { return x.localeCompare(y, undefined, { numeric: true }); }).join(', ')) + '</div>';
    }
    if (stats && stats.reduced) {
      var dropped = stats.dropped || [];
      var what = dropped.length
        ? dropped.slice(0, -1).join(', ') + (dropped.length > 1 ? ' and ' : '') + dropped[dropped.length - 1]
        : 'detail';
      out += '<div class="rep-overview-note">' + stats.reduced + ' marker'
        + (stats.reduced === 1 ? '' : 's')
        + ' in tight groups show the number only. The ' + WD.esc(what)
        + ' of every AP are in the AP Installation report.</div>';
    }
    if (stats && stats.stacked) {
      out += '<div class="rep-overview-note">' + stats.stacked + ' label'
        + (stats.stacked === 1 ? '' : 's')
        + ' could not be placed clear of the others on this floor and '
        + (stats.stacked === 1 ? 'overlaps' : 'overlap')
        + ' a neighbour. Turn on short number labels, or split the floor plan into sections, to read '
        + (stats.stacked === 1 ? 'it' : 'them') + '.</div>';
    }
    return out;
  }

  function renderAntennaOverview(fp, aps, opts, ctx, keyHtml, pageHeaded) {
    var url = floorPlanImageUrl(fp);
    if (!url) return '<div class="rep-empty-small">Floor plan image not available.</div>';
    var W = fp.width || 1, H = fp.height || 1;
    if (!keyHtml) keyHtml = antennaKeyHtml(opts, aps, ctx);

    if (opts.segmented) {
      var grid = computeAntennaGrid(W, H, aps, opts, fp.metersPerUnit, fp.id);
      if (grid.cols * grid.rows > 1) {
        opts.cropBox = (opts.cropBoxes && opts.cropBoxes[fp.id]) || null;
        opts.segMerge = (opts.segMerges && opts.segMerges[fp.id]) || null;
        opts.floorName = fp.name || 'Floor plan';
        opts.floorNumber = floorNumberFor(fp);
        return renderAntennaSegmentedOverview(url, W, H, aps, opts, ctx, grid, keyHtml, pageHeaded);
      }
    }

    var stats = {};
    var markers = buildAntennaMarkers(aps, W, H, opts, ctx, null, stats);
    var note = placementNotes(stats) + noConeNote(aps, opts);
    return '<div class="rep-overview">'
      + '<div class="rep-overview-plan" style="--w:' + W + ';--h:' + H + '">'
      +   '<img src="' + url + '" alt="Floor plan">'
      +   '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + markers + '</svg>'
      + '</div>'
      + '<div class="rep-overview-key">' + keyHtml + note + '</div>'
      + '</div>';
  }






  /* How much ground one section sheet covers.

     "standard" is the figure the tool has always used, so upgrading changes
     nobody's page count. The coarser settings are what construction asked for
     after seeing a warehouse come out as a stack of sheets each showing an AP
     floating in empty slab - fewer pages, more around each AP to place it by.

     Labelled by what you get rather than by an abstract scale, because "fine"
     and "coarse" do not tell you which way the page count moves. */
  var SEG_GRANULARITY = {
    fine:     { sqft:  60000, label: 'More detail \u2014 smaller sections' },
    standard: { sqft: 120000, label: 'Standard' },
    coarse:   { sqft: 250000, label: 'Fewer pages \u2014 larger sections' },
    coarsest: { sqft: 500000, label: 'Fewest pages \u2014 largest sections' },
  };
  function segSqFtPerPage(opts) {
    var g = SEG_GRANULARITY[(opts && opts.segGranularity) || segGranularityPref];
    return (g || SEG_GRANULARITY.standard).sqft;
  }
  var segGranularityPref = 'standard';
  var SEG_APS_PER_PAGE = 14;
  var SEG_MAX_CELLS = 24;

  /* How many sections a floor is split into.

     The size term used to be W * H * 10.7639 - plan units multiplied by the
     square feet in a square metre, as though a plan unit were a metre. It is
     not: a length in plan units becomes metres only after multiplying by that
     plan's own metersPerUnit, which on a CAD import is about 0.025. So a
     10000x7500 plan was measured as 807 million square feet instead of half a
     million, out by a factor of 1584, and every plan of any size ran into the
     24-cell cap.

     The effect was that segmentation never adapted to anything. A 1,708 sq ft
     apartment was cut into the same 24 sections as a 2.2 million sq ft
     warehouse, and the density term never influenced the answer because the
     size term always won. Construction asking for "fewer pages with more on
     them" was asking for this to work, not for a different default.

     Without a scale there is no honest way to know how big a building is, so
     the count falls back to AP density alone, which needs none. */
  function computeAntennaGrid(W, H, aps, opts, mPerUnit, floorId) {
    var fixed = floorGridSize(opts, floorId);
    if (fixed) return fixed;
    var byDensity = Math.ceil(aps.length / SEG_APS_PER_PAGE) || 1;
    var bySize = 1;
    var scale = (typeof mPerUnit === 'number' && mPerUnit > 0) ? mPerUnit : 0;
    if (scale) {
      var areaSqFt = (W * scale) * (H * scale) * 10.7639;
      bySize = Math.ceil(areaSqFt / segSqFtPerPage(opts)) || 1;
    }
    var target = Math.min(SEG_MAX_CELLS, Math.max(byDensity, bySize, 1));
    if (target <= 1) return { cols: 1, rows: 1 };
    var cols = Math.max(1, Math.round(Math.sqrt(target * (W / H))));
    var rows = Math.max(1, Math.ceil(target / cols));
    return { cols: cols, rows: rows };
  }

  /* The columns and rows somebody set for one floor, or null when nobody did.
     A floor's own entry wins over the project-wide size, which only exists
     in a project saved by an earlier version or started from the last size set
     elsewhere. Without a floor id only the project-wide size can apply. */
  function floorGridSize(opts, floorId) {
    var own = opts && opts.segGrids && floorId != null ? opts.segGrids[floorId] : null;
    var c = parseInt(own ? own.cols : opts && opts.segCols, 10);
    var r = parseInt(own ? own.rows : opts && opts.segRows, 10);
    if (own && !(c > 0 && r > 0)) {
      c = parseInt(opts.segCols, 10);
      r = parseInt(opts.segRows, 10);
    }
    return (c > 0 && r > 0) ? { cols: c, rows: r } : null;
  }

  function segCellLabel(col, row) {
    return segColLetter(col) + (row + 1);
  }

  function segColLetter(col) {
    var letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    return col < 26 ? letters[col] : ('C' + (col + 1));
  }

  /* Combined sections.

     A grid is regular and a building is not. On an L-shaped plan one leg can
     be a single open warehouse, and cutting it into A1 and A2 gives the
     installer two sheets of empty slab joined by a match line across the
     middle of nothing - no wall, no column, nothing to place an AP by. So
     cells can be combined into one section: one sheet, one box on the key
     plan, one entry in the index, while the rest of the grid stays divided.

     A combined section is always a rectangle of whole cells, because a
     section prints as one crop of the plan and a crop is a rectangle.

     It is stored against the grid it was drawn on - {cols, rows, groups} -
     and ignored once the grid changes shape. "Columns A and B" on a 3x2 grid
     is a different piece of the building on a 4x2 one, and applying it there
     would be a guess. */
  function segSectionLabel(c0, r0, c1, r1, rows) {
    if (c0 === c1 && r0 === r1) return segCellLabel(c0, r0);
    // A whole column (or run of columns) top to bottom is named by its
    // letter, which is how he asked for it: A1 + A2 is just "A".
    if (rows > 1 && r0 === 0 && r1 === rows - 1) {
      return c0 === c1 ? segColLetter(c0)
        : segColLetter(c0) + '\u2013' + segColLetter(c1);
    }
    return segCellLabel(c0, r0) + '\u2013' + segCellLabel(c1, r1);
  }

  // The groups of a stored merge that still apply to a cols x rows grid:
  // whole-cell rectangles, inside the grid, larger than one cell, and not
  // overlapping one another. Anything else is dropped rather than repaired.
  function segMergeGroups(merge, cols, rows) {
    if (!merge || merge.cols !== cols || merge.rows !== rows) return [];
    var taken = {}, out = [];
    (merge.groups || []).forEach(function (g) {
      if (!g) return;
      var c0 = Math.min(g.c0, g.c1), c1 = Math.max(g.c0, g.c1);
      var r0 = Math.min(g.r0, g.r1), r1 = Math.max(g.r0, g.r1);
      if ([c0, c1, r0, r1].some(function (v) { return v !== Math.floor(v) || !(v >= 0); })) return;
      if (c1 >= cols || r1 >= rows) return;
      if (c0 === c1 && r0 === r1) return;
      var keys = [];
      for (var r = r0; r <= r1; r++) for (var c = c0; c <= c1; c++) keys.push(c + ',' + r);
      if (keys.some(function (k) { return taken[k]; })) return;
      keys.forEach(function (k) { taken[k] = true; });
      out.push({ c0: c0, r0: r0, c1: c1, r1: r1 });
    });
    return out;
  }

  /* The sections a floor actually prints: the grid's cells, with each
     combined group standing in for the cells it covers. `cells` is the
     row-major cell list with bounds and APs; what comes back is in reading
     order of each section's top-left cell, which is also the order the
     sheets are printed in. */
  function segSections(cells, cols, rows, merge) {
    var groups = segMergeGroups(merge, cols, rows);
    var owner = {};
    groups.forEach(function (g, i) {
      for (var r = g.r0; r <= g.r1; r++) for (var c = g.c0; c <= g.c1; c++) owner[c + ',' + r] = i;
    });
    var made = {}, sections = [];
    cells.forEach(function (cell) {
      var gi = owner[cell.col + ',' + cell.row];
      if (gi === undefined) {
        sections.push({
          col: cell.col, row: cell.row,
          c0: cell.col, r0: cell.row, c1: cell.col, r1: cell.row,
          x0: cell.x0, y0: cell.y0, x1: cell.x1, y1: cell.y1,
          aps: cell.aps || [], members: 1,
          label: segCellLabel(cell.col, cell.row),
        });
        return;
      }
      var s = made[gi];
      if (!s) {
        var g = groups[gi];
        s = made[gi] = {
          col: g.c0, row: g.r0, c0: g.c0, r0: g.r0, c1: g.c1, r1: g.r1,
          x0: cell.x0, y0: cell.y0, x1: cell.x1, y1: cell.y1,
          aps: [], members: (g.c1 - g.c0 + 1) * (g.r1 - g.r0 + 1),
          label: segSectionLabel(g.c0, g.r0, g.c1, g.r1, rows),
        };
        sections.push(s);
      }
      s.x0 = Math.min(s.x0, cell.x0); s.y0 = Math.min(s.y0, cell.y0);
      s.x1 = Math.max(s.x1, cell.x1); s.y1 = Math.max(s.y1, cell.y1);
      s.aps = s.aps.concat(cell.aps || []);
    });
    return sections;
  }

  /* What pressing Combine or Split does to a stored merge, given the cells
     selected in the grid dialog. Pure, so the rules can be tested without a
     dialog: returns the new merge, or `error` saying why nothing changed -
     which is also the reason shown beside the disabled button. */
  function segMergeCombine(merge, cols, rows, selKeys) {
    var groups = segMergeGroups(merge, cols, rows);
    var sel = (selKeys || []).map(function (k) {
      var p = String(k).split(',');
      return { c: parseInt(p[0], 10), r: parseInt(p[1], 10) };
    }).filter(function (p) { return p.c >= 0 && p.r >= 0 && p.c < cols && p.r < rows; });
    if (sel.length < 2) return { error: 'Select two or more cells next to each other.' };
    var c0 = Infinity, c1 = -1, r0 = Infinity, r1 = -1, seen = {};
    sel.forEach(function (p) {
      seen[p.c + ',' + p.r] = true;
      c0 = Math.min(c0, p.c); c1 = Math.max(c1, p.c);
      r0 = Math.min(r0, p.r); r1 = Math.max(r1, p.r);
    });
    if (Object.keys(seen).length !== (c1 - c0 + 1) * (r1 - r0 + 1)) {
      return { error: 'The selected cells have to make a rectangle \u2014 a section prints as one rectangular sheet.' };
    }
    var inside = function (g) { return g.c0 >= c0 && g.c1 <= c1 && g.r0 >= r0 && g.r1 <= r1; };
    var touches = function (g) { return g.c0 <= c1 && g.c1 >= c0 && g.r0 <= r1 && g.r1 >= r0; };
    if (groups.some(function (g) { return touches(g) && !inside(g); })) {
      return { error: 'That selection cuts through a combined section. Select all of it, or split it first.' };
    }
    if (groups.some(function (g) { return g.c0 === c0 && g.c1 === c1 && g.r0 === r0 && g.r1 === r1; })) {
      return { error: 'Those cells are already one section.' };
    }
    var kept = groups.filter(function (g) { return !inside(g); });
    kept.push({ c0: c0, r0: r0, c1: c1, r1: r1 });
    return { merge: { cols: cols, rows: rows, groups: kept },
             label: segSectionLabel(c0, r0, c1, r1, rows) };
  }

  function segMergeSplit(merge, cols, rows, selKeys) {
    var groups = segMergeGroups(merge, cols, rows);
    var sel = {};
    (selKeys || []).forEach(function (k) { sel[k] = true; });
    var hit = function (g) {
      for (var r = g.r0; r <= g.r1; r++) for (var c = g.c0; c <= g.c1; c++) if (sel[c + ',' + r]) return true;
      return false;
    };
    var kept = groups.filter(function (g) { return !hit(g); });
    if (kept.length === groups.length) return { error: 'Select a combined section to split it back into cells.' };
    return { merge: kept.length ? { cols: cols, rows: rows, groups: kept } : null,
             count: groups.length - kept.length };
  }

  /* The APs a crop leaves out of a sectioned floor. A section sheet only
     covers the cropped area, so an AP outside it was on no sheet and no index
     dot and nothing said so. It is named instead - never moved, because a
     marker drawn anywhere but where the AP is would be worse than none. The
     same test as the one that assigns APs to cells, so the two cannot
     disagree about who is in. */
  function apsOutsideCrop(aps, W, H, cropBox) {
    var cb = cropBox || { x: 0, y: 0, w: 1, h: 1 };
    var ox = cb.x * W, oy = cb.y * H, rw = cb.w * W, rh = cb.h * H;
    return (aps || []).filter(function (ap) {
      var c = ap.location && ap.location.coord; if (!c) return false;
      return c.x < ox || c.x > ox + rw || c.y < oy || c.y > oy + rh;
    });
  }

  function outsideCropNames(aps) {
    return aps.map(function (ap) { return ap.name || '(unnamed)'; })
      .sort(function (a, b) { return a.localeCompare(b, undefined, { numeric: true }); });
  }

  /* The sections a sectioned floor is printed in, empty ones included.
     The contents page counts from this too, so it states the number of
     sheets that print rather than columns times rows. */
  function buildSegSections(W, H, aps, grid, cropBox, segMerge) {
    var cols = grid.cols, rows = grid.rows;
    var cb = cropBox || { x: 0, y: 0, w: 1, h: 1 };
    var ox = cb.x * W, oy = cb.y * H;
    var rw = cb.w * W, rh = cb.h * H;
    var cw = rw / cols, ch = rh / rows;

    var cells = [];
    for (var ri = 0; ri < rows; ri++) {
      for (var ci = 0; ci < cols; ci++) {
        cells.push({ col: ci, row: ri, x0: ox + ci * cw, y0: oy + ri * ch, x1: ox + (ci + 1) * cw, y1: oy + (ri + 1) * ch, aps: [] });
      }
    }
    aps.forEach(function (ap) {
      var c = ap.location && ap.location.coord; if (!c) return;
      if (c.x < ox || c.x > ox + rw || c.y < oy || c.y > oy + rh) return;
      var ci = Math.min(cols - 1, Math.max(0, Math.floor((c.x - ox) / cw)));
      var ri = Math.min(rows - 1, Math.max(0, Math.floor((c.y - oy) / ch)));
      cells[ri * cols + ci].aps.push(ap);
    });
    return segSections(cells, cols, rows, segMerge);
  }

  function renderAntennaSegmentedOverview(url, W, H, aps, opts, ctx, grid, keyHtml, pageHeaded) {
    var cols = grid.cols, rows = grid.rows;
    var cb = opts.cropBox || { x: 0, y: 0, w: 1, h: 1 };
    var cells = buildSegSections(W, H, aps, grid, cb, opts.segMerge);
    var combined = cells.filter(function (cell) { return cell.members > 1; }).length;

    var nonEmpty = cells.filter(function (cell) { return cell.aps.length; });
    var emptyLabels = cells.filter(function (cell) { return !cell.aps.length; })
      .map(function (cell) { return cell.label; });

    var out = '<div class="rep-seg-note">Floor plan split into ' + nonEmpty.length + ' section' + (nonEmpty.length === 1 ? '' : 's')
      + ' (' + cols + '&times;' + rows + ' grid'
      + (combined ? ', ' + combined + ' combined section' + (combined === 1 ? '' : 's') : '')
      + ') so AP markers stay legible.'
      + (emptyLabels.length ? ' No APs in section' + (emptyLabels.length === 1 ? '' : 's') + ' ' + emptyLabels.join(', ') + ' — skipped.' : '')
      + '</div>';
    var outside = outsideCropNames(apsOutsideCrop(aps, W, H, cb));
    if (outside.length) {
      out += '<div class="rep-seg-note rep-seg-note--outside">' + outside.length
        + (outside.length === 1 ? ' AP lies' : ' APs lie')
        + ' outside the cropped area and ' + (outside.length === 1 ? 'is' : 'are')
        + ' not on these sheets: ' + WD.esc(outside.join(', ')) + '</div>';
    }
    out += noConeNote(aps, opts);
    // The AP Placement Map already heads the page with this floor directly
    // above the index; a second heading here printed "Floor N" twice in a row.
    out += renderAntennaGridIndex(url, W, H, cells, nonEmpty, cb, pageHeaded ? '' : segFloorHeading(opts));
    nonEmpty.forEach(function (cell) {
      out += renderAntennaSegmentCell(url, W, H, cell, opts, ctx, keyHtml, cells);
    });
    return out;
  }

  // What the grid overview page calls the floor. The storey number is what an
  // installer is told to go to, so it wins; a project that never set one still
  // gets the plan's own name rather than an unlabelled page.
  function segFloorHeading(opts) {
    if (opts.floorNumber !== null && opts.floorNumber !== undefined) return 'Floor ' + opts.floorNumber;
    return opts.floorName || '';
  }

  /* A floor's heading, the same on every page of every report: "Floor 2 ·
     Level 2 East" where a storey number is known, the plan's own name where
     it is not. The Placement Map, its label pages and the notes pages already
     said "Floor 2"; the Interference, Change / Audit, Design Review,
     Coverage, Aim and AP Installation pages headed the same floor with its
     CAD sheet name alone, so one floor went by two names in one binder. */
  function floorTitle(fp) {
    var name = (fp && fp.name) || 'Floor plan';
    if (!fp || fp.id === '_none') return name;
    var h = segFloorHeading({ floorNumber: floorNumberFor(fp), floorName: name });
    return h && h !== name ? h + ' · ' + name : name;
  }

  function renderAntennaGridIndex(url, W, H, allCells, nonEmptyCells, cb, floorHeading) {
    var gx = cb.x * W, gy = cb.y * H, gw = cb.w * W, gh = cb.h * H;
    var margin = Math.min(gw, gh) * 0.02;
    var vx = Math.max(0, gx - margin), vy = Math.max(0, gy - margin);
    var vW = Math.min(W - vx, gw + margin * 2), vH = Math.min(H - vy, gh + margin * 2);

    var nonEmptySet = {};
    nonEmptyCells.forEach(function (cell) { nonEmptySet[cell.col + ',' + cell.row] = true; });

    var lw = Math.min(gw, gh) * 0.004;
    var lines = '';
    allCells.forEach(function (cell) {
      var hasAps = nonEmptySet[cell.col + ',' + cell.row];
      lines += '<rect x="' + cell.x0 + '" y="' + cell.y0 + '" width="' + (cell.x1 - cell.x0) + '" height="' + (cell.y1 - cell.y0)
        + '" class="rep-grid-cell' + (hasAps ? '' : ' rep-grid-cell--empty') + '" stroke-width="' + lw + '"/>';
    });
    var dots = '';
    var dotR = Math.min(gw, gh) * 0.006;
    var defaultDotColor = '#78716c';
    allCells.forEach(function (cell) {
      if (!cell.aps) return;
      cell.aps.forEach(function (ap) {
        var c = ap.location && ap.location.coord; if (!c) return;
        var dotColor = ap.color || defaultDotColor;
        dots += '<circle cx="' + c.x + '" cy="' + c.y + '" r="' + dotR + '" fill="' + WD.escAttr(dotColor) + '" stroke="#fff" stroke-width="1"/>';
      });
    });
    var labels = '';
    // Sized from the grid's own cell count, so a combined section does not
    // shrink every other label on the page.
    var nGrid = allCells.reduce(function (n, c) { return n + (c.members || 1); }, 0);
    var fontSize = Math.min(gw / (nGrid > 0 ? Math.sqrt(nGrid) : 1), gh / (nGrid > 0 ? Math.sqrt(nGrid) : 1)) * 0.4;
    /* Sized from the shorter cell edge, a letter on an 18:1 plan printed at
       4.5pt. Floored on the long edge like every other label on a map. */
    fontSize = Math.max(fontSize, Math.max(gw, gh) * MAP_FONT_FLOOR_FRAC);
    allCells.forEach(function (cell) {
      var cx = (cell.x0 + cell.x1) / 2, cy = (cell.y0 + cell.y1) / 2;
      var hasAps = nonEmptySet[cell.col + ',' + cell.row];
      labels += '<text x="' + cx + '" y="' + cy + '" text-anchor="middle" dominant-baseline="middle" class="rep-grid-label' + (hasAps ? '' : ' rep-grid-label--empty') + '" font-size="' + fontSize + '">'
        + WD.esc(cell.label || segCellLabel(cell.col, cell.row)) + '</text>';
    });
    return '<div class="rep-overview rep-seg-index">'
      + (floorHeading ? '<div class="rep-seg-floor">' + WD.esc(floorHeading) + '</div>' : '')
      + '<div class="rep-overview-plan" data-seg="1" data-orig-w="' + W + '" data-orig-h="' + H
      +   '" data-seg-x0="' + vx + '" data-seg-y0="' + vy + '" data-seg-x1="' + (vx + vW) + '" data-seg-y1="' + (vy + vH)
      +   '" style="--w:' + vW + ';--h:' + vH + '">'
      +   '<img src="' + url + '" alt="Floor plan section index">'
      +   '<svg viewBox="' + vx + ' ' + vy + ' ' + vW + ' ' + vH + '" preserveAspectRatio="none">' + lines + dots + labels + '</svg>'
      + '</div>'
      + '<div class="rep-overview-key">Section index — each labeled cell is detailed on its own page below.</div>'
      + '</div>';
  }

  /* The thumbnail is 90px wide at the plan's aspect, and no taller than
     1.1in - .rep-seg-locator in the stylesheet narrows it instead. Without
     the cap a tall building's thumbnail was 2in tall. */
  var KEY_PLAN_W_IN = 90 / 96;
  var KEY_PLAN_MAX_H_IN = 1.1;

  /* The Key Plan.

     Standard name, deliberately: a construction reader recognises "Key Plan"
     on sight and learns nothing from a label we invented. It is the companion
     to the match lines at the sheet edges - the match line answers "where does
     this join", the key plan answers "where am I in the building".

     It already shaded the current section. What it did not do was draw the
     others, so it told you which rectangle you were in without telling you
     what was next to it - which is most of what someone lost in a warehouse
     actually needs. Every section is now outlined and lettered, with this one
     filled. */
  function renderAntennaLocatorThumb(url, W, H, cell, cropBox, cells) {
    var cb = cropBox || { x: 0, y: 0, w: 1, h: 1 };
    var margin = Math.min(cb.w * W, cb.h * H) * 0.03;
    var vx = Math.max(0, cb.x * W - margin), vy = Math.max(0, cb.y * H - margin);
    var vW = Math.min(W - vx, cb.w * W + margin * 2), vH = Math.min(H - vy, cb.h * H + margin * 2);
    var lw = Math.min(vW, vH) * 0.008;

    var others = '';
    var all = cells || [];
    /* A letter is only worth printing if it prints at a size somebody can read.
       The thumbnail is under an inch across, so 5.5% of its short side was
       1 to 3pt - below what the rest of the report allows and unreadable on a
       real sheet. The size is now worked out in points: the letters are drawn
       at 6.5pt on paper, and a cell that cannot hold its letter at that size
       goes without one rather than getting a smaller letter. The highlighted
       cell is still filled, so the thumbnail locates the section either way. */
    var thumbWIn = Math.min(KEY_PLAN_W_IN, KEY_PLAN_MAX_H_IN * vW / vH);
    var labelAt = (6.5 / 72) / thumbWIn * vW;
    var showLabels = all.length > 1;
    all.forEach(function (c) {
      var isThis = (c.col === cell.col && c.row === cell.row);
      if (!isThis) {
        others += '<rect x="' + c.x0 + '" y="' + c.y0 + '" width="' + (c.x1 - c.x0)
          + '" height="' + (c.y1 - c.y0) + '" class="rep-seg-locator-other"'
          + ' stroke-width="' + (lw * 0.6) + '"/>';
      }
      var lbl = c.label || segCellLabel(c.col, c.row);
      var fitsCell = (c.x1 - c.x0) >= String(lbl).length * labelAt * 0.65
        && (c.y1 - c.y0) >= labelAt * 1.15;
      if (showLabels && fitsCell) {
        others += '<text x="' + ((c.x0 + c.x1) / 2) + '" y="' + ((c.y0 + c.y1) / 2)
          + '" class="rep-seg-locator-label' + (isThis ? ' is-here' : '') + '"'
          + ' font-size="' + labelAt + '" text-anchor="middle"'
          + ' dominant-baseline="central">' + WD.esc(lbl) + '</text>';
      }
    });

    /* The caption sits outside the framed thumbnail, not inside it: the frame
       carries aspect-ratio and overflow:hidden so the plan keeps its shape,
       and anything else put in there is clipped away without trace. */
    return '<div class="rep-seg-keyplan">'
      + '<div class="rep-seg-locator" style="--w:' + vW + ';--h:' + vH + '">'
      +   '<svg viewBox="' + vx + ' ' + vy + ' ' + vW + ' ' + vH + '">'
      +     '<image href="' + WD.escAttr(url) + '" x="0" y="0" width="' + W + '" height="' + H + '" preserveAspectRatio="none"/>'
      +     others
      +     '<rect x="' + cell.x0 + '" y="' + cell.y0 + '" width="' + (cell.x1 - cell.x0) + '" height="' + (cell.y1 - cell.y0)
      +     '" class="rep-seg-locator-rect" stroke-width="' + lw + '"/>'
      +   '</svg>'
      + '</div>'
      + '<div class="rep-seg-locator-caption">Key Plan</div>'
      + '</div>';
  }

  /* Match lines: the other half of the pair the Key Plan belongs to.

     The key plan answers "where am I in the building". A match line answers
     "where does this drawing continue", at the edge where the reader runs out
     of paper. Standard name, drawn dashed along the shared edge and labelled
     with the section that carries on - which is how someone follows a run of
     racking from sheet to sheet.

     Only edges that actually continue get one. A section with no APs is never
     given a page, so an edge onto an empty section leads nowhere and marking
     it would be a promise of a sheet that does not exist. The building
     perimeter gets nothing either, for the same reason. */
  /* Where the label goes, and why it is not on the drawing any more.

     It used to be SVG text inside the plan, sized `min(cellW, cellH) * 0.045`.
     Those are source-image pixels mapped onto the sheet, so the size came out
     at 4.5% of the printed plan on every sheet size - about 24pt on a Letter
     section - and it sat just inside the edge it marked. On the bottom edge
     that runs it straight through the AP markers and their labels, and an
     installer cannot read the AP identifiers underneath it, which is the one
     thing the sheet exists for.

     So: the dashed line stays exactly where it is, because it marks the real
     cut and is part of the drawing. The label is HTML in the gutter outside
     the image, set in points so it is the same size on every sheet. Nothing
     that is not part of the drawing gets painted over the drawing. */
  function matchLinesFor(cell, cells, cW, cH) {
    var empty = { svg: '', labels: '' };
    if (!cells || cells.length < 2) return empty;
    // Extent in grid cells. A combined section spans several, so one side can
    // meet more than one neighbour - and one neighbour can meet only part of
    // a side. Plain cells carry col/row alone and span exactly one.
    var ext = function (c) {
      return { c0: c.c0 != null ? c.c0 : c.col, c1: c.c1 != null ? c.c1 : c.col,
               r0: c.r0 != null ? c.r0 : c.row, r1: c.r1 != null ? c.r1 : c.row };
    };
    var me = ext(cell);
    var dash = Math.min(cW, cH) * 0.035;
    var sw = Math.min(cW, cH) * 0.006;
    var svg = '', labels = '';

    function neighbours(side) {
      return cells.filter(function (c) {
        if (c === cell || !(c.aps && c.aps.length)) return false;
        var o = ext(c);
        if (o.c0 === me.c0 && o.r0 === me.r0) return false;
        var rowsMeet = o.r0 <= me.r1 && o.r1 >= me.r0;
        var colsMeet = o.c0 <= me.c1 && o.c1 >= me.c0;
        if (side === 'right')  return rowsMeet && o.c0 === me.c1 + 1;
        if (side === 'left')   return rowsMeet && o.c1 === me.c0 - 1;
        if (side === 'bottom') return colsMeet && o.r0 === me.r1 + 1;
        return colsMeet && o.r1 === me.r0 - 1;
      });
    }

    function edge(side) {
      var ns = neighbours(side);
      if (!ns.length) return;
      ns.forEach(function (n) {
        var x1, y1, x2, y2;
        if (side === 'right' || side === 'left') {
          x1 = x2 = (side === 'right') ? cell.x1 : cell.x0;
          y1 = Math.max(cell.y0, n.y0); y2 = Math.min(cell.y1, n.y1);
        } else {
          y1 = y2 = (side === 'bottom') ? cell.y1 : cell.y0;
          x1 = Math.max(cell.x0, n.x0); x2 = Math.min(cell.x1, n.x1);
        }
        svg += '<line class="rep-matchline" x1="' + x1 + '" y1="' + y1
          + '" x2="' + x2 + '" y2="' + y2 + '" stroke-width="' + sw
          + '" stroke-dasharray="' + dash + ',' + (dash * 0.6) + '"/>';
      });
      labels += '<div class="rep-matchline-edge is-' + side + '">'
        + 'MATCH LINE \u2014 SECTION' + (ns.length > 1 ? 'S ' : ' ')
        + ns.map(function (n) {
            return WD.esc(n.label || segCellLabel(n.col, n.row));
          }).join(', ') + '</div>';
    }

    edge('right');
    edge('left');
    edge('bottom');
    edge('top');
    return { svg: svg, labels: labels };
  }

  function renderAntennaSegmentCell(url, W, H, cell, opts, ctx, keyHtml, cells) {
    var cW = cell.x1 - cell.x0, cH = cell.y1 - cell.y0;
    var bleed = Math.min(cW, cH) * 0.03;
    var vx = Math.max(0, cell.x0 - bleed), vy = Math.max(0, cell.y0 - bleed);
    var vx2 = Math.min(W, cell.x1 + bleed), vy2 = Math.min(H, cell.y1 + bleed);
    var vW = vx2 - vx, vH = vy2 - vy;
    var label = cell.label || segCellLabel(cell.col, cell.row);
    var match = matchLinesFor(cell, cells, cW, cH);
    var markers = buildAntennaMarkers(cell.aps, cW, cH, opts, ctx, cell) + match.svg;
    return '<div class="rep-overview rep-seg-cell">'
      + '<div class="rep-seg-cell-head">' + renderAntennaLocatorThumb(url, W, H, cell, opts.cropBox, cells)
      +   '<h3 class="rep-seg-cell-title">Section ' + WD.esc(label)
      +     (opts.floorName ? ' <span class="rep-seg-cell-floor">— ' + WD.esc(opts.floorName) + '</span>' : '')
      +     ' <span class="rep-seg-cell-count">— ' + cell.aps.length + ' AP' + (cell.aps.length === 1 ? '' : 's') + '</span></h3>'
      + '</div>'
      + '<div class="rep-seg-plan-wrap">'
      +   match.labels
      +   '<div class="rep-overview-plan" data-seg="1" data-orig-w="' + W + '" data-orig-h="' + H
      +     '" data-seg-x0="' + vx + '" data-seg-y0="' + vy + '" data-seg-x1="' + vx2 + '" data-seg-y1="' + vy2
      +     '" style="--w:' + vW + ';--h:' + vH + '">'
      +     '<img src="' + url + '" alt="Floor plan section ' + WD.escAttr(label) + '">'
      +     '<svg viewBox="' + vx + ' ' + vy + ' ' + vW + ' ' + vH + '" preserveAspectRatio="none">' + markers + '</svg>'
      +   '</div>'
      + '</div>'
      + (keyHtml ? '<div class="rep-overview-key">' + keyHtml + '</div>' : '')
      + '</div>';
  }

  /* A canvas that starts white. A floor plan can be transparent - a CAD plan
     is an SVG whose page is not painted - and both the crops below encode as
     JPEG, which has no alpha: an unpainted canvas turns every transparent
     pixel black, so the whole map printed as a black rectangle with the dark
     plan lines lost in it. PlanTrim (2.190.0) and Prep (2.191.2) fixed the same
     symptom by painting white underneath; this is the Report's copy of that. */
  function whiteCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d', {willReadFrequently: true});
    g.fillStyle = '#fff';
    g.fillRect(0, 0, w, h);
    return c;
  }

  function cropAntennaSegment(overlayEl) {
    sizeAntennaSegmentForPrint(overlayEl);
    if (overlayEl._segCropPromise) return overlayEl._segCropPromise;
    if (overlayEl.getAttribute('data-seg-cropped') === '1') return Promise.resolve();
    var img = overlayEl.querySelector('img');
    if (!img) return Promise.resolve();
    var W = parseFloat(overlayEl.getAttribute('data-orig-w'));
    var H = parseFloat(overlayEl.getAttribute('data-orig-h'));
    var x0 = parseFloat(overlayEl.getAttribute('data-seg-x0'));
    var y0 = parseFloat(overlayEl.getAttribute('data-seg-y0'));
    var x1 = parseFloat(overlayEl.getAttribute('data-seg-x1'));
    var y1 = parseFloat(overlayEl.getAttribute('data-seg-y1'));
    if (!W || !H) return Promise.resolve();

    overlayEl._segCropPromise = new Promise(function (resolve) {
      function ready() {
        try { doCrop(resolve); } catch (e) { console.error('segment crop', e); resolve(); }
      }
      if (img.complete && img.naturalWidth) ready();
      else { img.addEventListener('load', ready, {once: true});
             img.addEventListener('error', function () { resolve(); }, {once: true}); }
    });
    return overlayEl._segCropPromise;

    function doCrop(done) {
      var natW = img.naturalWidth, natH = img.naturalHeight;
      if (!natW || !natH) { done(); return; }
      var srcX = Math.max(0, Math.round(natW * x0 / W));
      var srcY = Math.max(0, Math.round(natH * y0 / H));
      var srcW = Math.min(natW - srcX, Math.max(1, Math.round(natW * (x1 - x0) / W)));
      var srcH = Math.min(natH - srcY, Math.max(1, Math.round(natH * (y1 - y0) / H)));
      var outScale = Math.min(2, 1800 / Math.max(srcW, srcH));
      var c = whiteCanvas(Math.max(1, Math.round(srcW * outScale)),
                          Math.max(1, Math.round(srcH * outScale)));
      c.getContext('2d').drawImage(img, srcX, srcY, srcW, srcH, 0, 0, c.width, c.height);
      c.toBlob(function (blob) {
        if (!blob) { done(); return; }
        var croppedUrl = URL.createObjectURL(blob);
        function settled() {
          overlayEl.setAttribute('data-seg-cropped', '1');
          done();
        }
        img.addEventListener('load', settled, {once: true});
        img.addEventListener('error', settled, {once: true});
        img.src = croppedUrl;
      }, 'image/jpeg', 0.9);
    }
  }

  function segOverlayRatio(overlayEl) {
    var x0 = parseFloat(overlayEl.getAttribute('data-seg-x0'));
    var y0 = parseFloat(overlayEl.getAttribute('data-seg-y0'));
    var x1 = parseFloat(overlayEl.getAttribute('data-seg-x1'));
    var y1 = parseFloat(overlayEl.getAttribute('data-seg-y1'));
    var ratio = (x1 - x0) / (y1 - y0);
    return (isFinite(ratio) && ratio > 0) ? ratio : 0;
  }

  /* How big one section map prints, in inches, on a sheet either way round.
     The one place the answer is worked out, so the Auto choice and the sizing
     it leads to cannot disagree. */
  function segPrintSizeIn(overlayEl, landscape) {
    var ratio = segOverlayRatio(overlayEl);
    if (!ratio) return null;
    /* Fit both US Letter and A4 portrait after the page chrome around the map,
       less the gutter the match line labels now sit in: .rep-seg-plan-wrap
       pads 0.26in at the sides and below and 0.16in above, and the plan has to
       give that back or the wrapper is wider than the sheet. */
    var maxWidthIn = 6.9;
    // The index page now carries the large floor header above the map, so it
    // has about 0.6in less to work with than it used to.
    var maxHeightIn = overlayEl.closest('.rep-seg-index') ? 7.13 : 7.48;
    /* A landscape sheet. These were fixed at the portrait figures, so
       turning a section page gave it an 11in-wide sheet and a map 6.9in wide
       in the middle of it.

       The height is built from what sits above and below the map, measured
       off a printed landscape sheet rather than carried over from portrait,
       whose figure has an inch of slack in it that a 7.45in-tall sheet cannot
       spare. The one part that varies is the Key Plan thumbnail. */
    var cellPage = overlayEl.closest('.rep-seg-cell');
    var above = cellPage
      ? SEG_HEAD_IN + keyPlanHeightIn(cellPage)
      : SEG_INDEX_HEAD_IN;
    var below = SEG_BELOW_IN + footerBelowIn(cellPage);
    if (landscape) {
      maxWidthIn = SHEET_H_IN - (SHEET_W_IN - maxWidthIn);
      maxHeightIn = SHEET_W_IN - above - below;
    } else {
      // Portrait keeps its long-standing figure, except where the header is
      // tall enough to push the map off the sheet - which on a tall building
      // put the header on one sheet and the map on the next.
      maxHeightIn = Math.min(maxHeightIn, SHEET_H_IN - above - below);
    }
    var widthIn = Math.min(maxWidthIn, maxHeightIn * ratio);
    return { w: widthIn, h: widthIn / ratio };
  }

  function sizeAntennaSegmentForPrint(overlayEl) {
    var size = segPrintSizeIn(overlayEl, !!overlayEl.closest('.is-landscape'));
    if (!size) return;
    overlayEl.style.setProperty('--print-w', size.w.toFixed(3) + 'in');
    overlayEl.style.setProperty('--print-h', size.h.toFixed(3) + 'in');
  }

  /* Auto, for a floor split into sections: the way round that prints the
     section maps bigger, by the same test a whole-floor map uses - turning
     the paper has to earn ROTATE_GAIN in scale. Every section of a floor
     shares one page setting, so it is decided on their combined area, and the
     index does not vote: it is one sheet of reference, the sections are what
     gets worked from. */
  function segmentedFloorWantsLandscape(page) {
    var overlays = page.querySelectorAll('.rep-seg-cell .rep-overview-plan[data-seg="1"]');
    var up = 0, turned = 0;
    for (var i = 0; i < overlays.length; i++) {
      var a = segPrintSizeIn(overlays[i], false), b = segPrintSizeIn(overlays[i], true);
      if (!a || !b) continue;
      up += a.w * a.h;
      turned += b.w * b.h;
    }
    return up > 0 && turned > up * ROTATE_GAIN * ROTATE_GAIN;
  }

  /* Measured on a printed Letter landscape section sheet, in inches from the
     top margin: the header row starts 0.24 down and the map 0.43 below the
     thumbnail's bottom edge (the caption and the match line gutter), so 0.67
     plus the thumbnail. The index page has a floor heading and a note
     instead, and its map starts 1.13 down. Below the map: the key line ends
     0.49 under it, and 0.3 is kept spare so a key that wraps to a second line
     still lands on the same sheet. */
  var SEG_HEAD_IN = 0.67;
  var SEG_INDEX_HEAD_IN = 1.13;
  var SEG_BELOW_IN = 0.8;
  /* The footer follows the last section of a floor, inside the same sheet, and
     0.8in is the key line and its spare - not the footer as well. On a map that
     is height-limited the footer did not fit, and one sheet per floor (pages
     7, 13, 19, 25 and 31 of a 41-page report) carried nothing but the running
     footer. The last section of a floor gives that room back; the others do
     not need it. The confidentiality line is a second row. */
  var SEG_FOOT_IN = 0.45;
  var SEG_FOOT_CONF_IN = 0.65;
  function footerBelowIn(cellPage) {
    var next = cellPage && cellPage.nextElementSibling;
    if (!next || !next.classList || !next.classList.contains('rep-doc-foot')) return 0;
    return next.querySelector('.rep-foot-conf') ? SEG_FOOT_CONF_IN : SEG_FOOT_IN;
  }
  function keyPlanHeightIn(cellPage) {
    var loc = cellPage.querySelector('.rep-seg-locator');
    if (!loc) return 0;
    var w = parseFloat(loc.style.getPropertyValue('--w'));
    var h = parseFloat(loc.style.getPropertyValue('--h'));
    return (w > 0 && h > 0) ? Math.min(KEY_PLAN_MAX_H_IN, KEY_PLAN_W_IN * h / w) : 0;
  }

  function applyAntennaSegmentCrop(host, opts) {
    if (!opts.segmented) return Promise.resolve();
    var overlays = host.querySelectorAll('.rep-overview-plan[data-seg="1"]');
    var pending = [];
    for (var i = 0; i < overlays.length; i++) pending.push(cropAntennaSegment(overlays[i]));
    return Promise.all(pending);
  }

  /* A printed report is on white paper whatever theme the screen is in.

     The app opens dark, and every colour the print stylesheet does not name is
     a dark-theme token: the BOM's procurement notes printed in pale grey on
     white (about 2.4:1) with the bold word in near-white (1.2:1), chips and
     stat cards came out in dark-theme colours, and a PDF saved with
     background graphics on had near-black margins on every sheet. Naming every
     colour for print is a list that is always one rule short, so the page
     simply is the light theme while it is being printed. The stored choice is
     never touched; the attribute goes back as soon as printing is done. */
  var themeBeforePrint = null;
  function lightThemeForPrint(on) {
    var root = document.documentElement;
    if (on) {
      if (themeBeforePrint === null) themeBeforePrint = root.getAttribute('data-theme') || '';
      root.setAttribute('data-theme', 'light');
    } else if (themeBeforePrint !== null) {
      if (themeBeforePrint) root.setAttribute('data-theme', themeBeforePrint);
      else root.removeAttribute('data-theme');
      themeBeforePrint = null;
    }
  }
  window.addEventListener('beforeprint', function () { lightThemeForPrint(true); });
  window.addEventListener('afterprint', function () { lightThemeForPrint(false); });

  /* Microsoft Print to PDF leaves the Save dialog's File name box empty, and
     a page cannot fill it: the name of a printer's output file belongs to
     Windows, not to the document. What the page can do is put the name on the
     clipboard at the moment Print is pressed, so it is one Ctrl+V away in any
     destination that does not offer it. Done before anything is awaited,
     because a clipboard write needs the click that started this to still be
     recent. Best effort: a refused write must never stop the print. */
  function copyDocNameForSaveDialog() {
    var name = document.title;
    try {
      if (!name || !navigator.clipboard || !navigator.clipboard.writeText) return;
      navigator.clipboard.writeText(name).then(function () {
        if (WD.toast) WD.toast('File name copied — paste it into the Save dialog with Ctrl+V');
      }, function () {});
    } catch (e) {}
  }
  window.copyDocNameForSaveDialog = copyDocNameForSaveDialog;

  window.printReport = async function () {
    syncDocTitle();
    copyDocNameForSaveDialog();
    var host = document.getElementById('reportCanvas');
    await applyAntennaSegmentCrop(host, collectOpts());
    var images = Array.prototype.slice.call(host.querySelectorAll('img'));
    await Promise.all(images.map(function (img) {
      if (img.complete) return Promise.resolve();
      return new Promise(function (resolve) {
        img.addEventListener('load', resolve, {once: true});
        img.addEventListener('error', resolve, {once: true});
      });
    }));
    window.print();
  };





  // ── AP Placement Map ──────────────────────────────────────────────────────
  // One floor, one page, the plan and the APs on it. Everything the other
  // placement reports add -- section grids, aiming cones, tables, audits -- is
  // deliberately absent unless asked for: this is the sheet that goes in a
  // folder or on a wall, and it has to survive being printed and read at arm's
  // length in a corridor.
  function renderPlacementFloorSection(fp, aps, opts, ctx, floorIdx) {
    var sorted = aps.slice().sort(function (a, b) {
      return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
    });
    var heading = fp.id === '_none' ? '' : segFloorHeading({
      floorNumber: floorNumberFor(fp),
      floorName: fp.name || 'Floor plan',
    });
    var count = sorted.length + ' AP' + (sorted.length === 1 ? '' : 's');
    var fid = WD.escAttr(fp.id);
    var out = '<section class="rep-floor-section rep-placement-page rep-oriented"'
      + ' data-floor-idx="' + (floorIdx % 5) + '"'
      + ' data-floor-id="' + fid + '"'
      + ' data-page-key="placement:' + fid + '" data-page-kind="plan">'
      + orientPickerHtml('placement:' + fp.id, opts)
      + '<div class="rep-placement-sheet">';
    if (heading) {
      /* The floor's name goes in the sub-line only when the heading is not
         already it. With no storey number the heading IS the name, and it was
         printed twice - which on a long CAD sheet title wrapped both and
         pushed the footer onto a sheet of its own. referencePageHead has the
         same rule. */
      var subBits = [];
      if (fp.name && fp.name !== heading) subBits.push(fp.name);
      subBits.push(count);
      out += '<div class="rep-seg-floor rep-placement-head">' + WD.esc(heading)
        + '<span class="rep-placement-sub">' + WD.esc(subBits.join(' · ')) + '</span></div>';
    } else {
      out += '<h2 class="rep-floor-title">' + WD.esc(fp.name || 'Floor plan') + '</h2>';
    }
    out += (fp.id !== '_none')
      ? renderAntennaOverview(fp, sorted, opts, ctx, placementKeyHtml(opts, sorted), !!heading)
      : '<div class="rep-empty-small">No floor plan assigned to these APs.</div>';
    out += renderReportFooter(opts, ctx);
    return out + '</div></section>';
  }

  /* Orientation belongs to a page, not to a floor.

     It started on the placement map, keyed by floor id, because that was the
     only page that could want turning. Every page can want it: a thirteen-
     column table wants landscape on a sheet where the map beside it wants
     portrait. So the key is now whatever identifies the page - "cover",
     "loc-table", "key:<floor>", "placement:<floor>" - and the map is the same
     map, which is why settings saved before this still load. */
  function pageOrientMode(pageKey, opts) {
    var map = opts && opts.pageOrient;
    if (sheetsFollowTheDialog()) return documentOrientMode(map);
    return (map && map[pageKey]) || 'auto';
  }

  /* Firefox 158 to 160 cannot turn one sheet and not the next.

     Its PDF writer (print.experimental.skpdf, on by default from 158) puts
     every sheet on the paper the print dialog names and ignores @page size,
     named pages included. Measured by printing the real Placement Map through
     Firefox's own print path: pages laid out landscape came out on portrait
     Letter, with the right-hand side of each cut off. Chrome and Edge honour
     the sizes and are unaffected, and Firefox 157 did too - which is why every
     earlier check was green.

     v2.235.3 saw Firefox 158 ignore @page and took it for a WebDriver quirk,
     so the check stopped measuring Firefox rather than the report stopped
     being cut off. It was not a quirk: Save to PDF does the same.

     So where the sheet cannot follow the page, the page follows the sheet:
     one orientation for the whole document, no named @page rules (the class
     below switches them off), and the print dialog's Orientation decides the
     paper. The layout can then never be wider than the sheet it lands on.

     Firefox 161 ships with that writer switched off again, and named pages
     print as asked: measured through its own print path, mixed orientations
     and all. So the range is closed. 160.0.1 turns pages too, but the user
     agent does not say which 160 it is, and 159 and 160.0 were not measured:
     all are treated as 158, which costs a choice rather than a cut-off page.
     `test_firefox_sheets_follow_the_dialog.py` compares this answer with what
     the running Firefox does, so a later version that changes its mind turns
     the suite red.

     The override exists for tests, which need this path in a browser that is
     not one of those. */
  function sheetsFollowTheDialog() {
    if (typeof window.repSheetsFollowDialog === 'boolean') return window.repSheetsFollowDialog;
    var m = /\bFirefox\/(\d+)/.exec((navigator && navigator.userAgent) || '');
    var version = m ? parseInt(m[1], 10) : 0;
    return version >= 158 && version < 161;
  }
  window.sheetsFollowTheDialog = sheetsFollowTheDialog;

  /* The one orientation the document prints in, where there is only one.
     Landscape only when more pages were turned to it than were kept upright,
     so a map saved from the days of per-page turning decides by majority and
     a document nobody has touched is portrait, which every dialog opens on. */
  function documentOrientMode(map) {
    var land = 0, port = 0;
    for (var k in (map || {})) {
      if (map[k] === 'landscape') land++;
      else if (map[k] === 'portrait') port++;
    }
    return land > port ? 'landscape' : 'portrait';
  }

  /* Said once, on the html element, so the print stylesheet can switch the
     named pages off without a second copy of the rule. */
  function markSheetPolicy() {
    document.documentElement.classList.toggle('wd-sheet-follows-dialog', sheetsFollowTheDialog());
  }
  markSheetPolicy();
  window.markSheetPolicy = markSheetPolicy;
  var floorOrientMode = pageOrientMode;   // the name the placement map used

  /* What a page wants when nobody has said. Decided per page type, because the
     question is different for each: a plan asks which way round it prints
     bigger, a table asks whether its columns fit across a portrait sheet.

     Anything not listed stays portrait, which is the safe default - a page that
     fitted before this change still fits. */
  // The printable width of a portrait sheet, in CSS pixels at 96 per inch.
  // Same figure the plan sizing uses, expressed in the units a DOM measurement
  // comes back in. Read through a function because SHEET_W_IN is declared
  // further down the file: computing it here at load time would take the
  // hoisted `undefined` and quietly give NaN, and every comparison against a
  // NaN is false, so every table would have come out portrait and looked
  // deliberate.
  function portraitContentPx() { return SHEET_W_IN * 96; }
  // Turning the paper costs the reader something, so a table has to be
  // properly over the line rather than a few pixels over it.
  var TABLE_TURN_MARGIN = 1.08;
  // Used only when the table cannot be measured - a rough stand-in, not the
  // rule.
  var WIDE_TABLE_COLUMNS = 9;

  /* How wide the table wants to be, with nothing squeezing it.

     Measuring it where it sits answers the wrong question: on screen the
     report is about 900px across and a printed portrait sheet is about 715,
     so a table that looks comfortable is not necessarily one that fits. What
     matters is the width the content asks for, which is what max-content
     reports, measured off-screen so the reader sees nothing. */
  function naturalTableWidth(table) {
    if (!table || !table.cloneNode) return 0;
    var probe = document.createElement('div');
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;' +
      'width:max-content;visibility:hidden;pointer-events:none';
    var copy = table.cloneNode(true);
    // The print stylesheet fixes the layout and sets column widths; neither
    // says anything about what the text actually needs.
    copy.style.tableLayout = 'auto';
    copy.style.width = 'max-content';
    var cg = copy.querySelector('colgroup');
    if (cg) cg.remove();
    probe.appendChild(copy);
    document.body.appendChild(probe);
    var w = 0;
    try { w = copy.getBoundingClientRect().width || copy.scrollWidth || 0; }
    catch (e) { w = 0; }
    probe.remove();
    return w;
  }

  function autoOrientationFor(page) {
    var kind = page.getAttribute('data-page-kind') || '';

    if (kind === 'plan') return null;      // the plan pass below decides
    if (kind === 'cover') return null;     // follows the rest - orientCover

    if (kind === 'table') {
      var table = page.querySelector('table');
      /* The notes table wraps its text, so its max-content width is the
         length of the longest note on one line, not what it needs. One long
         note turned the whole AP Notes page landscape. It always fits across
         a portrait sheet. */
      if (table && table.classList && table.classList.contains('rep-notes-table')) return 'portrait';
      var natural = naturalTableWidth(table);
      if (natural > 0) {
        // Two narrow columns of short values want portrait however many rows
        // they run to; thirteen columns of AP detail want the long edge.
        return natural > portraitContentPx() * TABLE_TURN_MARGIN
          ? 'landscape' : 'portrait';
      }
      var head = page.querySelector('thead tr');
      var cols = head ? head.children.length : 0;
      return cols >= WIDE_TABLE_COLUMNS ? 'landscape' : 'portrait';
    }
    return 'portrait';
  }

  function orientPickerHtml(fpId, opts) {
    var mode = pageOrientMode(fpId, opts);
    var btn = function (val, label) {
      return '<button type="button" class="rep-orient-btn' + (mode === val ? ' is-on' : '') + '"'
        + ' data-action="call" data-fn="setPageOrient" data-arg="' + WD.escAttr(fpId) + '" data-arg2="' + WD.escAttr(val) + '">' + label + '</button>';
    };
    /* "Match all pages to this" is here because it is the correct thing to do
        in a browser that cannot mix, and because doing it by hand across a
        dozen pages is what he ended up doing.

        Mixing orientations within one document is driven by named @page rules.
        Chrome, Edge and Firefox honour them - measured by printing the real
        report from each and reading the sheet sizes back out of the PDF
        (tests/test_report_first_sheet_orientation_browser.py). Firefox's
        portrait first sheet was whitespace beside hidden elements, not the
        named pages; see dropPrintWhitespace. */
    return '<div class="rep-orient noprint" data-for="' + WD.escAttr(fpId) + '">'
      + '<span class="rep-orient-label">Page</span>'
      + btn('auto', 'Auto') + btn('portrait', 'Portrait') + btn('landscape', 'Landscape')
      + '<span class="rep-orient-now"></span>'
      + '<button type="button" class="rep-orient-all"'
      +   ' data-action="call" data-fn="matchAllPageOrient" data-arg="' + WD.escAttr(fpId) + '"'
      +   ' title="Give every page in this report the orientation this one is using.'
      +   ' Mixing portrait and landscape in one document works in Chrome and'
      +   ' Edge, and in Firefox except 158 to 160, which print one way round.'
      +   ' Use this to put the whole report one way round.">'
      +   'Match all pages</button>'
      + '</div>';
  }

  /* Every orientable page in the report takes the orientation this one has
     resolved to. "Auto" is deliberately resolved first rather than copied: the
     point is that every page ends up the same way round, and copying "auto"
     would leave each page free to decide differently again. */
  /* The opening of one floor's map sheet, for every report that draws a plan.

     Placement fitted its plans to the sheet and the other reports did not: a
     map is as wide as the page and as tall as its aspect makes it, so any plan
     taller than about 1.25:1 ran off the bottom of the sheet - markers 22 to
     24 of a floor were simply never printed - and a 600 x 6000 plan spread
     over nine sheets with the heading on one and the key on the last.
     Placement's own class does the fitting (sizePlacementPlansForPrint) and
     brings the Auto / Portrait / Landscape picker with it, so a report whose
     sheet is a plan takes the same markup rather than a second fitting rule. */
  function planPageOpen(kind, fpId, opts, extraClass) {
    var key = kind + ':' + fpId;
    return '<section class="rep-floor-section rep-placement-page rep-oriented'
      + (extraClass ? ' ' + extraClass : '') + '"'
      + ' data-floor-id="' + WD.escAttr(fpId) + '"'
      + ' data-page-key="' + WD.escAttr(key) + '" data-page-kind="plan">'
      + orientPickerHtml(key, opts);
  }

  /* Sizes every plan sheet and turns the ones that want turning, then lets the
     cover follow. The one postRender every plan-per-floor report shares. */
  function fitPlanPages(host, opts) {
    applyPageOrientation(host, opts);
    sizePlacementPlansForPrint(host, opts);
  }

  window.matchAllPageOrient = function (fpId) {
    var host = document.getElementById('reportCanvas');
    if (!host) return;
    var src = host.querySelector('[data-page-key="' + fpId + '"]');
    var mode = pageOrientMode(fpId, currentOpts);
    if (mode === 'auto') {
      mode = (src && src.classList.contains('is-landscape')) ? 'landscape' : 'portrait';
    }
    if (!currentOpts.pageOrient) currentOpts.pageOrient = {};
    var keys = host.querySelectorAll('[data-page-key]');
    for (var i = 0; i < keys.length; i++) {
      currentOpts.pageOrient[keys[i].getAttribute('data-page-key')] = mode;
    }
    sizePlacementPlansForPrint(host, currentOpts);
    applyPageOrientation(host, currentOpts);
    resizeSegmentsForPrint(host);
    persistPageOrient();
    configureDirty = true;
    var n = keys.length;
    showToast('All ' + n + ' page' + (n === 1 ? '' : 's') + ' set to ' + mode, 'success');
    // The buttons on every other picker are now wrong.
    var pickers = host.querySelectorAll('.rep-orient');
    for (var p = 0; p < pickers.length; p++) {
      var btns = pickers[p].querySelectorAll('.rep-orient-btn');
      for (var b = 0; b < btns.length; b++) {
        btns[b].classList.toggle('is-on', btns[b].textContent.toLowerCase() === mode);
      }
    }
  };

  window.setPageOrient = function (fpId, mode) {
    if (!currentOpts.pageOrient) currentOpts.pageOrient = {};
    currentOpts.pageOrient[fpId] = mode;
    var host = document.getElementById('reportCanvas');
    if (!host) return;
    if (sheetsFollowTheDialog()) {
      // There is one orientation for the whole document here, so a choice on
      // one page is a choice on all of them.
      var every = host.querySelectorAll('[data-page-key]');
      for (var e = 0; e < every.length; e++) {
        currentOpts.pageOrient[every[e].getAttribute('data-page-key')] = mode;
      }
      // Every other picker on the page now says the wrong thing.
      var shown = documentOrientMode(currentOpts.pageOrient);
      var all = host.querySelectorAll('.rep-orient-btn');
      for (var a = 0; a < all.length; a++) {
        all[a].classList.toggle('is-on', all[a].textContent.toLowerCase() === shown);
      }
    }
    var picker = host.querySelector('.rep-orient[data-for="' + fpId + '"]');
    if (picker) {
      var btns = picker.querySelectorAll('.rep-orient-btn');
      for (var i = 0; i < btns.length; i++) {
        btns[i].classList.toggle('is-on', btns[i].textContent.toLowerCase() === mode);
      }
    }
    // Sizing is the only thing orientation changes, so recompute rather than
    // rebuilding the report and losing the reader's scroll position.
    sizePlacementPlansForPrint(host, currentOpts);
    applyPageOrientation(host, currentOpts);
    resizeSegmentsForPrint(host);
    persistPageOrient();
    configureDirty = true;
  };
  window.setFloorOrient = window.setPageOrient;   // the older name

  /* Kept with the rest of the report settings so a document that needed one
     portrait page in a landscape run does not need setting up again next time.
     Failing to save is not worth interrupting anyone over. */
  /* Through pushSettings, so the patch envelope is applied in one place.

     This used to post { report: {...} } directly. The server reads
     d.get("patch", {}), so it merged an empty dict: the save succeeded, ok
     came back, nothing was written, and nothing complained. Every per-page
     orientation choice was therefore lost at the end of the session, which
     looked exactly like the orientation feature not working - and no amount
     of checking it inside one session would have shown it. */
  var _orientSaveTimer = null;
  function persistPageOrient() {
    if (!settingsAvailable) return;
    /* Coalesced, because "Match all pages" changes a dozen at once and each
       change used to post its own save.

       Saving is read-modify-write on one file with no lock, so concurrent
       posts race and the last writer wins - carrying whatever map it read,
       which need not be the newest. Setting four pages in quick succession
       reliably stored three. One trailing save per burst removes the race at
       the only place that creates it, and it always carries the final map. */
    clearTimeout(_orientSaveTimer);
    _orientSaveTimer = setTimeout(function () {
      pushSettings({ page_orient: currentOpts.pageOrient || {} })
        .catch(function () {});
    }, 350);
  }

  /* Turn every page that has an opinion, then let the plan pass size the maps
     inside whichever way round they ended up. */
  /* Every sheet of a report is a page the reader can turn.

     Only the maps, the AP tables and the notes carried a page key; a BOM's
     tables, the Summary, the Coverage legend, the Design Review's findings and
     the Interference summary carried none. They always printed portrait, the
     per-page picker was not offered on them, and "Match all pages" went
     straight past them - so "all landscape" left a report of portrait sheets
     between landscape ones. Each top-level section without a key gets one
     here, named for its heading so a choice made for it is remembered, a
     picker, and a kind: a table measures itself on Auto and turns when it
     will not fit across a portrait sheet, anything else stays portrait. */
  function keyEveryPage(host, opts) {
    var reportId = currentReportId || 'report';
    var used = {};
    for (var i = 0; i < host.children.length; i++) {
      var sec = host.children[i];
      if (sec.tagName !== 'SECTION') continue;
      var existing = sec.getAttribute('data-page-key');
      if (existing) { used[existing] = true; continue; }
    }
    for (var j = 0; j < host.children.length; j++) {
      var s2 = host.children[j];
      if (s2.tagName !== 'SECTION' || s2.getAttribute('data-page-key')) continue;
      var heading = s2.querySelector('.rep-floor-title');
      // Letters only: a count in the heading ("(21)") must not rename the page.
      var slug = String((heading && heading.textContent) || '').toLowerCase()
        .replace(/[^a-z]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || ('page-' + j);
      var key = 'sec:' + reportId + ':' + slug, n = 1;
      while (used[key]) key = 'sec:' + reportId + ':' + slug + '-' + (++n);
      used[key] = true;
      s2.classList.add('rep-oriented');
      s2.setAttribute('data-page-key', key);
      s2.setAttribute('data-page-kind', s2.querySelector('table') ? 'table' : 'text');
      s2.insertAdjacentHTML('afterbegin', orientPickerHtml(key, opts));
    }
  }

  function applyPageOrientation(host, opts) {
    keyEveryPage(host, opts);
    var pages = host.querySelectorAll('[data-page-key]');
    for (var i = 0; i < pages.length; i++) {
      var page = pages[i];
      var mode = pageOrientMode(page.getAttribute('data-page-key'), opts || {});
      var want = mode === 'auto' ? autoOrientationFor(page) : mode;
      if (want === null) continue;         // a plan; sized separately
      page.classList.toggle('is-landscape', want === 'landscape');
      var now = page.querySelector('.rep-orient-now');
      if (now) now.textContent = (mode === 'auto' ? 'auto \u2192 ' : '') + want;
    }
    orientCover(host, opts);
    seatFooter(host);
  }

  /* The closing credit line prints on the last page, not after it.

     It sits outside every section, on the document's own page - always the
     portrait one. After a landscape last page (the AP Notes pages are one)
     that is a change of named page, so the browser starts a new sheet for one
     line of text: a portrait sheet with nothing on it but the footer, at the
     end of a BOM, Summary, Coverage or Aim sheet. Inside the last section it
     takes that section's page, whichever way round it is turned. */
  function seatFooter(host) {
    // The document's own footer is a direct child of the canvas. A page can
    // carry its own footer inside it (the notes pages do), which is not this.
    var foot = null;
    for (var i = host.children.length - 1; i >= 0 && !foot; i--) {
      var kid = host.children[i];
      if (kid.tagName === 'FOOTER' && kid.classList.contains('rep-doc-foot')) foot = kid;
    }
    if (!foot) return;                                      // none, or already seated
    var prev = foot.previousElementSibling;
    if (!prev || !prev.classList.contains('rep-oriented')) return;
    /* The AP notes pages and the AP label pages end with this same footer, so
       seating a second one under them printed the line twice on the last
       sheet. Every report's footer is the one renderReportFooter writes, so a
       page that already has it needs no other. */
    var last = prev.lastElementChild;
    if (last && last.tagName === 'FOOTER' && last.classList.contains('rep-doc-foot')) {
      foot.remove();
      return;
    }
    prev.appendChild(foot);
  }

  /* The cover follows the report.

     It has nothing of its own that needs one shape or the other, so on Auto
     it used to be decided by the fallthrough - portrait, always - and a set
     of landscape maps opened on one upright sheet. It never carried a page
     key either, so even "Match all pages" went straight past it.

     On Auto it now takes the way round most of the report's sheets print.
     Sheets, not pages: a floor split into eight sections is eight landscape
     sheets and one element, and counting elements would let a single
     portrait compass page outvote them. A tie goes to the page printed
     straight after the cover, which is the one it is bound against. Set by
     hand it is like any other page. */
  function orientCover(host, opts) {
    var cover = host.querySelector('[data-page-kind="cover"]');
    if (!cover) return;
    var mode = pageOrientMode('cover', opts || {});
    var want = mode;
    if (mode === 'auto') {
      /* Every sheet votes, not only the ones that carry a page key. Most of a
         report's tables and maps carry none and always print portrait, so
         counting only keyed pages let a single landscape AP Notes page - the
         only keyed one in a BOM, Summary or Coverage report - turn the cover
         landscape in front of five portrait sheets. */
      var pages = [];
      var keyed = host.querySelectorAll('[data-page-key]');
      for (var k = 0; k < keyed.length; k++) pages.push(keyed[k]);
      for (var c = 0; c < host.children.length; c++) {
        var kid = host.children[c];
        if (kid.tagName === 'SECTION' && pages.indexOf(kid) === -1) pages.push(kid);
      }
      // Document order, so a tie still goes to the sheet bound against the cover.
      pages.sort(function (a, b) {
        return (a.compareDocumentPosition(b) & 4) ? -1 : 1;
      });
      var land = 0, port = 0, first = null;
      for (var i = 0; i < pages.length; i++) {
        var pg = pages[i];
        if (pg === cover) continue;
        var isLand = pg.classList.contains('is-landscape');
        if (first === null) first = isLand;
        var sheets = 1 + pg.querySelectorAll('.rep-seg-cell').length;
        if (isLand) land += sheets; else port += sheets;
      }
      want = (land > port || (land === port && first)) ? 'landscape' : 'portrait';
    }
    cover.classList.toggle('is-landscape', want === 'landscape');
    var now = cover.querySelector('.rep-orient-now');
    if (now) now.textContent = (mode === 'auto' ? 'auto \u2192 ' : '') + want;
  }

  // Section sheets are sized for the sheet they land on, so turning the page
  // has to size them again.
  function resizeSegmentsForPrint(host) {
    var overlays = host.querySelectorAll('.rep-overview-plan[data-seg="1"]');
    for (var i = 0; i < overlays.length; i++) sizeAntennaSegmentForPrint(overlays[i]);
  }

  function placementKeyHtml(opts, aps) {
    var bits = [keySwatch('omni', aps) + ' Access point'];
    if (opts.showCones) bits.push(keySwatch('dir', aps) + ' Directional cone shows aim');
    /* A bare "C-4" under an AP number means nothing to a reader who was not
       there when the option was ticked, so the key says what it is - and
       only on a floor where one is actually printed. */
    if (opts.labelGrid) {
      var example = '';
      (aps || []).some(function (ap) { example = gridRefForAp(ap); return !!example; });
      if (example) {
        bits.push('<b>' + WD.esc(example) + '</b> under a number: the nearest column-grid intersection');
      }
    }
    return bits.join(' &nbsp;·&nbsp; ');
  }

  /* Split a structured AP name into labelled segments, but only when it
     really is one.

     This read the Labeler's old fixed CLLI / Building / Floor / Suite fields.
     Those stopped being written when the Labeler moved to a draggable segment
     list, so pat.clli and friends have been undefined ever since and this
     could never match a five-part name - the Naming scheme header simply
     stopped appearing, silently, for everyone on the current version.

     It reads the segment list now, which is what the Labeler actually saves:
     an ordered run of text / floor / counter parts. A name is still only
     annotated when it genuinely matches - same separator, same count, fixed
     parts equal to what was saved, a number where the counter goes - and
     anything else returns null rather than guessing at a name that came from
     somewhere else. */
  function structuredSegments(name, pat) {
    if (!name || !pat || !pat.segments || !pat.segments.length) return null;
    var sep = pat.sepS || '-';
    if (sep.length !== 1) return null;
    var parts = String(name).split(sep);
    // A text segment with no value contributes nothing to the built name.
    var segs = pat.segments.filter(function (sg) {
      return !(sg.type === 'text' && !sg.value);
    });
    if (parts.length !== segs.length) return null;

    var out = [];
    for (var i = 0; i < segs.length; i++) {
      var part = parts[i], sg = segs[i];
      if (sg.type === 'text') {
        if (part !== sg.value) return null;
        out.push({ label: '', value: part });
      } else if (sg.type === 'floor') {
        // A fixed floor override has to match exactly; an automatic one only
        // has to look like a floor.
        if (sg.value) { if (part !== sg.value) return null; }
        else if (!/^[0-9A-Za-z]+$/.test(part)) return null;
        out.push({ label: 'Floor', value: part });
      } else {
        var tag = sg.tag || '';
        var tagRe = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (tag && !new RegExp('^' + tagRe + '\\d+', 'i').test(part)) return null;
        if (!tag && !/^\d+$/.test(part)) return null;
        out.push({ label: 'AP', value: part });
      }
    }
    return out;
  }

  // Compact markers are the reason this page exists: the plan shows "01" and
  // the installer needs the name that goes with it.
  function markersAreCompact(aps, opts) {
    if (opts.shortLabels === false) return false;
    return aps.some(function (ap) {
      var full = apLabel(ap, 'full');
      var short = apLabel(ap, 'short');
      return short && full && short !== full;
    });
  }

  function wantsNameKey(aps, opts) {
    var mode = opts.nameKey || 'auto';
    if (mode === 'never') return false;
    if (mode === 'always') return true;
    return markersAreCompact(aps, opts);
  }

  /* One page per floor, in the same order and with the same heading as the map
     it belongs to. Names are never shortened or wrapped here - the installer
     copies them onto a physical label - so the column is sized for the longest
     name on the floor and the page scrolls to two columns rather than
     squeezing one. */
  /* A reference page names itself first, then says which floor it belongs to.

     Both of these pages used to take the floor heading as their title, which
     on a plan with no floor number resolves to the floor's own name - printed
     at 30px as if it were the page title, then repeated in the line beneath,
     while nothing on the page said what the page actually was. The compass
     reference gets this right: a descriptive title in .rep-floor-title, and
     that is the treatment these now share. */
  function referencePageHead(title, fp, countText) {
    var heading = fp.id === '_none' ? '' : segFloorHeading({
      floorNumber: floorNumberFor(fp),
      floorName: fp.name || 'Floor plan',
    });
    var bits = [];
    if (heading) bits.push(heading);
    // Only add the floor name when the heading is not already it.
    if (fp.name && fp.name !== heading) bits.push(fp.name);
    if (countText) bits.push(countText);
    return '<h2 class="rep-floor-title">' + WD.esc(title) + '</h2>'
      + (bits.length
          ? '<p class="rep-ref-sub">' + WD.esc(bits.join(' · ')) + '</p>'
          : '');
  }

  /* Half a landscape sheet, less the number column and the gap, is about
     4in; the names print in 9pt monospace at 0.075in a character. 44
     characters leaves a margin for the padding and a heavier face. */
  var KEY_PAIR_MAX_CHARS = 44;

  function renderApNameKeySection(fp, aps, opts, ctx, floorIdx) {
    var sorted = aps.slice().sort(function (a, b) {
      return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
    });
    var count = sorted.length + ' AP' + (sorted.length === 1 ? '' : 's');

    var sample = null;
    for (var i = 0; i < sorted.length && !sample; i++) {
      sample = structuredSegments(sorted[i].name, labelerPattern);
    }
    var scheme = '';
    if (sample) {
      scheme = '<div class="rep-key-scheme"><div class="rep-key-scheme-lbl">Naming scheme</div>'
        + '<div class="rep-key-scheme-row">'
        /* The separator is whatever the Labeler used, not always a hyphen.
           And only the segments we can actually name are labelled: the
           Labeler has no name for a text segment, so captioning three of them
           "Text" says nothing and reads as noise. The value is the point. */
        + sample.map(function (seg, k) {
            var sep = (labelerPattern && labelerPattern.sepS) || '-';
            return (k ? '<span class="rep-key-sep">' + WD.esc(sep) + '</span>' : '')
              + '<span class="rep-key-seg"><b>' + WD.esc(seg.value) + '</b>'
              + (seg.label ? '<i>' + WD.esc(seg.label) + '</i>' : '')
              + '</span>';
          }).join('')
        + '</div></div>';
    }

    var longest = 0;
    var rows = sorted.map(function (ap) {
      var num = apLabel(ap, 'short');
      var full = apLabel(ap, 'full') || '(unnamed)';
      longest = Math.max(longest, String(full).length);
      return '<tr><td class="rep-key-num">' + WD.esc(num) + '</td>'
        + '<td class="rep-key-name">' + WD.esc(full) + '</td></tr>';
    }).join('');
    /* On a landscape sheet the list runs in two columns side by side - one
       narrow list down the left of a 10in sheet ran the footer onto a sheet
       of its own at 24 names. Only where every name fits half the sheet: a
       name is never wrapped, so one that did not fit would print across the
       column beside it. The class is harmless in portrait; the print
       stylesheet only acts on it once the page is turned. */
    var pairs = longest <= KEY_PAIR_MAX_CHARS;

    var out = '<section class="rep-floor-section rep-key-page rep-oriented"'
      + ' data-page-key="key:' + WD.escAttr(fp.id) + '" data-page-kind="table"'
      + ' data-floor-idx="' + (floorIdx % 5) + '">'
      + orientPickerHtml('key:' + fp.id, opts)
      + referencePageHead('AP Labels', fp, count);
    out += '<p class="rep-key-intro">The plan shows the number. Write the full name on the label.</p>'
      + scheme
      + (pairs
          ? '<div class="rep-key-pairs-head" aria-hidden="true">'
            + '<span class="rep-key-num">#</span><span>Full AP name</span>'
            + '<span class="rep-key-num">#</span><span>Full AP name</span></div>'
          : '')
      + '<table class="rep-key-table' + (pairs ? ' rep-key-table--pairs' : '') + '"><thead><tr>'
      + '<th class="rep-key-num">#</th><th>Full AP name</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>'
      + renderReportFooter(opts, ctx);
    return out + '</section>';
  }

  /* ── AP notes pages ────────────────────────────────────────────────────
     Notes an engineer typed on site against an AP. They exist in the project
     and had no way out of it, which is the whole reason this page exists.

     Text only, deliberately. A note carrying an image is still listed - with
     its text if it has any, and a marker saying an image is attached - because
     silently dropping a note is how an installer misses the one that mattered.
     The image itself is not rendered and no layout path exists for one. */
  function notesForAp(ap, ctx) {
    var store = (ctx.proj && ctx.proj.notes) || {};
    var ids = (ap && ap.noteIds) || [];
    var out = [];
    for (var i = 0; i < ids.length; i++) {
      var n = store[ids[i]];
      if (!n) continue;                       // dangling id: nothing to show
      var text = String(n.text == null ? '' : n.text).trim();
      var images = (n.imageIds || []).length;
      if (!text && !images) continue;         // an empty note is not a note
      out.push({ text: text, images: images });
    }
    return out;
  }

  function apsWithNotes(aps, ctx) {
    return aps.filter(function (ap) { return notesForAp(ap, ctx).length > 0; });
  }

  /* Auto / Always / Never, the same shape the compass and label-reference
     pages use. It was a checkbox until v2.98.8, so a saved default is still a
     boolean for anyone who set one: false is the person who deliberately
     turned notes off and must keep getting no notes pages, true is the person
     who turned them on. Reading those as 'auto' would put site notes into a
     deliverable for someone who had switched them off, which is the one
     mistake this option exists to avoid. */
  function apNotesMode(opts) {
    var v = (opts || {}).apNotes;
    if (v === true) return 'always';
    if (v === false) return 'never';
    return v || 'auto';
  }

  function wantsApNotes(aps, opts, ctx) {
    var mode = apNotesMode(opts);
    if (mode === 'never') return false;
    if (mode === 'always') return true;
    return apsWithNotes(aps, ctx).length > 0;
  }

  /* Every report can carry the notes pages, so the per-floor loop lives here
     rather than being copied into each renderer. A floor with no notes
     contributes nothing, so "always" on a project without notes is simply an
     empty answer rather than a page saying nothing. */
  function apNotesPages(aps, opts, ctx) {
    if (!wantsApNotes(aps, opts, ctx)) return '';
    var byFloor = groupApsByFloor(aps, ctx);
    var out = '';
    var idx = 0;
    sortedFloorOrder(byFloor).forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      var sec = renderApNotesSection(fp, floorAps, opts, ctx, idx);
      if (sec) { out += sec; idx++; }
    });
    return out;
  }

  /* One page per floor, same order and same heading as the map it belongs to,
     so a note sits with the plan it was written on. */
  function renderApNotesSection(fp, aps, opts, ctx, floorIdx) {
    var withNotes = apsWithNotes(aps, ctx);
    if (!withNotes.length) return '';

    var sorted = withNotes.slice().sort(function (a, b) {
      return String(apLabel(a, 'full')).localeCompare(String(apLabel(b, 'full')),
        undefined, { numeric: true, sensitivity: 'base' });
    });

    var count = withNotes.length + (withNotes.length === 1 ? ' AP with notes' : ' APs with notes');

    var rows = sorted.map(function (ap) {
      var items = notesForAp(ap, ctx).map(function (n) {
        var body = n.text
          ? '<span class="rep-note-text">' + WD.esc(n.text) + '</span>'
          : '<span class="rep-note-empty">No text on this note.</span>';
        var flag = n.images
          ? '<span class="rep-note-img">Image attached'
            + (n.images > 1 ? ' ×' + n.images : '')
            + ' — not shown in this report</span>'
          : '';
        return '<li class="rep-note-item">' + body + flag + '</li>';
      }).join('');
      return '<tr>'
        + '<td class="rep-note-ap">' + WD.esc(apLabel(ap, 'full') || '(unnamed)') + '</td>'
        + '<td class="rep-note-body"><ul class="rep-note-list">' + items + '</ul></td>'
        + '</tr>';
    }).join('');

    var out = '<section class="rep-floor-section rep-notes-page rep-oriented"'
      + ' data-page-key="notes:' + WD.escAttr(fp.id) + '" data-page-kind="table"'
      + ' data-floor-idx="' + (floorIdx % 5) + '">'
      + orientPickerHtml('notes:' + fp.id, opts)
      + referencePageHead('AP Notes', fp, count);
    out += '<p class="rep-notes-intro">Notes recorded against an access point in the survey.</p>'
      + '<table class="rep-notes-table"><thead><tr>'
      + '<th class="rep-note-ap">Access point</th><th>Note</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>'
      + renderReportFooter(opts, ctx);
    return out + '</section>';
  }

  function renderPlacementReport(aps, opts, ctx) {
    var head = opts.cover ? ctx.cover(aps, ctx.dateStr, 'Access points')
                          : ctx.inlineHeader(aps.length, ctx.dateStr, 'Access points');
    // Carried over from Predictive Design when the two templates merged, so
    // nobody who relied on it lost it.
    /* With a cover the strip belongs on it. After it, the strip is a line on
       a sheet of its own - the cover ends its page, and the first map, which
       fills a sheet, cannot share the next one with anything. */
    var strip = opts.summary ? renderSummaryStrip(aps, ctx) : '';
    if (strip && opts.cover && /<\/section>\s*$/.test(head)) {
      head = head.replace(/<\/section>\s*$/, function () { return strip + '</section>'; });
    } else {
      head += strip;
    }
    var byFloor = groupApsByFloor(aps, ctx);
    var floorOrder = sortedFloorOrder(byFloor);
    var sections = '';
    var idx = 0;
    floorOrder.forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      sections += renderPlacementFloorSection(fp, floorAps, opts, ctx, idx);
      idx++;
    });
    // The label reference follows the maps, one page per floor in the same
    // order, so an installer working a floor finds its names right after its
    // plan.
    if (wantsNameKey(aps, opts)) {
      var kidx = 0;
      floorOrder.forEach(function (fp) {
        var floorAps = byFloor[fp.id];
        if (!floorAps || !floorAps.length) return;
        sections += renderApNameKeySection(fp, floorAps, opts, ctx, kidx);
        kidx++;
      });
    }
    if (!sections) sections = '<div class="rep-empty-small">No APs with a position on a floor plan.</div>';
    var compassPage = wantsCompassRef(aps, opts) ? renderCompassReferencePage(opts, ctx) : '';
    // Notes go last, after the compass page, and that ordering is a decision
    // rather than a layout preference: the notes section is **unbounded**. It
    // is short text tables today, but a survey that photographs every AP - the
    // way Mist's installer app requires - could carry one note and one image
    // per access point, and an open-ended section cannot be allowed to push
    // fixed reference material around. Every other report already ended with
    // it; this one printed the compass sheet after it, so a document could end
    // on a reference page whose position depended on how many notes the
    // project happened to have.
    return head + sections + heatmapSection(opts) + compassPage + apNotesPages(aps, opts, ctx);
  }

  // A full-page plan has no segment cropping to size it, so without this the
  // image keeps its own aspect and a tall floor runs onto a second sheet.
  // The printable area, in inches, of a portrait sheet after the @page margins.
  // Letter is 8.5x11 and A4 is 8.27x11.7, so the narrower width and the shorter
  // height keep one report correct on either.
  // A4 is the narrower of the two (8.27in) and Letter the shorter (11in), so
  // taking the width from A4 and the height from Letter keeps one report
  // correct on either without a second layout.
  var SHEET_W_IN = 7.45;
  var SHEET_H_IN = 10.0;
  /* What the floor header, the key line and the footer cost, off whichever edge
     runs vertically. Measured off a printed page rather than estimated, because
     estimating it is what went wrong twice.

     At 1.15in the key landed on a sheet of its own. At 1.5in the key fitted but
     the footer did not, and it went to a page of its own carrying nothing but
     the running header - the map was taking every inch the estimate left, so
     anything the estimate had missed had nowhere to go. Measuring a printed
     landscape sheet: heading 0.64in, key 0.24in, footer with the
     confidentiality line 0.57in, and the section's own bottom padding 0.23in,
     which the old figure had not counted at all. That is 1.68in against 1.5in
     allowed, and the 0.18in it overran by was the whole bug.

     The padding is now dropped in print - it is wasted on a sheet - and this
     figure carries slack on top of the 1.45in the furniture actually needs, so
     a footer that wraps to a second line still has somewhere to go. */
  var SHEET_CHROME_IN = 1.5;
  /* The smallest a marker number may be, as a fraction of a plan's long edge.
     "About 7pt" holds when the long edge prints 7.2in across, which a portrait
     page gives it. A very tall plan on a landscape sheet prints its long edge
     in the 5.75in the sheet has left (SHEET_W_IN less the furniture and
     slack), and 1.35% of that is 5.6pt - under the 6pt floor, found by forcing
     a 600 x 6000 plan to landscape. A zoomed section on a landscape sheet
     measured 5.35in and printed its labels at 5.86pt at 1.52%. 1.65% is 6.4pt
     at 5.35in and about 8.5pt on a plan that fills a portrait sheet. */
  var MAP_FONT_FLOOR_FRAC = 0.0165;
  /* Held apart from the figure above on purpose. That one decides whether
     turning the sheet is worth it, by comparing two scales against each other,
     and it has been right about that since 2.28. This one is only about how
     much room the map may actually take, and raising the shared figure to make
     the map fit moved the rotate decision as a side effect - a floor that
     should print landscape started printing portrait. */
  var SHEET_SLACK_IN = 0.2;
  // A turned sheet has to earn it. Below this much extra scale the reader is
  // rotating paper for nothing.
  var ROTATE_GAIN = 1.15;

  // The aspect that matters is the one on screen. A plan that PlanTrim has
  // cropped is a different shape from the canvas it came out of, and the image
  // is the thing that got cropped, so measure that and fall back to the stored
  // dimensions only when it has not loaded.
  function planAspect(el) {
    var img = el.querySelector('img');
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      return img.naturalWidth / img.naturalHeight;
    }
    var w = parseFloat(el.style.getPropertyValue('--w'));
    var h = parseFloat(el.style.getPropertyValue('--h'));
    return (w > 0 && h > 0) ? w / h : 0;
  }

  function sizePlacementPlansForPrint(host, opts) {
    var pages = host.querySelectorAll('.rep-placement-page');
    for (var i = 0; i < pages.length; i++) {
      var page = pages[i];
      var el = page.querySelector('.rep-overview-plan:not([data-seg="1"])');
      if (!el) {
        /* A floor split into sections. Each sheet is sized for whichever way
           round the page is (sizeAntennaSegmentForPrint), so the page only
           has to be told. Auto used to leave these upright whatever shape
           the sections were. */
        if (page.querySelector('.rep-overview-plan[data-seg="1"]')) {
          var segMode = pageOrientMode(page.getAttribute('data-page-key'), opts || {});
          var segLand = segMode === 'landscape' ? true
            : segMode === 'portrait' ? false
            : segmentedFloorWantsLandscape(page);
          page.classList.toggle('is-landscape', segLand);
          var segNow = page.querySelector('.rep-orient-now');
          if (segNow) {
            segNow.textContent = (segMode === 'auto' ? 'auto \u2192 ' : '')
              + (segLand ? 'landscape' : 'portrait');
          }
        }
        continue;
      }
      var ratio = planAspect(el);
      if (!(ratio > 0)) continue;

      // Two ways the plan can sit on the sheet. Compare the scale each gives it
      // rather than the aspect ratio alone, so the decision is about how big the
      // map actually prints.
      var upW = SHEET_W_IN, upH = SHEET_H_IN - SHEET_CHROME_IN;
      var rotW = SHEET_H_IN, rotH = SHEET_W_IN - SHEET_CHROME_IN;
      var upright = Math.min(upW / ratio, upH);        // printed height, upright
      var turned = Math.min(rotW / ratio, rotH);       // printed height, turned
      var wants = turned > upright * ROTATE_GAIN;

      var mode = pageOrientMode(page.getAttribute('data-page-key'), opts || {});
      var rotate = mode === 'landscape' ? true : mode === 'portrait' ? false : wants;

      var boxW = rotate ? rotW : upW;
      var boxH = (rotate ? rotH : upH) - SHEET_SLACK_IN;
      var hIn = Math.min(boxH, boxW / ratio);
      var wIn = hIn * ratio;

      // The page itself turns, via a named @page rule. Rotating the content
      // instead was tried and rejected: it does print the map larger, but it
      // leaves half the sheet blank and every label lying on its side.
      page.classList.toggle('is-landscape', rotate);
      el.style.setProperty('--print-w', wIn.toFixed(3) + 'in');
      el.style.setProperty('--print-h', hIn.toFixed(3) + 'in');
      // Named pages are a Chromium feature. Where they are not honoured the
      // sheet stays portrait, so the map has to be able to fall back to fitting
      // the width it actually gets rather than overflowing the one it asked
      // for. The ratio drives the height so it stays undistorted either way.
      el.style.setProperty('--print-ratio', ratio.toFixed(4));

      var now = page.querySelector('.rep-orient-now');
      if (now) {
        now.textContent = (mode === 'auto' ? 'auto \u2192 ' : '') + (rotate ? 'landscape' : 'portrait');
      }
    }
    orientCover(host, opts);
  }

  function renderSummaryStrip(aps, ctx) {
    var floorIds = {};
    aps.forEach(function (ap) {
      var fp = ctx.floorPlanForAp(ap);
      floorIds[fp ? fp.id : '_none'] = true;
    });
    /* "No floor plan" is where APs with no plan are collected, not a floor
       plan. Counting it made the strip say 4 floor plans over a cover that
       said 3. */
    var unplaced = aps.filter(function (ap) {
      var fp = ctx.floorPlanForAp(ap);
      return !fp || fp.id === '_none';
    }).length;
    var floorCount = Object.keys(floorIds).filter(function (id) { return id !== '_none'; }).length;
    var directional = aps.filter(function (ap) { return !apIsOmniOnly(ap); }).length;
    var omni = aps.length - directional;
    var bits = [aps.length + ' AP' + (aps.length === 1 ? '' : 's')
      + (floorCount
          ? ' planned across ' + floorCount + ' floor plan' + (floorCount === 1 ? '' : 's')
            + (unplaced ? ', ' + unplaced + ' of them on no floor plan' : '')
          : ', none of them on a floor plan')];
    if (directional) bits.push(directional + ' directional');
    if (omni) bits.push(omni + ' omni');
    return '<div class="rep-seg-note">' + WD.esc(bits.join(' · ')) + '.</div>';
  }

  function renderAntennaLegend(aps, ctx) {
    var ids = collectUsedAntennas(aps, ctx);
    var countMap = (aps && ctx) ? antennaApCounts(aps) : {};
    var tbl = renderAntennaTable(ids, countMap);
    if (!tbl) return '';
    return '<section class="rep-legend"><h2 class="rep-floor-title">Antennas in use</h2>' + tbl + '</section>';
  }

  function renderSummaryReport(aps, opts, ctx) {


    var head = opts.cover ? ctx.cover(proj.accessPoints, ctx.dateStr, 'Access points')
                          : ctx.inlineHeader(proj.accessPoints.length, ctx.dateStr, 'Access points');


    var buildingCount = Object.keys(proj.buildings || {}).length;
    /* Radios on the air: a switched-off radio and a Bluetooth one are in the
       file but are not part of the Wi-Fi design this sheet summarises. */
    var liveRadios = (proj.radios || []).filter(drIsLiveWifi);
    var radiosCount = liveRadios.length;
    var antennaTypeCount = collectUsedAntennas().length;
    var measuredCount = (proj.measuredRadios || []).length;
    var surveyCount = (proj.surveys || []).length;

    var stats = [];
    stats.push({ one: 'Access point', many: 'Access points', value: proj.accessPoints.length, cls: 'total' });
    stats.push({ one: 'Radio', many: 'Radios', value: radiosCount, cls: 'iphone' });
    stats.push({ one: 'Floor plan', many: 'Floor plans', value: proj.floorPlans.length, cls: 'android' });
    if (buildingCount) stats.push({ one: 'Building', many: 'Buildings', value: buildingCount, cls: 'carrier' });
    stats.push({ one: 'Antenna type', many: 'Antenna types', value: antennaTypeCount, cls: 'total' });
    if (surveyCount) stats.push({ one: 'Survey', many: 'Surveys', value: surveyCount, cls: 'iphone' });
    if (measuredCount) stats.push({ one: 'Measured radio', many: 'Measured radios', value: measuredCount, cls: 'android' });

    var statHtml = '<div class="rep-hotspot-stats">'
      + stats.map(function (s) {
          return '<div class="rep-hotspot-stat rep-hotspot-stat--' + s.cls + '"><b>'
            + WD.esc(String(s.value)) + '</b><span>' + WD.esc(s.value === 1 ? s.one : s.many) + '</span></div>';
        }).join('')
      + '</div>';

    /* Every section of this report carries rep-flow: Summary and BOM are short
       tables that were each printed alone on a sheet - one AP made five. */
    var strip = '<section class="rep-floor-section rep-flow rep-summary-hero">'
      + '<h2 class="rep-floor-title">Project at a glance</h2>'
      + statHtml
      + '</section>';


    var perFloorSection = '';
    if (opts.perFloor !== false && proj.floorPlans.length) {
      var apByFloor = groupApsByFloor(proj.accessPoints, ctx);
      var rows = '';
      /* The same order as every other report: building, storey, name. */
      sortedFloorOrder(apByFloor).forEach(function (f) {
        if (f.id === '_none') return;
        var apList = apByFloor[f.id] || [];
        var bf = proj.buildingFloors[f.id];
        var buildingName = bf && proj.buildings[bf.buildingId]
          ? proj.buildings[bf.buildingId].name || '' : '';
        /* The size on paper, where the plan is calibrated: "2600 × 1700 px" is
           a bitmap's dimensions, which a client cannot use and which wrapped
           over two lines. */
        var wm = f.width || 0, hm = f.height || 0;
        var sizeStr = '—';
        if (wm && hm && f.metersPerUnit > 0) {
          var wMeters = wm * f.metersPerUnit, hMeters = hm * f.metersPerUnit;
          sizeStr = unitsOf(opts) === 'meters'
            ? Math.round(wMeters) + ' × ' + Math.round(hMeters) + ' m'
            : Math.round(wMeters * M_TO_FT) + ' × ' + Math.round(hMeters * M_TO_FT) + ' ft';
        } else if (wm && hm) {
          sizeStr = Math.round(wm) + ' × ' + Math.round(hm) + ' px';
        }
        rows += '<tr>'
          + '<td class="rep-name" title="' + WD.escAttr(f.name || '') + '">'
          + WD.esc(shortFloorLabel(f.name) || 'Untitled') + '</td>'
          + '<td>' + WD.esc(buildingName) + '</td>'
          + '<td class="rep-az">' + apList.length + '</td>'
          + '<td class="rep-num rep-nowrap-print">' + WD.esc(sizeStr) + '</td>'
          + '</tr>';
      });
      var unplaced = (apByFloor['_none'] || []).length;
      if (unplaced) {
        rows += '<tr><td class="rep-name"><em>Unplaced</em></td><td></td>'
          + '<td class="rep-az">' + unplaced + '</td>'
          + '<td class="rep-num">—</td></tr>';
      }
      perFloorSection = '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Per-floor breakdown</h2>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:36%"><col style="width:28%"><col style="width:12%"><col style="width:24%"></colgroup>'
        + '<thead><tr>'
        + '<th>Floor</th><th>Building</th><th class="rep-num">APs</th><th class="rep-num">Size</th>'
        + '</tr></thead><tbody>' + rows + '</tbody></table>'
        + '</section>';
    }


    var bandSection = '';
    if (opts.bandBreakdown !== false && radiosCount) {
      var bandCounts = {};
      var total = 0;
      liveRadios.forEach(function (r) {
        /* The band the radio is on, from its channel, as the Design Review,
           AP Installation and Coverage decide it; the antenna's own band only
           when no channel is set. Read off the antenna alone, a radio whose
           antenna type names no band - or names one for an antenna shared
           across bands - was counted "Unspecified" beside a channel table
           that placed it. */
        var info = drRadioInfo(r);
        var ant = r.antennaTypeId && proj.antennas[r.antennaTypeId];
        var band = info.band || (ant && ant.frequencyBand) || 'Unspecified';
        bandCounts[band] = (bandCounts[band] || 0) + 1;
        total += 1;
      });
      var order = ['TWO', 'FIVE', 'SIX', 'Unspecified'];
      var pretty = { TWO: '2.4 GHz', FIVE: '5 GHz', SIX: '6 GHz' };
      var sortedBands = Object.keys(bandCounts).sort(function (a, b) {
        var ia = order.indexOf(a), ib = order.indexOf(b);
        if (ia === -1) ia = 99; if (ib === -1) ib = 99;
        return ia - ib || a.localeCompare(b);
      });
      var barRows = sortedBands.map(function (b) {
        var count = bandCounts[b];
        var pct = total ? Math.round(count / total * 100) : 0;
        var label = pretty[b] || b.replace(/_/g, ' ');
        return '<tr>'
          + '<td class="rep-name">' + WD.esc(label) + '</td>'
          + '<td><div class="rep-summary-bar-outer"><div class="rep-summary-bar-inner" style="width:' + pct + '%"></div></div></td>'
          + '<td class="rep-az">' + count + '</td>'
          + '<td class="rep-az">' + pct + '%</td>'
          + '</tr>';
      }).join('');
      bandSection = '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Radio band breakdown</h2>'
        + '<p class="rep-summary-hint">One row per radio. Each AP typically has one 2.4 and one 5 GHz radio; 6 GHz appears on Wi-Fi 6E hardware only.</p>'
        + '<table class="rep-ap-table"><thead><tr>'
        + '<th>Band</th><th></th><th class="rep-num">Radios</th><th class="rep-num">Share</th>'
        + '</tr></thead><tbody>' + barRows + '</tbody></table>'
        + '</section>';
    }


    var modelsSection = '';
    if (opts.topModels !== false && proj.accessPoints.length) {
      /* Keyed on vendor and model, as the BOM is. The model alone merged two
         vendors' same-named part, and a vendor-only AP (`model || vendor`)
         appeared as a model called by its vendor's name. The tail past ten is
         one "Other" row so the column still adds up to the AP total. */
      var modelGroups = {};
      proj.accessPoints.forEach(function (a) {
        var vendor = (a.vendor || '').trim() || '\u2014';
        var given = (a.model || '').trim();
        var model = given || 'Unknown';
        var key = vendor + '\u0000' + model;
        if (!modelGroups[key]) modelGroups[key] = { vendor: vendor, model: model, count: 0, known: !!given };
        modelGroups[key].count += 1;
      });
      var entries = Object.values(modelGroups)
        .sort(function (a, b) {
          return modelMissingLast(a.known, b.known)
            || b.count - a.count || a.vendor.localeCompare(b.vendor) || a.model.localeCompare(b.model);
        });
      var shown = entries.slice(0, 10), rest = entries.slice(10);
      var modelRows = shown.map(function (e) {
        return '<tr><td>' + WD.esc(e.vendor) + '</td><td class="rep-name">' + WD.esc(e.model) + '</td>'
          + '<td class="rep-az">' + e.count + '</td></tr>';
      }).join('');
      if (rest.length) {
        modelRows += '<tr><td></td><td class="rep-name"><em>Other (' + plural(rest.length, 'model', 'models') + ')</em></td>'
          + '<td class="rep-az">' + rest.reduce(function (n, e) { return n + e.count; }, 0) + '</td></tr>';
      }
      modelRows += '<tr class="rep-bom-total"><td></td><td class="rep-name">Total access points</td>'
        + '<td class="rep-az">' + proj.accessPoints.length + '</td></tr>';
      modelsSection = '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Top AP models</h2>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:28%"><col style="width:57%"><col style="width:15%"></colgroup>'
        + '<thead><tr><th>Vendor</th><th>Model</th><th class="rep-num">Quantity</th></tr></thead>'
        + '<tbody>' + modelRows + '</tbody></table>'
        + '</section>';
    }


    var antennasSection = opts.antennas !== false ? summaryAntennas() : '';


    return head + strip + perFloorSection + bandSection + modelsSection + antennasSection
      + heatmapSection(opts)
      /* Every access point, as the Audit does: this report hides the AP
         filter (``noApFilter``), so the filtered list has lost every omni
         AP and their notes with it, with no control to bring them back. */
      + apNotesPages(proj.accessPoints, opts, ctx)
      + renderReportFooter(opts, ctx);
  }

  function summaryAntennas() {
    /* It listed the models and not how many of each, while the same table in
       the AP Installation report and the Bill of Materials both carry a
       quantity. Someone reading the summary to size an order got the shorter
       answer for no reason. */
    var ids = collectUsedAntennas();
    var counts = antennaApCounts(proj.accessPoints);
    var tbl = renderAntennaTable(ids, counts);
    if (!tbl) return '';
    return '<section class="rep-floor-section rep-flow">'
      + '<h2 class="rep-floor-title">Antennas in use</h2>' + tbl + '</section>';
  }

  function renderBomReport(aps, opts, ctx) {

    /* The other thing a bill of materials orders: antennas bought separately
       from the AP, by part, counted the way the Antenna quantities table counts
       them (live Wi-Fi radios). Integrated antennas come with the AP and are
       not a separate order, so a project of only those has no such figure. */
    var extParts = {}, extTotal = 0;
    proj.radios.forEach(function (r) {
      if (!drIsLiveWifi(r)) return;
      var a = r.antennaTypeId && proj.antennas[r.antennaTypeId];
      if (!a || a.apCoupling !== 'EXTERNAL_ANTENNA') return;
      var name = a.name || a.id;
      extParts[name] = (extParts[name] || 0) + 1;
      extTotal += 1;
    });
    var lead = extTotal ? {
      n: extTotal, label: 'External antennas',
      parts: Object.keys(extParts).sort(function (x, y) {
        return extParts[y] - extParts[x] || x.localeCompare(y);
      }).map(function (k) { return [k, extParts[k]]; })
    } : null;
    var head = opts.cover ? ctx.cover(proj.accessPoints, ctx.dateStr, 'Access points', null, null, null, lead)
                          : ctx.inlineHeader(proj.accessPoints.length, ctx.dateStr, 'Access points', null, null, lead);

    var externalOnly = !!opts.externalOnly;


    var apGroups = {};
    proj.accessPoints.forEach(function (a) {
      var vendor = (a.vendor || '').trim() || '—';
      var given = (a.model || '').trim();
      var model = given || 'Unknown';
      var key = vendor + '\u0000' + model;
      if (!apGroups[key]) apGroups[key] = { vendor: vendor, model: model, count: 0, known: !!given };
      apGroups[key].count += 1;
    });
    var apRows = Object.values(apGroups)
      .sort(function (a, b) {
        return modelMissingLast(a.known, b.known)
          || a.vendor.localeCompare(b.vendor) || b.count - a.count || a.model.localeCompare(b.model);
      });
    var apRowsHtml = apRows.map(function (g) {
      return '<tr>'
        + '<td>' + WD.esc(g.vendor) + '</td>'
        + '<td class="rep-name">' + WD.esc(g.model) + '</td>'
        + '<td class="rep-az">' + g.count + '</td>'
        + '</tr>';
    }).join('');
    var apTotal = proj.accessPoints.length;
    var apTotalRow = '<tr class="rep-bom-total"><td></td><td class="rep-name">Total access points</td><td class="rep-az">' + apTotal + '</td></tr>';
    var apSection = '<section class="rep-floor-section rep-flow">'
      + '<h2 class="rep-floor-title">Access point quantities</h2>'
      + '<table class="rep-ap-table">'
      + '<colgroup><col style="width:28%"><col style="width:57%"><col style="width:15%"></colgroup>'
      + '<thead><tr>'
      + '<th>Vendor</th><th>Model</th><th class="rep-num">Qty</th>'
      + '</tr></thead><tbody>' + apRowsHtml + apTotalRow + '</tbody></table>'
      + '</section>';


    /* Per floor, because he orders for the whole site and installs a floor at
       a time. The project total above answers "what do I buy"; this answers
       "what turns up on FLR3 on Tuesday", which is the count somebody was
       doing by hand off the placement maps.

       Model strings are written exactly as the project records them - a
       prettified model name is one nobody can paste into a purchase order. */
    var byFloorBom = groupApsByFloor(proj.accessPoints, ctx);
    var floorOrderBom = sortedFloorOrder(byFloorBom);
    var floorRowsHtml = '';
    floorOrderBom.forEach(function (fp) {
      var list = byFloorBom[fp.id];
      if (!list || !list.length) return;
      var groups = {};
      list.forEach(function (a) {
        var vendor = (a.vendor || '').trim() || '\u2014';
        var given = (a.model || '').trim();
        var model = given || 'Unknown';
        var key = vendor + '\u0000' + model;
        if (!groups[key]) groups[key] = { vendor: vendor, model: model, count: 0, known: !!given };
        groups[key].count += 1;
      });
      var rows = Object.values(groups).sort(function (a, b) {
        return modelMissingLast(a.known, b.known)
            || a.vendor.localeCompare(b.vendor) || b.count - a.count
            || a.model.localeCompare(b.model);
      });
      rows.forEach(function (g, i) {
        floorRowsHtml += '<tr>'
          + '<td class="rep-name" title="' + WD.escAttr(fp.name || '') + '">'
          + (i === 0 ? WD.esc(shortFloorLabel(fp.name) || 'Floor plan') : '') + '</td>'
          + '<td>' + WD.esc(g.vendor) + '</td>'
          + '<td class="rep-name">' + WD.esc(g.model) + '</td>'
          + '<td class="rep-az">' + g.count + '</td>'
          + '</tr>';
      });
      floorRowsHtml += '<tr class="rep-bom-total"><td></td><td></td>'
        + '<td class="rep-name">' + WD.esc(shortFloorLabel(fp.name) || 'Floor plan') + ' total</td>'
        + '<td class="rep-az">' + list.length + '</td></tr>';
    });
    var perFloorSection = floorOrderBom.length > 1
      ? '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Access points per floor</h2>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:24%"><col style="width:20%">'
        +   '<col style="width:41%"><col style="width:15%"></colgroup>'
        + '<thead><tr><th>Floor</th><th>Vendor</th><th>Model</th>'
        +   '<th class="rep-num">Qty</th></tr></thead>'
        + '<tbody>' + floorRowsHtml + '</tbody></table>'
        + '</section>'
      : '';

    /* Mounts are orderable parts, and Ekahau records one per radio. An AP
       whose radio carries no mounting is counted under "Not recorded" rather
       than dropped - a BOM that is quietly short is worse than one that says
       where it is short. */
    var mountGroups = {};
    var mountMissing = 0;
    proj.accessPoints.forEach(function (a) {
      var r = ctx.primaryRadio(a.id);
      var m = r && r.antennaMounting ? String(r.antennaMounting) : '';
      if (!m) { mountMissing += 1; return; }
      var label = humanMount(m);
      mountGroups[label] = (mountGroups[label] || 0) + 1;
    });
    var mountRows = Object.keys(mountGroups).sort(function (a, b) {
      return mountGroups[b] - mountGroups[a] || a.localeCompare(b);
    });
    var mountSection = (mountRows.length || mountMissing)
      ? '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Mount types</h2>'
        + '<p class="rep-summary-hint">One per access point, from the mounting '
        +   'recorded against its radio.</p>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:70%"><col style="width:30%"></colgroup>'
        + '<thead><tr><th>Mount</th><th class="rep-num">Qty</th></tr></thead><tbody>'
        + mountRows.map(function (k) {
            return '<tr><td class="rep-name">' + WD.esc(k) + '</td>'
              + '<td class="rep-az">' + mountGroups[k] + '</td></tr>';
          }).join('')
        + (mountMissing
            ? '<tr><td class="rep-name">Not recorded</td><td class="rep-az">'
              + mountMissing + '</td></tr>'
            : '')
        + '<tr class="rep-bom-total"><td class="rep-name">Total access points</td>'
        +   '<td class="rep-az">' + proj.accessPoints.length + '</td></tr>'
        + '</tbody></table>'
        + '</section>'
      : '';

    /* Antennas are counted per live Wi-Fi radio, the way an order is placed:
       a disabled radio and a Bluetooth one carry none of the antennas being
       bought. A radio with no antenna recorded is its own row rather than a
       silent gap - the table was 26 over 28 radios, with the two missing
       explained nowhere, where Mount types says "Not recorded". */
    var antGroups = {};
    var totalAntennas = 0;
    var antMissing = 0;
    proj.radios.forEach(function (r) {
      if (!drIsLiveWifi(r)) return;
      var a = r.antennaTypeId && proj.antennas[r.antennaTypeId];
      if (!a) { antMissing += 1; return; }
      if (externalOnly && a.apCoupling !== 'EXTERNAL_ANTENNA') return;
      var key = a.id;
      if (!antGroups[key]) antGroups[key] = { antenna: a, count: 0 };
      antGroups[key].count += 1;
      totalAntennas += 1;
    });
    if (externalOnly) antMissing = 0;      // cannot be told to be external
    var antRows = Object.values(antGroups)
      .sort(function (a, b) {
        return b.count - a.count || (a.antenna.name || '').localeCompare(b.antenna.name || '');
      });
    var antRowsHtml = antRows.map(function (g) {
      var a = g.antenna;
      var coupling = (a.apCoupling || '').replace(/_/g, ' ').toLowerCase() || '—';
      var band = a.frequencyBand ? (BAND_WORDS[a.frequencyBand] || a.frequencyBand) : '—';
      var gain = (a.maxGain != null) ? a.maxGain + ' dBi' : '—';
      return '<tr>'
        + '<td class="rep-name">' + WD.esc(a.name || a.id) + '</td>'
        + '<td>' + WD.esc(coupling) + '</td>'
        + '<td>' + WD.esc(band) + '</td>'
        + '<td>' + WD.esc(gain) + '</td>'
        + '<td class="rep-az">' + g.count + '</td>'
        + '</tr>';
    }).join('');
    if (antMissing) {
      antRowsHtml += '<tr><td class="rep-name"><em>Not recorded</em></td><td></td><td></td><td></td>'
        + '<td class="rep-az">' + antMissing + '</td></tr>';
    }
    var antTotalLabel = externalOnly ? 'Total external antennas'
      : antMissing ? 'Total radios' : 'Total antennas (all)';
    var antTotalRow = '<tr class="rep-bom-total"><td class="rep-name">' + antTotalLabel
      + '</td><td></td><td></td><td></td><td class="rep-az">' + (totalAntennas + antMissing) + '</td></tr>';
    var antIntro = externalOnly
      ? '<p class="rep-summary-hint">Showing external (procurement-relevant) antennas only. Toggle in the sidebar to see the full antenna list.</p>'
      : '<p class="rep-summary-hint">All antennas including integrated (built-in) ones. Toggle "External only" in the sidebar for a procurement-ready view.</p>';
    var antSection = (antRows.length || antMissing)
      ? '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Antenna quantities</h2>'
        + antIntro
        + '<table class="rep-ap-table">'
        /* An antenna part number is the longest thing on this sheet and a
           band is five characters; five equal columns is what put the name
           on top of the coupling value. */
        + '<colgroup><col style="width:46%"><col style="width:17%"><col style="width:12%">'
        +   '<col style="width:13%"><col style="width:12%"></colgroup>'
        + '<thead><tr>'
        + '<th>Antenna</th><th>Coupling</th><th>Band</th><th>Gain</th><th class="rep-num">Qty</th>'
        + '</tr></thead><tbody>' + antRowsHtml + antTotalRow + '</tbody></table>'
        + '</section>'
      : '<section class="rep-floor-section rep-flow">'
        + '<h2 class="rep-floor-title">Antenna quantities</h2>'
        + '<p class="rep-empty-small">' + (externalOnly
            ? 'No external antennas in this project. Turn off "Show external antennas only" in the sidebar to list the built-in ones.'
            : 'No antennas are recorded against any radio in this project.') + '</p>'
        + '</section>';


    var notes = '<section class="rep-floor-section rep-flow">'
      + '<h2 class="rep-floor-title">Notes for procurement</h2>'
      + '<ul class="rep-summary-notes">'
      + '<li>Antenna quantities count each radio-to-antenna assignment. An AP with a dual-band external antenna kit is counted per radio (2×), not per physical part — cross-check against your antenna kit\'s inclusions.</li>'
      + '<li>The mount table above is the mounting recorded in Ekahau, which is a mount <i>type</i> and not a part number. The bracket, cable runs, cable ties, PoE injectors and switch ports are <b>not</b> in the file at all — add those per your rack/ceiling standard.</li>'
      + '<li>External-antenna APs typically ship without their antennas; verify the AP part number matches your procurement SKU (e.g. Cisco C9166I-B vs. C9166I-E for internal vs. external).</li>'
      + '<li>This BOM reflects the design shown in the .esx as of ' + WD.esc(ctx.dateStr) + '. Cross-reference with the final walked design before ordering.</li>'
      + '</ul>'
      + '</section>';

    return head + apSection + perFloorSection + antSection + mountSection + notes
      + heatmapSection(opts)
      /* Every access point, as the Audit does: this report hides the AP
         filter (``noApFilter``), so the filtered list has lost every omni
         AP and their notes with it, with no control to bring them back. */
      + apNotesPages(proj.accessPoints, opts, ctx)
      + renderReportFooter(opts, ctx);
  }

  function classifyHotspot(ssid) {
    if (!ssid) return null;
    var s = String(ssid).trim();
    var low = s.toLowerCase();
    if (/['’]s\s+i(phone|pad|pod)\b/.test(low)) return 'iPhone';
    if (/\bi(phone|pad|pod)\b/.test(low)) return 'iPhone';
    if (/^androidap[_\-]/.test(low)) return 'Android';
    if (/^androidshare[_\-]/.test(low)) return 'Android';
    if (/direct-.{1,3}-androidap/.test(low)) return 'Android';
    if (/^galaxy\s/.test(low)) return 'Android';
    if (/^samsung\s+galaxy/.test(low)) return 'Android';
    if (/^hotspot[a-z0-9]{3,8}$/.test(low)) return 'Carrier hotspot';
    if (/^wi-?fi\s+hotspot\s+\d+/.test(low)) return 'Carrier hotspot';
    if (/mifi|jetpack/.test(low)) return 'Carrier hotspot';
    if (/[_\-]hotspot\b/.test(low)) return 'Carrier hotspot';
    /* `low`, not `s`: a gateway is "ATTx7Q2Lm", capitals and all, and the
       prefix is the one thing every one of them shares. Tested against `s`
       this needed a lowercase "att" that no real SSID has, so the category
       never matched and the toggle for it did nothing. */
    if (/^att[a-z0-9]{6,10}$/.test(low)) return 'ATT (phone or gateway)';
    return null;
  }

  function hotspotBand(chans) {
    if (!chans || !chans.length) return '—';
    var bands = {};
    chans.forEach(function (c) {
      if (c < 3000) bands['2.4'] = 1;
      else if (c >= 5955 || c === 5935) bands['6'] = 1;   // 5935 is 6 GHz channel 2
      else bands['5'] = 1;
    });
    return Object.keys(bands).sort().join(' / ') + ' GHz';
  }

  function hotspotChannel(chans) {
    if (!chans || !chans.length) return '';
    function one(c) {
      if (c >= 2412 && c <= 2484) return (c === 2484 ? 14 : (c - 2407) / 5);
      if (c >= 5000 && c <= 5900) return ((c - 5000) / 5);
      if (c === 5935) return 2;
      if (c >= 5955) return ((c - 5950) / 5);
      return null;
    }
    var six = function (c) { return c >= 5955 || c === 5935; };
    var sorted = chans.slice().sort(function (a, b) { return a - b; });
    /* A 320 MHz device is sixteen 20 MHz channels. Listed one by one that was
       a third of a page tall in a single cell; a run of them is one range. */
    var run = sorted.length > 2 && sorted.every(function (c, i) {
      return i === 0 || c - sorted[i - 1] === 20;
    });
    if (run && sorted.every(function (c) { return one(c) != null; })) {
      return 'ch' + one(sorted[0]) + '\u2013' + one(sorted[sorted.length - 1])
        + (six(sorted[0]) ? '(6E)' : '');
    }
    return chans.map(function (c) {
      var n = one(c);
      return n == null ? String(c) : 'ch' + n + (six(c) ? '(6E)' : '');
    }).join(', ');
  }




  function channelWidthMHz(chans) {
    return (chans && chans.length) ? chans.length * 20 : null;
  }






  function interferenceSeverity(chans) {
    var widthMHz = channelWidthMHz(chans);
    if (!widthMHz) return 'Low';
    var has24 = chans.some(function (c) { return c < 3000; });
    if (widthMHz >= 80) return 'High';
    if (widthMHz === 40) return has24 ? 'High' : 'Medium';
    return 'Low';
  }

  var SEV_RANK = { High: 2, Medium: 1, Low: 0 };
  var SEV_CLASS = { High: 'rep-sev-chip--high', Medium: 'rep-sev-chip--medium', Low: 'rep-sev-chip--low' };
  function sevChip(sev) {
    return '<span class="rep-sev-chip ' + SEV_CLASS[sev] + '">' + sev + '</span>';
  }

  function buildMeasurementToFloors() {
    var out = {};
    proj.surveys.forEach(function (sv) {
      var fpid = sv.floorPlanId;
      if (!fpid) return;
      (sv.wifiTracks || []).forEach(function (wt) {
        (wt.accessPointMeasurementIds || []).forEach(function (mid) {
          if (!out[mid]) out[mid] = {};
          out[mid][fpid] = 1;
        });
      });
    });
    return out;
  }

  function surveyPolylinesForFloor(fpId, extraClass) {
    var out = '';
    proj.surveys.forEach(function (sv) {
      if (sv.floorPlanId !== fpId) return;
      (sv.routePoints || []).forEach(function (seg) {
        var pts = (seg || []).filter(function (rp) { return rp && rp.location; })
          .map(function (rp) { return rp.location.x.toFixed(1) + ',' + rp.location.y.toFixed(1); });
        if (pts.length >= 2) {
          out += '<polyline class="rep-hotspot-walk' + (extraClass || '') + '" points="' + pts.join(' ') + '"/>';
        }
      });
    });
    return out;
  }

  var HOTSPOT_CHIP_CLASS = {
    'iPhone':                 'rep-hotspot-chip--iphone',
    'Android':                'rep-hotspot-chip--android',
    'Carrier hotspot':        'rep-hotspot-chip--carrier',
    'ATT (phone or gateway)': 'rep-hotspot-chip--att',
    'Wide-channel Wi-Fi':     'rep-hotspot-chip--wide',
  };

  function renderInterferenceReport(aps, opts, ctx) {
    if (!proj.measurements.length) {
      return (opts.cover ? ctx.cover('\u2014', ctx.dateStr, 'Interferers detected') : ctx.inlineHeader('\u2014', ctx.dateStr, 'Interferers detected'))
        + '<section class="rep-floor-section">'
        +   '<h2 class="rep-floor-title">No survey data</h2>'
        +   '<div class="rep-empty-small">This .esx contains only design/planning data — no measured APs to report on. '
        +     'Open a project file that includes an Ekahau Survey walk.</div>'
        + '</section>'
        + heatmapSection(opts)
        + renderReportFooter(opts, ctx);
    }

    var accept = {
      'iPhone': !!opts.catIphone,
      'Android': !!opts.catAndroid,
      'Carrier hotspot': !!opts.catCarrier,
      'ATT (phone or gateway)': !!opts.catAtt,
    };
    var acceptWide = !!opts.catWide;

    var floorMap = buildMeasurementToFloors();
    // Building, storey, name - the order every report prints its floors in.
    var floorOrderIds = sortedFloorOrder({}).map(function (fp) { return fp.id; });
    var hotspots = [];
    proj.measurements.forEach(function (m) {
      var chans = m.channelByCenterFrequencyDefinedNarrowChannels;
      var widthMHz = channelWidthMHz(chans);
      var isWide = widthMHz != null && widthMHz >= 40;
      var cat = classifyHotspot(m.ssid);
      if (cat) {
        if (!accept[cat]) return;
      } else if (isWide && acceptWide) {
        cat = 'Wide-channel Wi-Fi';
      } else {
        return;
      }
      /* The project's floor order, not the order the survey happened to visit
         them in: "Seen on" read "Fl 3, Fl 6, Fl 1". */
      var floors = Object.keys(floorMap[m.id] || {}).sort(function (a, b) {
        function at(id) { return floorOrderIds.indexOf(id); }
        return at(a) - at(b);
      });
      // With floors left out, a device seen only on those floors is not this report's.
      if (floorScopedRender && !floors.length) return;
      var floorNames = floors.map(function (fid) {
        var f = proj.floorPlans.find(function (x) { return x.id === fid; });
        return f ? shortFloorLabel(f.name) : '';
      }).filter(Boolean);
      hotspots.push({
        ssid: m.ssid || '(hidden)',
        mac: m.mac || '—',
        category: cat,
        security: m.security || '—',
        band: hotspotBand(chans),
        channel: hotspotChannel(chans),
        widthMHz: widthMHz,
        severity: interferenceSeverity(chans),
        floorIds: floors,
        floorNames: floorNames,
      });
    });

    var catRank = { 'iPhone': 0, 'Android': 1, 'Carrier hotspot': 2, 'ATT (phone or gateway)': 3, 'Wide-channel Wi-Fi': 4 };
    hotspots.sort(function (a, b) {
      return (SEV_RANK[b.severity] - SEV_RANK[a.severity])
        || (catRank[a.category] - catRank[b.category])
        || (a.ssid || '').toLowerCase().localeCompare((b.ssid || '').toLowerCase(), undefined, { numeric: true });
    });

    function chip(cat) {
      return '<span class="rep-hotspot-chip ' + HOTSPOT_CHIP_CLASS[cat] + '">' + WD.esc(cat) + '</span>';
    }

    var head = opts.cover
      ? ctx.cover(hotspots.length, ctx.dateStr, 'Interferers detected')
      : ctx.inlineHeader(hotspots.length, ctx.dateStr, 'Interferers detected');

    var counts = { 'iPhone': 0, 'Android': 0, 'Carrier hotspot': 0, 'ATT (phone or gateway)': 0, 'Wide-channel Wi-Fi': 0 };
    var highCount = 0;
    hotspots.forEach(function (h) { counts[h.category]++; if (h.severity === 'High') highCount++; });
    var summary = '<section class="rep-floor-section">'
      + '<h2 class="rep-floor-title">Summary</h2>'
      + '<div class="rep-hotspot-stats">'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--total">'
      +     '<b>' + hotspots.length + '</b><span>Total interferers</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--severity">'
      +     '<b>' + highCount + '</b><span>High severity</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--iphone">'
      +     '<b>' + counts['iPhone'] + '</b><span>iPhone / iPad</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--android">'
      +     '<b>' + counts['Android'] + '</b><span>Android</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--carrier">'
      +     '<b>' + (counts['Carrier hotspot'] + counts['ATT (phone or gateway)']) + '</b>'
      +     '<span>Carrier / MiFi</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--wide">'
      +     '<b>' + counts['Wide-channel Wi-Fi'] + '</b><span>Wide-channel Wi-Fi</span></div>'
      + '</div></section>';

    var overlays = '';
    var unsurveyed = [];
    if (opts.overview) {
      var floorSevRank = {};
      hotspots.forEach(function (h) {
        h.floorIds.forEach(function (fid) {
          var r = SEV_RANK[h.severity];
          if (r > (floorSevRank[fid] || 0)) floorSevRank[fid] = r;
        });
      });
      sortedFloorOrder({}).forEach(function (fp) {
        var url = proj.imageUrls[fp.bitmapImageId || fp.imageId];
        if (!url) return;
        /* A floor nobody walked has nothing to map. It printed "0 interferers
           detected" over a bare plan, which reads as surveyed and clean. */
        if (!proj.surveys.some(function (sv) { return sv.floorPlanId === fp.id; })) {
          unsurveyed.push(fp.name || 'Floor plan');
          return;
        }
        var floorHotspots = hotspots.filter(function (h) {
          return h.floorIds.indexOf(fp.id) !== -1;
        });
        var flagged = floorHotspots.filter(function (h) { return h.severity !== 'Low'; })
          .sort(function (a, b) { return SEV_RANK[b.severity] - SEV_RANK[a.severity]; });
        var flaggedChips = flagged.slice(0, 6).map(function (h) {
          return sevChip(h.severity) + ' <span class="rep-hotspot-floor-flag-ssid">' + WD.esc(h.ssid) + '</span>';
        }).join(' &nbsp; ');
        if (flagged.length > 6) flaggedChips += ' &nbsp; <span class="rep-hotspot-floor-flag-ssid">+' + (flagged.length - 6) + ' more</span>';
        /* The heading counts every interferer on the floor but only the
           Medium and High ones are named above the map. Saying nothing about
           the rest made "4 interferers detected" sit over one name. */
        var lowCount = floorHotspots.length - flagged.length;
        if (lowCount > 0) {
          flaggedChips += (flaggedChips ? ' &nbsp; ' : '')
            + '<span class="rep-hotspot-floor-flag-ssid">'
            + (flaggedChips ? '+ ' : '') + lowCount + ' low-severity not listed here (see the table)</span>';
        }
        var rank = floorSevRank[fp.id] || 0;
        var walkClass = rank === 2 ? ' rep-hotspot-walk--high' : rank === 1 ? ' rep-hotspot-walk--medium' : '';
        var polylines = surveyPolylinesForFloor(fp.id, walkClass);
        // About 2 pt on paper, whatever the plan's size: a fixed 10 units is a
        // hairline on a 12000-unit plan and a bar once a crop zooms in.
        var walkW = (Math.max(fp.width || 1, fp.height || 1) * 0.0035).toFixed(2);
        overlays += planPageOpen('hotspot', fp.id, opts)
          + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp))
          +   ' <span class="rep-hotspot-floor-count">- '
          +   floorHotspots.length + ' interferer' + (floorHotspots.length === 1 ? '' : 's') + ' detected</span>'
          + '</h2>'
          + (flaggedChips ? '<div class="rep-hotspot-floor-flags">' + flaggedChips + '</div>' : '')
          + '<div class="rep-overview"><div class="rep-overview-plan rep-hotspot-fp" '
          +   'data-crop-src="' + WD.escAttr(url) + '" '
          +   'style="--w:' + fp.width + ';--h:' + fp.height + '">'
          +   '<img src="' + url + '" alt="Floor plan">'
          +   '<svg viewBox="0 0 ' + fp.width + ' ' + fp.height + '" preserveAspectRatio="none" style="--walk-w:' + walkW + '">'
          +     polylines
          +   '</svg>'
          + '</div>'
          + (polylines
            ? '<div class="rep-overview-key">Walk path = where scans were captured on this floor '
              + '(blue = normal, amber = a medium-severity interferer was seen here, red = a high-severity one). '
              + 'This traces the walk, not the interferer&#39;s exact position - see &quot;How we classified these&quot; below.</div>'
            : '<div class="rep-overview-key">The survey recorded no walk path for this floor, so there is nothing to draw on it.</div>')
          + '</div></section>';
      });
    }

    if (opts.overview && unsurveyed && unsurveyed.length) {
      overlays += '<section class="rep-floor-section"><div class="rep-overview-key">'
        + 'Not shown: ' + unsurveyed.length + ' floor plan' + (unsurveyed.length === 1 ? '' : 's')
        + ' with no survey walk (' + unsurveyed.map(function (n) { return WD.esc(n); }).join(', ')
        + ').</div></section>';
    }

    var showChannel = !!opts.channel;
    var rows = hotspots.map(function (h) {
      return '<tr><td>' + chip(h.category) + '</td>'
        + '<td class="rep-name">' + WD.esc(h.ssid) + '</td>'
        + '<td class="rep-az rep-bssid">' + WD.esc(h.mac) + '</td>'
        + '<td>' + WD.esc(h.band) + '</td>'
        + (showChannel ? '<td>' + WD.esc(h.channel) + '</td>' : '')
        + '<td>' + (h.widthMHz ? h.widthMHz + ' MHz' : '—') + '</td>'
        + '<td>' + sevChip(h.severity) + '</td>'
        + '<td>' + WD.esc(h.security) + '</td>'
        + '<td>' + (h.floorNames.length ? h.floorNames.map(function (n) { return WD.esc(n); }).join(', ') : '—') + '</td>'
        + '</tr>';
    }).join('');

    var colCount = showChannel ? 9 : 8;
    /* Printed with table-layout: fixed, so a table with no widths gets equal
       ones: the longest category chip, a 17-character BSSID and a floor name
       each need more than an eighth of the sheet, and the chip was clipped to
       "Wide-channel W" while the BSSID wrapped mid-address. Weights, not
       pixels, as the Installation table does it. */
    var colWeights = showChannel ? [14, 14, 17, 8, 11, 8, 8, 8, 12] : [17, 17, 17, 8, 9, 9, 9, 14];
    var colgroup = '<colgroup>' + colWeights.map(function (w) {
      return '<col style="width:' + w + '%">';
    }).join('') + '</colgroup>';
    // A page like any other table: measured, turned when it will not fit,
    // and with the same Auto / Portrait / Landscape picker.
    var tableSection = '<section class="rep-floor-section rep-oriented"'
      + ' data-page-key="hotspot-table" data-page-kind="table">'
      + orientPickerHtml('hotspot-table', opts)
      + '<h2 class="rep-floor-title">All detected interferers</h2>'
      + '<table class="rep-ap-table rep-hotspot-table">'
      +   colgroup
      +   '<thead><tr>'
      +     '<th>Category</th><th>SSID</th><th>BSSID</th><th>Band</th>'
      +     (showChannel ? '<th>Channel(s)</th>' : '')
      +     '<th>Width</th><th>Severity</th><th>Security</th><th>Seen on</th>'
      +   '</tr></thead>'
      +   '<tbody>' + (rows || '<tr><td colspan="' + colCount + '" class="rep-empty-small">No interferers matched the selected categories.</td></tr>') + '</tbody>'
      + '</table></section>';

    var method = '<section class="rep-floor-section">'
      + '<h2 class="rep-floor-title">How we classified these</h2>'
      + '<div class="rep-hotspot-method">'
      +   'Each row is a unique BSSID picked up during the passive survey walk. '
      +   'An SSID was flagged as a phone/carrier hotspot when it matched one of the default naming patterns, '
      +   'or as <b>Wide-channel Wi-Fi</b> when it did not match a naming pattern but was still transmitting on '
      +   'a 40MHz+ channel - wide enough to be a plausible interference source on its own:'
      +   '<ul>'
      +     '<li><b>iPhone / iPad</b> — SSID contains iPhone, iPad or iPod, or "’s iPhone" (default iOS Personal Hotspot naming).</li>'
      +     '<li><b>Android</b> — AndroidAP_XXXX, AndroidShare_XXXX, DIRECT-xx-AndroidAP, or a Galaxy / Samsung Galaxy device name.</li>'
      +     '<li><b>Carrier hotspot / MiFi</b> — HotspotXXXX, WiFi Hotspot NNNN, SSIDs containing MiFi / Jetpack, or ending in _hotspot / -hotspot (Verizon and T-Mobile default names for standalone hotspot devices).</li>'
      +     '<li><b>ATT (phone or gateway)</b> — SSIDs matching ATT[6-10 chars]. This pattern is used by both AT&amp;T phone hotspots and AT&amp;T home gateways, so treat as suggestive rather than definitive.</li>'
      +     '<li><b>Wide-channel Wi-Fi</b> - any other BSSID using a 40MHz or wider channel. Catches rogue APs and hotspots that do not match a phone-naming pattern.</li>'
      +   '</ul>'
      +   '<p><b>Severity</b> is channel width plus band, not a comparison against your own APs&#39; assigned channels (this tool does not have a reliable read on those from the .esx design data): '
      +   '<b>High</b> = 80MHz+ anywhere, or 40MHz in the crowded 2.4GHz band. <b>Medium</b> = 40MHz in 5/6GHz. <b>Low</b> = 20MHz or unknown.</p>'
      +   '<p><b>Excluded intentionally:</b> car head units (Uconnect, MBUX, CarPlay, CarLink), dashcams (ROVE, VANTRUE, 70mai), printers/scanners, T-Mobile CellSpot femtocells, and other non-phone personal Wi-Fi devices.</p>'
      +   '<p><b>The floor plan overlay is a detection map, not a signal-strength heat map.</b> It shows the surveyor&#39;s walk path colored by the worst severity detected while walking that floor - it does not pinpoint the interferer&#39;s physical location, because the .esx does not expose per-point signal readings tied to coordinates.</p>'
      + '</div>'
      + '</section>';

    return head + summary + overlays + tableSection + method
      + heatmapSection(opts)
      /* Every access point, as the Audit does: this report hides the AP
         filter (``noApFilter``), so the filtered list has lost every omni
         AP and their notes with it, with no control to bring them back. */
      + apNotesPages(proj.accessPoints, opts, ctx)
      + renderReportFooter(opts, ctx);
  }





  /* ══ Change / Audit report ════════════════════════════════════════════════

     Two .esx files, and what is different between them. The comparison itself
     is ``compareProjects`` further up, which is deliberately free of the DOM;
     everything here is presentation. */

  var CHANGE_WORDS = {
    renamed: 'Renamed', model: 'Model', vendor: 'Vendor', floor: 'Floor',
    moved: 'Moved', azimuth: 'Azimuth', tilt: 'Tilt', height: 'Height',
    mount: 'Mount', antenna: 'Antenna', unplaced: 'Taken off the plan',
    placed: 'Placed on the plan',
    channel: 'Channel', width: 'Width', power: 'TX power', radio: 'Radio',
  };

  // "36" for a plain channel, "36/80" for a bonded block, "unset" for none.
  function auditChannelText(freqs) {
    if (!freqs || !freqs.length) return 'unset';
    var ch = freqToChannel(freqs[0]);
    return freqs.length > 1 ? ch + '/' + (freqs.length * 20) : String(ch);
  }
  function auditSet(c, fmtOne) {
    if (c.from === null || c.from === undefined) return 'set ' + fmtOne(c.to);
    return 'unset (was ' + fmtOne(c.from) + ')';
  }

  function describeChange(c, opts, ctx) {
    // No digit count: fmtLength's own default is one decimal in feet and two
    // in metres, which is what every other table in this suite prints, and a
    // report that rounds differently from its siblings reads as a different
    // measurement rather than the same one.
    if (c.kind === 'moved') {
      return c.metres === null ? fmt(c.px, 0) + ' px (no scale)' : fmtLength(c.metres, opts);
    }
    if (c.kind === 'height') {
      if (c.from === null || c.to === null) {
        return auditSet(c, function (v) { return fmtLength(v, opts); });
      }
      return fmtLength(c.from, opts) + ' → ' + fmtLength(c.to, opts);
    }
    if (c.kind === 'azimuth') {
      if (c.from === null || c.to === null) {
        return auditSet(c, function (v) { return fmt(v, 0) + '°'; });
      }
      return fmt(c.from, 0) + '° → ' + fmt(c.to, 0) + '° ('
        + fmt(c.delta, 0) + '°)';
    }
    if (c.kind === 'tilt') {
      if (c.from === null || c.to === null) {
        return auditSet(c, function (v) { return fmt(v, 0) + '°'; });
      }
      return fmt(c.from, 0) + '° → ' + fmt(c.to, 0) + '°';
    }
    if (c.kind === 'channel') {
      var cf = auditChannelText(c.from), ct = auditChannelText(c.to);
      if (c.fromBand && c.toBand && c.fromBand !== c.toBand) {
        return c.fromBand + ' ' + cf + ' → ' + c.toBand + ' ' + ct;
      }
      return (c.band ? c.band + ': ' : '') + cf + ' → ' + ct;
    }
    if (c.kind === 'width') {
      return (c.band ? c.band + ': ' : '') + c.from + ' → ' + c.to + ' MHz';
    }
    if (c.kind === 'power') {
      var pw = function (v) { return v === null ? 'unset' : (Math.round(v * 10) / 10) + ' dBm'; };
      return (c.band ? c.band + ': ' : '') + pw(c.from) + ' → ' + pw(c.to);
    }
    if (c.kind === 'radio') {
      return (c.band ? c.band + ' ' : '') + (c.wifi ? '' : 'non-Wi-Fi ') + c.action;
    }
    /* In the words every other table uses: the AP Installation report, the
       BOM's Mount types and the Design Review print "Ceiling", and this one
       printed Ekahau's own code, "CEILING → WALL". */
    if (c.kind === 'mount') {
      var mt = function (v) { return v ? humanMount(v) : 'unset'; };
      return mt(c.from) + ' → ' + mt(c.to);
    }
    if (c.kind === 'unplaced' || c.kind === 'placed') return '';
    return String(c.from) + ' → ' + String(c.to);
  }

  /* One line naming every difference on one AP, so the table holds a row per
     AP rather than a row per difference. An AP that was renamed *and* moved is
     one decision somebody made, and splitting it across two rows makes the
     reader reassemble it. */
  function changeSummaryCell(rec, opts, ctx) {
    return rec.changes.map(function (c) {
      var word = CHANGE_WORDS[c.kind] || c.kind;
      var detail = describeChange(c, opts, ctx);
      return '<span class="rep-chg rep-chg--' + WD.escAttr(c.kind) + '">'
        + WD.esc(word) + (detail ? ' ' + WD.esc(detail) : '') + '</span>';
    }).join(' ');
  }

  function deltaCell(before, after) {
    var d = after - before;
    var sign = d > 0 ? '+' : d < 0 ? '−' : '';
    var cls = d > 0 ? 'rep-delta-up' : d < 0 ? 'rep-delta-down' : 'rep-delta-same';
    return '<span class="' + cls + '">' + sign + (d === 0 ? '0' : Math.abs(d)) + '</span>';
  }

  /* The overlay: the current floor plan, with where things used to be marked
     on it. Drawn on the *after* plan on purpose - that is the drawing somebody
     is holding, and rendering the old one would put the changes on a plan that
     no longer matches the building. */
  function renderAuditOverlay(fp, result, opts, ctx) {
    var url = floorPlanImageUrl(fp);
    if (!url) return '';
    var W = fp.width || 1, H = fp.height || 1;
    var minDim = Math.min(W, H);
    /* Floored on the long edge as every other map's marker is. On a 9000 x 500
       plan 1.2% of the short side is six units - under half a point on paper -
       and the changed AP was not there to find. */
    var dotR = Math.max(minDim * 0.012, Math.max(W, H) * 0.006);
    var sw = Math.max(minDim * 0.003, dotR * 0.25);
    var lblFont = dotR * 1.7;
    var shift = null;
    // The name beside a circle is what ties it to its row in the table.
    var tagItems = [];
    function nameTag(ap, x, y) {
      var text = apLabel(ap, 'short');
      var w = Math.max(text.length, 1) * lblFont * 0.62;
      // Laid out after every circle is known, so two tags cannot land on each other.
      tagItems.push({ text: text, x: x + dotR * 1.4 + w / 2, y: y, w: w, h: lblFont * 1.25 });
      return '';
    }
    result.floorNotes.forEach(function (n) { if (n.floorId === fp.id) shift = n; });

    function onThisFloor(loc) { return loc && loc.floorPlanId === fp.id; }
    var g = '';
    var drew = 0;

    result.changed.forEach(function (rec) {
      if (!onThisFloor(rec.after.location)) return;
      var ca = apCoord(rec.after);
      if (!ca) return;
      var moved = rec.changes.find(function (c) { return c.kind === 'moved'; });
      if (moved) {
        var cb = apCoord(rec.before);
        if (cb) {
          var was = shiftPoint(cb, shift);
          var fx = was.x;
          var fy = was.y;
          g += '<circle class="rep-aud-was" cx="' + fx + '" cy="' + fy + '" r="' + dotR
            + '" stroke-width="' + sw + '"/>'
            + '<line class="rep-aud-move" x1="' + fx + '" y1="' + fy + '" x2="' + ca.x
            + '" y2="' + ca.y + '" stroke-width="' + sw + '"/>';
        }
      }
      g += '<circle class="rep-aud-changed" cx="' + ca.x + '" cy="' + ca.y + '" r="' + dotR
        + '" stroke-width="' + sw + '"/>' + nameTag(rec.after, ca.x, ca.y);
      drew++;
    });
    result.added.forEach(function (ap) {
      if (!onThisFloor(ap.location)) return;
      var c = apCoord(ap); if (!c) return;
      g += '<circle class="rep-aud-added" cx="' + c.x + '" cy="' + c.y + '" r="' + dotR
        + '" stroke-width="' + sw + '"/>' + nameTag(ap, c.x, c.y);
      drew++;
    });
    /* A removed AP is drawn where it used to be, corrected for a re-crop if
       this floor had one - otherwise it lands wherever the old coordinate
       space happened to put it, which on a trimmed plan is off the sheet. */
    result.removed.forEach(function (ap) {
      var loc = ap.location || {};
      var pairedBefore = result.floorPairs.find(function (p) { return p.after.id === fp.id; });
      if (!pairedBefore || loc.floorPlanId !== pairedBefore.before.id) return;
      var c = apCoord(ap); if (!c) return;
      var at = shiftPoint(c, shift), x = at.x, y = at.y;
      g += '<g class="rep-aud-removed" transform="translate(' + x + ',' + y + ')">'
        + '<line x1="' + (-dotR) + '" y1="' + (-dotR) + '" x2="' + dotR + '" y2="' + dotR
        + '" stroke-width="' + sw + '"/>'
        + '<line x1="' + (-dotR) + '" y1="' + dotR + '" x2="' + dotR + '" y2="' + (-dotR)
        + '" stroke-width="' + sw + '"/></g>';
      nameTag(ap, x, y);
      drew++;
    });
    result.unchanged.forEach(function (rec) {
      if (!onThisFloor(rec.after.location)) return;
      var c = apCoord(rec.after); if (!c) return;
      g += '<circle class="rep-aud-same" cx="' + c.x + '" cy="' + c.y + '" r="' + (dotR * 0.6)
        + '" stroke-width="' + (sw * 0.6) + '"/>';
    });

    if (!drew) return '';
    spreadBoxes(tagItems).forEach(function (box, ti) {
      g += '<text class="rep-aud-lbl" x="' + (box.cx - box.w / 2) + '" y="' + (box.cy + lblFont * 0.35)
        + '" font-size="' + lblFont + '" fill="#111" stroke="#fff" stroke-width="' + (lblFont * 0.18)
        + '" paint-order="stroke" font-weight="700">' + WD.esc(tagItems[ti].text) + '</text>';
    });
    return planPageOpen('audit', fp.id, opts)
      + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + ' — what changed</h2>'
      + '<div class="rep-overview">'
      +   '<div class="rep-overview-plan" style="--w:' + W + ';--h:' + H + '">'
      +     '<img src="' + url + '" alt="Floor plan">'
      +     '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + g + '</svg>'
      +   '</div>'
      +   '<div class="rep-overview-key rep-aud-key">'
      +     '<span class="rep-aud-k rep-aud-k--added">Added</span>'
      +     '<span class="rep-aud-k rep-aud-k--changed">Changed</span>'
      +     '<span class="rep-aud-k rep-aud-k--was">Was here</span>'
      +     '<span class="rep-aud-k rep-aud-k--removed">Removed</span>'
      +     '<span class="rep-aud-k rep-aud-k--same">Unchanged</span>'
      +   '</div>'
      + '</div>'
      + '</section>';
  }

  function renderAuditReport(aps, opts, ctx) {
    /* No baseline is the report's ordinary starting state, not a fault. It
       says which control chooses one and where that control is, because a
       page reading "nothing to show" sends somebody looking for a file they
       have already got. */
    if (!baseline) {
      return '<div class="rep-empty rep-empty--wide">'
        + '<h2>Choose the earlier .esx to compare against</h2>'
        + '<p>This report needs two files: the project open in this tool is the '
        + '<b>after</b>, and the one you choose is the <b>before</b>.</p>'
        + '<p>Use <b>Choose the earlier .esx…</b> in the options panel on the '
        + 'left, under <b>Earlier project to compare against</b>. Nothing is '
        + 'written to either file, and the earlier one is only read.</p>'
        + (baselineError ? '<p class="rep-warn">' + WD.esc(baselineError) + '</p>' : '')
        + '</div>';
    }

    var threshold = Number(opts.moveThreshold);
    if (!isFinite(threshold) || threshold < 0) threshold = DEFAULT_MOVE_THRESHOLD_M;
    var result = compareProjects(baseline, proj, { threshold: threshold });

    var lead = { n: result.added.length + result.removed.length + result.changed.length,
                 label: 'Changes',
                 parts: [['APs added', result.added.length], ['APs removed', result.removed.length],
                         ['APs changed', result.changed.length]] };
    var head = opts.cover
      ? ctx.cover(proj.accessPoints, ctx.dateStr, 'Access points', opts, ctx,
                  [['Before', baselineName], ['After', fileName]], lead)
      : ctx.inlineHeader(proj.accessPoints.length, ctx.dateStr, 'Access points', opts, ctx, lead);

    /* ── which two files, in which order ─────────────────────────────────── */
    var nBefore = baseline.accessPoints.length;
    var nAfter = proj.accessPoints.length;
    var whichFiles = '<section class="rep-floor-section rep-dr-flow">'
      + '<h2 class="rep-floor-title">What is being compared</h2>'
      + '<table class="rep-ap-table">'
      + '<colgroup><col style="width:18%"><col style="width:46%"><col style="width:36%"></colgroup>'
      + '<thead><tr><th></th><th>File</th><th>Project name</th></tr></thead><tbody>'
      + '<tr><td class="rep-name">Before</td><td class="rep-name">' + WD.esc(baselineName)
      +   '</td><td class="rep-name">' + WD.esc(baseline.projectName || '—') + '</td></tr>'
      + '<tr><td class="rep-name">After</td><td class="rep-name">' + WD.esc(fileName)
      +   '</td><td class="rep-name">' + WD.esc(proj.projectName || '—') + '</td></tr>'
      + '</tbody></table>'
      + '<p class="rep-aud-note">A movement counts as a move at '
      +   WD.esc(fmtLength(threshold, opts)) + ' or more. Smaller differences are '
      +   'left out, because a design nudged by a few centimetres is not an access '
      +   'point somebody put somewhere else.</p>'
      + (result.noScaleFloors.length
          ? '<p class="rep-aud-note">' + WD.esc(result.noScaleFloors.map(function (n) { return n.name; }).join(', '))
            + (result.noScaleFloors.length === 1 ? ' has' : ' have')
            + ' no scale set, so a move there cannot be measured in distance. It is '
            + 'measured in image pixels instead, and counts at ' + NO_SCALE_MOVE_PX
            + ' px or more.</p>'
          : '')
      + (result.matchedByName
          ? '<p class="rep-aud-note">' + result.matchedByName + ' access point'
            + (result.matchedByName === 1 ? ' was' : 's were')
            + ' paired by name rather than by the id Ekahau gives them, which '
            + 'happens when one is deleted and re-added. Those pairings are a '
            + 'judgement rather than a fact.</p>'
          : '')
      + '</section>';

    /* ── the counts ──────────────────────────────────────────────────────── */
    var bRadios = radioIndexFor(baseline), aRadios = radioIndexFor(proj);
    function countDirectional(project, idx) {
      // Each side against its own antennas: the before file's panel may be
      // one the after file no longer carries, which counted it as zero.
      return (project.accessPoints || []).filter(function (a) {
        return radioIsDirectional(idx[a.id], project.antennas || {});
      }).length;
    }
    var statRows = [
      ['Access points', nBefore, nAfter],
      ['Floor plans', (baseline.floorPlans || []).length, (proj.floorPlans || []).length],
      ['Directional APs', countDirectional(baseline, bRadios), countDirectional(proj, aRadios)],
      ['Radios', (baseline.radios || []).length, (proj.radios || []).length],
    ];
    var stats = '<section class="rep-floor-section rep-dr-flow">'
      + '<h2 class="rep-floor-title">Before and after</h2>'
      + '<table class="rep-ap-table">'
      + '<colgroup><col style="width:46%"><col style="width:18%"><col style="width:18%"><col style="width:18%"></colgroup>'
      + '<thead><tr><th>Count</th><th class="rep-num">Before</th>'
      +   '<th class="rep-num">After</th><th class="rep-num">Change</th></tr></thead><tbody>'
      + statRows.map(function (r) {
          return '<tr><td class="rep-name">' + WD.esc(r[0]) + '</td>'
            + '<td class="rep-az">' + r[1] + '</td>'
            + '<td class="rep-az">' + r[2] + '</td>'
            + '<td class="rep-az">' + deltaCell(r[1], r[2]) + '</td></tr>';
        }).join('')
      + '<tr><td class="rep-name">Added</td><td class="rep-az">—</td>'
      +   '<td class="rep-az">' + result.added.length + '</td><td class="rep-az"></td></tr>'
      + '<tr><td class="rep-name">Removed</td><td class="rep-az">' + result.removed.length
      +   '</td><td class="rep-az">—</td><td class="rep-az"></td></tr>'
      + '<tr><td class="rep-name">Changed</td><td class="rep-az">—</td>'
      +   '<td class="rep-az">' + result.changed.length + '</td><td class="rep-az"></td></tr>'
      + '<tr><td class="rep-name">Unchanged</td><td class="rep-az">—</td>'
      +   '<td class="rep-az">' + result.unchanged.length + '</td><td class="rep-az"></td></tr>'
      + '</tbody></table>'
      + '</section>';

    /* ── a re-cropped plan, said out loud ────────────────────────────────── */
    var cropNote = '';
    if (result.floorNotes.length) {
      var rescaled = result.floorNotes.some(function (n) { return n.scale !== 1; });
      cropNote = '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">Floor plans that were re-cropped'
        + (rescaled ? ' or re-scaled' : '') + '</h2>'
        + '<p class="rep-aud-note">Positions inside an .esx are measured from the '
        + 'corner of the floor plan image, so trimming a plan moves every '
        + 'coordinate on it by the same amount. These floors changed size between '
        + 'the two files. The shift has been measured and taken out, so what is '
        + 'listed below is movement relative to the building rather than to the '
        + 'image — without that, every access point on these floors would be '
        + 'reported as having moved.'
        + (rescaled ? ' A plan imported again at a different resolution also '
          + 'changes the scale of every coordinate; that has been allowed for too.' : '')
        + '</p>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:34%"><col style="width:22%"><col style="width:22%"><col style="width:22%"></colgroup>'
        + '<thead><tr><th>Floor</th><th class="rep-num">Before</th>'
        +   '<th class="rep-num">After</th><th class="rep-num">Shift taken out</th></tr></thead><tbody>'
        + result.floorNotes.map(function (n) {
            return '<tr><td class="rep-name">' + WD.esc(n.name) + '</td>'
              + '<td class="rep-az">' + n.beforeSize[0] + '×' + n.beforeSize[1] + '</td>'
              + '<td class="rep-az">' + n.afterSize[0] + '×' + n.afterSize[1] + '</td>'
              + '<td class="rep-az">' + (n.scale !== 1 ? 'scaled ×' + fmt(n.scale, 2) + ', ' : '')
              + fmt(n.dx, 0) + ', ' + fmt(n.dy, 0) + ' px</td></tr>';
          }).join('')
        + '</tbody></table></section>';
    }

    /* ── the changes, per floor ──────────────────────────────────────────── */
    function apRowsTable(title, rows, withChanges) {
      if (!rows.length) return '';
      return '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">' + WD.esc(title) + ' (' + rows.length + ')</h2>'
        + '<table class="rep-ap-table">'
        + (withChanges
            ? '<colgroup><col style="width:30%"><col style="width:20%"><col style="width:50%"></colgroup>'
              + '<thead><tr><th>Access point</th><th>Floor</th><th>What changed</th></tr></thead>'
            : '<colgroup><col style="width:34%"><col style="width:24%"><col style="width:42%"></colgroup>'
              + '<thead><tr><th>Access point</th><th>Floor</th><th>Model</th></tr></thead>')
        + '<tbody>' + rows.join('') + '</tbody></table></section>';
    }

    function floorNameForAp(ap, project) {
      var id = (ap.location || {}).floorPlanId;
      var f = (project.floorPlans || []).find(function (x) { return x.id === id; });
      return (f && f.name) || '—';
    }

    var changedRows = result.changed.slice().sort(function (a, b) {
      return String(a.after.name || '').localeCompare(String(b.after.name || ''),
                                                      undefined, { numeric: true });
    }).map(function (rec) {
      return '<tr>'
        + '<td class="rep-name">' + WD.esc(rec.after.name || '(unnamed)') + '</td>'
        + '<td class="rep-name" title="' + WD.escAttr(floorNameForAp(rec.after, proj)) + '">'
        + WD.esc(shortFloorLabel(floorNameForAp(rec.after, proj))) + '</td>'
        + '<td>' + changeSummaryCell(rec, opts, ctx) + '</td>'
        + '</tr>';
    });
    var addedRows = result.added.slice().sort(function (a, b) {
      return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
    }).map(function (ap) {
      return '<tr><td class="rep-name">' + WD.esc(ap.name || '(unnamed)') + '</td>'
        + '<td class="rep-name" title="' + WD.escAttr(floorNameForAp(ap, proj)) + '">'
        + WD.esc(shortFloorLabel(floorNameForAp(ap, proj))) + '</td>'
        + '<td class="rep-name">' + WD.esc(ap.model || '—') + '</td></tr>';
    });
    var removedRows = result.removed.slice().sort(function (a, b) {
      return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
    }).map(function (ap) {
      return '<tr><td class="rep-name">' + WD.esc(ap.name || '(unnamed)') + '</td>'
        + '<td class="rep-name" title="' + WD.escAttr(floorNameForAp(ap, baseline)) + '">'
        + WD.esc(shortFloorLabel(floorNameForAp(ap, baseline))) + '</td>'
        + '<td class="rep-name">' + WD.esc(ap.model || '—') + '</td></tr>';
    });

    /* Floors that came or went, or changed name. They used to be computed and
       never printed: one dropped and one added read "Floor plans 3 → 3". */
    var floorChangeRows = [];
    function apsOn(project, id) {
      return (project.accessPoints || []).filter(function (a) {
        return (a.location || {}).floorPlanId === id;
      }).length;
    }
    function nAps(n) { return n + ' access point' + (n === 1 ? '' : 's'); }
    result.addedFloors.forEach(function (f) {
      floorChangeRows.push('<tr><td class="rep-name">Added</td><td class="rep-name">'
        + WD.esc(f.name || '(unnamed)') + '</td><td class="rep-name">'
        + nAps(apsOn(proj, f.id)) + ' on it now</td></tr>');
    });
    result.removedFloors.forEach(function (f) {
      floorChangeRows.push('<tr><td class="rep-name">Removed</td><td class="rep-name">'
        + WD.esc(f.name || '(unnamed)') + '</td><td class="rep-name">'
        + nAps(apsOn(baseline, f.id)) + ' were on it</td></tr>');
    });
    result.renamedFloors.forEach(function (f) {
      floorChangeRows.push('<tr><td class="rep-name">Renamed</td><td class="rep-name">'
        + WD.esc(f.to) + '</td><td class="rep-name">was “' + WD.esc(f.from) + '”</td></tr>');
    });
    var floorChanges = floorChangeRows.length
      ? '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">Floor plans changed (' + floorChangeRows.length + ')</h2>'
        + '<table class="rep-ap-table">'
        + '<colgroup><col style="width:20%"><col style="width:40%"><col style="width:40%"></colgroup>'
        + '<thead><tr><th>Change</th><th>Floor plan</th><th>Detail</th></tr></thead>'
        + '<tbody>' + floorChangeRows.join('') + '</tbody></table></section>'
      : '';

    var shiftNote = '';
    if (result.uniformShifts.length) {
      shiftNote = '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">Many access points moved together</h2>'
        + result.uniformShifts.map(function (u) {
            return '<p class="rep-aud-note">' + u.count + ' of ' + nAps(u.total) + ' on '
              + WD.esc(u.name) + ' moved by the same '
              + WD.esc(u.metres === null ? fmt(u.px, 0) + ' px' : fmtLength(u.metres, opts))
              + ' in the same direction (' + fmt(u.dx, 0) + ', ' + fmt(u.dy, 0)
              + ' px). That pattern usually means the floor plan image was shifted or '
              + 'imported again, not that each access point was moved. They are all '
              + 'listed below.</p>';
          }).join('')
        + '</section>';
    }

    var nothingChanged = '';
    if (!result.changed.length && !result.added.length && !result.removed.length
        && !floorChangeRows.length && !result.floorNotes.length) {
      nothingChanged = '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">Nothing changed</h2>'
        + '<p class="rep-aud-note">All ' + result.unchanged.length + ' access point'
        + (result.unchanged.length === 1 ? ' is' : 's are')
        + ' the same in both files, in everything this report compares: name, model, '
        + 'floor, position, aim, mount, antenna, channel, width and transmit power. '
        + 'That is a result, not an empty report.</p></section>';
    }

    var floorSections = '';
    if (opts.overlay !== false) {
      sortedFloorOrder({}).forEach(function (fp) {
        if (fp.id === '_none') return;
        floorSections += renderAuditOverlay(fp, result, opts, ctx);
      });
    }

    /* The notes pages are unbounded, so they go last and they go in the return
       expression - see tests/test_ap_notes_last.py, and the AP Placement Map
       that appended them twenty lines early and put the compass page after
       the lot. */
    return head + whichFiles + stats + cropNote + floorChanges + shiftNote
      + nothingChanged
      + apRowsTable('Changed', changedRows, true)
      + apRowsTable('Added', addedRows, false)
      + apRowsTable('Removed', removedRows, false)
      + floorSections
      + heatmapSection(opts)
      + renderReportFooter(opts, ctx)
      /* Every access point, not the filtered list. This report hides the AP
         filter panel (``noApFilter``), and with it hidden ``renderReport``
         defaults "include omni" to off - so passing the filtered list here
         would quietly drop the notes on every omni AP in the project, on a
         page nobody had a control to correct. */
      + apNotesPages(proj.accessPoints, opts, ctx);
  }

  /* ══ RF design review ══════════════════════════════════════════════════

     A pre-flight check on the design before it leaves the designer: the
     mistakes that are cheap to fix in Ekahau and expensive to find on site.
     Every rule reads only what the .esx stores - channel, width, transmit
     power, antenna, mount, name, position - and says on the page what it
     checked, so a clean result means something.

     Kept as plain functions over a parsed project with no DOM, like the
     comparison above, because the awkward parts are arithmetic.

     **Channels are 20 MHz centre frequencies.** Ekahau stores a bonded
     channel as the list of the 20 MHz channels it covers, so the width is
     the length of that list times twenty, and two radios share air when
     their lists share any frequency - a 36/80 and a 44/20 are co-channel,
     which is what a reuse check has to catch. The channel printed for a
     bonded block is its lowest 20 MHz channel; the page says so. */

  var DR_DEFAULT_CCI_M = 20;
  var DR_PLANS_24 = { '1-6-11': [1, 6, 11], '1-5-9-13': [1, 5, 9, 13] };
  // 2.4 GHz should run at least this far below 5 GHz on the same AP, or the
  // 2.4 cell outgrows the 5 GHz one and dual-band clients stick to 2.4.
  var DR_BAND_BALANCE_DB = 3;
  // At or below this a mount height is the field's empty value, not a height.
  var DR_UNSET_HEIGHT_M = 0.5;
  var DR_SEVERITY_ORDER = { fix: 0, check: 1, note: 2 };
  var DR_SEVERITY_LABEL = { fix: 'Fix', check: 'Check', note: 'Note' };
  var DR_SEVERITY_CHIP = { fix: 'high', check: 'medium', note: 'low' };

  function drRadioInfo(r) {
    var f = (r.channelByCenterFrequencyDefinedNarrowChannels || [])
      .map(Number).filter(function (x) { return isFinite(x) && x > 0; })
      .sort(function (a, b) { return a - b; });
    return {
      radio: r,
      freqs: f,
      band: f.length ? _covBandFromChannel(f) : null,
      channel: f.length ? freqToChannel(f[0]) : null,
      width: f.length * 20,
      tx: typeof r.transmitPower === 'number' && isFinite(r.transmitPower) ? r.transmitPower : null,
    };
  }

  // "36/80" for a bonded block, "6" for a plain 20 MHz channel.
  function drChannelText(info) {
    if (info.channel == null) return '—';
    return info.width > 20 ? info.channel + '/' + info.width : String(info.channel);
  }

  // Bluetooth and other non-Wi-Fi radios carry no channel plan, and a
  // radio switched off in the design is not on the air.
  function drIsLiveWifi(r) {
    return !!r && r.enabled !== false
      && (!r.radioTechnology || r.radioTechnology === 'IEEE802_11');
  }

  function drSharesAir(a, b) {
    for (var i = 0; i < a.freqs.length; i++) {
      if (b.freqs.indexOf(a.freqs[i]) !== -1) return true;
    }
    return false;
  }

  // 5 GHz UNII-2 and UNII-2e: 52 to 144.
  function drIsDfs(info) {
    return info.band === 'FIVE' && info.freqs.some(function (f) { return f >= 5250 && f <= 5730; });
  }

  // Preferred scanning channels: 5, 21, 37 ... 229. A 6 GHz-only client finds
  // an AP by scanning these, so a block holding none of them is found late
  // or not at all unless something else advertises it.
  function drHoldsPsc(info) {
    return info.freqs.some(function (f) {
      var ch = freqToChannel(f);
      return typeof ch === 'number' && ch >= 5 && (ch - 5) % 16 === 0;
    });
  }

  function drGenericName(name) {
    var n = String(name || '').trim();
    if (!n) return 'No name';
    if (/^[0-9a-f]{2}([:\-.]?[0-9a-f]{2}){5}$/i.test(n)) return 'A MAC address as the name';
    if (/^(simulated|measured)?[\s\-_]*(ap|access[\s\-_]*point)[\s\-_#]*\d*$/i.test(n)) {
      return 'Only \u201cAP\u201d and a number';
    }
    return '';
  }

  function drNameSort(a, b) {
    return String((a.ap && a.ap.name) || a.floor).localeCompare(String((b.ap && b.ap.name) || b.floor), undefined, { numeric: true })
      || String(a.detail || '').localeCompare(String(b.detail || ''));
  }
  /* The review itself. *p* is a parsed project; *aps* the access points to
     review (the AP filter panel applies); *o* the options:

       cciMeters  co-channel neighbours closer than this are listed
       plan24     '1-6-11' or '1-5-9-13'
       txCeiling  a radio above this many dBm is listed; null for no check
       bandBalance  check 2.4 GHz runs DR_BAND_BALANCE_DB below 5 GHz

     Returns { findings, channelUse, pairs, radiosReviewed, apsReviewed }.
     ``pairs`` is every co-channel pair under the distance, per floor and band,
     which is what the channel map draws its lines from. */
  function designReview(p, aps, o) {
    o = o || {};
    var cci = Number(o.cciMeters);
    if (!isFinite(cci) || cci <= 0) cci = DR_DEFAULT_CCI_M;
    var plan = DR_PLANS_24[o.plan24] || DR_PLANS_24['1-6-11'];
    var ceiling = (o.txCeiling == null || o.txCeiling === '' || o.txCeiling === 'off')
      ? null : Number(o.txCeiling);
    if (ceiling != null && !isFinite(ceiling)) ceiling = null;

    var floors = {};
    (p.floorPlans || []).forEach(function (f) { floors[f.id] = f; });
    function floorOf(ap) {
      var id = ap.location && ap.location.floorPlanId;
      return (id && floors[id]) || null;
    }
    function floorName(ap) {
      var f = floorOf(ap);
      return f ? (f.name || 'Floor plan') : '(No floor plan)';
    }

    var radiosByAp = {};
    (p.radios || []).forEach(function (r) {
      if (!r || !r.accessPointId) return;
      (radiosByAp[r.accessPointId] = radiosByAp[r.accessPointId] || []).push(r);
    });

    var F = {};
    function finding(id, severity, title, why) {
      if (!F[id]) F[id] = { id: id, severity: severity, title: title, why: why, rows: [] };
      return F[id];
    }
    function add(id, severity, title, why, ap, detail) {
      finding(id, severity, title, why).rows.push({ ap: ap, floor: floorName(ap), detail: detail || '' });
    }

    /* ── naming and placement ───────────────────────────────────────────── */
    var byName = {};
    aps.forEach(function (ap) {
      var key = String(ap.name || '').trim().toLowerCase();
      if (key) (byName[key] = byName[key] || []).push(ap);
    });
    Object.keys(byName).forEach(function (k) {
      var group = byName[k];
      if (group.length < 2) return;
      group.forEach(function (ap, i) {
        // The rows would otherwise read identically, and the point is to find
        // each one in Ekahau: the model and channels are what tell them apart.
        var tell = (radiosByAp[ap.id] || []).filter(drIsLiveWifi).map(drRadioInfo)
          .filter(function (info) { return info.freqs.length; })
          .map(function (info) { return _covBandLabel(info.band) + ' ch ' + drChannelText(info); });
        add('dupName', 'fix', 'Access points sharing a name',
            'The name is what goes on the label, in the controller and in the ticket. Two APs with one name are one AP to everyone after the designer.',
            ap, (i + 1) + ' of ' + group.length + ' with this name'
              + (ap.model ? ' \u00b7 ' + ap.model : '')
              + (tell.length ? ' \u00b7 ' + tell.join(', ') : ''));
      });
    });
    aps.forEach(function (ap) {
      var g = drGenericName(ap.name);
      if (g) {
        add('genericName', 'check', 'Access points without a real name',
            'An installer cannot tell these apart on site, and the controller will learn them by MAC address.',
            ap, g);
      }
      if (!floorOf(ap)) {
        add('noFloor', 'check', 'Access points on no floor plan',
            'Nothing here says where these go. Every placement sheet leaves them out.', ap, '');
      }
      if (!String(ap.model || '').trim()) {
        add('noModel', 'check', 'Access points with no model',
            'The Bill of Materials counts them as "Unknown", and the prediction used a generic radio.', ap, '');
      }
    });

    /* ── per radio ──────────────────────────────────────────────────────── */
    var placed = [];          // { ap, info, floor, x, y }
    var radiosReviewed = 0;
    aps.forEach(function (ap) {
      var rs = (radiosByAp[ap.id] || []).filter(drIsLiveWifi);
      var infos = rs.map(drRadioInfo);
      radiosReviewed += infos.length;

      var primary = rs[0] || null;
      var height = primary && typeof primary.antennaHeight === 'number' ? primary.antennaHeight : null;
      if (rs.length && (height == null || height <= DR_UNSET_HEIGHT_M)) {
        add('noHeight', 'check', 'Access points with no mount height',
            'The prediction assumed a height nobody chose, and the installer has nothing to hang it at.',
            ap, height == null ? 'Not recorded' : fmtLength(height, o));
      }
      var aimless = rs.filter(function (r) {
        return antennaIsDirectional(p.antennas && p.antennas[r.antennaTypeId])
          && (r.antennaDirection == null || !isFinite(Number(r.antennaDirection)));
      });
      if (aimless.length) {
        add('noAzimuth', 'fix', 'Directional antennas with no azimuth',
            'A directional antenna with no bearing cannot be aimed, and the prediction pointed it somewhere by default.',
            ap, (p.antennas[aimless[0].antennaTypeId] || {}).name || 'Directional antenna');
      }

      var five = null, two = null;
      infos.forEach(function (info) {
        if (!info.freqs.length) {
          add('noChannel', 'check', 'Radios with no channel',
              'The design never committed to a channel, so nothing about reuse can be read from it.', ap, '');
          return;
        }
        var ch = drChannelText(info);
        var bandText = _covBandLabel(info.band);
        if (info.tx == null) {
          add('noTx', 'check', 'Radios with no transmit power',
              'The prediction used a default, and the controller profile has no number to copy.',
              ap, bandText + ' ch ' + ch);
        } else if (ceiling != null && info.tx > ceiling) {
          add('txCeiling', 'check', 'Radios above ' + fmt(ceiling, 1) + ' dBm',
              'A cell sized by AP power that clients cannot answer at is a one-way link. Phones transmit around 14–17 dBm.',
              ap, bandText + ' ch ' + ch + ' at ' + fmt(info.tx, 1) + ' dBm');
        }
        if (info.band === 'TWO') {
          if (!two || (info.tx != null && (two.tx == null || info.tx > two.tx))) two = info;
          if (info.width > 20) {
            add('wide24', 'fix', '2.4 GHz radios wider than 20 MHz',
                'There is room for one 40 MHz channel in 2.4 GHz, so every other radio overlaps it.',
                ap, 'ch ' + ch);
          }
          var off = info.freqs.map(freqToChannel).filter(function (c) { return plan.indexOf(c) === -1; });
          if (off.length && info.width === 20) {
            add('off24', 'fix', '2.4 GHz channels off the ' + plan.join('/') + ' plan',
                'Channels between the plan’s overlap two of its channels at once: adjacent-channel interference rather than reuse.',
                ap, 'ch ' + ch);
          }
        } else if (info.band === 'FIVE') {
          if (!five || (info.tx != null && (five.tx == null || info.tx > five.tx))) five = info;
          if (info.width >= 160) {
            add('wide160', 'check', '5 GHz radios at 160 MHz',
                'There are two 160 MHz channels in 5 GHz, so reuse between neighbours is almost certain.',
                ap, 'ch ' + ch);
          }
          if (drIsDfs(info)) {
            add('dfs', 'note', '5 GHz radios on DFS channels',
                'Radar detection can move these off channel for a minute or more. Fine for most sites; worth knowing near an airport, a port or weather radar.',
                ap, 'ch ' + ch);
          }
        } else if (info.band === 'SIX') {
          if (!drHoldsPsc(info)) {
            add('psc', 'note', '6 GHz radios with no preferred scanning channel',
                'A 6 GHz-only client looks on the preferred scanning channels (5, 21, 37 …) first. Fine where the AP is also discoverable on 5 GHz.',
                ap, 'ch ' + ch);
          }
        }
        var f = floorOf(ap);
        var c = ap.location && ap.location.coord;
        if (f && c && isFinite(c.x) && isFinite(c.y)) {
          placed.push({ ap: ap, info: info, floor: f, x: c.x, y: c.y });
        }
      });

      if (o.bandBalance !== false && two && five && two.tx != null && five.tx != null
          && two.tx > five.tx - DR_BAND_BALANCE_DB) {
        add('bandBalance', 'check',
            '2.4 GHz less than ' + DR_BAND_BALANCE_DB + ' dB below 5 GHz',
            'With 2.4 GHz as loud as 5 GHz, the 2.4 cell is the bigger one and dual-band clients stay on it.',
            ap, '2.4 GHz ' + fmt(two.tx, 1) + ' dBm, 5 GHz ' + fmt(five.tx, 1) + ' dBm');
      }
    });

    /* ── co-channel neighbours, per floor ───────────────────────────────── */
    var pairs = [];
    var unscaled = {};
    var byFloorBand = {};
    placed.forEach(function (pl) {
      var key = pl.floor.id + '\u0000' + pl.info.band;
      (byFloorBand[key] = byFloorBand[key] || []).push(pl);
    });
    Object.keys(byFloorBand).forEach(function (key) {
      var list = byFloorBand[key];
      var mPerU = Number(list[0].floor.metersPerUnit);
      if (!(mPerU > 0)) { unscaled[list[0].floor.id] = list[0].floor; return; }
      list.forEach(function (a) { a.near = null; a.within = 0; });
      for (var i = 0; i < list.length; i++) {
        for (var j = i + 1; j < list.length; j++) {
          var a = list[i], b = list[j];
          if (a.ap.id === b.ap.id || !drSharesAir(a.info, b.info)) continue;
          var d = Math.hypot(a.x - b.x, a.y - b.y) * mPerU;
          if (!a.near || d < a.near.d) a.near = { ap: b.ap, d: d, info: b.info };
          if (!b.near || d < b.near.d) b.near = { ap: a.ap, d: d, info: a.info };
          if (d < cci) {
            a.within++; b.within++;
            pairs.push({ floorId: a.floor.id, band: a.info.band, a: a, b: b, meters: d });
          }
        }
      }
      list.forEach(function (pl) {
        if (!pl.near || pl.near.d >= cci) return;
        add('cci-' + pl.info.band, 'check',
            _covBandLabel(pl.info.band) + ' co-channel neighbours closer than ' + fmtLength(cci, o),
            pl.info.band === 'TWO'
              ? 'Two radios on the same channel within earshot share one channel\u2019s airtime. With three channels in 2.4 GHz, a long list here usually means too many 2.4 GHz radios are on: turn some off or down rather than re-channel.'
              : 'Two radios on the same channel within earshot share one channel\u2019s airtime between both cells. Each radio is listed once, so a pair appears as two rows.',
            pl.ap,
            'ch ' + drChannelText(pl.info) + ': ' + (pl.near.ap.name || '(unnamed)')
              + ' (ch ' + drChannelText(pl.near.info) + ') at ' + fmtLength(pl.near.d, o)
              + (pl.within > 1 ? ' · ' + pl.within + ' within ' + fmtLength(cci, o) : ''));
      });
    });
    Object.keys(unscaled).forEach(function (id) {
      var f = unscaled[id];
      /* 'check', not 'note': the notes can be switched off, and with them went
         the only sign that co-channel neighbours had not been looked for on
         this floor - while its map said there were none. */
      finding('noScale', 'check', 'Floors with no scale',
              'Distances cannot be measured on a plan that was never scaled, so co-channel neighbours were not checked there.')
        .rows.push({ ap: null, floor: f.name || 'Floor plan', detail: '' });
    });

    /* ── channel use, per floor and band ────────────────────────────────── */
    var use = {};
    placed.forEach(function (pl) {
      var fk = pl.floor.id;
      use[fk] = use[fk] || { floor: pl.floor, bands: {} };
      var b = use[fk].bands[pl.info.band] = use[fk].bands[pl.info.band] || { radios: 0, channels: {} };
      b.radios++;
      var ck = drChannelText(pl.info);
      b.channels[ck] = b.channels[ck] || { text: ck, first: pl.info.freqs[0], count: 0 };
      b.channels[ck].count++;
    });

    var findings = Object.keys(F).map(function (k) {
      F[k].rows.sort(drNameSort);
      return F[k];
    }).sort(function (a, b) {
      return DR_SEVERITY_ORDER[a.severity] - DR_SEVERITY_ORDER[b.severity]
        || b.rows.length - a.rows.length || a.title.localeCompare(b.title);
    });

    return {
      findings: findings,
      channelUse: use,
      pairs: pairs,
      unscaled: unscaled,
      cciMeters: cci,
      plan24: plan,
      radiosReviewed: radiosReviewed,
      apsReviewed: aps.length,
    };
  }

  function drOptions(opts) {
    return {
      cciMeters: opts.cciDistance,
      plan24: opts.plan24,
      txCeiling: opts.txCeiling,
      bandBalance: opts.bandBalance !== false,
      units: opts.units,
    };
  }

  function renderDesignReviewReport(aps, opts, ctx) {
    var res = designReview(proj, aps, drOptions(opts));
    var shown = res.findings.filter(function (f) {
      return opts.showNotes !== false || f.severity !== 'note';
    });

    // What is listed below, not what was found: with the notes switched off the
    // Note tile still said 15, and the three tiles summed to more than the page.
    var counts = { fix: 0, check: 0, note: 0 };
    shown.forEach(function (f) { counts[f.severity] += f.rows.length; });
    var lead = { n: counts.fix + counts.check + (opts.showNotes !== false ? counts.note : 0),
                 label: 'Findings',
                 parts: [['Fix', counts.fix], ['Check', counts.check]]
                   .concat(opts.showNotes !== false ? [['Note', counts.note]] : []) };
    var head = opts.cover
      ? ctx.cover(aps, ctx.dateStr, 'Access points reviewed', null, null, null, lead)
      : ctx.inlineHeader(aps.length, ctx.dateStr, 'Access points reviewed', null, null, lead);
    var verdict = counts.fix
      ? counts.fix + ' item' + (counts.fix === 1 ? '' : 's') + ' to fix before this design is handed over.'
      : counts.check
        ? 'Nothing to fix. ' + counts.check + ' item' + (counts.check === 1 ? '' : 's') + ' worth a second look.'
        : 'Nothing to fix and nothing to check. That is a result, not an empty report.';

    var score = '<section class="rep-floor-section rep-dr-flow">'
      + '<h2 class="rep-floor-title">Result</h2>'
      + '<div class="rep-hotspot-stats">'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--severity"><b>' + counts.fix + '</b><span>Fix</span></div>'
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--carrier"><b>' + counts.check + '</b><span>Check</span></div>'
      +   (opts.showNotes !== false
            ? '<div class="rep-hotspot-stat rep-hotspot-stat--iphone"><b>' + counts.note + '</b><span>Note</span></div>' : '')
      +   '<div class="rep-hotspot-stat rep-hotspot-stat--total"><b>' + res.radiosReviewed + '</b><span>Radios reviewed</span></div>'
      + '</div>'
      + '<p class="rep-aud-note rep-dr-verdict">' + WD.esc(verdict) + '</p>'
      + (aps.length < (proj.accessPoints || []).length
          ? '<p class="rep-aud-note"><b>Reviewed ' + aps.length + ' of ' + proj.accessPoints.length
            + ' access points.</b> The AP filter and the Include omni / directional options leave the rest out, '
            + 'and co-channel neighbours are only looked for among the ones reviewed.</p>' : '')
      + '<p class="rep-aud-note">Co-channel neighbours are listed when they are closer than '
      +   WD.esc(fmtLength(res.cciMeters, opts)) + ' on the same floor. 2.4 GHz is checked against the '
      +   WD.esc(res.plan24.join('/')) + ' plan.'
      +   (opts.txCeiling && opts.txCeiling !== 'off'
            ? ' Transmit power is checked against ' + WD.esc(opts.txCeiling) + ' dBm.' : '')
      + '</p>'
      + '</section>';

    var summary = '';
    if (shown.length) {
      summary = '<section class="rep-floor-section rep-dr-flow">'
        + '<h2 class="rep-floor-title">Findings</h2>'
        + '<table class="rep-ap-table rep-dr-summary">'
        + '<colgroup><col style="width:12%"><col style="width:40%"><col style="width:10%"><col style="width:38%"></colgroup>'
        + '<thead><tr><th></th><th>Finding</th><th class="rep-num">Count</th><th>Why it matters</th></tr></thead><tbody>'
        + shown.map(function (f) {
            return '<tr><td>' + drChip(f.severity) + '</td>'
              + '<td class="rep-name">' + WD.esc(f.title) + '</td>'
              + '<td class="rep-az">' + f.rows.length + '</td>'
              + '<td>' + WD.esc(f.why) + '</td></tr>';
          }).join('')
        + '</tbody></table></section>';
    }

    var detail = shown.map(function (f) {
      var floorOnly = f.id === 'noScale';
      return '<section class="rep-floor-section rep-dr-flow rep-dr-finding">'
        + '<h2 class="rep-floor-title">' + drChip(f.severity) + ' ' + WD.esc(f.title)
        +   ' (' + f.rows.length + ')</h2>'
        + '<p class="rep-aud-note">' + WD.esc(f.why) + '</p>'
        + '<table class="rep-ap-table">'
        + (floorOnly
            ? '<colgroup><col style="width:100%"></colgroup><thead><tr><th>Floor</th></tr></thead>'
            : '<colgroup><col style="width:30%"><col style="width:24%"><col style="width:46%"></colgroup>'
              + '<thead><tr><th>Access point</th><th>Floor</th><th>Detail</th></tr></thead>')
        + '<tbody>' + f.rows.map(function (r) {
            if (floorOnly) return '<tr><td class="rep-name" title="' + WD.escAttr(r.floor) + '">' + WD.esc(shortFloorLabel(r.floor)) + '</td></tr>';
            return '<tr><td class="rep-name">' + WD.esc((r.ap && r.ap.name) || '(unnamed)') + '</td>'
              + '<td class="rep-name" title="' + WD.escAttr(r.floor) + '">' + WD.esc(shortFloorLabel(r.floor)) + '</td>'
              + '<td>' + WD.esc(r.detail || '—') + '</td></tr>';
          }).join('') + '</tbody></table></section>';
    }).join('');

    var channelPlan = opts.channelTable !== false ? renderDrChannelUse(res) : '';

    var maps = '';
    if (opts.channelMap !== false) {
      var band = opts.mapBand === 'TWO' || opts.mapBand === 'SIX' ? opts.mapBand : 'FIVE';
      sortedFloorOrder({}).forEach(function (fp) {
        if (fp.id === '_none') return;
        maps += renderDrChannelMap(fp, aps, res, band, opts);
      });
    }

    var method = '<section class="rep-floor-section rep-dr-flow rep-cov-method">'
      + '<h2 class="rep-floor-title">What was checked</h2>'
      + '<div class="rep-hotspot-method">'
      + '<p>Every rule reads the design as Ekahau stores it: channel, width, transmit power, antenna, '
      +   'mount height, name and position. Nothing is predicted or re-simulated here.</p>'
      + '<p><b>Co-channel neighbours</b> are two radios in the same band whose channels share any 20 MHz '
      +   'channel, on the same floor, closer than the distance chosen. A bonded channel is printed as its '
      +   'lowest 20 MHz channel and its width, so 36/80 is 36 to 48. Distance is straight-line on the plan; '
      +   'walls are not counted, and neither is reuse between floors, which depends on the slab.</p>'
      + '<p><b>Disabled radios</b> and radios that are not Wi-Fi are left out of every check.</p>'
      + '</div></section>';

    return head + score + summary + channelPlan + detail + maps + method
      + heatmapSection(opts)
      + apNotesPages(aps, opts, ctx)
      + renderReportFooter(opts, ctx);
  }

  function drChip(sev) {
    return '<span class="rep-sev-chip rep-sev-chip--' + DR_SEVERITY_CHIP[sev] + '">'
      + DR_SEVERITY_LABEL[sev] + '</span>';
  }

  function renderDrChannelUse(res) {
    var rows = '';
    sortedFloorOrder({}).forEach(function (fp) {
      var u = res.channelUse[fp.id];
      if (!u) return;
      ['TWO', 'FIVE', 'SIX'].forEach(function (band) {
        var b = u.bands[band];
        if (!b) return;
        var chans = Object.keys(b.channels).map(function (k) { return b.channels[k]; })
          .sort(function (x, y) { return x.first - y.first; });
        rows += '<tr><td class="rep-name" title="' + WD.escAttr(fp.name || '') + '">' + WD.esc(shortFloorLabel(fp.name) || 'Floor plan') + '</td>'
          + '<td class="rep-nowrap">' + _covBandLabel(band) + '</td>'
          + '<td class="rep-az">' + b.radios + '</td>'
          + '<td>' + chans.map(function (c) {
              return WD.esc(c.text) + ' <span class="rep-alt">×' + c.count + '</span>';
            }).join(' · ') + '</td></tr>';
      });
    });
    if (!rows) return '';
    return '<section class="rep-floor-section rep-dr-flow">'
      + '<h2 class="rep-floor-title">Channel plan</h2>'
      + '<p class="rep-aud-note">How many radios use each channel, per floor. An uneven spread is reuse '
      +   'concentrated on a few channels.</p>'
      + '<table class="rep-ap-table rep-dr-chan">'
      + '<colgroup><col style="width:24%"><col style="width:12%"><col style="width:10%"><col style="width:54%"></colgroup>'
      + '<thead><tr><th>Floor</th><th>Band</th><th class="rep-num">Radios</th><th>Channel × radios</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></section>';
  }

  /* One colour per channel on a floor, from a fixed list so a channel keeps
     its colour from one floor to the next. Twelve, because more than that on
     one plan cannot be told apart anyway and the label carries the number. */
  var DR_CHANNEL_COLOURS = ['#1e77ac', '#d97706', '#16a34a', '#9333ea', '#dc2626', '#0891b2',
    '#a16207', '#db2777', '#4d7c0f', '#4338ca', '#0f766e', '#6b7280'];

  function renderDrChannelMap(fp, aps, res, band, opts) {
    var url = floorPlanImageUrl(fp);
    var onFloor = aps.filter(function (ap) {
      return ap.location && ap.location.floorPlanId === fp.id && ap.location.coord;
    });
    var marks = [];
    onFloor.forEach(function (ap) {
      proj.radios.forEach(function (r) {
        if (r.accessPointId !== ap.id || !drIsLiveWifi(r)) return;
        var info = drRadioInfo(r);
        if (info.band !== band) return;
        marks.push({ ap: ap, info: info });
      });
    });
    if (!marks.length) return '';
    var title = WD.esc(floorTitle(fp)) + ' — ' + _covBandLabel(band) + ' channels';
    if (!url) {
      return '<section class="rep-floor-section"><h2 class="rep-floor-title">' + title + '</h2>'
        + '<div class="rep-empty-small">Floor plan image not available.</div></section>';
    }
    var W = fp.width || 1, H = fp.height || 1;
    var minDim = Math.min(W, H);
    // Floored like every other marker in this file: a fraction of the drawing
    // is not a size on paper.
    var font = Math.max(Math.max(W, H) * MAP_FONT_FLOOR_FRAC, minDim * 0.022);
    /* Keyed on the lowest 20 MHz channel, not the label: a 36 and a 36/80
       share air and should look like it. Partial overlaps (a 44 inside a
       36/80) are what the dashed line is for. */
    var order = [];
    marks.forEach(function (m) {
      if (order.indexOf(m.info.channel) === -1) order.push(m.info.channel);
    });
    order.sort(function (a, b) { return a - b; });
    function colourOf(info) {
      return DR_CHANNEL_COLOURS[order.indexOf(info.channel) % DR_CHANNEL_COLOURS.length];
    }
    var sw = minDim * 0.004;
    var lines = res.pairs.filter(function (pr) {
      return pr.floorId === fp.id && pr.band === band;
    }).map(function (pr) {
      return '<line class="rep-dr-cci" x1="' + pr.a.x + '" y1="' + pr.a.y + '" x2="' + pr.b.x
        + '" y2="' + pr.b.y + '" stroke="#dc2626" stroke-width="' + sw
        + '" stroke-dasharray="' + (sw * 3) + ' ' + (sw * 2) + '"/>';
    }).join('');
    var pinItems = marks.map(function (m) {
      var c = m.ap.location.coord, label = drChannelText(m.info);
      return { x: c.x, y: c.y, label: label,
               w: Math.max(minDim * 0.03, label.length * font * 0.62) + minDim * 0.012,
               h: Math.max(minDim * 0.028, font * 1.45) };
    });
    var pinBoxes = spreadBoxes(pinItems);
    var pins = marks.map(function (m, mi) {
      var c = m.ap.location.coord;
      var label = pinItems[mi].label, bw = pinItems[mi].w, bh = pinItems[mi].h;
      var box = pinBoxes[mi];
      var lead = box.moved
        ? '<line x1="' + c.x + '" y1="' + c.y + '" x2="' + box.cx + '" y2="' + box.cy + '" stroke="'
          + colourOf(m.info) + '" stroke-width="' + (minDim * 0.003) + '"/>' : '';
      return lead + '<g class="rep-dr-mark" transform="translate(' + box.cx + ',' + box.cy + ')">'
        + '<rect x="' + (-bw / 2) + '" y="' + (-bh / 2) + '" width="' + bw + '" height="' + bh
        + '" rx="' + (minDim * 0.005) + '" fill="' + colourOf(m.info) + '" stroke="#fff" stroke-width="'
        + (minDim * 0.003) + '"/>'
        + '<text y="' + (font * 0.35) + '" text-anchor="middle" font-size="' + font
        + '" fill="#fff" font-weight="700">' + WD.esc(label) + '</text></g>';
    }).join('');
    var nLines = res.pairs.filter(function (pr) { return pr.floorId === fp.id && pr.band === band; }).length;
    return planPageOpen('drmap-' + band, fp.id, opts, 'rep-cov-section rep-dr-map')
      + '<h2 class="rep-floor-title">' + title + '</h2>'
      + '<div class="rep-overview">'
      +   '<div class="rep-overview-plan" style="--w:' + W + ';--h:' + H + '">'
      +     '<img src="' + url + '" alt="Floor plan">'
      +     '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + lines + pins + '</svg>'
      +   '</div>'
      +   '<div class="rep-cov-key">Each marker is a radio, labelled with its channel. '
      +     (nLines
            ? 'A dashed red line joins two co-channel radios closer than '
              + WD.esc(fmtLength(res.cciMeters, opts)) + ' (' + nLines + ' on this floor).'
            : (res.unscaled && res.unscaled[fp.id]
                ? 'Not checked: this floor plan has no scale, so distances cannot be measured on it.'
                : 'No co-channel radios are closer than ' + WD.esc(fmtLength(res.cciMeters, opts)) + ' on this floor.'))
      +   '</div>'
      + '</div>'
      + '</section>';
  }

  /* ══ AP schedule (CSV) ═════════════════════════════════════════════════

     One row per access point, every radio in its own band's columns, for the
     spreadsheet the job runs on: the controller's provisioning sheet, the
     installer's checklist, the cable schedule. Built from the same parsed
     project the reports print from, so the two never disagree.

     Lengths follow the units setting and the header names the unit, because
     a bare "3.05" in a column is a number nobody can check. */

  function csvCell(v) {
    if (v == null) return '';
    var s = String(v);
    /* A cell that starts like a formula is run as one when the file is opened
       in a spreadsheet. A number is left alone - "-10" is a tilt - and
       anything else starting with = + - @ gets a leading apostrophe. */
    if (/^[=+\-@\t\r]/.test(s) && !/^[+\-]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function apScheduleRows(aps, opts) {
    var metres = unitsOf(opts) === 'meters';
    var unit = metres ? 'm' : 'ft';
    function len(m) {
      if (m == null || !isFinite(m)) return '';
      return metres ? fmtFixed(m, 2) : fmtFixed(m * M_TO_FT, 1);
    }
    var bands = [['TWO', '2.4 GHz'], ['FIVE', '5 GHz'], ['SIX', '6 GHz']];
    var head = ['AP name', 'Floor', 'Building', 'Vendor', 'Model', 'Mount',
      'Height (' + unit + ')', 'Azimuth (°)', 'Tilt (°)', 'Antenna'];
    bands.forEach(function (b) {
      head.push(b[1] + ' channel', b[1] + ' width (MHz)', b[1] + ' TX (dBm)');
    });
    head.push('Grid', 'X (' + unit + ')', 'Y (' + unit + ')', 'Notes');
    var rows = [head];

    aps.slice().sort(function (a, b) {
      var fa = floorPlanForAp(a), fb = floorPlanForAp(b);
      return String(fa ? fa.name : '\uffff').localeCompare(String(fb ? fb.name : '\uffff'), undefined, { numeric: true })
        || String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
    }).forEach(function (ap) {
      var fp = floorPlanForAp(ap);
      var bf = fp && proj.buildingFloors[fp.id];
      var bld = bf && proj.buildings[bf.buildingId];
      var rs = proj.radios.filter(function (r) {
        return r.accessPointId === ap.id && drIsLiveWifi(r);
      });
      var r0 = primaryRadio(ap.id);
      var ant = r0 && proj.antennas[r0.antennaTypeId];
      var directional = !!(r0 && antennaIsDirectional(ant));
      var row = [
        ap.name || '',
        fp ? (fp.name || '') : '',
        bld ? (bld.name || '') : '',
        ap.vendor || '',
        ap.model || '',
        (r0 && r0.antennaMounting) || '',
        len(r0 ? r0.antennaHeight : null),
        directional && r0.antennaDirection != null ? fmt(r0.antennaDirection, 1) : '',
        directional && r0.antennaTilt != null ? fmt(r0.antennaTilt, 1) : '',
        ant ? (ant.name || '') : '',
      ];
      var infos = rs.map(drRadioInfo);
      bands.forEach(function (b) {
        var mine = infos.filter(function (i) { return i.band === b[0]; });
        // A tri-radio AP can run two 5 GHz radios; both go in the one cell.
        row.push(mine.map(function (i) { return i.channel; }).join(' / '),
                 mine.map(function (i) { return i.width; }).join(' / '),
                 mine.map(function (i) { return i.tx == null ? '' : fmt(i.tx, 1); }).join(' / '));
      });
      var c = ap.location && ap.location.coord;
      var mPerU = fp && Number(fp.metersPerUnit) > 0 ? Number(fp.metersPerUnit) : null;
      row.push(gridRefForAp(ap) || '',
               c && mPerU ? len(c.x * mPerU) : '',
               c && mPerU ? len(c.y * mPerU) : '',
               notesForAp(ap, { proj: proj }).map(function (n) {
                 return n.text || (n.images ? '[photo]' : '');
               }).filter(Boolean).join(' | '));
      rows.push(row);
    });
    return rows;
  }

  function apScheduleCsv(aps, opts) {
    // The byte-order mark is what makes Excel read UTF-8 rather than the
    // locale's code page; without it "°" and "×" arrive as two characters.
    return '\ufeff' + apScheduleRows(aps, opts).map(function (row) {
      return row.map(csvCell).join(',');
    }).join('\r\n') + '\r\n';
  }

  function apScheduleFileName() {
    return reportDocTitle('AP Schedule') + '.csv';
  }

  /* Every access point ticked in the AP filter panel, whichever report is
     open: the schedule is the whole job, and a report's omni / directional
     switch is about what that report prints. */
  window.exportApSchedule = function () {
    /* A report with no AP filter panel (Change / Audit, Summary, BOM, Interference)
       has no way to show what was unticked in another report's panel, so it
       must not apply it: 35 APs became 30 rows with the cause out of sight. */
    var filtered = !currentReport().noApFilter;
    var aps = (proj.accessPoints || []).filter(function (a) {
      return !filtered || (!apDisabled.has(a.id) && !floorOff.has(apFloorKey(a)));
    });
    if (!aps.length) {
      showToast('There are no access points to export. Open an .esx, or tick some in the AP filter.', 'info');
      return;
    }
    var name = apScheduleFileName();
    var blob = new Blob([apScheduleCsv(aps, collectOpts())], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    showToast('Saved ' + name + ' — ' + aps.length + ' access point'
      + (aps.length === 1 ? '' : 's') + '.', 'success');
  };

  function renderAimReport(aps, opts, ctx) {
    /* With omni APs included the AP total is not the number to aim: an omni
       AP has nothing to point. The directional count leads, and the total is
       labelled as what it is. */
    var aimed = aps.filter(function (a) { return !apIsOmniOnly(a); }).length;
    var lead = aimed < aps.length ? { n: aimed, label: 'Directional APs to aim' } : null;
    var aimCountLabel = lead ? 'Access points' : 'Access points to aim';
    var head = opts.cover
      ? ctx.cover(aps, ctx.dateStr, aimCountLabel, null, null, null, lead)
      : ctx.inlineHeader(aps.length, ctx.dateStr, aimCountLabel, null, null, lead);

    if (!aps.length) {
      return head
        + '<section class="rep-floor-section">'
        +   '<h2 class="rep-floor-title">No directional APs</h2>'
        +   '<div class="rep-empty-small">This report only lists APs that need aiming. Enable "Include omni APs" in the sidebar if you want the omni units on the sheet too.</div>'
        + '</section>'
        + renderReportFooter(opts, ctx);
    }

    var byFloor = groupApsByFloor(aps, ctx);
    var floorOrder = sortedFloorOrder(byFloor);

    var sorted = [];
    floorOrder.forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      floorAps.slice()
        .sort(function (a, b) {
          return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
        })
        .forEach(function (ap) { sorted.push({ ap: ap, floor: fp }); });
    });

    var showSignOff = opts.signOff !== false;
    var showGrid = showsGridColumn(opts);
    /* The # column exists to carry the short number the map prints. With full
       names on the map - or names that have no short form - it is the AP name
       a second time, in a column too narrow to hold it ("Dir Ne" touching the
       name beside it). Where every label IS the name the column is left out. */
    var showNum = sorted.some(function (item) {
      return apLabel(item.ap, opts.shortLabels === false ? 'full' : 'short') !== item.ap.name;
    });
    var rows = '';
    sorted.forEach(function (item, i) {
      var ap = item.ap;
      var r = aimRadio(ap.id);
      var ant = r && proj.antennas[r.antennaTypeId] ? proj.antennas[r.antennaTypeId] : null;
      var dir = r ? r.antennaDirection : null;
      var tilt = r ? r.antennaTilt : null;
      var height = r ? r.antennaHeight : null;

      var heightStr = ctx.fmtLength(height, opts);
      /* Three different things, which "omni" used to cover. An omni antenna has
         nothing to aim, whatever direction the file stores for it. A
         directional antenna with no azimuth is the AP the installer most needs
         to be told about: it is on this sheet because it needs aiming, and
         saying "omni" sent nobody to ask where it points. */
      var omni = !(r && antennaIsDirectional(ant));
      var noAz = !omni && dir == null;
      var azNorm = noAz || omni ? null : normAzimuth(dir);
      var azStr = omni ? '<span class="rep-alt">omni</span>'
        : noAz ? '<span class="rep-aim-missing">no azimuth</span>'
        : (opts.compass !== false
            ? ctx.fmt(azNorm, 1) + '° <span class="rep-alt">(' + ctx.compass(azNorm) + ')</span>'
            : ctx.fmt(azNorm, 1) + '°');
      var tiltStr = (omni || tilt == null) ? '—' : ctx.fmt(tilt, 1) + '°';

      var lbl = apLabel(ap, opts.shortLabels === false ? 'full' : 'short');
      rows += '<tr>'
        + (showNum ? '<td class="rep-num">' + WD.esc(lbl) + '</td>' : '')
        + '<td class="rep-name">' + WD.esc(ap.name) + '</td>'
        /* The short name, wrapping rather than cut: "Level 1 Sa…" in a column
           this narrow can lose the storey, which is the part that matters. */
        + '<td title="' + WD.escAttr(item.floor.name || '') + '">'
        + WD.esc(shortFloorLabel(item.floor.name) || '—') + '</td>'
        + (showGrid ? '<td class="rep-grid-ref">'
            + WD.esc(gridRefForAp(ap) || '—') + '</td>' : '')
        + '<td class="rep-az">' + azStr + '</td>'
        + '<td>' + tiltStr + '</td>'
        + '<td>' + heightStr + '</td>'
        + '<td>' + WD.esc(ant ? ant.name : '—') + '</td>'
        + (showSignOff ? '<td class="rep-aim-signoff"></td><td class="rep-aim-signoff"></td>' : '')
        + '</tr>';
    });

    /* Column widths, because `table-layout: fixed` without them divides the
       sheet evenly and Tilt gets as much room as an external antenna's part
       number. What that looked like: "BLDG01-FL01-AP003" overflowing the AP
       name column and printing on top of the Floor value beside it, and the
       sign-off header clipped to "INSTALLER INITI" running into "DATE". The
       weights are content classes, not guesses - a name and an antenna model
       are long, a tilt is four characters. */
    /* One weight per column, by name, so a column that is not printed takes
       its share with it instead of leaving every index after it pointing at the
       wrong one. Each set adds to 100. */
    var W = showSignOff
      ? { num: 7, name: 20, floor: 9, grid: 0, az: 12, tilt: 6, height: 8, ant: 20, init: 9, date: 9 }
      : { num: 7, name: 24, floor: 11, grid: 0, az: 14, tilt: 8, height: 10, ant: 26 };
    /* "AA-12" is the widest a grid reference gets, so the column is narrow. The
       width comes off AP name and Antenna, which are the two that have any to
       give. */
    if (showGrid) { W.grid = 7; W.name -= 4; W.ant -= 3; }
    /* No # column: its width goes to the name and the antenna, which are the
       columns that run long. */
    if (!showNum) { W.name += 4; W.ant += 3; W.num = 0; }
    var order = ['num', 'name', 'floor', 'grid', 'az', 'tilt', 'height', 'ant', 'init', 'date'];
    var cols = order.filter(function (k) { return W[k]; }).map(function (k) { return W[k]; });
    var colGroup = '<colgroup>'
      + cols.map(function (w) { return '<col style="width:' + w + '%">'; }).join('')
      + '</colgroup>';

    var table = '<section class="rep-aim-table-section">'
      + '<table class="rep-ap-table rep-aim-table">'
      +   colGroup
      +   '<thead><tr>'
      +     (showNum ? '<th class="rep-num">#</th>' : '')
      +     '<th>AP name</th>'
      +     '<th>Floor</th>'
      +     (showGrid ? '<th>Grid</th>' : '')
      +     '<th>Azimuth</th>'
      +     '<th>Tilt</th>'
      +     '<th>Height</th>'
      +     '<th>Antenna</th>'
      +     (showSignOff ? '<th class="rep-aim-signoff-head">Initials</th><th class="rep-aim-signoff-head">Date</th>' : '')
      +   '</tr></thead>'
      +   '<tbody>' + rows + '</tbody>'
      + '</table>'
      + '</section>';

    var maps = '';
    if (opts.overview !== false) {
      floorOrder.forEach(function (fp) {
        var floorAps = byFloor[fp.id];
        if (!floorAps || !floorAps.length || fp.id === '_none') return;
        maps += renderAimMiniMap(fp, floorAps, opts, ctx);
      });
    }

    var compassPage = wantsCompassRef(aps, opts) ? renderCompassReferencePage(opts, ctx) : '';

    return head + table + maps + heatmapSection(opts) + compassPage + apNotesPages(aps, opts, ctx)
      + renderReportFooter(opts, ctx);
  }

  /* The aim sheet's floor map is the placement map's markers with the cones
     always on. It used to be its own marker code - a box centred on the dot,
     with a hairline tick - and that had no way to keep two numbers apart (86
     overlapping pairs on one floor of the odd-geometry fixture), let the tick
     disappear under the label box at diagonal azimuths, and was not sized for
     print at all: a 600 x 6000 corridor ran to nine sheets with markers cut at
     the page breaks. The placement markers move a label off its neighbours and
     off the arrows, and the sheet is fitted by the same code as every other
     plan page (planPageOpen / fitPlanPages). */
  function renderAimMiniMap(fp, floorAps, opts, ctx) {
    var url = floorPlanImageUrl(fp);
    if (!url) return '';
    var W = fp.width || 1, H = fp.height || 1;
    var stats = {};
    var markOpts = Object.assign({}, opts, {
      showCones: true, labelGrid: false, labelModel: false, labelRadio: false, labelHeight: false,
    });
    var markers = buildAntennaMarkers(floorAps, W, H, markOpts, ctx, null, stats);
    var labelHint = antennaLabelHint(opts);
    return planPageOpen('aim', fp.id, opts, 'rep-aim-map-section')
      + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + '</h2>'
      + '<div class="rep-overview">'
      +   '<div class="rep-overview-plan" style="--w:' + W + ';--h:' + H + '">'
      +     '<img src="' + url + '" alt="Floor plan">'
      +     '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + markers + '</svg>'
      +   '</div>'
      +   '<div class="rep-overview-key">' + WD.esc(labelHint)
      +     ' The cone on a marker points the way its antenna is aimed.'
      +     placementNotes({ offPlan: stats.offPlan, stacked: stats.stacked }) + '</div>'
      + '</div>'
      + '</section>';
  }






  var COV_THRESH_STRONG = -55;
  var COV_THRESH_GOOD   = -67;
  var COV_THRESH_FAIR   = -75;
  var COV_THRESH_WEAK   = -80;

  function _covBandFromChannel(channels) {
    if (!channels || !channels.length) return 'FIVE';
    var f = channels[0];
    if (f < 3000) return 'TWO';
    if (f < 5950) return 'FIVE';
    return 'SIX';
  }

  function _covBandLabel(band) {
    if (band === 'TWO') return '2.4 GHz';
    if (band === 'SIX') return '6 GHz';
    return '5 GHz';
  }

  function _covBandColor(band) {
    if (band === 'TWO') return '#1e77ac';
    if (band === 'SIX') return '#8b5cf6';
    return '#5fab4f';
  }



  function _covPlBase(band) {
    if (band === 'TWO') return 40.0;
    if (band === 'SIX') return 48.0;
    return 46.5;
  }

  function _covRadiusMeters(eirp, rssiTarget, band) {
    var pl = eirp - rssiTarget;
    var expo = (pl - _covPlBase(band)) / 30.0;
    var r = Math.pow(10, expo);
    if (!isFinite(r) || r < 0.1) return 0.1;
    if (r > 500) return 500;
    return r;
  }

  /* The radio an AP's cell is drawn from. An AP draws one cell, and a tri-band
     AP used to be sized from whichever radio the file listed first - usually
     2.4 GHz, the biggest cell, which flatters the coverage. The 5 GHz radio is
     the one a design is sized for, so it is preferred; the Band column says
     which was used, and how many the AP has. */
  function _covApRadio(ap) {
    var rs = proj.radios.filter(function (x) {
      return x.accessPointId === ap.id && x.enabled !== false
        && (!x.radioTechnology || x.radioTechnology === 'IEEE802_11');
    });
    var five = rs.find(function (x) {
      var ch = x.channelByCenterFrequencyDefinedNarrowChannels;
      return ch && ch.length && _covBandFromChannel(ch) === 'FIVE';
    });
    if (five) return five;
    var r = primaryRadio(ap.id);
    if (r) return r;
    return proj.radios.filter(function (x) { return x.accessPointId === ap.id; })[0] || null;
  }

  /* One AP's cell, worked out once for the map and the table so the two cannot
     disagree. Anything the project does not store is filled in with a default
     - and said so, because a table that prints "15 dBm" for a radio with no
     power reads as a stored value. */
  function _covCell(ap) {
    var r = _covApRadio(ap);
    if (!r) return null;
    var ant = r.antennaTypeId ? proj.antennas[r.antennaTypeId] : null;
    var chans = r.channelByCenterFrequencyDefinedNarrowChannels;
    var assumed = {};
    var gain = ant && ant.maxGain != null ? ant.maxGain : (assumed.gain = true, 3);
    var txp = r.transmitPower != null ? r.transmitPower : (assumed.tx = true, 15);
    var band = chans && chans.length ? _covBandFromChannel(chans) : (assumed.band = true, 'FIVE');
    var radios = proj.radios.filter(function (x) {
      return x.accessPointId === ap.id && x.enabled !== false
        && (!x.radioTechnology || x.radioTechnology === 'IEEE802_11');
    }).length;
    return { radio: r, gain: gain, txp: txp, eirp: txp + gain, band: band,
             assumed: assumed, radios: radios };
  }
  function _covStar(cell, what) { return cell.assumed[what] ? '*' : ''; }

  /* Boxes that land on one another are pushed apart, in order: each takes the
     nearest free slot around where it wanted to be, searching outward in rings.
     Returns one {cx, cy, w, h, moved} per item, in the same order. Coverage
     numbers, Design channel labels and the Change / Audit name tags all use it,
     so a number that sat under another is no longer lost. */
  function spreadBoxes(items) {
    var placed = [];
    function hits(b) {
      return placed.some(function (o) {
        return Math.abs(b.cx - o.cx) < (b.w + o.w) / 2 && Math.abs(b.cy - o.cy) < (b.h + o.h) / 2;
      });
    }
    var dirs = [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    return items.map(function (it) {
      var box = { cx: it.x, cy: it.y, w: it.w, h: it.h, moved: false };
      if (hits(box)) {
        search:
        for (var ring = 1; ring <= 4; ring++) {
          for (var d = 0; d < dirs.length; d++) {
            var t = { cx: it.x + dirs[d][0] * ring * it.w * 1.1, cy: it.y + dirs[d][1] * ring * it.h * 1.1,
                      w: it.w, h: it.h, moved: true };
            if (!hits(t)) { box = t; break search; }
          }
        }
      }
      placed.push(box);
      return box;
    });
  }

  function renderCoverageReport(aps, opts, ctx) {
    var head = opts.cover
      ? ctx.cover(aps, ctx.dateStr, 'Access points')
      : ctx.inlineHeader(aps.length, ctx.dateStr, 'Access points');

    var byFloor = groupApsByFloor(aps, ctx);

    var sections = '';
    var indexById = {};
    var notDrawn = [];
    var seq = 0;
    /* Only an AP that has a radio and stands on a floor plan is numbered. An AP
       with neither got a number all the same, so the markers jumped from 10 to
       12 with no row for 11, and the cover's count agreed with nothing on the
       pages. Those APs are named under the table instead. */
    /* Building, storey, name, as every other report orders its floors - the
       file's own order numbered and printed the floors as they were imported. */
    var covFloors = sortedFloorOrder({});
    covFloors.forEach(function (fp) {
      (byFloor[fp.id] || []).forEach(function (ap) {
        if (!_covApRadio(ap)) { notDrawn.push({ ap: ap, why: 'no radio in the project' }); return; }
        if (!(ap.location && ap.location.coord)) { notDrawn.push({ ap: ap, why: 'not placed on the plan' }); return; }
        indexById[ap.id] = ++seq;
      });
    });
    (byFloor['_none'] || []).forEach(function (ap) {
      notDrawn.push({ ap: ap, why: _covApRadio(ap) ? 'on no floor plan' : 'on no floor plan, and no radio in the project' });
    });

    covFloors.forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      sections += renderCoverageFloorSection(fp, floorAps, opts, ctx, indexById);
    });

    var legend = opts.legend !== false ? renderCoverageLegend(aps, opts, ctx, indexById, notDrawn) : '';
    var method = renderCoverageMethodology(opts);

    return head + sections + legend + method + heatmapSection(opts) + apNotesPages(aps, opts, ctx)
      + renderReportFooter(opts, ctx);
  }

  function renderCoverageFloorSection(fp, aps, opts, ctx, indexById) {
    var url = floorPlanImageUrl(fp);
    if (!url) {
      return '<section class="rep-floor-section">'
        + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + '</h2>'
        + '<div class="rep-empty-small">Floor plan image not available.</div>'
        + '</section>';
    }
    var W = fp.width || 1, H = fp.height || 1;
    /* No scale, no cell. A missing metersPerUnit was replaced with 0.05, so an
       unscaled floor drew circles of a size nobody measured - one of them
       covered the whole sheet. The pins still go on; the key says why the
       cells are absent. */
    var scaled = fp.metersPerUnit > 0;
    var mPerU = scaled ? fp.metersPerUnit : 1;
    var showCells = opts.primaryCells !== false && scaled;
    var showRings = opts.signalRings === true && scaled;
    var showLabels = opts.showApLabels !== false;
    var bandTint = opts.bandColors !== false;
    var minDim = Math.min(W, H);

    var cellsSvg = '', ringsSvg = '', pinsSvg = '';
    var pinList = [];
    aps.forEach(function (ap) {
      var c = ap.location && ap.location.coord;
      if (!c || !indexById[ap.id]) return;
      var cell = _covCell(ap);
      if (!cell) return;
      var eirp = cell.eirp;
      var band = cell.band;
      var color = bandTint ? _covBandColor(band) : '#0668D9';

      var rGood   = _covRadiusMeters(eirp, COV_THRESH_GOOD,   band) / mPerU;
      if (showCells) {
        cellsSvg += '<circle class="rep-cov-cell" cx="' + c.x + '" cy="' + c.y + '" r="' + rGood + '" fill="' + color + '" fill-opacity="0.13" stroke="' + color + '" stroke-opacity="0.55" stroke-width="' + (minDim * 0.0015) + '"/>';
      }
      if (showRings) {
        var rStrong = _covRadiusMeters(eirp, COV_THRESH_STRONG, band) / mPerU;
        var rFair   = _covRadiusMeters(eirp, COV_THRESH_FAIR,   band) / mPerU;
        var rWeak   = _covRadiusMeters(eirp, COV_THRESH_WEAK,   band) / mPerU;
        var sw = minDim * 0.0015;
        ringsSvg += '<circle class="rep-cov-ring" cx="' + c.x + '" cy="' + c.y + '" r="' + rStrong + '" fill="none" stroke="' + color + '" stroke-width="' + sw + '" stroke-opacity="0.9"/>';
        ringsSvg += '<circle class="rep-cov-ring" cx="' + c.x + '" cy="' + c.y + '" r="' + rFair   + '" fill="none" stroke="' + color + '" stroke-width="' + sw + '" stroke-opacity="0.55" stroke-dasharray="' + (minDim * 0.008) + ' ' + (minDim * 0.005) + '"/>';
        ringsSvg += '<circle class="rep-cov-ring" cx="' + c.x + '" cy="' + c.y + '" r="' + rWeak   + '" fill="none" stroke="' + color + '" stroke-width="' + sw + '" stroke-opacity="0.35" stroke-dasharray="' + (minDim * 0.003) + ' ' + (minDim * 0.006) + '"/>';
      }
      var covLabel = String(indexById[ap.id] || '');
      /* The number here is what ties a cell on the map to its row in the
         "Cell sizing per AP" table, so it has to survive printing. Floored
         the same way as every other marker in this file. */
      var covFont = Math.max(Math.max(W, H) * MAP_FONT_FLOOR_FRAC, minDim * 0.022);
      var covPadX = minDim * 0.006;
      var covBoxW = Math.max(minDim * 0.03, covLabel.length * covFont * 0.65) + covPadX * 2;
      var covBoxH = Math.max(minDim * 0.028, covFont * 1.5);
      pinList.push({ x: c.x, y: c.y, label: covLabel, color: color, font: covFont,
                     w: covBoxW, h: covBoxH });
    });

    /* Numbers that land on one another are pushed apart. In a dense floor two
       APs a few metres apart drew their boxes on the same spot, and the one
       drawn first - 105 under 115 - was gone, with its row in the table still
       pointing at it. Each box takes the nearest free slot around its AP and,
       when it has moved, a thin line says which AP it belongs to. */
    var covCornerR = minDim * 0.005;
    var covBoxes = spreadBoxes(pinList);
    pinList.forEach(function (pin, pi) {
      var box = covBoxes[pi], moved = box.moved;
      if (moved) {
        pinsSvg += '<line class="rep-cov-lead" x1="' + pin.x + '" y1="' + pin.y + '" x2="' + box.cx + '" y2="' + box.cy
          + '" stroke="' + pin.color + '" stroke-width="' + (minDim * 0.003) + '"/>'
          + '<circle cx="' + pin.x + '" cy="' + pin.y + '" r="' + (minDim * 0.004) + '" fill="' + pin.color + '"/>';
      }
      pinsSvg += '<g class="rep-cov-mark" transform="translate(' + box.cx + ',' + box.cy + ')">';
      pinsSvg += '<rect class="rep-cov-dot" x="' + (-pin.w / 2) + '" y="' + (-pin.h / 2) + '" width="' + pin.w + '" height="' + pin.h + '" rx="' + covCornerR + '" ry="' + covCornerR + '" fill="' + pin.color + '" stroke="#fff" stroke-width="' + (minDim * 0.003) + '"/>';
      if (showLabels) {
        pinsSvg += '<text class="rep-cov-num" y="' + (pin.font * 0.35) + '" text-anchor="middle" font-size="' + pin.font + '" fill="#fff" font-weight="700">' + pin.label + '</text>';
      }
      pinsSvg += '</g>';
    });

    return planPageOpen('coverage', fp.id, opts, 'rep-cov-section')
      + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + '</h2>'
      + '<div class="rep-overview">'
      +   '<div class="rep-overview-plan" style="--w:' + W + ';--h:' + H + '">'
      +     '<img src="' + url + '" alt="Floor plan">'
      +     '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + cellsSvg + ringsSvg + pinsSvg + '</svg>'
      +   '</div>'
      +   renderCoverageFloorKey(opts)
      +   (scaled ? '' : '<div class="rep-cov-key">This floor plan has no scale, so no coverage cell can be sized on it. The numbers mark where the APs are.</div>')
      + '</div>'
      + '</section>';
  }

  function renderCoverageFloorKey(opts) {
    var items = [];
    if (opts.primaryCells !== false) items.push('<span class="rep-cov-key-swatch cell"></span> Primary cell (&minus;67 dBm)');
    if (opts.signalRings === true) {
      items.push('<span class="rep-cov-key-swatch ring-strong"></span> Strong ring (&minus;55 dBm)');
      items.push('<span class="rep-cov-key-swatch ring-fair"></span> Fair ring (&minus;75 dBm)');
      items.push('<span class="rep-cov-key-swatch ring-weak"></span> Weak ring (&minus;80 dBm)');
    }
    if (opts.bandColors !== false) {
      items.push('<span class="rep-cov-band-swatch two"></span> 2.4 GHz');
      items.push('<span class="rep-cov-band-swatch five"></span> 5 GHz');
      items.push('<span class="rep-cov-band-swatch six"></span> 6 GHz');
    }
    if (!items.length) return '';
    return '<div class="rep-cov-key">' + items.join(' &nbsp;·&nbsp; ') + '</div>';
  }

  function renderCoverageLegend(aps, opts, ctx, indexById, notDrawn) {
    var rows = '';
    var anyAssumed = false;
    aps.filter(function (ap) { return indexById[ap.id]; })
      .sort(function (a, b) { return (indexById[a.id] || 0) - (indexById[b.id] || 0); })
      .forEach(function (ap) {
        var cell = _covCell(ap);
        if (!cell) return;
        var gain = cell.gain, txp = cell.txp, eirp = cell.eirp, band = cell.band;
        if (Object.keys(cell.assumed).length) anyAssumed = true;
        var rGood = _covRadiusMeters(eirp, COV_THRESH_GOOD, band);
        var rWeak = _covRadiusMeters(eirp, COV_THRESH_WEAK, band);
        rows += '<tr>'
          + '<td class="rep-num">' + (indexById[ap.id] || '') + '</td>'
          + '<td class="rep-name">' + WD.esc(ap.name) + '</td>'
          + '<td>' + _covBandLabel(band) + _covStar(cell, 'band')
          +   (cell.radios > 1 ? ' <span class="rep-alt">(1 of ' + cell.radios + ' radios)</span>' : '') + '</td>'
          + '<td>' + fmt(txp, 1) + ' dBm' + _covStar(cell, 'tx') + '</td>'
          + '<td>' + fmt(gain, 1) + ' dBi' + _covStar(cell, 'gain') + '</td>'
          + '<td>' + fmt(eirp, 1) + ' dBm</td>'
          + '<td>' + fmtLength(rGood, opts, 1) + '</td>'
          + '<td>' + fmtLength(rWeak, opts, 1) + '</td>'
          + '</tr>';
      });
    if (!rows && !(notDrawn && notDrawn.length)) return '';
    var footnotes = '';
    if (anyAssumed) {
      footnotes += '<p class="rep-cov-note">* The project stores no value for this, so a default was used: '
        + '15 dBm transmit power, 3 dBi antenna gain, 5 GHz.</p>';
    }
    if (notDrawn && notDrawn.length) {
      footnotes += '<p class="rep-cov-note"><b>Not on the map (' + notDrawn.length + '):</b> '
        + notDrawn.map(function (n) {
            return WD.esc(n.ap.name || '(unnamed)') + ' \u2014 ' + n.why;
          }).join('; ') + '.</p>';
    }
    if (!rows) return '<section class="rep-legend rep-cov-legend"><h2 class="rep-floor-title">Cell sizing per AP</h2>' + footnotes + '</section>';
    return '<section class="rep-legend rep-cov-legend">'
      + '<h2 class="rep-floor-title">Cell sizing per AP</h2>'
      + '<table class="rep-ap-table">'
      +   '<thead><tr>'
      +     '<th class="rep-num">#</th><th>AP name</th><th>Band</th>'
      +     '<th>TX power</th><th>Antenna gain</th><th>EIRP</th>'
      +     '<th>&minus;67 dBm radius</th><th>&minus;80 dBm radius</th>'
      +   '</tr></thead>'
      +   '<tbody>' + rows + '</tbody>'
      + '</table>'
      + footnotes
      + '</section>';
  }

  function renderCoverageMethodology(opts) {
    return '<section class="rep-floor-section rep-cov-method">'
      + '<h2 class="rep-floor-title">Methodology &amp; caveats</h2>'
      + '<div class="rep-hotspot-method">'
      +   '<p><b>Model.</b> Cell radii use a simple log-distance path-loss model with exponent <b>n = 3</b> and per-band 1-metre baselines (40 dB at 2.4 GHz, 46.5 dB at 5 GHz, 48 dB at 6 GHz). Received signal is estimated as <b>RSSI = EIRP &minus; PathLoss(d)</b> and solved for the distance <b>d</b> at each threshold.</p>'
      +   '<p><b>Thresholds.</b> Strong: stronger than &minus;55 dBm · Good &minus;55 to &minus;67 · Fair &minus;67 to &minus;75 · Weak &minus;75 to &minus;80. The filled primary cell is drawn at the &minus;67 dBm boundary — the standard threshold for reliable voice and video.</p>'
      +   '<p><b>One cell per AP.</b> An AP with more than one radio is drawn from its 5 GHz radio if it has one, otherwise from its first radio; the Band column says which, and how many radios the AP has. Cells are not drawn on a floor plan that has no scale.</p>'
      +   '<p><b>What it does not model.</b> Walls, floors, and materials are not attenuated. Directional antennas are treated as omnidirectional for the purpose of cell radius — the extra gain enlarges the circle uniformly rather than shaping a sector. Interference, channel overlap, client-side sensitivity, and airtime utilisation are all outside the scope of this drawing.</p>'
      +   '<p><b>Read this report as.</b> An advisory sanity check for AP placement — "does the map look reasonable, and where are the obvious weak-signal gaps." Not a substitute for a measured predictive survey.</p>'
      + '</div>'
      + '</section>';
  }

  function autocropOverlay(overlayEl) {
    var img = overlayEl.querySelector('img');
    var svg = overlayEl.querySelector('svg');
    if (!img || !svg) return Promise.resolve();
    var vb = (svg.getAttribute('viewBox') || '').split(/\s+/).map(Number);
    if (vb.length !== 4 || !vb[2] || !vb[3]) return Promise.resolve();
    var VBX = vb[0], VBY = vb[1], VBW = vb[2], VBH = vb[3];

    return new Promise(function (resolve) {
      function ready() {
        try { Promise.resolve(doCrop()).then(resolve, resolve); }
        catch (e) { console.error('autocrop', e); resolve(); }
      }
      if (img.complete && img.naturalWidth) ready();
      else { img.addEventListener('load', ready, {once: true});
             img.addEventListener('error', function () { resolve(); }, {once: true}); }
    });

    function doCrop() {
      var natW = img.naturalWidth, natH = img.naturalHeight;
      if (!natW || !natH) return;
      var scale = Math.min(1, 500 / Math.max(natW, natH));
      var sW = Math.max(1, Math.round(natW * scale));
      var sH = Math.max(1, Math.round(natH * scale));
      var c = whiteCanvas(sW, sH);
      var g = c.getContext('2d', {willReadFrequently: true});
      g.drawImage(img, 0, 0, sW, sH);
      var data;
      try { data = g.getImageData(0, 0, sW, sH).data; }
      catch (e) { return; }
      var minX = sW, minY = sH, maxX = -1, maxY = -1;
      for (var y = 0; y < sH; y++) {
        for (var x = 0; x < sW; x++) {
          var i = (y * sW + x) * 4;
          if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) {
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < 0) return;
      var kx = VBW / sW, ky = VBH / sH;
      var cx0 = VBX + minX * kx;
      var cy0 = VBY + minY * ky;
      var cx1 = VBX + (maxX + 1) * kx;
      var cy1 = VBY + (maxY + 1) * ky;
      var plines = svg.querySelectorAll('polyline');
      for (var pi = 0; pi < plines.length; pi++) {
        var pts = (plines[pi].getAttribute('points') || '').trim().split(/\s+/);
        for (var pj = 0; pj < pts.length; pj++) {
          var xy = pts[pj].split(',');
          var px = +xy[0], py = +xy[1];
          if (!isFinite(px) || !isFinite(py)) continue;
          if (px < cx0) cx0 = px;
          if (px > cx1) cx1 = px;
          if (py < cy0) cy0 = py;
          if (py > cy1) cy1 = py;
        }
      }
      var pad = Math.max(8, Math.min(cx1 - cx0, cy1 - cy0) * 0.02);
      cx0 = Math.max(VBX, cx0 - pad);
      cy0 = Math.max(VBY, cy0 - pad);
      cx1 = Math.min(VBX + VBW, cx1 + pad);
      cy1 = Math.min(VBY + VBH, cy1 + pad);
      var cW = cx1 - cx0, cH = cy1 - cy0;
      if (cW / VBW > 0.9 && cH / VBH > 0.9) return;
      var srcX = Math.round(natW * (cx0 - VBX) / VBW);
      var srcY = Math.round(natH * (cy0 - VBY) / VBH);
      var srcW = Math.round(natW * cW / VBW);
      var srcH = Math.round(natH * cH / VBH);
      var outScale = Math.min(1, 2000 / Math.max(srcW, srcH));
      var out = whiteCanvas(Math.max(1, Math.round(srcW * outScale)),
                            Math.max(1, Math.round(srcH * outScale)));
      out.getContext('2d').drawImage(img, srcX, srcY, srcW, srcH,
                                     0, 0, out.width, out.height);
      return new Promise(function (done) {
        out.toBlob(function (blob) {
          if (!blob) { done(); return; }
          var newUrl = URL.createObjectURL(blob);
          img.src = newUrl;
          overlayEl.style.setProperty('--w', cW);
          overlayEl.style.setProperty('--h', cH);
          svg.setAttribute('viewBox', cx0 + ' ' + cy0 + ' ' + cW + ' ' + cH);
          if (svg.style && svg.style.setProperty && svg.style.getPropertyValue('--walk-w')) {
            svg.style.setProperty('--walk-w', (Math.max(cW, cH) * 0.0035).toFixed(2));
          }
          done();
        }, 'image/jpeg', 0.85);
      });
    }
  }

  /* Fitted before the crop and again after it: the crop changes the plan's
     shape, and a sheet sized for the uncropped plan is the wrong size for it. */
  function applyHotspotAutocrop(host, opts) {
    fitPlanPages(host, opts);
    if (!opts.autocrop) return Promise.resolve();
    var overlays = host.querySelectorAll('.rep-overview-plan[data-crop-src]');
    var all = [];
    for (var i = 0; i < overlays.length; i++) all.push(autocropOverlay(overlays[i]));
    return Promise.all(all).then(function () { fitPlanPages(host, opts); });
  }

  /* ── Compass Reference Page ────────────────────────────────────────────
     One printable page with a compass rose and practical guidance for
     aligning directional APs to the azimuth values in the report. */
  function renderCompassReferencePage(opts, ctx) {
    var R = 140, cx = 160, cy = 160;

    var ticks = '', labels = '';
    for (var d = 0; d < 360; d += 5) {
      var rad = d * Math.PI / 180;
      var isMajor = d % 90 === 0;
      var isMid   = d % 45 === 0 && !isMajor;
      var isMinor = d % 15 === 0 && !isMajor && !isMid;
      var inner = isMajor ? R - 22 : isMid ? R - 16 : isMinor ? R - 12 : R - 7;
      var x1 = cx + inner * Math.sin(rad), y1 = cy - inner * Math.cos(rad);
      var x2 = cx + R * Math.sin(rad),     y2 = cy - R * Math.cos(rad);
      var cls = isMajor ? 'rep-comp-major' : isMid ? 'rep-comp-mid' : isMinor ? 'rep-comp-minor' : 'rep-comp-fine';
      ticks += '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" class="' + cls + '"/>';
    }

    var cardinals = [
      { deg:   0, lbl: 'N',   cls: 'rep-comp-n' },
      { deg:  90, lbl: 'E',   cls: '' },
      { deg: 180, lbl: 'S',   cls: '' },
      { deg: 270, lbl: 'W',   cls: '' },
    ];
    var intercardinals = [
      { deg:  45, lbl: 'NE' }, { deg: 135, lbl: 'SE' },
      { deg: 225, lbl: 'SW' }, { deg: 315, lbl: 'NW' },
    ];

    cardinals.forEach(function (c) {
      var rad = c.deg * Math.PI / 180;
      // R + 18 put the letters' centres 158 units out on a drawing whose
      // edge is 160 out, so the outer half of N, E, S and W was cut off on
      // every printed compass page. At R + 10 a 19-unit capital clears both
      // the ring and the edge.
      var lr = R + 10;
      var x = cx + lr * Math.sin(rad), y = cy - lr * Math.cos(rad);
      labels += '<text x="' + x + '" y="' + y + '" class="rep-comp-cardinal ' + c.cls
        + '" text-anchor="middle" dominant-baseline="central">' + c.lbl + '</text>';
    });
    intercardinals.forEach(function (c) {
      var rad = c.deg * Math.PI / 180;
      var lr = R + 16;
      var x = cx + lr * Math.sin(rad), y = cy - lr * Math.cos(rad);
      labels += '<text x="' + x + '" y="' + y + '" class="rep-comp-intercard"'
        + ' text-anchor="middle" dominant-baseline="central">' + c.lbl + '</text>';
    });

    var degLabels = '';
    for (var a = 0; a < 360; a += 30) {
      var aRad = a * Math.PI / 180;
      var lr2 = R - 32;
      var dx = cx + lr2 * Math.sin(aRad), dy = cy - lr2 * Math.cos(aRad);
      degLabels += '<text x="' + dx + '" y="' + dy + '" class="rep-comp-deg"'
        + ' text-anchor="middle" dominant-baseline="central"'
        + ' transform="rotate(' + a + ' ' + dx + ' ' + dy + ')">' + a + '°</text>';
    }

    var needle = '<polygon points="' + cx + ',' + (cy - R + 30) + ' '
      + (cx - 6) + ',' + cy + ' ' + (cx + 6) + ',' + cy + '" class="rep-comp-needle-n"/>'
      + '<polygon points="' + cx + ',' + (cy + R - 30) + ' '
      + (cx - 6) + ',' + cy + ' ' + (cx + 6) + ',' + cy + '" class="rep-comp-needle-s"/>';

    var svg = '<svg viewBox="0 0 320 320" class="rep-comp-rose"'
      + ' xmlns="http://www.w3.org/2000/svg">'
      + '<circle cx="' + cx + '" cy="' + cy + '" r="' + R + '" class="rep-comp-ring"/>'
      + '<circle cx="' + cx + '" cy="' + cy + '" r="4" class="rep-comp-center"/>'
      + ticks + degLabels + needle + labels
      + '</svg>';

    return '<section class="rep-floor-section rep-compass-page rep-oriented"'
      + ' data-page-key="compass" data-page-kind="page">'
      + orientPickerHtml('compass', opts)
      + '<h2 class="rep-floor-title">Compass &amp; Antenna Alignment Reference</h2>'
      + '<div class="rep-compass-body">'
      +   '<div class="rep-compass-left">'
      +     svg
      +     '<p class="rep-compass-caption">Azimuth is measured clockwise from north (0°).<br>'
      +     'The compass heading in your report (N, NE, E, etc.) is shorthand for the degree range.</p>'
      +   '</div>'
      +   '<div class="rep-compass-right">'
      +     '<div class="rep-compass-sect">'
      +       '<h3>Reading azimuth values in this report</h3>'
      +       '<p>Each directional AP in the tables has an <b>azimuth</b> value — the compass bearing '
      +       'the antenna\'s main beam should point toward, measured in degrees clockwise from north '
      +       '(0° = north, 90° = east, 180° = south, 270° = west).</p>'
      +       '<p>These azimuths are relative to the <b>floor plan\'s orientation</b>, where "up" '
      +       'on the page is the plan\'s north. Plan north may not match the building\'s true north '
      +       '— architects often rotate floor plans for readability. To find the offset: pick a straight '
      +       'feature on the plan (a long wall, a corridor), measure its compass bearing in the real '
      +       'building, and compare. Apply that offset to every azimuth.</p>'
      +     '</div>'
      +     '<div class="rep-compass-sect">'
      +       '<h3>Internal-antenna APs</h3>'
      +       '<p>Many modern APs (Cisco 9136, Aruba AP-367, Ruckus R770) have built-in directional '
      +       'antennas — the AP body itself determines the beam direction.</p>'
      +       '<ul>'
      +         '<li>Check the AP\'s installation guide for the <b>antenna reference arrow</b> or '
      +         'marking — this indicates the primary beam direction.</li>'
      +         '<li>Wall-mount APs: rotate the body on the bracket so the reference arrow points '
      +         'toward the azimuth bearing.</li>'
      +         '<li>Ceiling-mount APs: align the reference mark with the intended azimuth. For '
      +         'APs with no mark, the Ethernet port or LED bar is typically treated as the '
      +         '0° reference in the design tool.</li>'
      +         '<li>Even "omni" ceiling APs have a reference orientation — internal MIMO antenna '
      +         'arrays are not perfectly symmetric, and the design plan assumes a specific '
      +         'rotation.</li>'
      +       '</ul>'
      +     '</div>'
      +     '<div class="rep-compass-sect">'
      +       '<h3>External-antenna APs</h3>'
      +       '<p>When the AP uses separate patch, panel, or sector antennas:</p>'
      +       '<ul>'
      +         '<li>Mount the AP body in any convenient orientation — only the <b>antenna face</b> '
      +         'matters for beam direction.</li>'
      +         '<li>Point the flat face (radiating side) of the antenna toward the azimuth bearing. '
      +         'The cable connector side faces away from the target area.</li>'
      +         '<li>Set the <b>down-tilt</b> to the tilt value in the report. A tilt of 0° '
      +         'is horizontal; negative values angle the beam downward. Aim for the main lobe '
      +         'to cross desk height (~1 m) at roughly the midpoint of the cell radius.</li>'
      +         '<li>For MIMO with multiple external antennas, orient them at different angles '
      +         '(e.g. one vertical, one at 45°) for polarization diversity — not all parallel.</li>'
      +       '</ul>'
      +     '</div>'
      +     '<div class="rep-compass-sect">'
      +       '<h3>Using a compass on site</h3>'
      +       '<ul>'
      +         '<li><b>Best technique for ceiling mounts:</b> take your compass bearing while '
      +         'standing on the floor directly below the mount point (less metal interference), '
      +         'identify a visible landmark in the target direction (a doorway, column, window), '
      +         'then align the AP\'s reference arrow toward that landmark while on the ladder.</li>'
      +         '<li><b>Metal interference:</b> steel beams, cable trays, and conduit near the '
      +         'ceiling deflect a magnetic compass. Hold your compass at least 30 cm from metal '
      +         'surfaces. If readings jump or spin, fall back to visual alignment against '
      +         'known building features.</li>'
      +         '<li><b>Phone compass apps:</b> calibrate first (figure-8 motion). Most apps '
      +         'compensate for magnetic declination automatically — verify this in the app\'s '
      +         'settings. Keep the phone away from magnetic cases and mounting hardware.</li>'
      +         '<li><b>Physical compass:</b> reads magnetic north. The difference from true north '
      +         '(declination) is 1–15° across the continental US — usually smaller than the '
      +         'antenna beam width and can be ignored for indoor deployments.</li>'
      +         '<li><b>Verify with the floor plan:</b> sight along the antenna toward a visible '
      +         'landmark that you can also identify on the plan. If the landmark lines up, the '
      +         'bearing is correct — this is more reliable than any compass reading indoors.</li>'
      +       '</ul>'
      +     '</div>'
      +   '</div>'
      + '</div>'
      + '</section>';
  }

  function wantsCompassRef(aps, opts) {
    if (opts.compassRef === 'never') return false;
    if (opts.compassRef === 'always') return true;
    return aps.some(function (ap) { return !apIsOmniOnly(ap); });
  }

  function renderReportFooter(opts, ctx) {
    var rev = (opts && opts.revision) ? ' — ' + opts.revision : '';
    var title = (ctx.report.docName || 'Report') + ' — ' + siteName() + rev;
    var conf = opts.confidential
      ? '<div class="rep-foot-conf">CONFIDENTIAL — Distribution restricted to project stakeholders</div>'
      : '';
    return '<footer class="rep-doc-foot">'
      + '<div class="rep-foot-title">' + WD.esc(title) + '</div>'
      + conf
      + '</footer>';
  }

  function renderLocationTOC(byFloor, floorOrder, opts, aps, ctx) {
    var items = '';
    floorOrder.forEach(function (fp) {
      if (!byFloor[fp.id] || !byFloor[fp.id].length) return;
      var apCount = byFloor[fp.id].length;
      var parts = [];
      if (fp.id !== '_none' && !floorPlanImageUrl(fp)) {
        // The floor prints its table under "Floor plan image not available",
        // so the contents must not promise sections or a plan for it.
        parts.push('No floor plan image in the project');
      } else if (opts.segmented && fp.id !== '_none') {
        var W = fp.width || 1, H = fp.height || 1;
        var grid = computeAntennaGrid(W, H, byFloor[fp.id], opts, fp.metersPerUnit, fp.id);
        if (grid.cols * grid.rows > 1) {
          // Counted the way the floor prints: empty sections are skipped and
          // combined ones are one sheet, so cols × rows overstated it.
          var printed = buildSegSections(W, H, byFloor[fp.id], grid,
            opts.cropBoxes && opts.cropBoxes[fp.id],
            opts.segMerges && opts.segMerges[fp.id])
            .filter(function (sec) { return sec.aps.length; }).length;
          parts.push('Sectional grid overview');
          parts.push(printed + ' detail section' + (printed === 1 ? '' : 's') + ' with AP placement maps');
        } else {
          parts.push('Full floor plan with AP placements');
        }
      } else {
        parts.push('Floor plan with AP placements');
      }
      parts.push('Installation table — ' + plural(apCount, 'AP', 'APs'));
      var heatN = (opts.heatmaps && fp.id !== '_none') ? heatmapRefsFor(fp.id).length : 0;
      if (heatN) parts.push('Heat map — ' + plural(heatN, 'page', 'pages'));
      items += '<li><b>' + WD.esc(floorTitle(fp)) + '</b>'
        + '<div class="rep-toc-detail">' + parts.join('<br>') + '</div></li>';
    });
    /* Each entry is the heading its page prints, in the order the pages
       print: the contents said "Antenna reference" and "AP name audit" over
       sections headed "Antennas in use" and "Naming audit", and named neither
       the Compass page nor the AP Notes pages. */
    var extra = '';
    if (opts.nameAudit) extra += '<li><b>Naming audit</b><div class="rep-toc-detail">Naming pattern analysis and outlier detection</div></li>';
    if (opts.specs) extra += '<li><b>Antennas in use</b><div class="rep-toc-detail">Antenna models, specs, and usage counts</div></li>';
    if (aps && wantsCompassRef(aps, opts)) extra += '<li><b>Compass &amp; Antenna Alignment Reference</b><div class="rep-toc-detail">Compass rose and guidance for aiming directional antennas</div></li>';
    if (aps && ctx && wantsApNotes(aps, opts, ctx)) extra += '<li><b>AP Notes</b><div class="rep-toc-detail">Notes recorded against access points, a page per floor</div></li>';
    if (opts.signOff !== false) extra += '<li><b>Approval</b><div class="rep-toc-detail">Prepared / Reviewed / Approved</div></li>';
    return '<section class="rep-floor-section rep-toc">'
      + '<h2 class="rep-floor-title">Contents</h2>'
      + '<p class="rep-toc-subtitle">Access point installation — sectional placement maps, installation details, and antenna reference for each floor.</p>'
      + '<ol class="rep-toc-list">' + items + extra + '</ol>'
      + '</section>';
  }

  function renderLocationSummary(aps, ctx) {
    var floorCount = floorCountOf(aps, ctx);
    var buildingIds = {};
    aps.forEach(function (ap) {
      var fp = ctx.floorPlanForAp(ap);
      var bf = fp && proj.buildingFloors[fp.id];
      if (bf && bf.buildingId) buildingIds[bf.buildingId] = true;
    });
    var buildingCount = Object.keys(buildingIds).length;
    var directional = aps.filter(function (ap) { return !apIsOmniOnly(ap); }).length;
    var omni = aps.length - directional;
    var antennaIds = collectUsedAntennas(aps, ctx);

    var tiles = '';
    function tile(n, one, many) {
      return '<div class="rep-hotspot-stat"><b>' + n + '</b><span>' + (n === 1 ? one : many) + '</span></div>';
    }
    tiles += tile(aps.length, 'Access point', 'Access points');
    tiles += tile(floorCount, 'Floor plan', 'Floor plans');
    if (buildingCount > 1) {
      tiles += tile(buildingCount, 'Building', 'Buildings');
    }
    if (directional > 0 && omni > 0) {
      tiles += tile(directional, 'Directional', 'Directional');
      tiles += tile(omni, 'Omni', 'Omni');
    }
    tiles += tile(antennaIds.length, 'Antenna type', 'Antenna types');

    return '<section class="rep-floor-section rep-summary-hero">'
      + '<h2 class="rep-floor-title">Project overview</h2>'
      + '<div class="rep-hotspot-stats">' + tiles + '</div>'
      + '</section>';
  }

  function renderFloorMatrix(byFloor, floorOrder, ctx) {
    var rows = '';
    var totalAps = 0, totalDir = 0, totalOmni = 0;
    floorOrder.forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      var bf = proj.buildingFloors[fp.id];
      var buildingName = bf && proj.buildings[bf.buildingId]
        ? proj.buildings[bf.buildingId].name || '—' : '—';
      var dir = floorAps.filter(function (ap) { return !apIsOmniOnly(ap); }).length;
      var omni = floorAps.length - dir;
      totalAps += floorAps.length;
      totalDir += dir;
      totalOmni += omni;
      rows += '<tr>'
        + '<td title="' + WD.escAttr(fp.name || '') + '">' + WD.esc(shortFloorLabel(fp.name) || 'Floor plan') + '</td>'
        + '<td>' + WD.esc(buildingName) + '</td>'
        + '<td class="rep-num">' + floorAps.length + '</td>'
        + '<td class="rep-num">' + dir + '</td>'
        + '<td class="rep-num">' + omni + '</td>'
        + '</tr>';
    });
    rows += '<tr class="rep-matrix-total">'
      + '<td colspan="2"><b>Total</b></td>'
      + '<td class="rep-num"><b>' + totalAps + '</b></td>'
      + '<td class="rep-num"><b>' + totalDir + '</b></td>'
      + '<td class="rep-num"><b>' + totalOmni + '</b></td>'
      + '</tr>';
    /* rep-matrix: kept whole on a sheet where it fits, so the Total row does
       not land alone under a repeated header. */
    return '<section class="rep-floor-section rep-matrix">'
      + '<h2 class="rep-floor-title">Floor summary</h2>'
      + '<table class="rep-ap-table">'
      + '<thead><tr><th>Floor</th><th>Building</th><th>APs</th><th>Directional</th><th>Omni</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table>'
      + '</section>';
  }

  /* The Prepared by row names the preparer from the report's own Prepared by
     (Settings -> Report, or this report's Configure step). It printed an
     empty Name cell even with the name saved, so the closing page asked to be
     filled in by hand with what the cover already said. Signature and date
     stay blank: they are written on the day. Reviewed and Approved stay blank
     because the tool does not know who that is. */
  function renderSignOff(opts) {
    var preparer = (opts && opts.preparedBy) ? String(opts.preparedBy).trim() : '';
    return '<section class="rep-floor-section rep-signoff">'
      + '<h2 class="rep-floor-title">Approval</h2>'
      + '<table class="rep-signoff-table">'
      + '<thead><tr><th></th><th>Name</th><th>Signature</th><th>Date</th></tr></thead>'
      + '<tbody>'
      + '<tr><td class="rep-signoff-role">Prepared by</td><td class="rep-signoff-line rep-signoff-name">' + WD.esc(preparer) + '</td><td class="rep-signoff-line"></td><td class="rep-signoff-line"></td></tr>'
      + '<tr><td class="rep-signoff-role">Reviewed by</td><td class="rep-signoff-line"></td><td class="rep-signoff-line"></td><td class="rep-signoff-line"></td></tr>'
      + '<tr><td class="rep-signoff-role">Approved by</td><td class="rep-signoff-line"></td><td class="rep-signoff-line"></td><td class="rep-signoff-line"></td></tr>'
      + '</tbody></table>'
      + '</section>';
  }

  function renderApLocationReport(aps, opts, ctx) {
    var head = opts.cover
      ? ctx.cover(aps, ctx.dateStr, 'Access points', opts, ctx)
      : ctx.inlineHeader(aps.length, ctx.dateStr, 'Access points');

    var byFloor = groupApsByFloor(aps, ctx);
    var floorOrder = sortedFloorOrder(byFloor);

    // One map for the whole document, from the same call the legend makes,
    // so a code means the same antenna on every floor and in the legend.
    var antKeys = antennaKeys(collectUsedAntennas(aps, ctx));

    var sections = '';
    var floorIdx = 0;
    floorOrder.forEach(function (fp) {
      var floorAps = byFloor[fp.id];
      if (!floorAps || !floorAps.length) return;
      var sorted = floorAps.slice().sort(function (a, b) {
        return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true });
      });
      var idx = floorIdx % 5;
      /* Without a map there is nothing above the table, and the table starts
         its own sheet - so "(No floor plan)" was printing as a heading alone
         on an otherwise blank page. Marked here so the print rule can let the
         table follow its heading. */
      var noMap = fp.id === '_none';
      var out;
      if (noMap) {
        out = '<section class="rep-floor-section rep-floor-nomap" data-floor-idx="' + idx + '">'
          + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + '</h2>'
          + renderApLocationTable(sorted, fp, opts, ctx, antKeys)
          + '</section>';
      } else {
        /* The map is a plan page like the Placement Map's, and the table that
           follows is a page of its own beside it, not a child of it. A map
           inside a bare section was never fitted to the sheet - a plan taller
           than about 1.25:1 ran off the bottom, a 600 x 6000 one spread over
           nine sheets - and a floor of zoomed sections never got Auto's choice
           of landscape. */
        out = planPageOpen('loc-map', fp.id, opts)
            .replace('<section ', '<section data-floor-idx="' + idx + '" ')
          + '<h2 class="rep-floor-title">' + WD.esc(floorTitle(fp)) + '</h2>'
          + renderApLocationOverview(fp, sorted, opts, ctx)
          + '</section>'
          + renderApLocationTable(sorted, fp, opts, ctx, antKeys)
          + renderHeatmapPages(fp, opts);
      }
      sections += out;
      floorIdx++;
    });

    var toc = opts.cover ? renderLocationTOC(byFloor, floorOrder, opts, aps, ctx) : '';
    var summary = renderLocationSummary(aps, ctx);
    var matrix = renderFloorMatrix(byFloor, floorOrder, ctx);
    var audit = opts.nameAudit ? renderApNameAudit(aps, ctx) : '';
    var legend = opts.specs ? renderAntennaLegend(aps, ctx) : '';
    var signoff = opts.signOff !== false ? renderSignOff(opts) : '';
    var foot = renderReportFooter(opts, ctx);

    var compassPage = wantsCompassRef(aps, opts) ? renderCompassReferencePage(opts, ctx) : '';

    return head + toc + summary + matrix + sections + audit + legend + compassPage
      + apNotesPages(aps, opts, ctx) + signoff + foot;
  }

  function renderApLocationOverview(fp, aps, opts, ctx) {
    // The page is already headed with this floor, directly above; the section
    // index printed "Floor 1" a second time beneath it.
    return renderAntennaOverview(fp, aps, opts, ctx, null, true);
  }

  function renderApLocationTable(aps, fp, opts, ctx, antKeys) {
    antKeys = antKeys || {};
    /* The table starts its own sheet, which is right when a map sits above
       it and wrong when nothing does - '(No floor plan)' was printing as a
       heading alone on an otherwise blank page. Inline, because the rule it
       has to beat is a plain stylesheet declaration and this is the one
       place that knows whether there is a map. */
    var breakStyle = (fp && fp.id === '_none')
      ? ' style="page-break-before:auto;break-before:auto"'
      : '';
    var showDir = aps.some(function (ap) { return !apIsOmniOnly(ap); });
    var showCP = opts.showChannelPower !== false;
    var showGrid = showsGridColumn(opts);
    // Only a floor with a coloured AP on it gets squares at all.
    var showChips = aps.some(function (ap) { return !!ap.color; });
    var longestNum = 0;

    /* This table is rendered per floor and the floor name is already the
       heading directly above it, so a Floor column repeats one value on every
       row. With thirteen columns on a portrait sheet that repetition is not
       free - it was the column whose long generated value collapsed the whole
       table. The same goes for Building when a floor sits in one building.
       Both are dropped when constant and stated once in the caption instead. */
    var tableFloor = fp ? (fp.name || '—') : '—';
    var buildingsSeen = {};
    aps.forEach(function (ap) {
      var b = fp && proj.buildingFloors[fp.id];
      var nm = b && proj.buildings[b.buildingId] ? (proj.buildings[b.buildingId].name || '—') : '—';
      buildingsSeen[nm] = 1;
    });
    var buildingNames = Object.keys(buildingsSeen);
    var oneFloor = true;                       // one fp per table by construction
    var oneBuilding = buildingNames.length <= 1;
    var tableBuilding = buildingNames.length === 1 ? buildingNames[0] : '';

    var rows = '';
    aps.forEach(function (ap) {
      var lbl = apLabel(ap, opts.shortLabels === false ? 'full' : 'short');
      longestNum = Math.max(longestNum, lbl.length);
      var floorName = fp ? (fp.name || '—') : '—';
      var bf = fp && proj.buildingFloors[fp.id];
      var buildingName = bf && proj.buildings[bf.buildingId]
        ? proj.buildings[bf.buildingId].name || '—' : '—';
      var r = ctx.primaryRadio(ap.id);
      var nameIssue = '';
      if (opts.nameAudit) {
        if (!ap.name || !ap.name.trim()) nameIssue = 'Missing name';
        else if (/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(ap.name.trim())) nameIssue = 'MAC address as name';
        else if (/^AP\s*\d*$/i.test(ap.name.trim())) nameIssue = 'Generic name';
      }
      var cpCells = '';
      if (showCP) {
        var txParts = [], chParts = [];
        liveRadiosOf(ap.id).forEach(function (rd) {
          // A radio with no stored power prints a dash. It used to print
          // 15 dBm, a figure the design never held.
          var band = _covBandFromChannel(rd.channelByCenterFrequencyDefinedNarrowChannels);
          var bandLabel = _covBandLabel(band);
          txParts.push(rd.transmitPower != null ? ctx.fmt(rd.transmitPower, 1) + ' dBm' : '—');
          var ch = rd.channelByCenterFrequencyDefinedNarrowChannels;
          if (ch && ch.length) {
            /* "36/80" for a bonded block, as the CSV and the Design Review
               write it: the table printed "36" for an 80 MHz channel. */
            chParts.push(drChannelText(drRadioInfo(rd)) + ' <span class="rep-alt">(' + bandLabel + ')</span>');
          }
        });
        cpCells = '<td class="rep-nowrap">' + (txParts.length ? txParts.join(', ') : '—') + '</td>'
          + '<td class="rep-nowrap">' + (chParts.length ? chParts.join(', ') : '—') + '</td>';
      }
      // Azimuth and tilt genuinely do not apply to an omni, but mount,
      // height and antenna do - an omni still hangs at a height off a
      // ceiling, and the installer needs all three. They were once blanked
      // for omni APs because they sat in the directional branch, and later
      // dropped from every floor with no directional AP on it - the common
      // all-ceiling-omni floor printed no mount or height at all. Only
      // azimuth and tilt depend on `showDir`.
      var dir = r ? r.antennaDirection : null;
      var tilt = r ? r.antennaTilt : null;
      var isOmni = apIsOmniOnly(ap);
      /* Every live radio's own mount, height and antenna, distinct values
         joined the way the channels are. The cells carried the primary
         radio's alone, beside a channel column that listed all of them. */
      var live = liveRadiosOf(ap.id);
      if (!live.length && r) live = [r];
      function distinct(list) {
        var out = [];
        list.forEach(function (v) { if (out.indexOf(v) === -1) out.push(v); });
        return out;
      }
      var mountStr = distinct(live.map(function (x) { return humanMount(x.antennaMounting); })
        .filter(Boolean)).join(', ');
      var heightStr = distinct(live.map(function (x) {
        return x.antennaHeight == null ? '' : fmtMountHeight(x.antennaHeight, opts);
      }).filter(Boolean)).join(', ') || '\u2014';
      var dirCells = '<td>' + WD.esc(mountStr || '—') + '</td>'
        + '<td class="rep-nowrap-print">' + heightStr + '</td>';
      if (showDir) {
        var azStr = isOmni ? '<span class="rep-alt">Omni</span>'
          : dir == null ? '—'
          : (opts.compass
              ? ctx.fmt(normBearing(dir), 1) + '° <span class="rep-alt">(' + ctx.compass(dir) + ')</span>'
              : ctx.fmt(normBearing(dir), 1) + '°');
        var tiltStr = isOmni ? '—' : (tilt == null ? '—' : ctx.fmt(tilt, 1) + '°');
        dirCells += '<td class="rep-az">' + azStr + '</td>'
          + '<td>' + tiltStr + '</td>';
      }
      /* The code, not the name. A part number is around fifty characters
         and this sheet has eleven columns; see `antennaKeys` for what
         printing it here costs. "Antennas in use" carries the same code
         beside the full name, and the tooltip still has it on screen. */
      var ants = distinct(live.map(function (x) { return proj.antennas[x.antennaTypeId]; })
        .filter(Boolean));
      dirCells += '<td class="rep-az" title="' + WD.escAttr(ants.map(function (a) { return a.name; }).join(', ')) + '">'
        + WD.esc(ants.length ? ants.map(function (a) { return antKeys[a.id] || a.name; }).join(', ') : '—') + '</td>';
      rows += '<tr' + (nameIssue ? ' class="rep-loc-warn-row"' : '') + '>'
        + '<td class="rep-num' + (showChips ? ' rep-chipped' : '') + '">'
        + (showChips ? apColorChip(ap) : '')
        + WD.esc(lbl || '—') + '</td>'
        + '<td class="rep-name">' + WD.esc(ap.name || '(unnamed)') + '</td>'
        + '<td class="rep-ellip">' + WD.esc(ap.vendor || '—') + '</td>'
        + '<td class="rep-ellip">' + WD.esc(ap.model || '—') + '</td>'
        + (oneFloor ? '' : '<td class="rep-ellip" title="' + WD.escAttr(floorName) + '">'
            + WD.esc(shortFloorLabel(floorName) || '—') + '</td>')
        + (oneBuilding ? '' : '<td class="rep-ellip" title="' + WD.escAttr(buildingName) + '">'
            + WD.esc(buildingName) + '</td>')
        + (showGrid ? '<td class="rep-grid-ref">'
            + WD.esc(gridRefForAp(ap) || '—') + '</td>' : '')
        + cpCells
        + dirCells
        + (opts.nameAudit ? '<td class="rep-loc-warn">' + WD.esc(nameIssue) + '</td>' : '')
        + '</tr>';
    });

    var dirHeaders = '<th>Mount</th><th>Height</th>'
      + (showDir ? '<th>Azimuth</th><th>Tilt</th>' : '')
      + '<th>Ant.</th>';
    var cpHeaders = showCP ? '<th>TX Power</th><th>Channel</th>' : '';
    /* The footer spans the table, so a column added above and not counted here
       leaves the subtotal row short and the last column hanging outside it. */
    var colCount = 4 + (oneFloor ? 0 : 1) + (oneBuilding ? 0 : 1)
      + (showGrid ? 1 : 0)
      + (showCP ? 2 : 0) + 3 + (showDir ? 2 : 0) + (opts.nameAudit ? 1 : 0);

    // Relative print widths. These are normalized below so optional columns
    // still consume exactly 100% without making the whole PDF scale down.
    // Weights are roughly the widest value each column has to hold. The AP
    // name is the one column that must never be shortened - the installer
    // copies it onto a label - so it gets the largest share and the columns
    // that can be abbreviated give way to it.
    var printCols = [
      // The colour square shares this column and never wraps off its number,
      // so a duplicate's "05-001" needs the width for both.
      { key: 'num', weight: !showChips ? 9 : longestNum > 4 ? 17 : 11 },
      { key: 'name', weight: 30 },
      { key: 'vendor', weight: 12 },
      { key: 'model', weight: 16 },
    ];
    if (!oneFloor) printCols.push({ key: 'floor', weight: 16 });
    if (!oneBuilding) printCols.push({ key: 'building', weight: 14 });
    // "AA-12" at the very widest, so it needs almost nothing. The weights are
    // normalised below, so adding one takes a proportional slice off the rest
    // rather than pushing the table past the sheet.
    if (showGrid) printCols.push({ key: 'grid', weight: 8 });
    if (showCP) {
      printCols.push({ key: 'tx', weight: 20 });
      printCols.push({ key: 'channel', weight: 22 });
    }
    // Mount, Height and Antenna print on every floor now, all-omni ones
    // included, so their share comes off somewhere. Height holds one unit,
    // "10.5 ft" or "3.20 m" - its header is the wider of the two - and the
    // width it gives back goes to the model, which was ellipsised first.
    printCols.push({ key: 'mount', weight: 12 });
    printCols.push({ key: 'height', weight: 11 });
    if (showDir) {
      printCols.push({ key: 'azimuth', weight: 12 });
      printCols.push({ key: 'tilt', weight: 8 });
    }
    // An antenna part number is the longest value in the row and "14 dBm"
    // is not, so the width follows the content rather than the header.
    // It holds a code now, not a part number, so it needs almost nothing -
    // and the AP name and model get the width back.
    printCols.push({ key: 'antenna', weight: 10 });
    // Headers here do not wrap, and at 12 "Naming issue" printed as "NAMING
    // ISSU" - on screen and on paper. Its values ("MAC address as name") are
    // the longest words in the row after the AP name.
    if (opts.nameAudit) printCols.push({ key: 'audit', weight: 17 });
    var printWeight = printCols.reduce(function (sum, col) { return sum + col.weight; }, 0);
    var colgroup = '<colgroup>' + printCols.map(function (col) {
      return '<col class="rep-col-' + col.key + '" style="--print-col-w:'
        + (col.weight * 100 / printWeight).toFixed(2) + '%">';
    }).join('') + '</colgroup>';

    // One key per floor. Sharing a single "loc-table" key meant turning one
    // floor's table turned every other floor's too, which is the opposite of
    // what per-page orientation is for.
    var locKey = 'loc-table:' + ((fp && fp.id) || 'all');
    return '<section class="rep-loc-page rep-oriented"' + breakStyle
      + ' data-page-key="' + WD.escAttr(locKey) + '" data-page-kind="table">'
      + orientPickerHtml(locKey, opts)
      + '<table class="rep-ap-table rep-loc-table">'
      + colgroup
      + '<thead><tr>'
      + '<th class="rep-num">#</th><th>AP name</th><th>Vendor</th><th>Model</th>'
      + (oneFloor ? '' : '<th>Floor</th>')
      + (oneBuilding ? '' : '<th>Building</th>')
      + (showGrid ? '<th>Grid</th>' : '')
      + cpHeaders
      + dirHeaders
      + (opts.nameAudit ? '<th>Naming issue</th>' : '')
      + '</tr></thead>'
      + '<tbody>' + rows + '</tbody>'
      + '<tfoot><tr><td colspan="' + colCount + '" class="rep-subtotal">'
      + aps.length + ' access point' + (aps.length === 1 ? '' : 's') + ' on this floor'
      + (oneBuilding && tableBuilding && tableBuilding !== '—'
          ? ' \u00b7 ' + WD.esc(tableBuilding) : '')
      + '</td></tr></tfoot></table></section>';
  }

  function renderApNameAudit(aps, ctx) {
    var issues = [];
    aps.forEach(function (ap) {
      var name = (ap.name || '').trim();
      var issue = '';
      if (!name) issue = 'Missing name';
      else if (/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(name)) issue = 'MAC address as name';
      else if (/^AP\s*\d*$/i.test(name)) issue = 'Generic name (e.g. "AP1")';
      if (issue) {
        var fp = ctx.floorPlanForAp(ap);
        issues.push({ name: name || '(unnamed)', issue: issue, floor: fp ? fp.name : '—' });
      }
    });
    if (!issues.length) {
      return '<section class="rep-floor-section">'
        + '<h2 class="rep-floor-title">Naming audit</h2>'
        + '<div class="rep-seg-note rep-seg-note--ok">'
        + (aps.length === 1 ? 'The access point has a proper name' : 'All ' + aps.length + ' APs have proper names')
        + ' — no issues detected.</div>'
        + '</section>';
    }
    var rows = issues.map(function (i) {
      return '<tr><td class="rep-name">' + WD.esc(i.name) + '</td>'
        + '<td>' + WD.esc(i.floor) + '</td>'
        + '<td class="rep-loc-warn">' + WD.esc(i.issue) + '</td></tr>';
    }).join('');
    return '<section class="rep-floor-section">'
      + '<h2 class="rep-floor-title">Naming audit</h2>'
      + '<div class="rep-seg-note">' + plural(issues.length, 'AP', 'APs') + ' with naming issues found.</div>'
      + '<table class="rep-ap-table"><thead><tr><th>AP name</th><th>Floor</th><th>Issue</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table>'
      + '</section>';
  }

  var PREVIEW_LOCATION = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#2563eb" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#2563eb"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="30" width="72" height="38" rx="2" fill="#eef2f7" stroke="#d5dee7" stroke-width="0.5"/>'
    +   '<g fill="#2563eb">'
    +     '<rect x="17" y="40" width="10" height="5" rx="1.5"/>'
    +     '<rect x="33" y="36" width="8" height="5" rx="1.5"/>'
    +     '<rect x="47" y="44" width="12" height="5" rx="1.5"/>'
    +     '<rect x="63" y="38" width="9" height="5" rx="1.5"/>'
    +     '<rect x="25" y="54" width="11" height="5" rx="1.5"/>'
    +     '<rect x="50" y="56" width="10" height="5" rx="1.5"/>'
    +   '</g>'
    +   '<g fill="#fff" font-size="3.5" text-anchor="middle" font-weight="700">'
    +     '<text x="22" y="44.5">42</text><text x="37" y="40.5">07</text>'
    +     '<text x="53" y="48.5">128</text><text x="67.5" y="42.5">15</text>'
    +     '<text x="30.5" y="58.5">03</text><text x="55" y="60.5">91</text>'
    +   '</g>'
    +   '<rect x="10" y="74" width="72" height="3" rx="0.5" fill="#2563eb" opacity="0.55"/>'
    +   '<rect x="10" y="80" width="30" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="42" y="80" width="20" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="64" y="80" width="18" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="84" width="30" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="42" y="84" width="20" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="64" y="84" width="18" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="88" width="30" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="42" y="88" width="20" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="64" y="88" width="18" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="92" width="30" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="42" y="92" width="20" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="64" y="92" width="18" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="100" width="72" height="6" rx="1" fill="#eef7ee" stroke="#22c55e" stroke-width="0.3"/>'
    +   '<text x="46" y="104.5" text-anchor="middle" font-size="3" fill="#16a34a">All names OK</text>'
    + '</svg>';

  var PREVIEW_SUMMARY = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#0d9488" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#0d9488"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="30" width="17" height="14" rx="1.5" fill="#eef7f6" stroke="#0d9488" stroke-width="0.3"/>'
    +   '<rect x="30" y="30" width="17" height="14" rx="1.5" fill="#eef7f6" stroke="#0d9488" stroke-width="0.3"/>'
    +   '<rect x="50" y="30" width="17" height="14" rx="1.5" fill="#eef7f6" stroke="#0d9488" stroke-width="0.3"/>'
    +   '<text x="18.5" y="38" text-anchor="middle" font-size="4" font-weight="700" fill="#0d9488">42</text>'
    +   '<text x="18.5" y="42.5" text-anchor="middle" font-size="1.6" fill="#666">APs</text>'
    +   '<text x="38.5" y="38" text-anchor="middle" font-size="4" font-weight="700" fill="#0d9488">4</text>'
    +   '<text x="38.5" y="42.5" text-anchor="middle" font-size="1.6" fill="#666">Floors</text>'
    +   '<text x="58.5" y="38" text-anchor="middle" font-size="4" font-weight="700" fill="#0d9488">96</text>'
    +   '<text x="58.5" y="42.5" text-anchor="middle" font-size="1.6" fill="#666">Radios</text>'
    +   '<rect x="10" y="50" width="30" height="1.8" rx="0.4" fill="#c8d4e0"/>'
    +   '<rect x="10" y="55" width="10" height="2.5" rx="0.4" fill="#0d9488"/>'
    +   '<rect x="22" y="55" width="60" height="2.5" rx="0.4" fill="#e0efee"/>'
    +   '<rect x="22" y="55" width="42" height="2.5" rx="0.4" fill="#0d9488" opacity="0.6"/>'
    +   '<rect x="10" y="60" width="10" height="2.5" rx="0.4" fill="#5fab4f"/>'
    +   '<rect x="22" y="60" width="60" height="2.5" rx="0.4" fill="#e9f4e6"/>'
    +   '<rect x="22" y="60" width="52" height="2.5" rx="0.4" fill="#5fab4f" opacity="0.6"/>'
    +   '<rect x="10" y="65" width="10" height="2.5" rx="0.4" fill="#8b5cf6"/>'
    +   '<rect x="22" y="65" width="60" height="2.5" rx="0.4" fill="#eee7f9"/>'
    +   '<rect x="22" y="65" width="18" height="2.5" rx="0.4" fill="#8b5cf6" opacity="0.6"/>'
    +   '<rect x="10" y="75" width="34" height="1.8" rx="0.4" fill="#c8d4e0"/>'
    +   '<rect x="10" y="82" width="72" height="2" rx="0.3" fill="#eef7f6"/>'
    +   '<rect x="10" y="86" width="72" height="2" rx="0.3" fill="#eef7f6"/>'
    +   '<rect x="10" y="90" width="72" height="2" rx="0.3" fill="#eef7f6"/>'
    +   '<rect x="10" y="94" width="72" height="2" rx="0.3" fill="#eef7f6"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#eef7f6"/>'
    + '</svg>';

  var PREVIEW_BOM = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#d97706" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#d97706"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="28" width="72" height="2.5" rx="0.3" fill="#fce9c8" stroke="#f0b85f" stroke-width="0.3"/>'
    +   '<text x="12" y="30.2" font-size="1.8" font-weight="700" fill="#d97706">VENDOR</text>'
    +   '<text x="36" y="30.2" font-size="1.8" font-weight="700" fill="#d97706">MODEL</text>'
    +   '<text x="72" y="30.2" font-size="1.8" font-weight="700" fill="#d97706">QTY</text>'
    +   '<rect x="10" y="34" width="72" height="4" fill="#ffffff" stroke="#eee" stroke-width="0.2"/>'
    +   '<text x="12" y="36.8" font-size="1.9" fill="#333">Cisco</text>'
    +   '<text x="36" y="36.8" font-size="1.9" fill="#333">C9166I-E</text>'
    +   '<text x="76" y="36.8" font-size="1.9" font-weight="700" fill="#333" text-anchor="end">24</text>'
    +   '<rect x="10" y="38" width="72" height="4" fill="#fafafa"/>'
    +   '<text x="12" y="40.8" font-size="1.9" fill="#333">Cisco</text>'
    +   '<text x="36" y="40.8" font-size="1.9" fill="#333">C9164I</text>'
    +   '<text x="76" y="40.8" font-size="1.9" font-weight="700" fill="#333" text-anchor="end">12</text>'
    +   '<rect x="10" y="42" width="72" height="4" fill="#ffffff"/>'
    +   '<text x="12" y="44.8" font-size="1.9" fill="#333">Cisco</text>'
    +   '<text x="36" y="44.8" font-size="1.9" fill="#333">C9130AXE</text>'
    +   '<text x="76" y="44.8" font-size="1.9" font-weight="700" fill="#333" text-anchor="end">6</text>'
    +   '<rect x="10" y="47" width="72" height="0.5" fill="#d97706"/>'
    +   '<text x="12" y="50" font-size="2" font-weight="700" fill="#111">TOTAL ACCESS POINTS</text>'
    +   '<text x="76" y="50" font-size="2.4" font-weight="800" fill="#d97706" text-anchor="end">42</text>'
    +   '<rect x="10" y="58" width="72" height="2.5" rx="0.3" fill="#fce9c8" stroke="#f0b85f" stroke-width="0.3"/>'
    +   '<text x="12" y="60.2" font-size="1.8" font-weight="700" fill="#d97706">ANTENNA</text>'
    +   '<text x="52" y="60.2" font-size="1.8" font-weight="700" fill="#d97706">BAND</text>'
    +   '<text x="72" y="60.2" font-size="1.8" font-weight="700" fill="#d97706">QTY</text>'
    +   '<rect x="10" y="63" width="72" height="4" fill="#ffffff"/>'
    +   '<text x="12" y="65.8" font-size="1.9" fill="#333">AIR-ANT2513P4M</text>'
    +   '<text x="52" y="65.8" font-size="1.9" fill="#333">2.4 GHz</text>'
    +   '<text x="76" y="65.8" font-size="1.9" font-weight="700" fill="#333" text-anchor="end">18</text>'
    +   '<rect x="10" y="67" width="72" height="4" fill="#fafafa"/>'
    +   '<text x="12" y="69.8" font-size="1.9" fill="#333">AIR-ANT2568VG-N</text>'
    +   '<text x="52" y="69.8" font-size="1.9" fill="#333">5 GHz</text>'
    +   '<text x="76" y="69.8" font-size="1.9" font-weight="700" fill="#333" text-anchor="end">18</text>'
    +   '<rect x="10" y="76" width="45" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="82" width="72" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="86" width="72" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="90" width="55" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#fce9c8"/>'
    + '</svg>';

  var PREVIEW_AIM = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#8b5cf6" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#8b5cf6"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="28" width="72" height="3" rx="0.3" fill="#efe6fd" stroke="#c9b3ee" stroke-width="0.3"/>'
    +   '<text x="12" y="30.5" font-size="1.7" font-weight="700" fill="#8b5cf6">AP</text>'
    +   '<text x="27" y="30.5" font-size="1.7" font-weight="700" fill="#8b5cf6">FLOOR</text>'
    +   '<text x="46" y="30.5" font-size="1.7" font-weight="700" fill="#8b5cf6">AZ°</text>'
    +   '<text x="58" y="30.5" font-size="1.7" font-weight="700" fill="#8b5cf6">TILT</text>'
    +   '<text x="70" y="30.5" font-size="1.7" font-weight="700" fill="#8b5cf6">HT</text>'
    +   '<rect x="10" y="33" width="72" height="3" fill="#ffffff"/>'
    +   '<text x="12" y="35.5" font-size="1.8" fill="#333">AP-01</text>'
    +   '<text x="27" y="35.5" font-size="1.8" fill="#333">F1</text>'
    +   '<text x="46" y="35.5" font-size="1.8" fill="#333">137° SE</text>'
    +   '<text x="58" y="35.5" font-size="1.8" fill="#333">10°</text>'
    +   '<text x="70" y="35.5" font-size="1.8" fill="#333">3.0 m</text>'
    +   '<rect x="10" y="36" width="72" height="3" fill="#faf7fe"/>'
    +   '<text x="12" y="38.5" font-size="1.8" fill="#333">AP-02</text>'
    +   '<text x="27" y="38.5" font-size="1.8" fill="#333">F1</text>'
    +   '<text x="46" y="38.5" font-size="1.8" fill="#333">225° SW</text>'
    +   '<text x="58" y="38.5" font-size="1.8" fill="#333">5°</text>'
    +   '<text x="70" y="38.5" font-size="1.8" fill="#333">2.8 m</text>'
    +   '<rect x="10" y="39" width="72" height="3" fill="#ffffff"/>'
    +   '<text x="12" y="41.5" font-size="1.8" fill="#333">AP-03</text>'
    +   '<text x="27" y="41.5" font-size="1.8" fill="#333">F1</text>'
    +   '<text x="46" y="41.5" font-size="1.8" fill="#333">315° NW</text>'
    +   '<text x="58" y="41.5" font-size="1.8" fill="#333">0°</text>'
    +   '<text x="70" y="41.5" font-size="1.8" fill="#333">3.2 m</text>'
    +   '<rect x="10" y="42" width="72" height="3" fill="#faf7fe"/>'
    +   '<text x="12" y="44.5" font-size="1.8" fill="#333">AP-04</text>'
    +   '<text x="27" y="44.5" font-size="1.8" fill="#333">F1</text>'
    +   '<text x="46" y="44.5" font-size="1.8" fill="#333">045° NE</text>'
    +   '<text x="58" y="44.5" font-size="1.8" fill="#333">10°</text>'
    +   '<text x="70" y="44.5" font-size="1.8" fill="#333">3.0 m</text>'
    +   '<rect x="10" y="48" width="72" height="12" fill="#f8f4ff" stroke="#c9b3ee" stroke-width="0.3"/>'
    +   '<circle cx="20" cy="54" r="1.5" fill="#8b5cf6"/>'
    +   '<path d="M 20 54 L 25 51" stroke="#8b5cf6" stroke-width="0.6"/>'
    +   '<circle cx="35" cy="55" r="1.5" fill="#8b5cf6"/>'
    +   '<path d="M 35 55 L 32 59" stroke="#8b5cf6" stroke-width="0.6"/>'
    +   '<circle cx="52" cy="53" r="1.5" fill="#8b5cf6"/>'
    +   '<path d="M 52 53 L 56 50" stroke="#8b5cf6" stroke-width="0.6"/>'
    +   '<circle cx="68" cy="56" r="1.5" fill="#8b5cf6"/>'
    +   '<path d="M 68 56 L 63 54" stroke="#8b5cf6" stroke-width="0.6"/>'
    +   '<rect x="10" y="66" width="72" height="2.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="70" width="55" height="2.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="74" width="72" height="2.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="78" width="60" height="2.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#efe6fd"/>'
    + '</svg>';

  /* A findings table with severity chips over a small channel map. */
  var PREVIEW_DESIGN = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#e11d48" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="46" height="4" rx="1" fill="#e11d48"/>'
    +   '<rect x="10" y="20" width="16" height="9" rx="1" fill="#fff" stroke="#dc2626" stroke-width="0.5"/>'
    +   '<text x="18" y="26.5" font-size="4" font-weight="800" fill="#dc2626" text-anchor="middle">2</text>'
    +   '<rect x="29" y="20" width="16" height="9" rx="1" fill="#fff" stroke="#d97706" stroke-width="0.5"/>'
    +   '<text x="37" y="26.5" font-size="4" font-weight="800" fill="#d97706" text-anchor="middle">7</text>'
    +   '<rect x="48" y="20" width="16" height="9" rx="1" fill="#fff" stroke="#64748b" stroke-width="0.5"/>'
    +   '<text x="56" y="26.5" font-size="4" font-weight="800" fill="#64748b" text-anchor="middle">3</text>'
    +   '<rect x="10" y="34" width="10" height="3" rx="1.2" fill="#fde2e2"/>'
    +   '<rect x="23" y="34.4" width="56" height="2" rx="0.4" fill="#c8d4e0"/>'
    +   '<rect x="10" y="40" width="10" height="3" rx="1.2" fill="#fdf0d5"/>'
    +   '<rect x="23" y="40.4" width="48" height="2" rx="0.4" fill="#c8d4e0"/>'
    +   '<rect x="10" y="46" width="10" height="3" rx="1.2" fill="#fdf0d5"/>'
    +   '<rect x="23" y="46.4" width="52" height="2" rx="0.4" fill="#c8d4e0"/>'
    +   '<rect x="10" y="56" width="72" height="48" rx="1" fill="#f4f6f8" stroke="#c8d4e0" stroke-width="0.4"/>'
    +   '<line x1="24" y1="70" x2="40" y2="78" stroke="#dc2626" stroke-width="0.8" stroke-dasharray="2 1.2"/>'
    +   '<rect x="19" y="67" width="10" height="5" rx="1" fill="#1e77ac"/>'
    +   '<text x="24" y="70.8" font-size="3" font-weight="700" fill="#fff" text-anchor="middle">36</text>'
    +   '<rect x="35" y="75" width="10" height="5" rx="1" fill="#1e77ac"/>'
    +   '<text x="40" y="78.8" font-size="3" font-weight="700" fill="#fff" text-anchor="middle">36</text>'
    +   '<rect x="56" y="64" width="10" height="5" rx="1" fill="#d97706"/>'
    +   '<text x="61" y="67.8" font-size="3" font-weight="700" fill="#fff" text-anchor="middle">52</text>'
    +   '<rect x="60" y="88" width="12" height="5" rx="1" fill="#16a34a"/>'
    +   '<text x="66" y="91.8" font-size="3" font-weight="700" fill="#fff" text-anchor="middle">149</text>'
    +   '<rect x="24" y="92" width="12" height="5" rx="1" fill="#9333ea"/>'
    +   '<text x="30" y="95.8" font-size="3" font-weight="700" fill="#fff" text-anchor="middle">100</text>'
    + '</svg>';

  var PREVIEW_AUDIT = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#5fab4f" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#5fab4f"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="26" width="34" height="6" rx="0.6" fill="#eef6ec" stroke="#5fab4f" stroke-width="0.3"/>'
    +   '<text x="27" y="30" text-anchor="middle" font-size="2.2" font-weight="700" fill="#5fab4f">BEFORE</text>'
    +   '<rect x="48" y="26" width="34" height="6" rx="0.6" fill="#fef3e3" stroke="#d97706" stroke-width="0.3"/>'
    +   '<text x="65" y="30" text-anchor="middle" font-size="2.2" font-weight="700" fill="#d97706">AFTER</text>'
    +   '<rect x="10" y="34" width="72" height="2.5" fill="#eef6ec"/>'
    +   '<text x="12" y="36.2" font-size="1.7" fill="#333">🟢 42 APs</text>'
    +   '<text x="50" y="36.2" font-size="1.7" fill="#333">🟠 44 APs (+2)</text>'
    +   '<rect x="10" y="37" width="72" height="2.5" fill="#fdf9f4"/>'
    +   '<text x="12" y="39.2" font-size="1.7" fill="#333">🟢 96 radios</text>'
    +   '<text x="50" y="39.2" font-size="1.7" fill="#333">🟠 104 radios (+8)</text>'
    +   '<rect x="10" y="40" width="72" height="2.5" fill="#eef6ec"/>'
    +   '<text x="12" y="42.2" font-size="1.7" fill="#333">🟢 4 floors</text>'
    +   '<text x="50" y="42.2" font-size="1.7" fill="#333">🟠 4 floors</text>'
    +   '<rect x="10" y="46" width="30" height="1.5" rx="0.3" fill="#c8d4e0"/>'
    +   '<rect x="10" y="50" width="14" height="2.5" rx="0.6" fill="#5fab4f"/>'
    +   '<text x="27" y="52.2" font-size="1.5" fill="#333">Removed 2 APs on Floor 1</text>'
    +   '<rect x="10" y="54" width="14" height="2.5" rx="0.6" fill="#d97706"/>'
    +   '<text x="27" y="56.2" font-size="1.5" fill="#333">Added 4 APs on Floor 3</text>'
    +   '<rect x="10" y="58" width="14" height="2.5" rx="0.6" fill="#1e77ac"/>'
    +   '<text x="27" y="60.2" font-size="1.5" fill="#333">Moved AP-07 (2.1m → 3.2m)</text>'
    +   '<rect x="10" y="62" width="14" height="2.5" rx="0.6" fill="#1e77ac"/>'
    +   '<text x="27" y="64.2" font-size="1.5" fill="#333">Re-aimed AP-12 (90° → 135°)</text>'
    +   '<rect x="10" y="70" width="72" height="16" fill="#f5faf3" stroke="#c9e0c3" stroke-width="0.3"/>'
    +   '<line x1="46" y1="70" x2="46" y2="86" stroke="#c9e0c3" stroke-width="0.3"/>'
    +   '<circle cx="20" cy="76" r="1.4" fill="#5fab4f"/>'
    +   '<circle cx="35" cy="80" r="1.4" fill="#5fab4f"/>'
    +   '<circle cx="30" cy="83" r="1.4" fill="#dc2626" opacity="0.6"/>'
    +   '<circle cx="55" cy="76" r="1.4" fill="#5fab4f"/>'
    +   '<circle cx="70" cy="80" r="1.4" fill="#5fab4f"/>'
    +   '<circle cx="60" cy="82" r="1.4" fill="#d97706"/>'
    +   '<circle cx="75" cy="84" r="1.4" fill="#d97706"/>'
    +   '<rect x="10" y="90" width="72" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="94" width="55" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="98" width="72" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#eef6ec"/>'
    + '</svg>';

  var PREVIEW_COVERAGE = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#0d9488" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#0d9488"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="28" width="72" height="52" rx="1" fill="#fafbfc" stroke="#c5d5e5" stroke-width="0.3"/>'
    +   '<circle cx="24" cy="42" r="9" fill="#0d9488" opacity="0.18"/>'
    +   '<circle cx="24" cy="42" r="6" fill="#0d9488" opacity="0.28"/>'
    +   '<circle cx="24" cy="42" r="3" fill="#0d9488" opacity="0.4"/>'
    +   '<circle cx="24" cy="42" r="1.4" fill="#0d9488"/>'
    +   '<circle cx="46" cy="52" r="10" fill="#8b5cf6" opacity="0.18"/>'
    +   '<circle cx="46" cy="52" r="7" fill="#8b5cf6" opacity="0.28"/>'
    +   '<circle cx="46" cy="52" r="3.5" fill="#8b5cf6" opacity="0.4"/>'
    +   '<circle cx="46" cy="52" r="1.4" fill="#8b5cf6"/>'
    +   '<circle cx="68" cy="44" r="9" fill="#0668D9" opacity="0.18"/>'
    +   '<circle cx="68" cy="44" r="6" fill="#0668D9" opacity="0.28"/>'
    +   '<circle cx="68" cy="44" r="3" fill="#0668D9" opacity="0.4"/>'
    +   '<circle cx="68" cy="44" r="1.4" fill="#0668D9"/>'
    +   '<circle cx="30" cy="66" r="9" fill="#d97706" opacity="0.18"/>'
    +   '<circle cx="30" cy="66" r="6" fill="#d97706" opacity="0.28"/>'
    +   '<circle cx="30" cy="66" r="3" fill="#d97706" opacity="0.4"/>'
    +   '<circle cx="30" cy="66" r="1.4" fill="#d97706"/>'
    +   '<circle cx="60" cy="70" r="9" fill="#5fab4f" opacity="0.18"/>'
    +   '<circle cx="60" cy="70" r="6" fill="#5fab4f" opacity="0.28"/>'
    +   '<circle cx="60" cy="70" r="3" fill="#5fab4f" opacity="0.4"/>'
    +   '<circle cx="60" cy="70" r="1.4" fill="#5fab4f"/>'
    +   '<rect x="10" y="84" width="72" height="8" rx="0.6" fill="#f5fbf9" stroke="#c0e0dc" stroke-width="0.3"/>'
    +   '<text x="12" y="87.5" font-size="1.8" font-weight="700" fill="#0d9488">LEGEND</text>'
    +   '<circle cx="18" cy="90" r="1.2" fill="#0d9488"/>'
    +   '<text x="21" y="90.5" font-size="1.5" fill="#333">Strong</text>'
    +   '<circle cx="35" cy="90" r="1.2" fill="#0668D9" opacity="0.4"/>'
    +   '<text x="38" y="90.5" font-size="1.5" fill="#333">Good</text>'
    +   '<circle cx="50" cy="90" r="1.2" fill="#d97706" opacity="0.28"/>'
    +   '<text x="53" y="90.5" font-size="1.5" fill="#333">Fair</text>'
    +   '<circle cx="65" cy="90" r="1.2" fill="#dc2626" opacity="0.18"/>'
    +   '<text x="68" y="90.5" font-size="1.5" fill="#333">Weak</text>'
    +   '<rect x="10" y="96" width="72" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="100" width="55" height="1.5" rx="0.3" fill="#e5e5e7"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#f5fbf9"/>'
    + '</svg>';

  var PREVIEW_HOTSPOT = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#1e77ac" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#1e77ac"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="30" width="72" height="36" rx="2" fill="#eef4fb" stroke="#c5d5e5" stroke-width="0.5"/>'
    +   '<path d="M 18 60 L 22 54 L 30 50 L 38 46 L 46 42 L 54 44 L 62 48 L 70 46 L 76 42 L 74 36 L 68 34"'
    +     ' fill="none" stroke="#1e77ac" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" opacity="0.75"/>'
    +   '<circle cx="22" cy="54" r="1.6" fill="#5d5b60"/>'
    +   '<circle cx="38" cy="46" r="1.6" fill="#5fab4f"/>'
    +   '<circle cx="54" cy="44" r="1.6" fill="#d97706"/>'
    +   '<circle cx="70" cy="46" r="1.6" fill="#dc2626"/>'
    +   '<circle cx="30" cy="50" r="1.6" fill="#5fab4f"/>'
    +   '<rect x="10" y="72" width="10" height="2.5" rx="1" fill="#5d5b60"/>'
    +   '<rect x="22" y="72" width="60" height="2.5" rx="0.4" fill="#eef2f5"/>'
    +   '<rect x="10" y="77" width="10" height="2.5" rx="1" fill="#5fab4f"/>'
    +   '<rect x="22" y="77" width="60" height="2.5" rx="0.4" fill="#e9f4e6"/>'
    +   '<rect x="10" y="82" width="10" height="2.5" rx="1" fill="#d97706"/>'
    +   '<rect x="22" y="82" width="60" height="2.5" rx="0.4" fill="#fef3e3"/>'
    +   '<rect x="10" y="87" width="10" height="2.5" rx="1" fill="#dc2626"/>'
    +   '<rect x="22" y="87" width="60" height="2.5" rx="0.4" fill="#fef2f2"/>'
    +   '<rect x="10" y="92" width="10" height="2.5" rx="1" fill="#5fab4f"/>'
    +   '<rect x="22" y="92" width="60" height="2.5" rx="0.4" fill="#e9f4e6"/>'
    +   '<rect x="10" y="97" width="10" height="2.5" rx="1" fill="#d97706"/>'
    +   '<rect x="22" y="97" width="60" height="2.5" rx="0.4" fill="#fef3e3"/>'
    +   '<rect x="10" y="104" width="45" height="4" rx="1" fill="#eef4fb"/>'
    + '</svg>';

  var PREVIEW_PREDICTIVE = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#9F1B58" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="50" height="4" rx="1" fill="#9F1B58"/>'
    +   '<rect x="10" y="20" width="70" height="2" rx="1" fill="#c8d4e0"/>'
    +   '<rect x="10" y="28" width="72" height="70" rx="2" fill="#eef2f7" stroke="#d5dee7" stroke-width="0.5"/>'
    +   '<line x1="46" y1="28" x2="46" y2="98" stroke="#d5dee7" stroke-width="0.5" stroke-dasharray="1.5,1.5"/>'
    +   '<line x1="10" y1="63" x2="82" y2="63" stroke="#d5dee7" stroke-width="0.5" stroke-dasharray="1.5,1.5"/>'
    +   '<text x="14" y="34" font-size="3" font-weight="700" fill="#9F1B58">A1</text>'
    +   '<text x="76" y="34" font-size="3" font-weight="700" fill="#9F1B58" text-anchor="end">B1</text>'
    +   '<text x="14" y="94" font-size="3" font-weight="700" fill="#9F1B58">A2</text>'
    +   '<text x="76" y="94" font-size="3" font-weight="700" fill="#9F1B58" text-anchor="end">B2</text>'
    +   '<g fill="#9F1B58">'
    +     '<circle cx="22" cy="42" r="1.8"/><circle cx="38" cy="48" r="1.8"/>'
    +     '<circle cx="58" cy="40" r="1.8"/><circle cx="72" cy="50" r="1.8"/>'
    +     '<circle cx="24" cy="76" r="1.8"/><circle cx="44" cy="82" r="1.8"/>'
    +     '<circle cx="64" cy="78" r="1.8"/>'
    +   '</g>'
    +   '<path d="M58 40 L60.5 34.5 L63 40 Z" fill="#d97706"/>'
    +   '<path d="M22 42 L24.5 36.5 L27 42 Z" fill="#d97706"/>'
    +   '<rect x="10" y="104" width="72" height="6" rx="1" fill="#f7e7ee"/>'
    + '</svg>';

  var PREVIEW_PLACEMENT = ''
    + '<svg viewBox="0 0 92 116" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">'
    +   '<rect x="4" y="4" width="84" height="108" rx="3" fill="#ffffff" stroke="#9F1B58" stroke-width="0.8"/>'
    +   '<rect x="10" y="12" width="34" height="6" rx="1" fill="#9F1B58"/>'
    +   '<rect x="10" y="21" width="72" height="1.5" rx="0.7" fill="#9F1B58" opacity="0.5"/>'
    +   '<rect x="10" y="28" width="72" height="76" rx="2" fill="#eef2f7" stroke="#d5dee7" stroke-width="0.5"/>'
    +   '<g fill="#9F1B58">'
    +     '<rect x="20" y="40" width="3" height="3" rx="0.8"/><rect x="44" y="36" width="3" height="3" rx="0.8"/>'
    +     '<rect x="66" y="44" width="3" height="3" rx="0.8"/><rect x="26" y="66" width="3" height="3" rx="0.8"/>'
    +     '<rect x="50" y="72" width="3" height="3" rx="0.8"/><rect x="70" y="86" width="3" height="3" rx="0.8"/>'
    +   '</g>'
    +   '<g fill="#ffffff" stroke="#9F1B58" stroke-width="0.4">'
    +     '<rect x="16" y="45" width="11" height="5" rx="1"/><rect x="40" y="41" width="11" height="5" rx="1"/>'
    +     '<rect x="62" y="49" width="11" height="5" rx="1"/><rect x="22" y="71" width="11" height="5" rx="1"/>'
    +     '<rect x="46" y="77" width="11" height="5" rx="1"/><rect x="66" y="91" width="11" height="5" rx="1"/>'
    +   '</g>'
    +   '<g fill="#9F1B58" font-size="3" text-anchor="middle">'
    +     '<text x="21.5" y="48.8">101</text><text x="45.5" y="44.8">102</text>'
    +     '<text x="67.5" y="52.8">103</text><text x="27.5" y="74.8">104</text>'
    +     '<text x="51.5" y="80.8">105</text><text x="71.5" y="94.8">106</text>'
    +   '</g>'
    + '</svg>';

  var REPORTS = {
    placement: {
      id: 'placement',
      label: 'AP Placement Map',
      description: 'The plan, every AP where it actually goes, and its number. Large floors can be split into lettered sections with a key plan and match lines.',
      readBy: 'Whoever mounts the hardware, and whoever signs off the design',
      output: 'One page per floor, or several if you turn on section splitting',
      docName: 'AP Placement Map',
      status: 'ready',
      preview: PREVIEW_PLACEMENT,
      bestFor: 'The sheet that goes in the folder or on the wall \u2014 handing an installer where the APs go, dropping a clean placement map into a design package, or handing exact placement to low-voltage installers before construction.',
      sections: [
        { icon: '\ud83d\uddfa\ufe0f', title: 'One page per floor',
          description: 'The full floor plan with every AP marked at its real position and labelled. The floor number is printed large at the top so a loose sheet still says where it belongs.' },
        { icon: '\ud83c\udff7\ufe0f', title: 'Labels that stay readable',
          description: 'Labels move around their AP to avoid each other, and step further out with a leader line when a floor is dense. No AP is ever left unlabelled.' },
      ],
      sidebar: [
        { id: 'clientName', type: 'text', label: 'Client / company', default: '',
          placeholder: 'e.g. Acme Corp' },
        { id: 'preparedBy', type: 'text', label: 'Prepared by', default: '',
          placeholder: 'e.g. Jane Smith' },
        { id: 'projectRef', type: 'text', label: 'Project reference', default: '',
          placeholder: 'e.g. PO-2026-0042' },
        { id: 'revision', type: 'text', label: 'Revision', default: '',
          placeholder: 'e.g. v2.0' },
        { id: 'nameKey', type: 'select', label: 'AP label reference pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the plan shows numbers' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing each marker number against the full AP name, so the installer can write the label correctly.' },
        { id: 'shortLabels', label: 'Short number labels on the plan', default: true,
          description: 'When your AP names end with an "AP" designator (e.g. "\u2026AP42"), show just the "42". Turn off to print the full AP name.' },
        { id: 'summary', label: 'Summary strip', default: false,
          description: 'AP count, floor-plan count, and the directional/omni split, above the floor plans.' },
        { id: 'labelModel', label: 'Add the AP model to each label', default: false,
          description: 'A second line under the name, e.g. "AP-515". Useful when a floor mixes hardware.' },
        { id: 'labelRadio', label: 'Add channel & TX power to each label', default: false,
          description: 'A second line under the name, e.g. "ch 36 \u00b7 15 dBm".' },
        { id: 'labelHeight', label: 'Add mount height to each label', default: false,
          description: 'A second line under the name, e.g. "3.0 m". Written in the unit chosen in Settings, under Report.' },
        { id: 'labelGrid', label: 'Add the column grid reference to each label', default: false,
          gridSetup: true,
          description: 'A second line under the name, e.g. "C-4": the nearest column-grid intersection, which is how the crew on site finds a spot. This is the building’s own column grid, not the section grid, which only decides how a large floor is split across pages.' },
        { id: 'showCones', label: 'Show aiming cones on directional APs', default: false,
          description: 'Off by default \u2014 this map is about where the APs go. The Antenna Aim Sheet covers aiming.' },
        { id: 'inclDirectional', label: 'Include directional APs', default: true,
          description: 'All AP types are on by default so nothing is missing from the map.' },
        { id: 'inclOmni', label: 'Include omni APs', default: true,
          description: 'All AP types are on by default so nothing is missing from the map.' },
        { id: 'confidential', label: 'Confidentiality notice in footer', default: false,
          description: 'Adds "CONFIDENTIAL" to the report footer.' },
        { id: 'segmented', label: 'Split large floor plans into zoomed sections', default: false,
          description: 'Off by default \u2014 one page per floor is the point of this report. Turn on for a very large plan where one page cannot hold readable labels.' },
        { id: 'segGranularity', type: 'select', label: 'Section size on large floors', default: 'standard',
          options: [
            { value: 'fine',     label: 'More detail — smaller sections' },
            { value: 'standard', label: 'Standard' },
            { value: 'coarse',   label: 'Fewer pages — larger sections' },
            { value: 'coarsest', label: 'Fewest pages — largest sections' },
          ],
          description: 'How much ground one section sheet covers. Starts at the size chosen in Settings, under Report; changing it here applies to this report only, for this session, and is not remembered.' },
        { id: '_gridConfig', type: 'grid-button', label: 'Configure grid\u2026',
          description: 'Only used when the split above is on.' },
        { id: 'compassRef', type: 'select', label: 'Compass reference page', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto \u2014 when directional APs exist' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A one-page compass rose with practical guidance for aligning directional antennas to the azimuth values in this report.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderPlacementReport,
      postRender: function (host, opts) {
        applyPageOrientation(host, opts);
        sizePlacementPlansForPrint(host, opts);
        if (opts.segmented) applyAntennaSegmentCrop.apply(null, arguments);
      },
    },
    summary: {
      id: 'summary',
      label: 'Site Summary Sheet',
      description: 'One page of totals — APs, floors, buildings, radios, common models, antennas.',
      readBy: 'Clients, and anyone who will not open a floor plan',
      output: 'One page, whole project',
      docName: 'Site Summary',
      status: 'ready',
      preview: PREVIEW_SUMMARY,
      bestFor: 'Client-facing project overview, kickoff decks, quick site-scoping snapshot.',
      noApFilter: true,
      floorScope: 'project',
      sections: [
        { icon: '📄', title: 'Cover page',
          description: 'Site name, total AP count, floor count, your logo, date.' },
        { icon: '📊', title: 'Project at a glance',
          description: 'APs, radios, floor plans, buildings, antenna types, survey/measurement counts.' },
        { icon: '🏢', title: 'Per-floor breakdown',
          description: 'AP count and canvas dimensions per floor, grouped by building when available.' },
        { icon: '📶', title: 'Radio band breakdown',
          description: 'Horizontal bar chart showing the 2.4 / 5 / 6 GHz radio split across the whole project.' },
        { icon: '🔝', title: 'Top AP models',
          description: 'Up to 10 most-used AP models with quantities — quick check of hardware mix.' },
        { icon: '📡', title: 'Antennas in use',
          description: 'Every antenna model referenced with band, coupling, gain, and beam width.' },
      ],
      sidebar: [
        { id: 'clientName', type: 'text', label: 'Client / company', default: '',
          placeholder: 'e.g. Acme Corp' },
        { id: 'preparedBy', type: 'text', label: 'Prepared by', default: '',
          placeholder: 'e.g. Jane Smith' },
        { id: 'projectRef', type: 'text', label: 'Project reference', default: '',
          placeholder: 'e.g. PO-2026-0042' },
        { id: 'revision', type: 'text', label: 'Revision', default: '',
          placeholder: 'e.g. v2.0' },
        { id: 'perFloor',      label: 'Per-floor breakdown table', default: true,
          description: 'Table listing each floor plan with its AP count and canvas dimensions.' },
        { id: 'bandBreakdown', label: 'Radio band breakdown', default: true,
          description: 'Bar chart of 2.4/5/6 GHz radio distribution.' },
        { id: 'topModels',     label: 'Top AP models', default: true,
          description: 'Ranked list of AP models by quantity.' },
        { id: 'antennas',      label: 'Antennas in use', default: true,
          description: 'Legend section describing every antenna model in this project.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderSummaryReport,
    },
    interference: {
      id: 'interference',
      label: 'Interference / Rogue Devices',
      description: 'Phone hotspots, MiFi and wide-channel rogue Wi-Fi found in the passive survey, scored by severity.',
      readBy: 'Whoever has to go and find them',
      output: 'A scored list, plus per-floor detection maps if you want them',
      docName: 'Interference',
      status: 'ready',
      preview: PREVIEW_HOTSPOT,
      bestFor: 'Security walk-arounds, "someone\'s wide-channel hotspot is stomping the network" incidents, baseline handoffs.',
      noApFilter: true,
      floorScope: 'project',
      sections: [
        { icon: '📄', title: 'Cover page',
          description: 'Site name, interferer count, your cover image, date generated.' },
        { icon: '📊', title: 'Summary strip',
          description: 'Total, high-severity count, and per-category counts (iPhone / Android / Carrier / Wide-channel).' },
        { icon: '🗺️', title: 'Per-floor detection map',
          description: 'Floor plan with the surveyor walk path drawn on top, colored by the worst severity detected on that floor.' },
        { icon: '📋', title: 'Full device table',
          description: 'SSID, BSSID, band, channel width, severity, security, and which floors each device was seen on.' },
        { icon: '📖', title: 'Methodology',
          description: 'How each SSID was classified, how severity is scored, and what was intentionally excluded.' },
      ],
      sidebar: [
        { id: 'catIphone',  label: 'Include iPhone / iPad', default: true,
          description: 'SSIDs matching "iPhone", "iPad", or "’s iPhone" (iOS Personal Hotspot defaults).' },
        { id: 'catAndroid', label: 'Include Android', default: true,
          description: 'AndroidAP_XXXX, AndroidShare_XXXX, DIRECT-xx-AndroidAP, Samsung Galaxy device names.' },
        { id: 'catCarrier', label: 'Include Carrier / MiFi hotspots', default: true,
          description: 'HotspotXXXX, WiFi Hotspot NNNN, MiFi / Jetpack (Verizon and T-Mobile hotspot defaults).' },
        { id: 'catAtt',     label: 'Include AT&T (phone or gateway)', default: false,
          description: 'ATT[6-10 char] pattern — used by BOTH AT&T phone hotspots and AT&T home gateways, so off by default.' },
        { id: 'catWide',    label: 'Include wide-channel Wi-Fi (any SSID)', default: true,
          description: 'Any BSSID on a 40MHz+ channel, even if its SSID doesn\'t match a phone-naming pattern. This is what catches "someone plugged in a wide-channel rogue AP or hotspot."' },
        { id: 'overview',   label: 'Include per-floor detection map', default: true,
          description: 'Floor plan with the surveyor walk path drawn on top, colored by severity, one panel per floor.' },
        { id: 'autocrop',   label: 'Auto-crop empty margins around each floor plan', default: true,
          description: 'Ekahau sometimes saves a floor plan on an oversized canvas with lots of whitespace. When on, each overlay zooms to the actual drawn content (plus the walk path, so nothing is cut off).' },
        { id: 'channel',    label: 'Show channel numbers', default: false,
          description: 'Adds a Channel(s) column to the device table. Off by default — most readers just need the band and width.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderInterferenceReport,
      postRender: applyHotspotAutocrop,
    },
    bom: {
      id: 'bom',
      label: 'Bill of Materials',
      description: 'AP, antenna and mount quantities for procurement — per model, for the project and per floor.',
      readBy: 'Whoever raises the purchase order',
      output: 'Model counts for the project and per floor, plus antennas and mounts',
      docName: 'Bill of Materials',
      status: 'ready',
      preview: PREVIEW_BOM,
      bestFor: 'Procurement teams sizing purchase orders and cost estimates.',
      noApFilter: true,
      floorScope: 'project',
      sections: [
        { icon: '📦', title: 'AP quantities',
          description: 'Grouped by vendor and model, with subtotals and a grand total. An AP with no model recorded is counted as "Unknown" rather than dropped.' },
        { icon: '🏢', title: 'Access points per floor',
          description: 'The same model counts again, a floor at a time, with a per-floor total — you order for the site and install a floor at a time.' },
        { icon: '📡', title: 'Antenna quantities',
          description: 'Grouped by antenna model, with band, coupling type (integrated/external), and gain.' },
        { icon: '🔩', title: 'Mount types',
          description: 'One per access point, from the mounting recorded against its radio. Mounts with nothing recorded are counted under "Not recorded".' },
        { icon: '📝', title: 'Procurement notes',
          description: 'What this BOM does and does not cover — cable runs, PoE injectors and switch ports still need manual work.' },
      ],
      sidebar: [
        { id: 'clientName', type: 'text', label: 'Client / company', default: '',
          placeholder: 'e.g. Acme Corp' },
        { id: 'preparedBy', type: 'text', label: 'Prepared by', default: '',
          placeholder: 'e.g. Jane Smith' },
        { id: 'projectRef', type: 'text', label: 'Project reference', default: '',
          placeholder: 'e.g. PO-2026-0042' },
        { id: 'revision', type: 'text', label: 'Revision', default: '',
          placeholder: 'e.g. v2.0' },
        { id: 'externalOnly', label: 'Show external antennas only', default: false,
          description: 'Filter to procurement-relevant antennas — hides built-in antennas that ship with the AP. Handy for orders like "AP + external antenna kit".' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderBomReport,
    },
    aim: {
      id: 'aim',
      label: 'Antenna Aim Sheet',
      description: 'One flat table — every directional AP with azimuth, tilt, mount height and floor.',
      readBy: 'Whoever is physically aiming the antennas',
      output: 'One table plus a compass reference page, sized for a clipboard',
      docName: 'Antenna Aim Sheet',
      status: 'ready',
      preview: PREVIEW_AIM,
      bestFor: 'On-site installers who want one printed page they can carry between mount locations.',
      sections: [
        { icon: '📋', title: 'Single-page table',
          description: 'Every directional AP as one row: AP name, floor, azimuth (with compass), tilt, mount height (meters + feet), antenna model.' },
        { icon: '🎯', title: 'Per-floor mini-map',
          description: 'Below the table, a floor plan per floor with each AP numbered and a cone showing the way its antenna points — a quick sanity check before climbing a ladder.' },
        { icon: '✅', title: 'Sign-off row',
          description: 'Installer initials + date column on the right side of each row, so the printed sheet doubles as an as-built.' },
      ],
      sidebar: [
        { id: 'overview', label: 'Per-floor mini-maps', default: true,
          description: 'A floor plan per floor below the table, with numbered APs and a cone for the way each antenna points — sanity check before climbing a ladder.' },
        { id: 'signOff',  label: 'Sign-off columns (initials + date)', default: true,
          description: 'Right side of each row keeps two blank cells so the printed sheet doubles as an as-built.' },
        { id: 'gridRef', type: 'check', label: 'Column grid reference', default: false,
          gridSetup: true,
          description: 'Adds a Grid column giving each AP its nearest column-grid intersection, such as C-4: how the crew on site finds a spot. This is the building’s own column grid, not the section grid.' },
        { id: 'units', type: 'select', label: 'Measurement units', default: 'feet',
          options: [
            { value: 'feet',   label: 'Feet' },
            { value: 'meters', label: 'Metres' },
          ],
          description: 'Heights and distances are written in this unit. An .esx stores everything in metres, so this is a display choice; it does not change the project.' },
        { id: 'compass',  label: 'Show compass headings alongside azimuth', default: true,
          description: 'Azimuth shown as "137° (SE)" instead of just "137°".' },
        { id: 'inclDirectional', label: 'Include directional APs', default: true,
          description: 'Standard case — APs whose antennas have a specific azimuth.' },
        { id: 'inclOmni',        label: 'Include omni APs', default: false,
          description: 'Adds omni-only APs with an "omni" placeholder in the azimuth cell. Off by default — this sheet is for aiming.' },
        { id: 'shortLabels',     label: 'Short number labels on the plan', default: true,
          description: 'When your AP names end with an "AP" designator (e.g. "…AP42"), show just the "42" on markers and in the # column. Turn off to always show the full AP name — safer when APs are named by MAC or free-form text.' },
        { id: 'compassRef', type: 'select', label: 'Compass reference page', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when directional APs exist' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A one-page compass rose with practical guidance for aligning directional antennas to the azimuth values in this report.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderAimReport,
      postRender: fitPlanPages,
    },
    design: {
      id: 'design',
      label: 'RF Design Review',
      description: 'A pre-flight check on the design: co-channel neighbours, the 2.4 GHz plan, power balance, and the naming and mounting gaps that cost a site visit.',
      readBy: 'The designer, before the design goes to the client or the installer',
      output: 'A list of what to fix and what to check, a channel plan per floor, and a channel map per floor',
      docName: 'RF Design Review',
      status: 'ready',
      preview: PREVIEW_DESIGN,
      bestFor: 'Peer review and self-review before hand-off, and the first look at a design somebody else drew.',
      sections: [
        { icon: '✅', title: 'Result',
          description: 'How many items to fix, to check and to note, and one line saying whether the design is ready to hand over.' },
        { icon: '📶', title: 'Channel plan',
          description: 'Per floor and band, how many radios use each channel and width, so reuse piled onto a few channels shows at a glance.' },
        { icon: '🔍', title: 'Findings',
          description: 'Co-channel neighbours closer than a distance you choose, 2.4 GHz channels off the 1/6/11 plan or wider than 20 MHz, 160 MHz on 5 GHz, 2.4 GHz as loud as 5 GHz, radios above a power ceiling, no channel or power set, directional antennas with no azimuth, duplicate and default AP names, no model, no mount height. DFS use and 6 GHz preferred scanning channels are noted.' },
        { icon: '🗺️', title: 'Channel map per floor',
          description: 'Every radio in one band on the plan, coloured and labelled by channel, with a dashed red line between co-channel radios that are too close.' },
      ],
      sidebar: [
        { id: 'cciDistance', type: 'select', label: 'Co-channel neighbours closer than', default: '20',
          options: [
            { value: '10', label: '10 m (33 ft)' },
            { value: '15', label: '15 m (49 ft)' },
            { value: '20', label: '20 m (66 ft)' },
            { value: '30', label: '30 m (98 ft)' },
          ],
          description: 'Two radios on the same floor whose channels overlap are listed when they are closer than this. Straight-line on the plan; walls are not counted. Tighten it for a dense, well-walled office; loosen it for an open warehouse.' },
        { id: 'plan24', type: 'select', label: '2.4 GHz channel plan', default: '1-6-11',
          options: [
            { value: '1-6-11',   label: '1 / 6 / 11 (Americas)' },
            { value: '1-5-9-13', label: '1 / 5 / 9 / 13 (Europe and most of the world)' },
          ],
          description: 'A 2.4 GHz radio on any other channel overlaps two of these at once.' },
        { id: 'txCeiling', type: 'select', label: 'Flag transmit power above', default: '20',
          options: [
            { value: 'off', label: 'Do not check' },
            { value: '14',  label: '14 dBm' },
            { value: '17',  label: '17 dBm' },
            { value: '20',  label: '20 dBm' },
            { value: '23',  label: '23 dBm' },
          ],
          description: 'A radio louder than the clients can answer builds a cell they can hear and not talk back to. Phones transmit around 14–17 dBm.' },
        { id: 'bandBalance', label: 'Check 2.4 GHz runs at least 3 dB below 5 GHz', default: true,
          description: 'On a dual-band AP, a 2.4 GHz radio as loud as the 5 GHz one makes the bigger cell, and dual-band clients stay on it.' },
        { id: 'showNotes', label: 'Include notes (DFS, 6 GHz scanning channels)', default: true,
          description: 'Notes are true and usually fine. Turn them off for a shorter document.' },
        { id: 'channelTable', label: 'Channel plan table', default: true,
          description: 'How many radios use each channel, per floor and band.' },
        { id: 'channelMap', label: 'Channel map per floor', default: true,
          description: 'The plan with every radio of one band on it, labelled by channel, and too-close co-channel pairs joined by a dashed red line.' },
        { id: 'mapBand', type: 'select', label: 'Band on the channel map', default: 'FIVE',
          options: [
            { value: 'FIVE', label: '5 GHz' },
            { value: 'TWO',  label: '2.4 GHz' },
            { value: 'SIX',  label: '6 GHz' },
          ],
          description: 'One band per map, because channels from two bands on one plan cannot be read.' },
        { id: 'units', type: 'select', label: 'Measurement units', default: 'feet',
          options: [
            { value: 'feet',   label: 'Feet' },
            { value: 'meters', label: 'Metres' },
          ],
          description: 'Distances are written in this unit. The co-channel distance above is chosen in metres and printed in this unit.' },
        { id: 'inclDirectional', label: 'Include directional APs', default: true,
          description: 'Review directional APs.' },
        { id: 'inclOmni', label: 'Include omni APs', default: true,
          description: 'Review omni APs.' },
        { id: 'confidential', label: 'Confidentiality notice in footer', default: false,
          description: 'Adds "CONFIDENTIAL" to the report footer.' },
      ],
      render: renderDesignReviewReport,
      postRender: fitPlanPages,
    },
    audit: {
      id: 'audit',
      label: 'Change / Audit Report',
      description: 'What moved, what was added and what was removed between two .esx files.',
      readBy: 'Whoever has to show the build matches the design',
      output: 'A diff, with the changes listed per floor',
      docName: 'Change Report',
      status: 'ready',
      preview: PREVIEW_AUDIT,
      bestFor: 'Post-remediation write-ups, redesign hand-offs, and "prove we did what we said" audits.',
      noApFilter: true,
      noFloorScope: true,
      sections: [
        { icon: '🔍', title: 'Compare stats',
          description: 'Before-and-after side-by-side: access point, radio and floor counts, with the change on each.' },
        { icon: '➕', title: 'Added / removed / changed',
          description: 'One row per access point with the name, floor, and everything that changed on it — position, azimuth, tilt, height, mount, antenna, model or name.' },
        { icon: '🗺️', title: 'Overlay diff',
          description: 'Per-floor overlay on the current plan: added, changed with a line back to where it was, removed, and unchanged.' },
      ],
      sidebar: [
        { id: '_baseline', type: 'baseline-button',
          label: 'Earlier project to compare against',
          description: 'The "before" file. The project open in this tool is the "after". Neither file is written to.' },
        { id: 'moveThreshold', type: 'select', label: 'Count as moved when it moved', default: '0.5',
          options: [
            { value: '0',   label: 'Any distance at all' },
            { value: '0.5', label: '0.5 m (1.6 ft) or more' },
            { value: '1',   label: '1 m (3.3 ft) or more' },
            { value: '3',   label: '3 m (9.8 ft) or more' },
          ],
          description: 'Below this, a difference in position is treated as a nudge in the design rather than a decision to put the access point somewhere else. Stated on the report itself, so whoever reads it knows what was left out.' },
        { id: 'overlay', label: 'Per-floor overlay drawings', default: true,
          description: 'The current floor plan with the changes marked on it: added, changed, where a moved AP used to be, and removed. Off makes this a tables-only document.' },
        { id: 'units', type: 'select', label: 'Measurement units', default: 'feet',
          options: [
            { value: 'feet',   label: 'Feet' },
            { value: 'meters', label: 'Metres' },
          ],
          description: 'Distances and heights are written in this unit. An .esx stores everything in metres, so this is a display choice; it does not change either project.' },
        { id: 'confidential', label: 'Confidentiality notice in footer', default: false,
          description: 'Adds "CONFIDENTIAL" to the report footer.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'never',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. Defaults to Never here, because a change report is usually the document that gets handed over and site notes are often your own working annotations. Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderAuditReport,
      postRender: fitPlanPages,
    },
    coverage: {
      id: 'coverage',
      label: 'Coverage Cell Boundary',
      description: 'Each AP\'s coverage cell drawn on the plan, so the AP count explains itself.',
      readBy: 'Clients and budget holders',
      output: 'One overlay per floor',
      docName: 'Coverage Cell Boundary',
      status: 'ready',
      preview: PREVIEW_COVERAGE,
      bestFor: 'Client presentations, capacity conversations, "why do we need N APs on this floor" justifications.',
      sections: [
        { icon: '🗺️', title: 'Cell diagram per floor',
          description: 'Each AP gets a translucent circle sized by its estimated primary-service radius (−67 dBm). Overlapping cells show handoff zones.' },
        { icon: '📶', title: 'Signal strength bands',
          description: 'Optional concentric rings per AP, at −55 dBm (strong), −75 dBm (fair) and −80 dBm (weak).' },
        { icon: '📊', title: 'Cell sizing table + methodology',
          description: 'Per-AP TX power, antenna gain, EIRP, and −67 / −80 dBm radii. Plus a plain-English methodology section covering the path-loss model and its limits.' },
      ],
      sidebar: [
        { id: 'primaryCells', label: 'Primary coverage cell (−67 dBm)', default: true,
          description: 'Filled translucent circle around each AP at the standard "reliable voice/video" threshold. Overlaps show handoff zones.' },
        { id: 'signalRings', label: 'Signal-strength rings', default: false,
          description: 'Adds outlined concentric rings at strong / fair / weak thresholds. Off by default because it gets busy fast on dense floors.' },
        { id: 'bandColors', label: 'Color-code by band', default: true,
          description: '2.4 GHz blue · 5 GHz green · 6 GHz purple. Off means everything uses the same neutral blue.' },
        { id: 'showApLabels', label: 'AP number labels', default: true,
          description: 'Numbered dot at each AP center — matches the row number in the "Cell sizing per AP" table.' },
        { id: 'legend', label: 'Cell sizing table', default: true,
          description: 'One row per AP with its TX power, antenna gain, EIRP, and computed −67 / −80 dBm radii.' },
        { id: 'inclDirectional', label: 'Include directional APs', default: true,
          description: 'Directional antennas are drawn as circles (radius uses their full EIRP). Angular beam shaping is not modelled — see methodology.' },
        { id: 'inclOmni', label: 'Include omni APs', default: true,
          description: 'Omni APs produce broadly circular cells and are usually the primary content of this report.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderCoverageReport,
      postRender: fitPlanPages,
    },
    location: {
      id: 'location',
      label: 'AP Installation',
      description: 'The full installer package: maps, plus per-floor tables with mount height, azimuth and tilt.',
      readBy: 'The crew doing the work, and whoever verifies it afterwards',
      output: 'Maps plus tables, so several pages per floor',
      docName: 'AP Installation',
      status: 'ready',
      preview: PREVIEW_LOCATION,
      bestFor: 'Installer handoff with placement maps, directional aiming detail, and AP naming verification — handles omni, directional, and mixed buildings in one report.',
      sections: [
        { icon: '📄', title: 'Cover page',
          description: 'Site name, client, preparer, project ref, AP + floor-plan counts, your logo, date.' },
        { icon: '📑', title: 'Table of contents & project overview',
          description: 'Section listing, key stats, and a floor-by-floor AP summary matrix.' },
        { icon: '🗺️', title: 'Scalable floor plan per floor',
          description: 'Every AP plotted with a labeled rounded marker and directional cones. Large floors split into zoomed sections so labels stay legible.' },
        { icon: '📋', title: 'Per-floor AP table',
          description: 'AP names, vendor, model, TX power, channel and width, mount, height and antenna code on every floor; azimuth and tilt too where a floor has directional APs. Floor and building are stated once in the heading and caption rather than on every row.' },
        { icon: '🌡️', title: 'Heat map pages (optional)',
          description: 'A heat map exported from Ekahau as PNG, such as Signal Strength, printed on its own page after each floor’s installation table.' },
        { icon: '📡', title: 'Antenna specs reference',
          description: 'Gain, beam width, and AP usage count for each antenna model.' },
        { icon: '🔍', title: 'Naming audit',
          description: 'Highlights APs with missing names, MAC addresses used as names, or generic "AP1"-style names that need renaming.' },
        { icon: '🧭', title: 'Compass reference',
          description: 'Compass rose with practical guidance for aligning directional antennas to the azimuth values in the report — internal vs. external antennas, compass use, and floor plan orientation.' },
        { icon: '✍️', title: 'Sign-off block',
          description: 'Prepared / Reviewed / Approved signature lines for formal handoff.' },
      ],
      sidebar: [
        { id: 'clientName', type: 'text', label: 'Client / company', default: '',
          placeholder: 'e.g. Acme Corp' },
        { id: 'preparedBy', type: 'text', label: 'Prepared by', default: '',
          placeholder: 'e.g. Jane Smith' },
        { id: 'projectRef', type: 'text', label: 'Project reference', default: '',
          placeholder: 'e.g. PO-2026-0042' },
        { id: 'revision', type: 'text', label: 'Revision', default: '',
          placeholder: 'e.g. Rev A' },
        { id: 'showChannelPower', label: 'Show channel & TX power columns', default: true,
          description: 'Adds per-radio TX power and channel columns to the AP table.' },
        { id: 'showCones', label: 'Show aiming cones on directional APs', default: true,
          description: 'A cone on each directional AP’s marker points the way its antenna is aimed. An AP whose project holds no azimuth cannot have one; the map names those APs underneath.' },
        { id: 'gridRef', type: 'check', label: 'Column grid reference', default: false,
          gridSetup: true,
          description: 'Adds a Grid column giving each AP its nearest column-grid intersection, such as C-4: how the crew on site finds a spot. This is the building’s own column grid, not the section grid.' },
        { id: 'signOff', label: 'Include sign-off / approval block', default: true,
          description: 'Adds a Prepared / Reviewed / Approved signature table at the end.' },
        { id: 'confidential', label: 'Confidentiality notice in footer', default: false,
          description: 'Adds "CONFIDENTIAL" to the report footer.' },
        { id: 'shortLabels', label: 'Short number labels on the plan', default: true,
          description: 'When your AP names end with an "AP" designator (e.g. "…AP42"), show just the "42" on markers. Turn off to always show the full AP name.' },
        { id: 'specs',    label: 'Antenna specs reference', default: true,
          description: 'Final table listing every antenna model in use with gain and beam width.',
          disabledWhen: function (p) { return !hasAnyBeamWidth(p); },
          disabledReason: function () { return 'No beam-width data in this project (all-integrated antennas).'; } },
        { id: 'units', type: 'select', label: 'Measurement units', default: 'feet',
          options: [
            { value: 'feet',   label: 'Feet' },
            { value: 'meters', label: 'Metres' },
          ],
          description: 'Heights and distances are written in this unit. An .esx stores everything in metres, so this is a display choice; it does not change the project.' },
        { id: 'compass',  label: 'Show compass headings alongside azimuth', default: true,
          description: 'Azimuth shown as "137° (SE)" instead of just "137°".' },
        { id: 'nameAudit', label: 'Include naming audit', default: false,
          description: 'Adds a column flagging APs with missing, MAC-address, or generic names. Also adds a summary section at the end.' },
        { id: 'segmented', label: 'Split large floor plans into zoomed sections', default: true,
          description: 'Breaks each floor plan into a grid of zoomed-in sections so AP labels stay readable at any scale.' },
        { id: 'segGranularity', type: 'select', label: 'Section size on large floors', default: 'standard',
          options: [
            { value: 'fine',     label: 'More detail — smaller sections' },
            { value: 'standard', label: 'Standard' },
            { value: 'coarse',   label: 'Fewer pages — larger sections' },
            { value: 'coarsest', label: 'Fewest pages — largest sections' },
          ],
          description: 'How much ground one section sheet covers. Construction asked for fewer pages with more around each AP; this is that dial. Remembered for you, not per report.' },
        { id: '_gridConfig', type: 'grid-button', label: 'Configure grid…',
          description: 'Choose how many rows and columns the segmented grid uses, with a live preview on your actual floor plan.' },
        { id: 'inclDirectional', label: 'Include directional APs', default: true,
          description: 'All AP types are on by default so every AP appears on the installation report.' },
        { id: 'inclOmni', label: 'Include omni APs', default: true,
          description: 'All AP types are on by default so every AP appears on the installation report.' },
        { id: 'compassRef', type: 'select', label: 'Compass reference page', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when directional APs exist' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A one-page compass rose with practical guidance for aligning directional antennas to the azimuth values in this report.' },
        { id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
          options: [
            { value: 'auto',   label: 'Auto — when the project has notes' },
            { value: 'always', label: 'Always include' },
            { value: 'never',  label: 'Never include' },
          ],
          description: 'A page per floor listing the notes recorded against each AP on site. '
            + 'Independent of every other option here: site notes are often your own working '
            + 'annotations — mounting caveats, access problems — and are not always meant for a '
            + 'client or an installer, so set this to Never on a document you are handing over. '
            + 'Text only; a note with a photo is listed and marked, but the image is not printed.' },
      ],
      render: renderApLocationReport,
      postRender: function (host, opts) {
        fitPlanPages(host, opts);
        return applyAntennaSegmentCrop(host, opts);
      },
    },
  };

  /* What every report prints whatever it is about: the cover's four "whose
     is this" fields, the confidentiality line in its footer, and the AP notes
     pages. Every report renders a cover and a footer and can close with notes,
     but each sidebar listed these by hand, and five lacked some of them - so
     Interference, Aim, Design Review, Change / Audit and Coverage printed a
     cover with no Client, Prepared by, Project ref or Revision even with
     defaults saved in Settings (`collectOpts` reads only what the sidebar
     lists), five had no way to mark a document confidential, and the Design
     Review dropped notes recorded on site. A report that already lists one
     keeps its own entry, placement and default. */
  function sharedReportOptions(id) {
    if (id === 'cover') {
      return [
        { id: 'clientName', type: 'text', label: 'Client / company', default: '',
          placeholder: 'e.g. Acme Corp' },
        { id: 'preparedBy', type: 'text', label: 'Prepared by', default: '',
          placeholder: 'e.g. Jane Smith' },
        { id: 'projectRef', type: 'text', label: 'Project reference', default: '',
          placeholder: 'e.g. PO-2026-0042' },
        { id: 'revision', type: 'text', label: 'Revision', default: '',
          placeholder: 'e.g. v2.0' },
      ];
    }
    if (id === 'confidential') {
      return [{ id: 'confidential', label: 'Confidentiality notice in footer', default: false,
        description: 'Adds "CONFIDENTIAL" to the report footer.' }];
    }
    return [{ id: 'apNotes', type: 'select', label: 'AP notes pages', default: 'auto',
      options: [
        { value: 'auto',   label: 'Auto — when the project has notes' },
        { value: 'always', label: 'Always include' },
        { value: 'never',  label: 'Never include' },
      ],
      description: 'A page per floor listing the notes recorded against each AP on site. '
        + 'Site notes are often your own working annotations, so set this to Never on a '
        + 'document you are handing over. Text only; a note with a photo is listed and '
        + 'marked, but the image is not printed.' }];
  }
  Object.keys(REPORTS).forEach(function (key) {
    var sb = REPORTS[key].sidebar;
    function has(id) { return sb.some(function (o) { return o.id === id; }); }
    if (!has('clientName')) {
      // After the comparison file, which is the Change / Audit report's first question.
      var lead = 0;
      while (lead < sb.length && sb[lead].id === '_baseline') lead++;
      Array.prototype.splice.apply(sb, [lead, 0].concat(sharedReportOptions('cover')));
    }
    if (!has('apNotes')) sb.push.apply(sb, sharedReportOptions('apNotes'));
    if (!has('confidential')) {
      var at = -1;
      sb.forEach(function (o, i) { if (at === -1 && (o.id === 'compassRef' || o.id === 'apNotes')) at = i; });
      Array.prototype.splice.apply(sb, [at, 0].concat(sharedReportOptions('confidential')));
    }
  });

  /* Heat map pages are an option of every report. They go in each sidebar
     before the reference pages (compass, AP notes) that close the document,
     the same place they print. */
  Object.keys(REPORTS).forEach(function (key) {
    var r = REPORTS[key];
    var where = key === 'location' ? 'after each floor’s installation table' : HEATMAPS_AT_END;
    var at = -1;
    ['compassRef', 'apNotes'].forEach(function (id) {
      if (at !== -1) return;
      r.sidebar.forEach(function (o, i) { if (at === -1 && o.id === id) at = i; });
    });
    if (at === -1) at = r.sidebar.length;
    Array.prototype.splice.apply(r.sidebar, [at, 0].concat(heatmapOptions(where)));
    if (key !== 'location') {
      r.sections.push({ icon: '🌡️', title: 'Heat map pages (optional)',
        description: 'A heat map exported from Ekahau as PNG, such as Signal Strength, printed on its own page '
          + HEATMAPS_AT_END + '.' });
    }
  });

  renderTemplateGallery();
})();
