(function () {
  'use strict';

  var API = WD.api;
  var settings = {};

  window.SP = {};

  /* Opened in the panel a tool puts over itself, rather than as a page of its
     own. The tool's chrome is behind the panel, so this page hides its own -
     and a Home link inside it would navigate the panel, leaving it open over a
     tool it no longer belongs to. */
  var EMBEDDED = window.top !== window.self;
  if (EMBEDDED) {
    document.documentElement.classList.add('wd-embedded');
    document.addEventListener('DOMContentLoaded', function () {
      document.body.classList.add('wd-embedded');
    });
  }

  /* Whether the server runs on Windows, where the bookmark link works. */
  var windowsServer = false;

  /* The tool behind the panel read its settings once, when it loaded. Telling
     it a save happened is what stops it going on using the old value - he
     changes the units, closes the panel, and the report has to render in the
     unit he just chose. */
  function announceSave() {
    if (!EMBEDDED) return;
    try {
      window.parent.postMessage({ wd: 'settings-saved' }, window.location.origin);
    } catch (e) { /* the panel still closes, and closing re-reads anyway */ }
  }

  function init() {
    wireEditing();
    pinSummaries();
    API('settings/get', {}).then(function (r) {
      if (!r.ok) return;
      settings = r.settings;
      windowsServer = r.browserLink === true;
      document.getElementById('sBrowserLinkField').hidden = !windowsServer;
      showLastExport((r.settings.global || {}).last_settings_export);
      populate();
      checkCloud();
      loadOverviews();
      loadWallTemplates();
      buildNav();
      openHashSection();
      markNav();
    });
  }

  /* The side list of sections. Pressing one goes through the same route a
     tool's Settings link takes - the hash - so arriving from a tool and
     choosing here open a section the same way. */
  function buildNav() {
    var nav = document.getElementById('sNav');
    if (!nav) return;
    var secs = document.querySelectorAll('details.s-section');
    nav.innerHTML = Array.prototype.map.call(secs, function (d) {
      var sum = d.querySelector('summary');
      var name = d.id.replace(/^sec-/, '');
      var icon = d.getAttribute('data-nav-icon');
      var desc = d.getAttribute('data-nav-desc');
      return '<button type="button" class="s-nav-item" data-sec="' + WD.escAttr(d.id) + '"'
        + ' data-action="call" data-fn="SP.goSection" data-arg="' + WD.escAttr(name) + '">'
        + (icon ? '<span class="s-nav-icon"><img src="' + WD.escAttr(icon) + '" alt=""></span>' : '')
        + '<span class="s-nav-text"><span class="s-nav-name">'
        + WD.esc(sum ? sum.textContent.trim() : name) + '</span>'
        + (desc ? '<span class="s-nav-desc">' + WD.esc(desc) + '</span>' : '')
        + '</span></button>';
    }).join('');
    Array.prototype.forEach.call(secs, function (d) {
      d.addEventListener('toggle', markNav);
    });
  }

  function markNav() {
    var open = document.querySelector('details.s-section[open]');
    Array.prototype.forEach.call(document.querySelectorAll('.s-nav-item'), function (b) {
      var here = !!open && b.getAttribute('data-sec') === open.id;
      b.classList.toggle('is-current', here);
      if (here) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
    });
    syncFooter();
  }

  /* ── what has changed and not been saved ────────────────────────────────
     Save writes the whole page at once, but nothing said whether there was
     anything to write: Cancel threw edits away without asking, and moving
     between sections kept them with no sign that they were still pending.
     `dirty` is set by a real edit (never by populate(), which assigns values
     without firing events) and cleared by a save, a reset or a reload. */
  var dirty = false;

  function setDirty(v) {
    dirty = !!v;
    syncFooter();
  }

  /* Save and Cancel are shown while there is something to save, or while a
     section with controls is open. A section that only reports (PlanTrim and
     the rest, Backup & restore) has nothing for them to do, and offering them
     there promised something the page could not keep. */
  function syncFooter() {
    var foot = document.getElementById('sFooter');
    var mark = document.getElementById('sDirty');
    if (mark) mark.hidden = !dirty;
    if (!foot) return;
    var open = document.querySelectorAll('details.s-section[open]');
    var readonly = open.length > 0 && Array.prototype.every.call(open, function (d) {
      return d.hasAttribute('data-readonly');
    });
    foot.classList.toggle('is-readonly', readonly && !dirty);
  }

  function wireEditing() {
    var main = document.querySelector('.s-main');
    if (!main) return;
    ['input', 'change'].forEach(function (ev) {
      main.addEventListener(ev, function (e) {
        var t = e.target;
        // The import file picker is an action, not a setting.
        if (t && t.id === 'sImportFile') return;
        setDirty(true);
      });
    });
    window.addEventListener('beforeunload', function (e) {
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = '';
    });
  }

  function confirmDiscard() {
    return !dirty || confirm('Discard your unsaved changes?');
  }

  SP.cancel = function () {
    if (!confirmDiscard()) return;
    dirty = false;          // so the reload does not ask a second time
    location.reload();
  };

  /* The open section's heading is the page title and the cards choose the
     section, at every width. It stays a <summary> because that is what a
     <details> needs, but it must not fold: the mouse was already stopped by
     CSS, and this stops Enter and Space, which would otherwise leave an empty
     page, and takes the heading out of the tab order. */
  function pinSummaries() {
    var sums = document.querySelectorAll('details.s-section > summary');
    Array.prototype.forEach.call(sums, function (sm) {
      sm.setAttribute('tabindex', '-1');
      sm.addEventListener('click', function (e) { e.preventDefault(); });
    });
  }

  /* Choosing a card shows that section where the cards already are. It does
     not go through the hash change, which is for arriving from a tool: that
     scrolls the section to the top of the window and flashes it, and on a
     narrow window that carried the cards, the thing just used, out of sight. */
  SP.goSection = function (name) {
    var sec = document.getElementById('sec-' + name);
    if (!sec) return;
    Array.prototype.forEach.call(document.querySelectorAll('details.s-section'),
      function (d) { d.open = d === sec; });
    if (window.history && history.replaceState) history.replaceState(null, '', '#' + name);
    markNav();
  };

  /* Arriving from a tool's gear button, e.g. Cloud Manager sends
     `/settings#cloud`. Opening the section is not enough on its own: this
     page is eight sections long, so a section that opens below the fold
     leaves the person who clicked the gear looking at the top of the page,
     hunting for the control they just asked for. Scroll to it as well. */
  /* Arriving for one tool, that tool's section is the page: the others fold
     so the one asked for is at the top rather than wherever the page's end
     lets it scroll to, and every other section is still one click away. The
     second scroll is for the overviews and templates that load in above it
     after the first.

     Everything it needs is inside it: tests run this function on its own,
     lifted out of the file. */
  function openHashSection() {
    /* Where each tool's settings live. A tool with no section of its own is
       sent to the one that holds its settings, rather than to the top of the
       page: "I don't need to open up settings and have to rifle through the
       damn settings box in order to find my [settings] for Quick Walls". */
    var SECTION_FOR = {
      plantrim: 'elsewhere', aprename: 'elsewhere', rename: 'elsewhere',
      prep: 'capacity'
    };
    /* Both spellings are accepted - `#capacity` and `#sec-capacity` -
       because links were written both ways and only one of them ever worked:
       the `#sec-` form looked for `sec-sec-capacity` and landed at the top. */
    var hash = String(location.hash || '').replace(/^#/, '').replace(/^sec-/, '');
    if (!hash) return;
    var sec = document.getElementById('sec-' + (SECTION_FOR[hash] || hash));
    if (!sec) return;
    if (document.querySelectorAll) {
      Array.prototype.forEach.call(document.querySelectorAll('details.s-section'),
        function (d) { d.open = d === sec; });
    }
    sec.open = true;
    sec.scrollIntoView({ block: 'start' });
    setTimeout(function () { sec.scrollIntoView({ block: 'start' }); }, 400);
    if (sec.classList) {
      sec.classList.remove('is-arrived');
      void sec.offsetWidth;
      sec.classList.add('is-arrived');
    }
  }
  window.addEventListener('hashchange', function () { openHashSection(); markNav(); });


  function populate() {
    var g = settings.global || {};
    var o = settings.organizer || {};
    var c = settings.cloud || {};

    document.getElementById('sOutputDir').value = g.output_dir || '';
    document.getElementById('sTerminalTab').checked = g.terminal_tab !== false;
    document.getElementById('sBrowserLink').checked = g.browser_link !== false;
    renderSubfolders(g.subfolders || [], g.subfolder_names || {});
    renderCustomDests(g.custom_destinations || []);

    document.getElementById('sImageExt').value = (o.image_ext || []).join(', ');
    document.getElementById('sPlanExt').value = (o.plan_ext || []).join(', ');
    document.getElementById('sReportExt').value = (o.report_ext || []).join(', ');
    document.getElementById('sPdfKw').value = (o.report_keywords || []).join(', ');
    document.getElementById('sJsonKw').value = (o.json_report_keywords || []).join(', ');
    document.getElementById('sSkipDirs').value = (o.skip_dirs || []).join(', ');
    document.getElementById('sCreateTpl').value = o.create_folder_template || '';

    var rule = c.merge_rule || 'ask';
    var radios = document.querySelectorAll('input[name="mergeRule"]');
    for (var i = 0; i < radios.length; i++) {
      radios[i].checked = radios[i].value === rule;
    }
    document.getElementById('sLiveMs').value = String(c.live_interval_ms || 30000);
    var own = c.default_owner_filter || 'mine';
    document.querySelectorAll('input[name="setowner"]').forEach(function (r) {
      r.checked = (r.value === own);
    });
    var treeOpen = c.tree_default_open || 'attention';
    document.querySelectorAll('input[name="setTreeOpen"]').forEach(function (r) {
      r.checked = (r.value === treeOpen);
    });

    var cp = settings.capacity || {};
    var capSel = document.getElementById('sCapExisting');
    if (capSel) capSel.value = cp.existing_devices || 'keep';

    // Read by walls.js after a save. It had no control anywhere until now,
    // so the only way to turn it off was editing settings.json by hand.
    var w = settings.walls || {};
    document.getElementById('sWallsReveal').checked = w.reveal_source_after_save !== false;

    /* The four report identity defaults and the file-name switch. They used to
       be reachable only from a modal inside Report, which is a long way from
       where anyone looks for something they saved. A single report can still
       override them in Report's Configure step - that is the per-run control
       and it has not moved. */
    var rp = settings.report || {};
    document.getElementById('sRepClient').value = rp.client_name || '';
    document.getElementById('sRepPreparedBy').value = rp.prepared_by || '';
    document.getElementById('sRepProjectRef').value = rp.project_ref || '';
    document.getElementById('sRepRevision').value = rp.revision || '';
    document.getElementById('sRepIncludeRev').checked =
      rp.include_revision_in_filename !== false;
    document.getElementById('sRepUnits').value =
      rp.units === 'meters' ? 'meters' : 'feet';
    document.getElementById('sRepSegGranularity').value =
      rp.segment_granularity || 'standard';
    document.getElementById('sRepHeatmapFolder').value = rp.heatmap_folder || 'images';
  }

  var _subfolders = [];
  var _subfolderNames = {};

  function renderSubfolders(keys, names) {
    if (keys) { _subfolders = keys.slice(); _subfolderNames = Object.assign({}, names); }
    var list = document.getElementById('sSfList');
    var effectiveNames = _subfolders.map(function (k) { return _subfolderNames[k] || k; });
    list.innerHTML = effectiveNames.map(function (name, i) {
      return '<li class="sf-item" data-idx="' + i + '">' +
        '<span class="sf-handle">&#9776;</span>' +
        '<input type="text" aria-label="Subfolder name ' + (i + 1) + '" value="' + escAttr(name) + '" data-action-change="call"' +
          ' data-fn="SP._updateSf" data-arg-json="' + i + '" data-arg-value="1">' +
        (effectiveNames.length > 1 ? '<button class="sf-remove" data-action="call"' +
          ' data-fn="SP._removeSf" data-arg-json="' + i + '" aria-label="Remove subfolder ' +
          escAttr(name) + '" title="Remove">&times;</button>' : '') +
        '</li>';
    }).join('');
  }

  SP._updateSf = function (i, val) {
    _subfolderNames[_subfolders[i]] = val.trim() || _subfolders[i];
  };

  SP._removeSf = function (i) {
    var key = _subfolders.splice(i, 1)[0];
    delete _subfolderNames[key];
    renderSubfolders();
    setDirty(true);
  };

  SP.addSubfolder = function () {
    var base = 'subfolder', key = base, n = 1;
    while (_subfolders.indexOf(key) !== -1) { key = base + n; n++; }
    _subfolders.push(key);
    _subfolderNames[key] = '';
    renderSubfolders();
    setDirty(true);
    var items = document.querySelectorAll('#sSfList .sf-item input[type="text"]');
    var last = items[items.length - 1];
    if (last) { last.focus(); last.select(); }
  };

  function renderCustomDests(customs) {
    var host = document.getElementById('sCdList');
    host.innerHTML = '';
    (customs || []).forEach(function (c) { host.appendChild(buildCdRow(c)); });
  }

  function buildCdRow(c) {
    c = c || {};
    var row = document.createElement('div');
    row.className = 's-cd-row';
    row.innerHTML =
      '<div class="s-cd-grid">' +
        '<label>Folder name<input type="text" class="cd-name" value="' + escAttr(c.name || '') + '"></label>' +
        '<label>Extensions<input type="text" class="cd-exts" value="' + escAttr((c.exts || []).join(', ')) + '"></label>' +
        '<label>PDF keywords<input type="text" class="cd-pdfkw" value="' + escAttr((c.pdf_keywords || []).join(', ')) + '"></label>' +
        '<label>JSON keywords<input type="text" class="cd-jsonkw" value="' + escAttr((c.json_keywords || []).join(', ')) + '"></label>' +
      '</div>' +
      '<button class="s-cd-remove" title="Remove this destination" aria-label="Remove this destination">&times;</button>';
    row.querySelector('.s-cd-remove').addEventListener('click', function () { row.remove(); setDirty(true); });
    return row;
  }

  SP.addCustomDest = function () {
    document.getElementById('sCdList').appendChild(buildCdRow({}));
    setDirty(true);
  };

  function collectCustomDests() {
    var rows = document.querySelectorAll('#sCdList .s-cd-row');
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      var name = rows[i].querySelector('.cd-name').value.trim();
      if (!name) continue;
      out.push({
        name: name,
        exts: splitComma(rows[i].querySelector('.cd-exts').value),
        pdf_keywords: splitComma(rows[i].querySelector('.cd-pdfkw').value),
        json_keywords: splitComma(rows[i].querySelector('.cd-jsonkw').value)
      });
    }
    return out;
  }

  function splitComma(s) {
    return (s || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escAttr(s) { return WD.escAttr(s); }

  SP.pickFolder = function () {
    API('cloud/pick_folder', {}).then(function (r) {
      if (r.path) { document.getElementById('sOutputDir').value = r.path; setDirty(true); }
    });
  };

  SP.clearFolder = function () {
    document.getElementById('sOutputDir').value = '';
    setDirty(true);
  };

  function checkCloud() {
    API('cloud/status', {}).then(function (r) {
      var el = document.getElementById('sCloudStatus');
      var txt = document.getElementById('sCloudStatusText');
      var forget = document.getElementById('sForgetBtn');
      if (r.connected) {
        el.classList.add('connected');
        txt.textContent = 'Connected' + (r.email ? ' as ' + r.email : '');
      } else {
        el.classList.remove('connected');
        txt.textContent = 'Not connected';
      }
      if (forget) {
        forget.disabled = !r.connected;
        forget.title = r.connected ? ''
          : 'Not signed in to Ekahau Cloud, so there is no saved login to forget.';
      }
    });
  }

  SP.forgetLogin = function () {
    if (!confirm('Forget the saved Ekahau Cloud login on this computer? '
        + 'Cloud Manager will ask you to sign in again. Your projects are not touched.')) return;
    API('cloud/forget_login', {}).then(function () {
      WD.toast('Login forgotten', 'ok');
      checkCloud();
    });
  };

  SP.resetOrganizer = function () {
    if (!confirm('Reset all Squirrel settings, including its rename rules, to their defaults? '
        + 'This is saved straight away, and it also replaces any unsaved changes on this page.')) return;
    API('settings/get', {}).then(function (r) {
      var defaults = {
        image_ext: [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tif", ".tiff", ".svg", ".webp", ".heic"],
        plan_ext: [".dwg", ".dxf", ".vsd", ".vsdx", ".pcp"],
        report_ext: [".docx", ".doc", ".xlsx", ".xls", ".xlsm", ".csv", ".pptx", ".ppt", ".html", ".htm", ".txt", ".rtf"],
        report_keywords: ["report", "audit", "coverage", "validation", "bom", "as-built", "asbuilt", "summary"],
        json_report_keywords: ["waxframe", "checkpoint", "assessment", "report"],
        skip_dirs: ["backups", "backup", "output", "outputs", "archive", "archives", ".git", "images", "floorplans", "reports"],
        create_folder_template: "",
        rename: { strip_prefix: "", strip_suffix: "", regex_from: "", regex_to: "", separator: "", case: "", prefix: "", suffix: "" }
      };
      API('settings/update', { patch: { organizer: defaults } }).then(function (r2) {
        if (r2.ok) { settings = r2.settings; populate(); setDirty(false); WD.toast('Organizer reset to defaults', 'ok'); }
      });
    });
  };

  /* Setup refuses to be framed, so inside the panel this navigates the tool
     window rather than the panel, which would show a refused page. */
  SP.rerunSetup = function () {
    if (!confirmDiscard()) return;
    dirty = false;
    API('settings/reset_setup', {}).then(function () {
      (EMBEDDED ? window.top : window).location.href = '/setup';
    });
  };

  SP.save = function () {
    var cleanNames = {};
    var cleanKeys = _subfolders.filter(function (key) {
      var name = (_subfolderNames[key] || '').trim();
      if (!name) return false;
      cleanNames[key] = name;
      return true;
    });

    /* Fall back to what is saved, not to 'ask'.

       This page offered ask / skip / overwrite while the tool implements
       ask / newer / both / skip. Two of his four legal values could not be
       shown here, so nothing was checked - and this loop then wrote 'ask',
       which meant saving the Settings page for any reason at all silently
       reset a merge rule of "Keep newer" or "Keep both". `overwrite` was not
       a legal value either: cloud.js rejects anything outside MERGE_RULES and
       falls back to 'ask', so choosing it here did nothing and said it had.
       The radios above are the tool's four now; this keeps the saved value
       when none is checked rather than inventing one. */
    var mergeRule = (settings.cloud || {}).merge_rule || 'ask';
    var radios = document.querySelectorAll('input[name="mergeRule"]');
    for (var i = 0; i < radios.length; i++) {
      if (radios[i].checked) { mergeRule = radios[i].value; break; }
    }
    var ownerFilter = (settings.cloud || {}).default_owner_filter || 'mine';
    var owners = document.querySelectorAll('input[name="setowner"]');
    for (var j = 0; j < owners.length; j++) {
      if (owners[j].checked) { ownerFilter = owners[j].value; break; }
    }
    /* Falls back to what is saved rather than to the shipped default, so a
       page that failed to render its radios cannot quietly reset his
       choice on the next save. */
    var treeOpen = (settings.cloud || {}).tree_default_open || 'attention';
    var trees = document.querySelectorAll('input[name="setTreeOpen"]');
    for (var t = 0; t < trees.length; t++) {
      if (trees[t].checked) { treeOpen = trees[t].value; break; }
    }

    var patch = {
      global: {
        output_dir: document.getElementById('sOutputDir').value,
        terminal_tab: document.getElementById('sTerminalTab').checked,
        browser_link: document.getElementById('sBrowserLink').checked,
        subfolders: cleanKeys,
        subfolder_names: cleanNames,
        custom_destinations: collectCustomDests()
      },
      organizer: {
        image_ext: splitComma(document.getElementById('sImageExt').value),
        plan_ext: splitComma(document.getElementById('sPlanExt').value),
        report_ext: splitComma(document.getElementById('sReportExt').value),
        report_keywords: splitComma(document.getElementById('sPdfKw').value),
        json_report_keywords: splitComma(document.getElementById('sJsonKw').value),
        skip_dirs: splitComma(document.getElementById('sSkipDirs').value),
        create_folder_template: document.getElementById('sCreateTpl').value
      },
      cloud: {
        merge_rule: mergeRule,
        default_owner_filter: ownerFilter,
        tree_default_open: treeOpen,
        live_interval_ms: parseInt(document.getElementById('sLiveMs').value, 10) || 30000,
      },
      capacity: {
        // Falls back to what is saved, never to the shipped default, so a
        // page whose select failed to render cannot reset his choice.
        existing_devices: (function () {
          var el = document.getElementById('sCapExisting');
          var ok = { keep: 1, devices: 1, reshape: 1 };
          if (el && ok[el.value]) return el.value;
          return (settings.capacity || {}).existing_devices || 'keep';
        }())
      },
      walls: {
        reveal_source_after_save: document.getElementById('sWallsReveal').checked,
        /* Fall back to what is saved rather than to empty. The template list
           is fetched separately, so a slow or failed fetch leaves this select
           with nothing in it - and writing '' then would turn his default off
           for him. Same shape as the merge rule in v2.149.0. */
        default_template: (function () {
          var el = document.getElementById('sWallsDefaultTpl');
          if (!el || !el.options.length) {
            return (settings.walls || {}).default_template || '';
          }
          return el.value;
        }())
      },
      report: {
        client_name: document.getElementById('sRepClient').value.trim(),
        prepared_by: document.getElementById('sRepPreparedBy').value.trim(),
        project_ref: document.getElementById('sRepProjectRef').value.trim(),
        revision: document.getElementById('sRepRevision').value.trim(),
        include_revision_in_filename: document.getElementById('sRepIncludeRev').checked,
        units: document.getElementById('sRepUnits').value === 'meters'
          ? 'meters' : 'feet',
        segment_granularity: document.getElementById('sRepSegGranularity').value
          || 'standard',
        heatmap_folder: document.getElementById('sRepHeatmapFolder').value.trim()
          || 'images'
      }
    };

    API('settings/update', { patch: patch }).then(function (r) {
      if (r.ok) {
        settings = r.settings;
        setDirty(false);
        announceSave();
        loadOverviews();          // the values below the controls move too
        loadWallTemplates();      // and the template list, in case one changed
        if (r.browserLinkError) {
          WD.toast('Settings saved, but Windows refused to change the '
            + 'bookmark link: ' + r.browserLinkError, 'warn');
        } else {
          WD.toast('Settings saved', 'ok');
        }
      } else {
        WD.toast(r.error || 'Save failed', 'error');
      }
    });
  };

  /* ── backup and restore ──────────────────────────────────────────────
     Written after a night of testing overwrote his live settings. His Quick
     Walls defaults went, his wall-type colours went, and the keyboard
     shortcuts survived only because he had typed them into OneNote.

     localStorage is collected here rather than on the server because the
     server cannot see it. It goes into the bundle so a restore is complete,
     and comes back out on import for the page to write. */
  function readBrowserState() {
    var out = {};
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k) out[k] = localStorage.getItem(k);
      }
    } catch (e) { /* private window, blocked storage - a partial bundle
                     beats refusing to make one */ }
    return out;
  }

  function showLastExport(when) {
    var el = document.getElementById('sLastExport');
    if (!el) return;
    if (!when) { el.innerHTML = '<b>No export taken yet.</b>'; return; }
    var then = new Date(when);
    var days = Math.floor((Date.now() - then.getTime()) / 86400000);
    var ago = days <= 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago';
    el.innerHTML = 'Last exported <b>' + WD.esc(ago) + '</b> — '
      + WD.esc(then.toLocaleString());
  }

  SP.exportSettings = function () {
    var note = document.getElementById('sExportResult');
    API('settings/export', { browser: readBrowserState() }).then(function (r) {
      if (!r || !r.ok) {
        WD.toast((r && r.error) || 'Export failed', 'error');
        return;
      }
      var text = JSON.stringify(r.bundle, null, 2);
      var blob = new Blob([text], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = r.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 2000);

      var files = Object.keys(r.bundle.files || {}).length;
      var browser = Object.keys(r.bundle.browser || {}).length;
      if (note) {
        note.hidden = false;
        note.innerHTML = 'Saved <b>' + WD.esc(r.filename) + '</b> — your settings, '
          + files + ' file' + (files === 1 ? '' : 's') + ' (templates and report '
          + 'details), and ' + browser + ' per-browser value'
          + (browser === 1 ? '' : 's') + '. Keep it somewhere that is not this '
          + 'machine.';
      }
      showLastExport(r.takenAt || new Date().toISOString());
      WD.toast('Settings exported', 'ok');
    });
  };

  var _pendingBundle = null;

  SP.chooseImport = function (input) {
    var file = input && input.files && input.files[0];
    input.value = '';                    // so the same file can be picked twice
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      var bundle;
      try {
        bundle = JSON.parse(String(reader.result));
      } catch (e) {
        WD.toast('That file is not readable JSON', 'error');
        return;
      }
      _pendingBundle = bundle;
      API('settings/import_preview',
          { bundle: bundle, browser: readBrowserState() }).then(showImportPreview);
    };
    reader.onerror = function () { WD.toast('Could not read that file', 'error'); };
    reader.readAsText(file);
  };

  function line(entry, kind) {
    var k = WD.esc(String(entry.key));
    if (kind === 'change') {
      return '<div class="s-imp s-imp-change"><code>' + k + '</code>'
        + '<span class="s-imp-old">' + WD.esc(short(entry.old)) + '</span>'
        + '<span class="s-imp-arrow">&rarr;</span>'
        + '<span class="s-imp-new">' + WD.esc(short(entry.new)) + '</span></div>';
    }
    return '<div class="s-imp s-imp-' + kind + '"><code>' + k + '</code>'
      + '<span class="s-imp-new">' + WD.esc(short(entry.new)) + '</span></div>';
  }

  function short(v) {
    if (v === null || v === undefined) return '(not set)';
    if (typeof v === 'object') return JSON.stringify(v).slice(0, 70);
    var s = String(v);
    return s === '' ? '(empty)' : s.slice(0, 70);
  }

  function showImportPreview(p) {
    if (!p || !p.ok) {
      WD.toast((p && p.error) || 'That file could not be read as a settings export',
               'error');
      return;
    }
    document.getElementById('sImportFrom').textContent =
      'Exported ' + (p.from.exportedAt || 'at an unknown time')
      + ' from version ' + (p.from.appVersion || 'unknown') + '.';

    var c = p.counts, parts = [], detail = '';
    ['settings', 'files', 'browser'].forEach(function (section) {
      var n = c[section];
      if (!n.add && !n.change && !n.unknown) return;
      parts.push(n.add + ' added, ' + n.change + ' changed in ' + section);
    });

    var summary = document.getElementById('sImportSummary');
    if (!p.willChangeAnything) {
      summary.innerHTML = '<div class="s-imp-none">Everything in this file '
        + 'already matches what you have. Importing would change nothing.</div>';
    } else {
      summary.innerHTML = '<div class="s-imp-sum">' + WD.esc(parts.join(' · '))
        + '</div>';
    }

    if (p.schemaNotes && p.schemaNotes.length) {
      detail += '<div class="s-imp-warn">' + WD.esc(p.schemaNotes.join(' ')) + '</div>';
    }
    (p.machineSpecific || []).forEach(function (m) {
      if (m.existsHere) return;
      detail += '<div class="s-imp-warn"><b>' + WD.esc(m.key) + '</b> is a folder '
        + 'from another machine and does not exist here: <code>'
        + WD.esc(short(m.new)) + '</code>. Importing it will point the suite at '
        + 'a folder that is not there, and you can set it again afterwards.</div>';
    });

    ['settings', 'files', 'browser'].forEach(function (section) {
      var block = p[section] || {};
      var rows = '';
      (block.change || []).forEach(function (e) { rows += line(e, 'change'); });
      (block.add || []).forEach(function (e) { rows += line(e, 'add'); });
      (block.unknown || []).forEach(function (e) { rows += line(e, 'unknown'); });
      if (!rows) return;
      var same = (block.same || []).length;
      detail += '<div class="s-imp-group"><div class="s-imp-head">' + section
        + (same ? ' <span class="s-imp-same">' + same + ' already identical</span>' : '')
        + '</div>' + rows + '</div>';
    });
    // Entries an import will not write: anything that is not a file an export
    // itself produces, and the credential files. Named, so nothing is dropped
    // without being said.
    var refused = (p.files && p.files.refused) || [];
    if (refused.length) {
      detail += '<div class="s-imp-warn">' + refused.length + ' file'
        + (refused.length === 1 ? ' in this export is' : 's in this export are')
        + ' not a settings file and will be skipped: '
        + refused.slice(0, 8).map(function (e) { return '<code>' + WD.esc(e.key) + '</code>'; }).join(', ')
        + (refused.length > 8 ? ' and ' + (refused.length - 8) + ' more' : '')
        + '.</div>';
    }
    document.getElementById('sImportDetail').innerHTML = detail;
    document.getElementById('sImportApplyBtn').disabled = !p.willChangeAnything;
    WD.showModal('importModal');
  }

  SP.cancelImport = function () {
    _pendingBundle = null;
    WD.closeModal('importModal');
  };

  SP.applyImport = function () {
    if (!_pendingBundle) return;
    var btn = document.getElementById('sImportApplyBtn');
    btn.disabled = true;
    btn.textContent = 'Importing…';
    API('settings/import_apply', {
      bundle: _pendingBundle,
      sections: ['settings', 'files', 'browser'],
    }).then(function (r) {
      btn.textContent = 'Import these changes';
      if (!r || !r.ok) {
        btn.disabled = false;
        WD.toast((r && r.error) || 'Import failed', 'error');
        return;
      }
      // localStorage is the page's to write, so the server hands the keys back.
      var wrote = 0;
      try {
        Object.keys(r.browser || {}).forEach(function (k) {
          localStorage.setItem(k, r.browser[k]);
          wrote++;
        });
      } catch (e) { /* blocked storage - the server-side settings still landed */ }

      WD.closeModal('importModal');
      _pendingBundle = null;
      var files = (r.applied && r.applied.files || []).length;
      var skipped = (r.browserSkipped || []).length;
      if (skipped) {
        var note = document.getElementById('sExportResult');
        if (note) {
          note.hidden = false;
          note.innerHTML = skipped + ' per-browser value'
            + (skipped === 1 ? ' was' : 's were') + ' left alone — panel '
            + 'widths and folded sections belong to the browser you set them in.';
        }
      }
      WD.toast('Imported ' + (r.applied && r.applied.settings || 0) + ' settings, '
               + files + ' file' + (files === 1 ? '' : 's') + ' and ' + wrote
               + ' browser value' + (wrote === 1 ? '' : 's')
               + (r.backup ? ' — your previous settings were saved first' : ''),
               'ok');
      setTimeout(function () { location.reload(); }, 1400);
    });
  };

  /* ── The per-tool overview ────────────────────────────────────────────────
     "We need an overview of the settings for each of the tools." This is it,
     and it is rendered from `web/assets/settings-registry.json` rather than
     written out by hand, because a hand-written list is a list that goes
     stale. Adding a setting to the registry is already compulsory, so a
     registered setting appears here without anyone remembering to add it.

     Three things per row: what the setting is, what it is set to right now,
     and - only when its control is not on this page - which of the tool's own
     controls owns it. A setting whose control is here needs no signpost; the
     control is a few lines above.

     `key_prefix` entries stand for a whole family (every saved rename
     pattern, say). They cannot show one value, so they show how many are
     saved, which is the useful number. */
  /* Every `home` the registry uses, other than `settings`, and the tool it
     names. Three of these were written from memory and one of them was wrong:
     the registry says `rename-page` and this said `rename-tool`, so both
     rename rows printed no signpost at all and read as though they were set on
     this page. `test_settings_overview_reads_in_words.py` now requires a
     label for every home in use, and forbids one for a home that is not -
     three keys here named modals that no longer exist. */
  var WHERE = {
    'walls-tool':    'Quick Walls',
    'capacity-tool': 'Capacity',
    'plantrim-tool': 'PlanTrim',
    'rename-page':   'Rename',
    'aprename-tool': 'AP Labeler'
  };

  function valueAt(key) {
    var parts = key.split('.');
    var node = settings;
    for (var i = 0; i < parts.length; i++) {
      if (node === null || typeof node !== 'object' || !(parts[i] in node)) return undefined;
      node = node[parts[i]];
    }
    return node;
  }

  /* A stored value is not a readable one. This list printed `coarse` where
     the control it describes reads "Fewer pages - larger sections", and
     `newer` where Cloud Manager's says "Keep newer (by timestamp)" - the same
     defect as the Report printing `#6B6B6B` as a heading while the Labeler
     said Gray, and it means a setting cannot be searched for by the words on
     its own control.

     The labels live in `settings-registry.json` beside the setting, as
     `values`, and a test requires that key set to be exactly what the tool
     accepts - so a value added to the tool and not to the registry fails
     rather than silently printing raw again.

     An unrecognised value is printed as it is stored rather than dropped or
     guessed at, which is what the Ekahau colour table settled on for the same
     reason: a value nobody planned for is still information. */
  function describe(v, entry) {
    if (v === undefined || v === null || v === '') return null;
    if (v === true) return 'On';
    if (v === false) return 'Off';
    if (Array.isArray(v)) return v.length ? v.join(', ') : null;
    if (typeof v === 'object') {
      var n = Object.keys(v).length;
      return n ? n + (n === 1 ? ' saved' : ' saved') : null;
    }
    var labels = entry && entry.values;
    if (labels && Object.prototype.hasOwnProperty.call(labels, String(v))) {
      return labels[String(v)];
    }
    return withUnit(v, entry && entry.unit);
  }

  /* Numbers that are stored in one unit and read in another. `30000` is the
     interval Cloud Manager refreshes at; nobody thinks in milliseconds. */
  function withUnit(v, unit) {
    var n = Number(v);
    if (unit === 'ms' && isFinite(n)) {
      var secs = n / 1000;
      if (secs >= 60 && secs % 60 === 0) {
        var mins = secs / 60;
        return mins + (mins === 1 ? ' minute' : ' minutes');
      }
      return (Math.round(secs * 10) / 10) + (secs === 1 ? ' second' : ' seconds');
    }
    if (unit === 'ft' && isFinite(n)) {
      return n + (n === 1 ? ' foot' : ' feet');
    }
    return String(v);
  }

  function familyCount(prefix) {
    // `organizer.rename.` means "everything under organizer.rename".
    var node = valueAt(prefix.replace(/\.$/, ''));
    if (!node || typeof node !== 'object') return null;
    var n = Array.isArray(node) ? node.length : Object.keys(node).length;
    return n ? n + (n === 1 ? ' item saved' : ' items saved') : null;
  }

  function renderOverviews(registry) {
    var rows = (registry && registry.settings) || [];
    var hosts = document.querySelectorAll('.s-overview');
    for (var h = 0; h < hosts.length; h++) {
      var host = hosts[h];
      var want = (host.getAttribute('data-section') || '').split(',');
      var mine = rows.filter(function (r) {
        return want.indexOf(r.section) !== -1
          && (windowsServer || !r.windowsOnly);
      });
      if (!mine.length) { host.innerHTML = ''; continue; }
      var html = '<div class="s-ov-title">What is saved</div>';
      mine.forEach(function (r) {
        var isFamily = !r.key && r.key_prefix;
        var shown = isFamily ? familyCount(r.key_prefix) : describe(valueAt(r.key), r);
        var where = (r.home && r.home !== 'settings') ? WHERE[r.home] : null;
        html += '<div class="s-ov-row">'
          + '<span class="s-ov-label">' + WD.esc(r.label || r.key || r.key_prefix) + '</span>'
          + (shown === null
              ? '<span class="s-ov-val is-empty">Not set</span>'
              : '<span class="s-ov-val">' + WD.esc(shown) + '</span>')
          + (where
              ? '<span class="s-ov-where">Changed in ' + WD.esc(where) + '.</span>'
              : '')
          + '</div>';
      });
      host.innerHTML = html;
    }
  }

  function loadOverviews() {
    // A failure here must not take the page with it: the controls above are
    // the point and this is a summary of them.
    fetch('/assets/settings-registry.json')
      .then(function (r) { return r.json(); })
      .then(renderOverviews)
      .catch(function () {});
  }


  /* ── The default wall template ────────────────────────────────────────────
     Quick Walls' `getDefaultTemplate()` decides two things: which option its
     picker starts on, and - the one that matters - which template
     `Auto-apply on open` puts into every project as it is opened.

     Nothing chose it. `applySelectedTemplate()` called `setLastTemplate()`, so
     the value was whatever template was last applied: pressing Apply on
     Ekahau Default once, to reset one project's wall list, quietly made
     Ekahau Default the template every project opened afterwards was given.
     Nothing said so, and there was no control anywhere to put it back.

     This is that control, and Apply no longer writes the value, so there is
     one writer rather than two.

     A default naming a template that has since been deleted is kept and shown
     as missing rather than silently replaced. Auto-apply already does nothing
     in that state; saying so is the difference between a setting that looks
     wrong and a setting that explains itself. */
  function renderDefaultTemplateChoices(templates, saved) {
    var sel = document.getElementById('sWallsDefaultTpl');
    if (!sel) return;
    var names = (templates || []).map(function (t) { return t && t.name; })
                                 .filter(Boolean);
    var html = '<option value="">None — do not apply a template on its own</option>';
    names.forEach(function (n) {
      html += '<option value="' + WD.escAttr(n) + '">' + WD.esc(n) + '</option>';
    });
    // The saved value survives a template being renamed or deleted; it is his
    // setting, not ours to clear on his behalf.
    var missing = saved && names.indexOf(saved) === -1;
    if (missing) {
      html += '<option value="' + WD.escAttr(saved) + '">' + WD.esc(saved)
            + ' — no longer in your templates</option>';
    }
    sel.innerHTML = html;
    sel.value = saved || '';

    var note = document.getElementById('sWallsDefaultTplMissing');
    if (note) {
      note.hidden = !missing;
      if (missing) {
        note.textContent = 'Quick Walls has no template called “' + saved
          + '” any more, so Auto-apply on open does nothing. Pick one that '
          + 'exists, or None.';
      }
    }
  }

  function loadWallTemplates() {
    // Its own failure, not the page's: every control above this one works
    // whether or not the template store answers.
    return API('templates/scan', {})
      .then(function (r) {
        renderDefaultTemplateChoices((r && r.templates) || [],
                                     (settings.walls || {}).default_template || '');
      })
      .catch(function () {
        renderDefaultTemplateChoices([], (settings.walls || {}).default_template || '');
      });
  }


  init();
})();
