(function () {
  'use strict';

  /* ── state ─────────────────────────────────────────────────────── */
  var S = {
    file: null,
    zip: null,
    rawAPs: null,
    aps: [],
    floors: [],
    imageFormats: {},
    imageRes: {},      // image id -> {w, h} pixels, from images.json
    floorImageUrls: {},
    currentFloor: null,
    sorted: [],
    preview: [],
    byId: {},          // ap id -> its preview row, so one number serves every surface
    templates: [],
    manualOrder: [],   // ap ids, in the order they were clicked
    manualUndo: [],    // snapshots of manualOrder, newest last
    startAp: {},       // floor id -> ap id Nearest Neighbor starts from
    _showAllPreview: false
  };

  function $(id) { return document.getElementById(id); }
  function esc(s) { return WD.esc(s); }
  function escAttr(s) { return WD.escAttr(s); }
  function toast(m, k) { WD.toast(m, k); }

  /* ── Ekahau color palette (10 selectable colors + CLEAR) ───────────
     Defined in wd-shared.js, because the Report has to read the same .esx and
     was drawing palette names as CSS keywords for want of this map. */
  var EKAHAU_COLORS = WD.EKAHAU_COLORS;
  var COLOR_ORDER = WD.EKAHAU_COLOR_ORDER;

  function resolveColor(c) { return WD.resolveApColor(c); }

  /* One group key per colour, whichever way the project spells it.

     An .esx may carry a palette name ("BLUE") or the hex Ekahau paints it with
     ("#0068FF"). Grouped on the raw string those are two different colours, so
     a sequence chosen by name would skip every hex-coloured AP and drop it into
     the leftovers. Normalise to the palette name where one matches. */
  // Delegates: one normaliser for the whole suite, in wd-shared.js.
  function colorKey(c) { return WD.ekahauColorKey(c); }

  function colorSortKey(c) {
    if (!c) return COLOR_ORDER.length;
    var lc = c.toLowerCase().trim();
    var idx = COLOR_ORDER.indexOf(lc);
    if (idx >= 0) return idx;
    for (var i = 0; i < COLOR_ORDER.length; i++) {
      if (EKAHAU_COLORS[COLOR_ORDER[i]] === c.toUpperCase()) return i;
    }
    return COLOR_ORDER.length;
  }

  /* Contrast is decided in wd-shared.js, not here. Every tool that paints on
     a colour somebody chose in Ekahau has this problem, and three private
     copies of the answer is how they came to disagree about green. Call
     WD.readableOn() for ink and WD.outlineOn() for the ring. */

  /* ── naming mode ────────────────────────────────────────────────── */
  var _mode = 'structured';
  var _scope = 'all';
  /* Which floors get new names, which is a different question from how the
     counter runs. They used to be one control called Scope, and "Per Floor"
     read as "rename per floor" when it only ever meant "restart the counter on
     each floor" - so adding one floor to a finished project and labelling it
     renumbered every floor already done. 'all' | 'current' | 'chosen'. A floor
     left out keeps every name it has, exactly. */
  var _floorPick = 'all';
  var _onlyFloor = null;
  var _chosenFloors = {};
  /* 'floor' finishes a floor before moving up; 'color' carries one colour
     through the whole building. Only consulted while grouping by colour. */
  var _nesting = 'floor';
  // What was read out of the loaded project, for the note. Null when nothing.
  var _inferred = null;
  // The sequences for Group by, newest choice last: one per kind of group.
  var _colorOrder = [];
  var _modelOrder = [];

  /* ── segment builder model ──────────────────────────────────────── */
  var _segments = [
    { type: 'text', value: '' },
    { type: 'text', value: '' },
    { type: 'floor' },
    { type: 'text', value: '' },
    { type: 'counter', tag: 'AP', start: 1, digits: 3 }
  ];

  window.arSetMode = function (m) {
    _mode = m;
    $('arStructuredFields').hidden = (m !== 'structured');
    $('arSimpleFields').hidden     = (m !== 'simple');
    $('arMacFields').hidden        = (m !== 'mac');
    document.querySelectorAll('.ar-mode-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-mode') === m);
    });
    updateAll();
  };

  window.arSetScope = function (s) {
    _scope = s;
    /* Scoped to its own group. The nesting tabs below reuse .ar-scope-tab for
       its styling, and a bare class query here toggled `active` off them by
       asking for a data-scope they do not have - leaving both nesting tabs
       looking unselected. */
    document.querySelectorAll('#arScopeTabs .ar-scope-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-scope') === s);
    });
    var desc = $('arScopeDesc');
    if (desc) {
      desc.textContent = s === 'perFloor'
        ? 'The counter starts again on each floor. This only changes the numbers; which floors are renamed is set above.'
        : 'One sequence across the floors, in floor order. A floor that is not being renamed still counts, so a floor labelled on its own gets the numbers it would have had in a full run.';
    }
    updateAll();
  };

  function floorIncluded(fpId) {
    if (!fpId || fpId === '__unplaced') return false;
    if (_floorPick === 'current') return fpId === _onlyFloor;
    if (_floorPick === 'chosen') return !!_chosenFloors[fpId];
    return true;
  }

  function floorName(fpId) {
    var f = S.floors.find(function (x) { return x.id === fpId; });
    return f ? f.name : '';
  }

  /* "This floor only" is pinned to the floor on screen when it is chosen, not
     to whichever tab is showing later. Looking at another floor to check it
     must not quietly change what the download renames. */
  window.arSetFloorPick = function (mode) {
    if (mode === 'current') {
      var cur = S.currentFloor && S.currentFloor !== '__unplaced'
        ? S.currentFloor : (S.floors[0] && S.floors[0].id);
      _onlyFloor = cur || null;
    }
    if (mode === 'chosen' && !Object.keys(_chosenFloors).some(function (k) { return _chosenFloors[k]; })) {
      var start = _floorPick === 'current' ? _onlyFloor : S.currentFloor;
      if (start && start !== '__unplaced') _chosenFloors[start] = true;
    }
    _floorPick = mode;
    renderFloorPick();
    updateAll();
  };

  window.arToggleFloorPick = function (fpId, checked) {
    _chosenFloors[fpId] = !!checked;
    renderFloorPick();
    updateAll();
  };

  window.arFloorPickAll = function (on) {
    S.floors.forEach(function (f) { _chosenFloors[f.id] = !!on; });
    renderFloorPick();
    updateAll();
  };

  function renderFloorPick() {
    document.querySelectorAll('#arFloorPickTabs .ar-scope-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-arg') === _floorPick);
    });
    var desc = $('arFloorPickDesc');
    var list = $('arFloorPickList');
    var picked = S.floors.filter(function (f) { return floorIncluded(f.id); });
    var kept = S.floors.length - picked.length;
    if (desc) {
      if (_floorPick === 'all') {
        desc.textContent = 'Every floor is renamed.';
      } else if (_floorPick === 'current') {
        desc.innerHTML = 'Only <b>' + esc(floorName(_onlyFloor) || 'no floor') + '</b> is renamed. '
          + 'The other ' + kept + ' floor' + (kept === 1 ? '' : 's') + ' keep their names exactly. '
          + 'Switching tabs does not change this; press the button again on another floor to move it.';
      } else {
        desc.innerHTML = picked.length
          ? '<b>' + picked.length + ' of ' + S.floors.length + '</b> floors are renamed. The rest keep their names exactly.'
          : '<b>No floors ticked</b>, so nothing will be renamed.';
      }
    }
    if (list) {
      list.hidden = _floorPick !== 'chosen';
      if (_floorPick === 'chosen') {
        var html = '<div class="ar-fp-bulk">'
          + '<button type="button" data-action="call" data-fn="arFloorPickAll" data-arg-json="true">Tick all</button>'
          + '<button type="button" data-action="call" data-fn="arFloorPickAll" data-arg-json="false">Tick none</button></div>'
          // The rows scroll in a box of their own: sixty floors laid out one
          // per line pushed Numbering and Ordering 1,800px down the panel.
          + '<div class="ar-fp-rows">';
        S.floors.forEach(function (f) {
          html += '<label class="ar-fp-row"><input type="checkbox"'
            + (_chosenFloors[f.id] ? ' checked' : '')
            + ' data-action-change="call" data-fn="arToggleFloorPick" data-arg="' + escAttr(f.id) + '" data-arg-checked="1">'
            + '<span class="ar-fp-name">' + esc(f.name) + '</span>'
            + '<span class="ar-fp-count">' + floorAPCount(f.id) + ' APs</span></label>';
        });
        html += '</div>';
        list.innerHTML = html;
      } else {
        list.innerHTML = '';
      }
    }
    $('arFloorTabs').querySelectorAll('.ar-floor-tab').forEach(function (t) {
      var id = t.getAttribute('data-fp');
      var off = id !== '__unplaced' && !floorIncluded(id);
      t.classList.toggle('is-kept', off);
      t.title = off ? 'Not being renamed - these APs keep their names' : '';
    });
  }

  /* Colour-major and "restart numbering each floor" cannot both be true.

     Numbering every blue on floors 1-3 and then coming back to floor 1 for the
     greens means a per-floor counter has already been spent: the greens either
     collide with the blues or restart in the middle of a floor. Neither is a
     thing anybody wants, so choosing colour-major moves Scope to continuous
     and says so, rather than letting the combination be discovered in a set of
     duplicate AP names. Floor-major composes with either. */
  window.arSetNesting = function (n) {
    _nesting = n;
    document.querySelectorAll('#arNestTabs .ar-scope-tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-nest') === n);
    });
    var forced = syncScopeLock();   // calls updateAll() itself when it forces
    $('arNestDesc').textContent = '';
    syncNestPanel();
    if (forced) toast('Numbering set to Continuous — ' + groupNoun(groupByNow() || 'color') + '-through-building is one continuous sequence', 'info');
    if (!forced) updateAll();
  };

  /* What is being grouped on, in the words the panel uses. */
  function groupNoun(dim) { return dim === 'model' ? 'model' : 'colour'; }

  /* The kind of group in force, or '' for none. Manual numbers in click order,
     so it never groups. */
  function groupByNow() {
    var el = $('arGroupBy');
    return el && !isManual() ? el.value : '';
  }

  /* One group carried through the building is in force only while grouping is
     on and the order is not Manual. */
  function colorMajorFor(settings) {
    return !!settings.groupBy && settings.order !== 'manual' && _nesting === 'color';
  }

  /* Returns true when it had to move Numbering. */
  function syncScopeLock() {
    var on = colorMajorFor({ groupBy: $('arGroupBy').value, order: $('arOrder').value });
    var noun = groupNoun($('arGroupBy').value);
    document.querySelectorAll('#arScopeTabs .ar-scope-tab').forEach(function (t) {
      var lock = (on && t.getAttribute('data-scope') === 'perFloor');
      t.disabled = lock;
      t.title = lock
        ? 'Not available while numbering one ' + noun + ' through the whole building — the sequence leaves each floor and comes back.'
        : '';
    });
    if (on && _scope === 'perFloor') {
      arSetScope('all');
      return true;
    }
    return false;
  }

  function syncNestPanel() {
    var panel = $('arNestPanel');
    if (!panel) return;
    // Nothing to nest on a single-floor project.
    var multiFloor = (S.floors || []).length > 1;
    var dim = groupByNow();
    panel.hidden = !(dim && multiFloor);
    if (panel.hidden) return;
    var noun = groupNoun(dim);
    var through = document.querySelector('#arNestTabs [data-nest="color"]');
    if (through) through.textContent = noun.charAt(0).toUpperCase() + noun.slice(1) + ' through building';
    // The description explains what the active choice does, so it has to say
    // something before anyone has clicked anything.
    $('arNestDesc').textContent = _nesting === 'color'
      ? (dim === 'model'
          ? 'Every AP of one model in the building, then the next model. One continuous sequence — a per-floor counter cannot survive leaving a floor and coming back.'
          : 'Every blue in the building, then every green, then every grey. One continuous sequence — a per-floor counter cannot survive leaving a floor and coming back.')
      : 'Floor 1’s ' + noun + 's in your order, then floor 2’s, and so on. Each floor is finished before the next.';
  }

  /* The number that goes into a name for this floor.

     This used to read `order`, which is only ever set from
     buildingFloors.json and is 0 for everything otherwise - so a project whose
     floors are not attached to a building auto-detected EVERY floor as "00".
     With Per Floor scope the counter also restarts on each floor, and 27 APs
     over three floors came out as nine names used three times each. Nothing
     said so; the duplicates are simply what gets written to the .esx.

     `num` is worked out at load with a stated precedence - what Ekahau says,
     then the number in the floor's own name, then its position - so there is
     always something that distinguishes one floor from another. */
  function getFloorNumber(floor) {
    if (!floor) return '01';
    var n = floor.num != null ? floor.num
          : (floor.order != null ? floor.order : 0);
    var s = String(n);
    while (s.length < 2) s = '0' + s;
    return s;
  }

  /* One part of one AP's existing name, read back out of it.

     `keep` segments need this: the value is the AP's own, so it can only come
     from the name it already has. An AP whose name does not follow the shape
     has no own value here - those are the ones the scheme was not read from,
     they are counted and reported on screen, and they fall back to the sample
     rather than losing a component and colliding with somebody. */
  function keptPart(seg, ap) {
    if (seg.value) return seg.value;            // he typed a literal: use it
    /* A floor column whose tokens are not the floor numbers ("F1", "F2") is
       carried per floor, so an AP on that floor whose own name does not follow
       the shape still gets its floor's token rather than another floor's. */
    if (seg.byFloor && ap && seg.byFloor[ap.floorPlanId] != null) {
      return seg.byFloor[ap.floorPlanId];
    }
    var name = (ap && ap.name) || '';
    /* Ekahau's placeholder holds nothing of the scheme: splitting
       "Simulated AP-47" wrote "Simulated AP" or "47" into the new name. */
    if (/^\s*simulated\b/i.test(name)) return seg.sample || '';
    var parts = name.split(seg.sep || '-');
    var i = seg.index || 0;
    if (i < parts.length && parts[i]) return parts[i];
    return seg.sample || '';
  }

  /* A floor number for naming, which is not the same thing as `order`.

     `order` sorts the tabs and is 0 when buildingFloors.json has nothing to
     say - fine for sorting, wrong for a name, because every floor then gets
     the same token. Precedence: WD.storeyNumber (the floor's own name, then
     Ekahau's number, read for the version that wrote it), then any number in the name,
     then position in the list, which is always distinct. */
  function numberFloors(floors, buildingFloors) {
    var byPlan = {};
    (buildingFloors || []).forEach(function (bf) { byPlan[bf.floorPlanId] = bf; });
    floors.forEach(function (f, i) {
      var n = WD.storeyNumber(f.name, byPlan[f.id] || null, buildingFloors);
      if (n != null) { f.num = n; return; }
      var m = String(f.name || '').match(/\d+/);
      f.num = m ? parseInt(m[0], 10) : (i + 1);
    });
    return floors;
  }

  function buildStructuredName(floor, num, ap) {
    var sep = $('arSepStructured').value;
    var parts = [];
    for (var i = 0; i < _segments.length; i++) {
      var seg = _segments[i];
      if (seg.type === 'text') {
        if (seg.value) parts.push(seg.value);
      } else if (seg.type === 'keep') {
        var kept = keptPart(seg, ap);
        if (kept) parts.push(kept);
      } else if (seg.type === 'floor') {
        parts.push(seg.value ? seg.value : getFloorNumber(floor));
      } else if (seg.type === 'counter') {
        var tag = seg.tag || '';
        var digits = seg.digits || 3;
        parts.push(tag + padNum(num, digits));
      }
    }
    return parts.join(sep);
  }

  /* ── reading the scheme a project already uses ──────────────────

     If the APs in a project are already named to a scheme, retyping that
     scheme by hand just to add one AP and renumber is work the file can do
     for you. So the names are read and the segment list is inferred.

     This infers *segments*, not a fixed CLLI/Building/Suite/Floor shape.
     The Labeler stopped having named fields when the segment builder landed
     - a name is whatever ordered list of text / floor / counter parts you
     drag together - so inferring by position keeps working for schemes that
     look nothing like anyone else's, and avoids having to decide whether the
     third segment is a suite or a floor when the tool no longer cares.

     Only what the names actually show is filled in. Where the evidence is
     ambiguous the segment stays plain text, which reproduces the existing
     names exactly; a wrong guess that goes unnoticed renames a building. */

  var SEPARATOR_CANDIDATES = ['-', '_', '.', ' '];

  function _modal(values) {
    var count = {}, best = null, bestN = 0;
    values.forEach(function (v) {
      count[v] = (count[v] || 0) + 1;
      if (count[v] > bestN) { bestN = count[v]; best = v; }
    });
    return { value: best, n: bestN };
  }

  /* The separator is whichever carves the most names into the same number of
     parts. A scheme that uses none, or mixes them, yields nothing. */
  function _detectSeparator(names) {
    var best = null;
    SEPARATOR_CANDIDATES.forEach(function (sep) {
      var counts = names
        .map(function (n) { return n.split(sep).length; })
        .filter(function (c) { return c >= 2; });
      if (!counts.length) return;
      var m = _modal(counts);
      if (!best || m.n > best.agree || (m.n === best.agree && m.value > best.parts)) {
        best = { sep: sep, parts: m.value, agree: m.n };
      }
    });
    return best;
  }

  /* "AP01" -> tag AP, 2 digits. Applied to one segment, never to a whole
     name: a regex anchored at the end of a full name misses anything with a
     suffix after the number, which is how a duplicate marker broke this
     once. */
  var COUNTER_RE = /^(.*?)(\d+)$/;

  function _asCounter(values) {
    var tags = [], widths = [];
    for (var i = 0; i < values.length; i++) {
      var m = COUNTER_RE.exec(values[i]);
      if (!m) return null;
      tags.push(m[1]);
      widths.push(m[2].length);
    }
    var tag = _modal(tags), width = _modal(widths);
    if (tag.n !== tags.length) return null;      // the tag has to be constant
    return { tag: tag.value, digits: width.value };
  }

  /* entries: [{ name, floorId }]. Returns null when nothing can be read. */
  function inferSegments(entries) {
    entries = (entries || []).filter(function (e) { return e && e.name; });
    if (entries.length < 2) return null;

    var det = _detectSeparator(entries.map(function (e) { return e.name; }));
    if (!det || det.parts < 2) return null;

    /* Only the names sharing the majority shape take part. The rest are
       counted and reported rather than forced to fit - a project with a
       handful of oddly named APs should still hand over its scheme, and say
       how many it read it from. */
    var matched = entries.filter(function (e) {
      return e.name.split(det.sep).length === det.parts;
    });
    if (matched.length < 2) return null;

    var floors = {};
    matched.forEach(function (e) {
      (floors[e.floorId || ''] = floors[e.floorId || ''] || []).push(e);
    });
    var floorIds = Object.keys(floors);

    var partAt = function (e, i) { return e.name.split(det.sep)[i]; };
    var segments = [], counterAt = -1;

    for (var i = 0; i < det.parts; i++) {
      var all = matched.map(function (e) { return partAt(e, i); });
      var everywhere = _modal(all);

      if (everywhere.n === all.length) {
        segments.push({ type: 'text', value: everywhere.value });
        continue;
      }

      /* Constant within each floor but different between them: that is the
         floor, and it is the one thing a single-floor project cannot show
         us - so there it stays text, and the names still come out right. */
      var constantPerFloor = floorIds.every(function (fid) {
        var vals = floors[fid].map(function (e) { return partAt(e, i); });
        return _modal(vals).n === vals.length;
      });
      if (constantPerFloor && floorIds.length > 1) {
        segments.push({ type: 'floor' });
        continue;
      }

      var counter = _asCounter(all);
      if (counter) {
        segments.push({ type: 'counter', tag: counter.tag, start: 1,
                        digits: counter.digits });
        counterAt = i;
        continue;
      }
      return null;            // a segment nobody can explain; infer nothing
    }

    if (counterAt < 0) return null;             // no number means no scheme

    /* Exactly one counter: the last one is the AP number. What happens to
       the others is where this went wrong.

       They used to become `{ type: 'text', value: _modal(col).value }` - the
       most common value in that column, standing in for every AP. That is
       only harmless if the column is constant, and a column that reached this
       branch is a column that varied: it got here by looking like TAG+digits
       across differing values. So a project named STE100 / STE101 / STE102
       inferred "STE100" for all three, and offered to rename two APs' suite
       to a suite they are not in. Those numbers say where an installer has to
       stand; collapsing them destroys the only copy.

       Constant column, and the literal is correct - it is the same value the
       column already holds. Varying column, and the segment keeps each AP's
       own value, with `value` left empty so he can still type a literal over
       it if he really does mean to move them all into one suite. */
    for (var j = 0; j < segments.length; j++) {
      if (segments[j].type !== 'counter' || j === counterAt) continue;
      var col = matched.map(function (e) { return partAt(e, j); });
      var same = _modal(col);
      segments[j] = same.n === col.length
        ? { type: 'text', value: same.value }
        : { type: 'keep', index: j, sep: det.sep, value: '', sample: same.value };
    }

    /* A scheme has to look deliberate before it is allowed to replace what he
       already had. Ekahau's own default names are "AP-1", "AP-2" - which do
       infer a scheme, technically, and reproducing it would be useless: a
       fresh survey would arrive and quietly throw away his saved default in
       favour of Ekahau's placeholder.

       What separates a scheme somebody chose from a placeholder is that the
       number carries a tag ("AP01") or is padded ("001"). Ekahau's are bare
       and unpadded - "AP-1", "Ekahau AP 1" - so those are left alone and the
       saved default stands. */
    var tag = segments[counterAt].tag;
    if (!tag && segments[counterAt].digits < 2) return null;

    /* How the existing numbers run is part of the scheme too. Two or more
       floors whose numbers all start from the same value restart per floor;
       floors whose ranges never overlap are one continuous run. Anything else
       says nothing and leaves the Numbering setting alone. Without this, a new
       floor added to a project numbered per floor came out continuing from the
       floor below - AP041 where every other floor starts at AP001. */
    var restarts = null;
    if (floorIds.length > 1) {
      var ranges = floorIds.map(function (fid) {
        var nums = floors[fid].map(function (e) {
          var m = COUNTER_RE.exec(partAt(e, counterAt));
          return m ? parseInt(m[2], 10) : NaN;
        }).filter(function (n) { return isFinite(n); });
        return nums.length
          ? { lo: Math.min.apply(null, nums), hi: Math.max.apply(null, nums) } : null;
      }).filter(Boolean);
      if (ranges.length > 1) {
        var sameStart = ranges.every(function (r) { return r.lo === ranges[0].lo; });
        var sorted = ranges.slice().sort(function (a, b) { return a.lo - b.lo; });
        var disjoint = sorted.every(function (r, k) {
          return k === 0 || r.lo > sorted[k - 1].hi;
        });
        if (sameStart) restarts = true;
        else if (disjoint) restarts = false;
      }
    }

    return {
      restarts: restarts,
      segments: segments,
      sep: det.sep,
      matched: matched.length,
      total: entries.length,
      floors: floorIds.length,
      sample: matched[0].name
    };
  }


  /* Read the project's own scheme and use it.

     The project wins over saved defaults when it has a scheme of its own,
     because that is the point: adding one AP to a building that is already
     named should not mean retyping the pattern. Saved defaults are what to
     do when the file has nothing to say.

     What was read, and from how many APs, is stated on screen. An inferred
     pattern that silently disagreed with the file would rename every AP in
     the building on the next Apply, so it says where it came from and shows
     a name it matched. */
  function adoptProjectScheme() {
    var box = $('arInferred');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    _inferred = null;

    var read = inferSegments(S.aps.map(function (ap) {
      return { name: ap.name, floorId: ap.floorPlanId };
    }));
    if (!read) return;

    /* A project's names are only a *scheme* if there is something to a name
       besides the counter. `AP-1` splits into two parts and infers cleanly,
       but it is the absence of a convention rather than one worth adopting -
       and adopting it replaced his own structure with a single text box.

       That is what happened: he opened a new site, whose APs arrive named
       `AP-1`, and the builder came up with one text field. He read that as the
       naming fields having been deleted, which for an experienced user of his
       own tool is the starting state being wrong rather than his attention.

       So a scheme is adopted when it carries at least two segments that are
       not the counter; below that his saved structure stays, which on a new
       site is exactly the one he is about to apply. */
    var substantive = read.segments.filter(function (seg) {
      return seg.type !== 'counter';
    }).length;
    if (substantive < 2) {
      _inferred = null;
      renderSegments();
      renderNoSchemeNote(read);
      updateAll();
      return;
    }

    read.floorKept = false;
    var loneFloorAt = loneFloorColumn(read);
    read.loneFloor = loneFloorAt >= 0;
    _segments = read.segments.map(function (seg, i) {
      if (seg.type === 'text') {
        return i === loneFloorAt ? { type: 'floor', value: '' }
                                 : { type: 'text', value: seg.value };
      }
      if (seg.type === 'floor') {
        /* Floor rebuilds the token from the storey number, two digits. That
           reproduces the names only when the column already holds exactly
           that: a project written "F1" / "F2" came out "01" / "02" on every
           AP, so adopting its own scheme renamed the whole building. When the
           tokens are anything else, each floor keeps the one it has. */
        var tokens = floorTokens(read, i);
        if (tokensAreFloorNumbers(tokens)) return { type: 'floor', value: '' };
        read.floorKept = true;
        var first = S.floors.find(function (f) { return tokens[f.id] != null; });
        return { type: 'keep', index: i, sep: read.sep, value: '',
                 sample: first ? tokens[first.id] : '', byFloor: tokens };
      }
      if (seg.type === 'keep')    return { type: 'keep', index: seg.index,
                                           sep: seg.sep, value: '',
                                           sample: seg.sample };
      return { type: 'counter', tag: seg.tag, start: seg.start, digits: seg.digits };
    });
    padSegments();
    var sepSel = $('arSepStructured');
    if (sepSel) {
      var has = Array.prototype.some.call(sepSel.options, function (o) {
        return o.value === read.sep;
      });
      if (has) sepSel.value = read.sep;
    }
    _inferred = read;
    if (read.restarts !== null && _nesting !== 'color') {
      _scope = read.restarts ? 'perFloor' : 'all';
      arSetScope(_scope);
    }
    renderSegments();
    renderInferredNote(read);
    updateAll();
  }

  /* floorId -> the token in column `i` of the names that follow the scheme.
     Constant within a floor, or inferSegments would not have called it one. */
  function floorTokens(read, i) {
    var parts = read.segments.length, out = {};
    S.aps.forEach(function (ap) {
      var bits = String(ap.name || '').split(read.sep);
      if (bits.length !== parts || !ap.floorPlanId) return;
      if (out[ap.floorPlanId] == null) out[ap.floorPlanId] = bits[i];
    });
    return out;
  }

  /* Only one floor labelled, in a project with more: nothing differs between
     floors, so the floor column read as fixed text and every other floor was
     given the labelled floor's number. A single fixed part equal to that
     floor's number is the floor. Two (building 01, floor 01) cannot be told
     apart and stay text. The labelled floor's names are the same either way. */
  function loneFloorColumn(read) {
    if (S.floors.length < 2) return -1;
    var found = [];
    read.segments.forEach(function (seg, i) {
      if (seg.type !== 'text') return;
      var tokens = floorTokens(read, i);
      if (Object.keys(tokens).length === 1 && tokensAreFloorNumbers(tokens)) found.push(i);
    });
    return found.length === 1 ? found[0] : -1;
  }

  function tokensAreFloorNumbers(tokens) {
    var ids = Object.keys(tokens);
    return ids.length > 0 && ids.every(function (fid) {
      var floor = S.floors.find(function (f) { return f.id === fid; });
      return !!floor && tokens[fid] === getFloorNumber(floor);
    });
  }

  /* The builder has to look like what it is: a name built from parts.

     Opening with one row says "this tool names one thing", which is not what
     it does, and the way to a second row is a dashed grey button that reads as
     chrome. Empty text segments contribute nothing to a name - the composer
     skips any whose value is blank - so showing three costs nothing and makes
     the structure legible before anything is typed. */
  var MIN_VISIBLE_SEGMENTS = 3;

  function padSegments(list) {
    list = list || _segments;
    var counterAt = -1;
    list.forEach(function (seg, i) {
      if (seg.type === 'counter') counterAt = i;
    });
    while (list.length < MIN_VISIBLE_SEGMENTS) {
      var blank = { type: 'text', value: '' };
      if (counterAt >= 0) list.splice(counterAt, 0, blank);
      else list.push(blank);
      counterAt = counterAt >= 0 ? counterAt + 1 : counterAt;
    }
    return list;
  }

  /* Said when the file's names carry no structure to borrow. Worth saying
     rather than staying silent: the previous behaviour quietly replaced his
     structure and left no clue that it had read anything at all. */
  function renderNoSchemeNote(read) {
    var box = $('arInferred');
    if (!box) return;
    padSegments();
    box.hidden = false;
    box.innerHTML = '<div class="ar-inf-head">Nothing to read from this project</div>'
      + '<div class="ar-inf-body">These APs are named <code>'
      + esc((read.sample || '').toString()) + '</code>, which is a number and '
      + 'nothing else — so your own pattern below is left as it was. '
      + 'Edit it, or add segments, and nothing is renamed until you apply.</div>';
  }

  function renderInferredNote(read) {
    var box = $('arInferred');
    if (!box) return;
    var all = read.matched === read.total;
    var from = all
      ? 'all ' + read.matched + ' AP' + (read.matched === 1 ? '' : 's')
      : read.matched + ' of ' + read.total + ' APs';
    var floorNote = read.loneFloor
      ? ' Only one floor is named this way. The part that matches its floor '
        + 'number is set to Floor.'
      : read.floors > 1
      ? (read.floorKept
          ? ' The segment that changes between floors is not the floor number, '
            + 'so each floor keeps the one it has.'
          : ' The segment that changes between floors is set to Floor.')
      : ' Only one floor here, so nothing could show which segment is the '
        + 'floor — every fixed part was left as text.';
    var odd = all ? ''
      : ' The other ' + (read.total - read.matched)
        + ' do not follow it and were ignored.';
    if (read.restarts === true && _nesting !== 'color') {
      floorNote += ' Numbers start again on each floor, so Numbering is set to Restart each floor.';
    } else if (read.restarts === false) {
      floorNote += ' Numbers run on from floor to floor, so Numbering is set to Continuous.';
    }
    box.innerHTML =
      '<div class="ar-inf-head">Read from this project</div>' +
      '<div class="ar-inf-body">Filled in from the names ' + esc(from) +
      ' already use, like <code>' + esc(read.sample) + '</code>.' +
      esc(odd) + esc(floorNote) + '</div>' +
      '<div class="ar-inf-body ar-inf-sub">Edit anything below — nothing is ' +
      'renamed until you apply.</div>';
    box.hidden = false;
  }

  /* ── segment builder UI ─────────────────────────────────────────── */
  function renderSegments() {
    var container = $('arSegments');
    if (!container) return;
    container.innerHTML = '';
    _segments.forEach(function (seg, i) {
      var row = document.createElement('div');
      row.className = 'ar-seg-row';
      row.setAttribute('draggable', 'true');
      row.setAttribute('data-seg-idx', i);

      var handle = document.createElement('span');
      handle.className = 'ar-seg-handle';
      handle.textContent = '≡';
      row.appendChild(handle);

      var badge = document.createElement('span');
      badge.className = 'ar-seg-type';
      if (seg.type === 'text')    { badge.classList.add('t-text'); badge.textContent = 'Text'; }
      else if (seg.type === 'floor') { badge.classList.add('t-floor'); badge.textContent = 'Floor'; }
      else if (seg.type === 'keep')  { badge.classList.add('t-floor'); badge.textContent = 'Each AP'; }
      else                        { badge.classList.add('t-counter'); badge.textContent = 'AP #'; }
      row.appendChild(badge);

      if (seg.type === 'counter') {
        var tagLbl = document.createElement('span');
        tagLbl.className = 'ar-seg-lbl';
        tagLbl.textContent = 'tag';
        row.appendChild(tagLbl);
        var tagIn = document.createElement('input');
        tagIn.className = 'ar-seg-input ar-seg-input-bordered';
        tagIn.style.flex = '0 0 36px';
        tagIn.value = seg.tag || '';
        tagIn.placeholder = 'AP';
        tagIn.addEventListener('input', function () { seg.tag = this.value; updateAll(); });
        row.appendChild(tagIn);
        var startLbl = document.createElement('span');
        startLbl.className = 'ar-seg-lbl';
        startLbl.textContent = 'start';
        row.appendChild(startLbl);
        var startIn = document.createElement('input');
        startIn.type = 'number';
        startIn.className = 'ar-seg-input ar-seg-input-bordered';
        startIn.style.flex = '0 0 40px';
        startIn.style.textAlign = 'center';
        startIn.value = counterStart(seg.start);
        startIn.min = '0';
        /* No renderSegments() here: rebuilding the list destroyed the box being
           typed in after one keystroke, so 101 could not be entered. Only this
           row's own example follows the number. */
        startIn.addEventListener('input', function () {
          var n = parseInt(this.value, 10);
          if (isNaN(n) || n < 0) return;        // an emptied box mid-edit keeps the last number
          seg.start = n;
          meta.textContent = '→ ' + padNum(n, seg.digits || 3);
          updateAll();
        });
        row.appendChild(startIn);
        var digLbl = document.createElement('span');
        digLbl.className = 'ar-seg-lbl';
        digLbl.textContent = 'zeros';
        row.appendChild(digLbl);
        var digIn = document.createElement('select');
        digIn.className = 'ar-seg-input ar-seg-input-bordered';
        digIn.style.flex = '0 0 40px';
        var curZeros = (seg.digits || 3) - 1;
        for (var d = 0; d <= 5; d++) {
          var opt = document.createElement('option');
          opt.value = d; opt.textContent = d;
          if (d === curZeros) opt.selected = true;
          digIn.appendChild(opt);
        }
        digIn.addEventListener('change', function () { seg.digits = (parseInt(this.value, 10) || 0) + 1; updateAll(); renderSegments(); });
        row.appendChild(digIn);
        var meta = document.createElement('span');
        meta.className = 'ar-seg-meta';
        meta.textContent = '→ ' + padNum(counterStart(seg.start), seg.digits || 3);
        row.appendChild(meta);
      } else if (seg.type === 'keep') {
        /* Same shape as Floor, and for the same reason: the value is read per
           AP, and typing one overrides it for all of them. That override is
           the deliberate act - moving a whole building into one suite is a
           thing he might really want, and it stays available. What it is not
           allowed to be is the default, which is what it used to be. */
        var keepIn = document.createElement('input');
        keepIn.className = 'ar-seg-input ar-seg-input-bordered';
        keepIn.value = seg.value || '';
        keepIn.placeholder = seg.sample || '';
        keepIn.title = 'Each AP keeps its own value here (e.g. ' + (seg.sample || '')
          + '). Type a value to give every AP the same one instead.';
        keepIn.addEventListener('input', function () { seg.value = this.value; updateAll(); });
        row.appendChild(keepIn);
        var keepHint = document.createElement('span');
        keepHint.className = 'ar-seg-lbl ar-seg-hint';
        keepHint.textContent = seg.value
          ? 'every AP gets this — clear it to keep each AP’s own'
          : 'each AP keeps its own — type to give them all the same';
        row.appendChild(keepHint);
      } else if (seg.type === 'floor') {
        var floorIn = document.createElement('input');
        floorIn.className = 'ar-seg-input ar-seg-input-bordered';
        floorIn.value = seg.value || '';
        var curFloor = S.currentFloor ? S.floors.find(function (f) { return f.id === S.currentFloor; }) : S.floors[0];
        var autoVal = getFloorNumber(curFloor || null);
        floorIn.placeholder = autoVal;
        floorIn.title = 'Auto-detected: ' + autoVal + '. Type a value to override.';
        floorIn.addEventListener('input', function () { seg.value = this.value; updateAll(); });
        row.appendChild(floorIn);
        var floorHint = document.createElement('span');
        floorHint.className = 'ar-seg-lbl ar-seg-hint';
        floorHint.textContent = 'auto from .esx — type to override';
        row.appendChild(floorHint);
      } else {
        var inp = document.createElement('input');
        inp.className = 'ar-seg-input ar-seg-input-bordered';
        inp.value = seg.value || '';
        inp.placeholder = 'Label';
        inp.addEventListener('input', function () { seg.value = this.value; updateAll(); });
        row.appendChild(inp);
      }

      var rm = document.createElement('button');
      rm.className = 'ar-seg-rm';
      rm.type = 'button';
      rm.innerHTML = '&times;';
      rm.addEventListener('click', function () { _segments.splice(i, 1); renderSegments(); updateAll(); });
      row.appendChild(rm);

      row.addEventListener('dragstart', function (e) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', String(i));
        row.style.opacity = '.4';
      });
      row.addEventListener('dragend', function () { row.style.opacity = ''; });
      row.addEventListener('dragover', function (e) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
      row.addEventListener('drop', function (e) {
        e.preventDefault();
        var from = parseInt(e.dataTransfer.getData('text/plain'), 10);
        var to = i;
        if (from === to) return;
        var item = _segments.splice(from, 1)[0];
        _segments.splice(to, 0, item);
        renderSegments();
        updateAll();
      });

      container.appendChild(row);
    });
  }

  (function () {
    var btn = $('arAddBtn');
    var menu = $('arAddMenu');
    if (!btn || !menu) return;
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
    });
    document.addEventListener('click', function () { menu.hidden = true; });
    menu.querySelectorAll('.ar-add-item').forEach(function (item) {
      item.addEventListener('click', function (e) {
        e.stopPropagation();
        var t = item.getAttribute('data-type');
        if (t === 'text')        _segments.push({ type: 'text', value: '' });
        else if (t === 'floor')  _segments.push({ type: 'floor' });
        else                     _segments.push({ type: 'counter', tag: 'AP', start: 1, digits: 3 });
        menu.hidden = true;
        renderSegments();
        updateAll();
        claimPattern();
      });
    });
  })();

  /* Every hand edit to a segment - typed, removed, dragged - reaches here
     after its own handler has updated the model. Setting a value from code
     fires no event, so adopting a scheme does not count as his edit. */
  (function () {
    var box = $('arSegments');
    if (box) ['input', 'change', 'drop'].forEach(function (ev) {
      box.addEventListener(ev, claimPattern);
    });
    if (box) box.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.ar-seg-rm')) claimPattern();
    });
    var sep = $('arSepStructured');
    if (sep) sep.addEventListener('change', claimPattern);
  })();

  (function () {
    var tabs = $('arScopeTabs');
    if (!tabs) return;
    var nestTabs = $('arNestTabs');
    if (nestTabs) {
      nestTabs.querySelectorAll('.ar-scope-tab').forEach(function (tab) {
        tab.addEventListener('click', function () {
          if (tab.disabled) return;
          arSetNesting(tab.getAttribute('data-nest'));
        });
      });
    }
    tabs.querySelectorAll('.ar-scope-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        arSetScope(tab.getAttribute('data-scope'));
      });
    });
  })();

  function parseMacHex(mac) {
    return mac.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  }

  function formatMac(hex, format, octets, macCase) {
    if (hex.length < 2) return hex;
    var full = hex;
    while (full.length < 12) full = '0' + full;
    if (octets < 6) full = full.slice(-octets * 2);

    var pairs = [];
    for (var i = 0; i < full.length; i += 2) pairs.push(full.substr(i, 2));

    var result;
    if (format === 'colon') result = pairs.join(':');
    else if (format === 'dash') result = pairs.join('-');
    else if (format === 'dot') {
      var quads = [];
      for (var j = 0; j < pairs.length; j += 2) {
        quads.push(pairs[j] + (pairs[j + 1] || ''));
      }
      result = quads.join('.');
    } else result = pairs.join('');

    return macCase === 'lower' ? result.toLowerCase() : result.toUpperCase();
  }

  function buildMacName(num) {
    var raw     = $('arMacAddr').value;
    var format  = $('arMacFormat').value;
    var octets  = parseInt($('arMacOctets').value, 10) || 3;
    var macCase = $('arMacCase').value;
    var prefix  = $('arMacPrefix').value;
    var hex     = parseMacHex(raw);

    if (!hex) return prefix + '000000'.slice(0, octets * 2);

    var baseNum = parseInt(hex, 16) + (num - 1);
    var incHex  = baseNum.toString(16).toUpperCase();
    while (incHex.length < hex.length) incHex = '0' + incHex;

    return prefix + formatMac(incHex, format, octets, macCase);
  }

  /* ── templates (server-side) & defaults ───────────────────────── */
  function apiSettings(action, body) {
    return fetch('/api/settings/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-WD-Wireless-Tools': '1' },
      body: JSON.stringify(body || {})
    }).then(function (r) { return r.json(); });
  }

  function loadDefaults() {
    return apiSettings('get').then(function (res) {
      var d = res && res.ok && res.settings && res.settings.aprename;
      /* The wait for these is bounded, so they can land after a project is
         on screen. Applied then, they wrote over the scheme adopted from it;
         they are his pattern for the next project instead. */
      if (d && d.defaults && _projectShown) _ownPattern = ownPatternFrom(d.defaults);
      else if (d && d.defaults) { applySettings(d.defaults); rememberOwnPattern(); }
      if (d && d.templates) { S.templates = d.templates; renderTemplateSelect(); }
      updateAll();
    }).catch(function () { /* offline or older server: keep the built-ins */ });
  }

  /* His own pattern - the saved defaults, or the built-ins - as it stood
     before any project's scheme was adopted over it.

     Opening a second project used to start from the first one's adopted
     scheme: a project named AP-1, AP-2 has nothing to adopt, so it was
     offered the previous building's site text and per-AP samples while the
     note under it said his own pattern had been left as it was. */
  var _ownPattern = null;
  var _defaultsReady = Promise.resolve();
  var _projectShown = false;

  function rememberOwnPattern() {
    var sel = $('arSepStructured');
    _ownPattern = {
      // byFloor is one project's floor ids, and means nothing in the next.
      segments: JSON.parse(JSON.stringify(_segments, function (k, v) {
        return k === 'byFloor' ? undefined : v;
      })),
      sepS: sel ? sel.value : null,
      scope: _scope
    };
  }

  /* What a saved pattern groups by. Before "Group by" it was a tick box for
     colour (groupColor), and before that an entry in the Ordering list. */
  function savedGroupBy(s) {
    if (s.groupBy != null) return s.groupBy;
    return (s.groupColor || s.order === 'by-color') ? 'color' : '';
  }

  function ownPatternFrom(s) {
    var mine = _ownPattern || {};
    return {
      segments: segmentsFromSettings(s) || mine.segments,
      sepS: s.sepS != null ? s.sepS : mine.sepS,
      scope: s.nesting === 'color' && savedGroupBy(s)
        ? 'all' : (s.scope || mine.scope)
    };
  }

  /* A template loaded or a segment edited is his choice, made over whatever
     was on screen - an adopted scheme included. Left marked as adopted, it
     was undone by the next project, which brought the saved defaults back. */
  function claimPattern() {
    _inferred = null;
    rememberOwnPattern();
  }

  /* Only undoes an adoption. A pattern he typed over a project that had no
     scheme is his, and stays for the next one. */
  function restoreOwnPattern() {
    if (!_inferred || !_ownPattern) return;
    _segments = JSON.parse(JSON.stringify(_ownPattern.segments));
    var sel = $('arSepStructured');
    if (sel && _ownPattern.sepS != null) sel.value = _ownPattern.sepS;
    if (!colorMajorFor({ groupBy: $('arGroupBy').value, order: $('arOrder').value })) {
      arSetScope(_ownPattern.scope);
    }
    _inferred = null;
    renderSegments();
  }

  window.arSaveDefaults = function () {
    var s = getSettings();
    delete s.macAddr;
    apiSettings('update', { patch: { aprename: { defaults: s } } }).then(function (res) {
      if (res && res.ok) { rememberOwnPattern(); toast('Saved as defaults', 'success'); }
      else toast('Could not save defaults', 'error');
    }).catch(function () { toast('Could not save defaults', 'error'); });
  };

  function renderTemplateSelect() {
    var sel = $('arTemplateSelect');
    if (!sel) return;
    var html = '<option value="">— Load template —</option>';
    S.templates.forEach(function (t, i) {
      html += '<option value="' + i + '">' + esc(t.name) + '</option>';
    });
    sel.innerHTML = html;
  }

  function getSettings() {
    return {
      mode:      _mode,
      scope:     _scope,
      nesting:   _nesting,
      order:     $('arOrder').value,
      groupBy:   $('arGroupBy').value,
      colorOrder: _colorOrder.slice(),
      modelOrder: _modelOrder.slice(),
      segments:  _segments.map(function (s) {
        var o = { type: s.type };
        if (s.type === 'text')    o.value = s.value || '';
        if (s.type === 'floor' && s.value)  o.value = s.value;
        if (s.type === 'keep') {
          o.index = s.index || 0; o.sep = s.sep || '-'; o.sample = s.sample || '';
          if (s.value) o.value = s.value;
        }
        if (s.type === 'counter') { o.tag = s.tag || ''; o.start = counterStart(s.start); o.digits = s.digits || 3; }
        return o;
      }),
      sepS:      $('arSepStructured').value,
      prefix:    $('arPrefix').value,
      sep:       $('arSep').value,
      startNum:  counterStart($('arStart').value),
      digits:    (parseInt($('arDigits').value, 10) || 0) + 1,
      macAddr:   $('arMacAddr').value,
      macFormat: $('arMacFormat').value,
      macOctets: parseInt($('arMacOctets').value, 10) || 3,
      macCase:   $('arMacCase').value,
      macPrefix: $('arMacPrefix').value,
      spacing:   parseInt($('arSpacing').value, 10) || 0
    };
  }

  /* A saved pattern's segments, or null when it carries none. */
  function segmentsFromSettings(s) {
    if (s.segments && Array.isArray(s.segments)) {
      return padSegments(s.segments.map(function (o) {
        if (o.type === 'text')    return { type: 'text', value: o.value || '' };
        if (o.type === 'floor')   return { type: 'floor', value: o.value || '' };
        if (o.type === 'keep')    return { type: 'keep', index: o.index || 0,
                                           sep: o.sep || '-', value: o.value || '',
                                           sample: o.sample || '' };
        if (o.type === 'counter') return { type: 'counter', tag: o.tag || '', start: counterStart(o.start), digits: o.digits || 3 };
        return { type: 'text', value: '' };
      }));
    }
    // Migrate old structured fields into segments
    if (!s.segments && (s.clli != null || s.building != null || s.apTag != null)) {
      var list = [];
      if (s.clli)     list.push({ type: 'text', value: s.clli });
      if (s.building) list.push({ type: 'text', value: s.building });
      if (s.floorAuto !== false) list.push({ type: 'floor' });
      else if (s.floor) list.push({ type: 'text', value: s.floor });
      if (s.suite)    list.push({ type: 'text', value: s.suite });
      list.push({ type: 'counter', tag: s.apTag || 'AP', start: s.startNumS || 1, digits: s.digitsS || 3 });
      return list;
    }
    return null;
  }

  function applySettings(s) {
    if (s.mode) arSetMode(s.mode);
    /* Grouping used to be an entry in the Ordering list, which walked each
       colour nearest-neighbour. A pattern saved that way keeps doing that. */
    if (s.order) {
      var wasEntry = s.order === 'by-color';
      $('arOrder').value = wasEntry ? 'proximity' : s.order;
      $('arGroupBy').value = savedGroupBy(s);
    }
    if (s.nesting) arSetNesting(s.nesting);
    if (s.scope) arSetScope(s.scope);
    // After the scope, so colour-major's continuous rule is not undone by a
    // stale saved scope from before the two were ever combined.
    syncScopeLock();
    if (Array.isArray(s.colorOrder)) _colorOrder = s.colorOrder.slice();
    if (Array.isArray(s.modelOrder)) _modelOrder = s.modelOrder.slice();
    var segs = segmentsFromSettings(s);
    if (segs) { _segments = segs; renderSegments(); }
    if (s.sepS != null)     $('arSepStructured').value = s.sepS;
    if (s.prefix != null)   $('arPrefix').value = s.prefix;
    if (s.sep != null)      $('arSep').value = s.sep;
    if (s.startNum != null) $('arStart').value = s.startNum;
    if (s.digits != null)   $('arDigits').value = s.digits - 1;
    if (s.macAddr != null)   $('arMacAddr').value = s.macAddr;
    if (s.macFormat != null) $('arMacFormat').value = s.macFormat;
    if (s.macOctets != null) $('arMacOctets').value = s.macOctets;
    if (s.macCase != null)   $('arMacCase').value = s.macCase;
    if (s.macPrefix != null) $('arMacPrefix').value = s.macPrefix;
    if (s.spacing)           $('arSpacing').value = s.spacing;
    else                     $('arSpacing').value = '';
    updateAll();
  }

  function saveTemplatesServer() {
    return apiSettings('update', { patch: { aprename: { templates: S.templates } } });
  }

  window.arSaveTemplate = function () {
    var name = prompt('Template name:');
    if (!name || !name.trim()) return;
    name = name.trim();
    var existing = -1;
    for (var i = 0; i < S.templates.length; i++) {
      if (S.templates[i].name === name) { existing = i; break; }
    }
    var entry = Object.assign({ name: name }, getSettings());
    if (existing >= 0) S.templates[existing] = entry;
    else S.templates.push(entry);
    saveTemplatesServer().then(function (res) {
      if (res && res.ok) toast('Template “' + name + '” saved', 'success');
      else toast('Could not save template', 'error');
    }).catch(function () { toast('Could not save template', 'error'); });
    renderTemplateSelect();
  };

  window.arDeleteTemplate = function () {
    var idx = parseInt($('arTemplateSelect').value, 10);
    if (isNaN(idx) || !S.templates[idx]) return;
    var name = S.templates[idx].name;
    S.templates.splice(idx, 1);
    saveTemplatesServer().then(function (res) {
      if (res && res.ok) toast('Template “' + name + '” deleted', 'success');
      else toast('Could not delete template', 'error');
    }).catch(function () { toast('Could not delete template', 'error'); });
    renderTemplateSelect();
  };

  /* ── dropzone ──────────────────────────────────────────────────── */
  var dropzone = $('dropzone');
  var fileInput = $('fileInput');

  dropzone.addEventListener('click', function () { fileInput.click(); });
  dropzone.addEventListener('dragover', function (e) {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', function () {
    dropzone.classList.remove('dragover');
  });
  dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length) loadFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener('change', function (e) {
    if (e.target.files.length) loadFile(e.target.files[0]);
  });

  window.arLoadNew = function () {
    Object.keys(S.floorImageUrls).forEach(function (k) {
      URL.revokeObjectURL(S.floorImageUrls[k]);
    });
    S.floorImageUrls = {};
    fileInput.value = '';
    fileInput.click();
  };

  if (window.WD && WD.Project) {
    WD.Project.setLoader(function () {
      return WD.Project.fetchFile().then(function (f) { return loadFile(f); });
    });
  }

  /* ── load & parse ESX ──────────────────────────────────────────── */
  function loadFile(file) {
    if (!/\.esx$/i.test(file.name)) {
      toast('Not an .esx file', 'error');
      return;
    }
    S.file = file;
    dropzone.style.display = 'none';
    $('dzTopbar').style.display = 'none';
    $('editor').classList.add('active');
    $('fileBadge').textContent = file.name;
    $('fileBadge').style.display = 'inline-block';
    // The badge truncates on a long project name, so the whole one lives here.
    $('fileBadge').title = file.name + '  —  click to open another .esx';
    $('arNoPlan').textContent = 'Reading project…';
    $('arNoPlan').style.display = '';
    $('arPlanBox').hidden = true;
    $('arDownloadBtn').disabled = true;
    $('arFloorTabs').innerHTML = '';

    // His saved pattern arrives from the server after the page starts. A
    // project dropped before it lands was adopted and then overwritten by
    // the late defaults, so reading waits for them.
    _defaultsReady.then(function () { return file.arrayBuffer(); }).then(function (buf) {
      return JSZip.loadAsync(buf);
    }).then(function (zip) {
      S.zip = zip;
      _floorPick = 'all'; _onlyFloor = null; _chosenFloors = {};
      S.manualOrder = [];
      S.manualUndo = [];
      S.startAp = {};
      return parseEsx(zip);
    }).then(function () {
      if (!S.floors.length) {
        $('arNoPlan').textContent = 'This project has no floor plans.';
        return;
      }
      if (!S.aps.length) {
        $('arNoPlan').textContent = 'This project has no access points.';
        return;
      }
      _projectShown = true;
      restoreOwnPattern();
      adoptProjectScheme();
      renderFloorTabs();
      showFloor(S.floors[0].id);
      $('arDownloadBtn').disabled = false;
    }).catch(function (e) {
      $('arNoPlan').textContent = 'Error reading project: ' + String(e);
      toast('Could not read that file', 'error');
    });
  }

  function readJson(zip, name) {
    var f = zip.file(name);
    if (!f) return Promise.resolve(null);
    return f.async('string').then(function (txt) {
      return JSON.parse(txt);
    }).catch(function () { return null; });
  }

  function parseEsx(zip) {
    return Promise.all([
      readJson(zip, 'accessPoints.json'),
      readJson(zip, 'floorPlans.json'),
      readJson(zip, 'images.json'),
      readJson(zip, 'buildingFloors.json')
    ]).then(function (results) {
      var apData  = results[0];
      var fpData  = results[1];
      var imgData = results[2];
      var bfData  = results[3];

      S.rawAPs = (apData && apData.accessPoints) || [];
      S.aps = S.rawAPs.map(function (ap, i) {
        var loc = ap.location || {};
        var coord = loc.coord || {};
        return {
          id: ap.id,
          name: ap.name || '',
          x: coord.x || 0,
          y: coord.y || 0,
          floorPlanId: loc.floorPlanId || null,
          color: ap.color || null,
          vendor: ap.vendor || '',
          model: ap.model || '',
          _idx: i
        };
      });

      S.floors = ((fpData && fpData.floorPlans) || []).map(function (fp) {
        return {
          id: fp.id,
          name: fp.name || 'Unnamed',
          width: fp.width || 1,
          height: fp.height || 1,
          imageId: fp.imageId || null,
          order: 0
        };
      });

      S.imageFormats = {};
      S.imageRes = {};
      ((imgData && imgData.images) || []).forEach(function (img) {
        S.imageFormats[img.id] = img.imageFormat || '';
        if (img.resolutionWidth > 0 && img.resolutionHeight > 0) {
          S.imageRes[img.id] = { w: img.resolutionWidth, h: img.resolutionHeight };
        }
      });

      ((bfData && bfData.buildingFloors) || []).forEach(function (bf) {
        var fp = S.floors.find(function (f) { return f.id === bf.floorPlanId; });
        if (fp) fp.order = bf.floorNumber != null ? bf.floorNumber : 0;
      });

      S.floors.sort(function (a, b) { return a.order - b.order; });

      numberFloors(S.floors, (bfData && bfData.buildingFloors) || []);
    });
  }

  /* ── floor tabs & image ────────────────────────────────────────── */
  function renderFloorTabs() {
    var html = '';
    S.floors.forEach(function (f) {
      var n = floorAPCount(f.id);
      html += '<button class="ar-floor-tab" data-fp="' + escAttr(f.id) + '" title="'
              + escAttr(f.name + ' \u2014 ' + n + ' access point' + (n === 1 ? '' : 's')) + '">' +
              '<span class="ar-floor-name">' + esc(f.name) + '</span>'
              + ' <span class="ar-floor-count">(' + n + ')</span></button>';
    });
    var unplaced = S.aps.filter(function (a) { return !a.floorPlanId; }).length;
    if (unplaced) {
      html += '<button class="ar-floor-tab" data-fp="__unplaced" style="opacity:.6">Unplaced (' + unplaced + ')</button>';
    }
    $('arFloorTabs').innerHTML = html;
    /* "what happens if we have 60 floors or 100 floors". One full-width card
       per floor ran the list three screens tall. Past a handful of floors the
       rail becomes a grid of compact buttons that scrolls on its own, so the
       note under it stays put and every floor is a short scroll away. */
    $('arFloorTabs').classList.toggle('is-compact', S.floors.length > COMPACT_FLOORS);

    $('arFloorTabs').querySelectorAll('.ar-floor-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        showFloor(this.getAttribute('data-fp'));
      });
    });
    renderFloorPick();
  }

  var COMPACT_FLOORS = 8;

  function floorAPCount(fpId) {
    return S.aps.filter(function (a) { return a.floorPlanId === fpId; }).length;
  }

  function showFloor(fpId) {
    S.currentFloor = fpId;
    resetZoom();
    $('arFloorTabs').querySelectorAll('.ar-floor-tab').forEach(function (t) {
      var on = t.getAttribute('data-fp') === fpId;
      t.classList.toggle('active', on);
      // Floor 47 chosen from anywhere else stays in sight on the rail.
      if (on && t.scrollIntoView) t.scrollIntoView({ block: 'nearest' });
    });

    if (fpId === '__unplaced') {
      $('arPlanBox').hidden = true;
      $('arNoPlan').textContent = 'Unplaced APs have no floor-plan position.';
      $('arNoPlan').style.display = '';
      updateAll();
      return;
    }

    var floor = S.floors.find(function (f) { return f.id === fpId; });
    if (!floor) return;

    loadFloorImage(floor).then(function (url) {
      var img = $('arPlanImg');
      img.onload = function () {
        $('arNoPlan').style.display = 'none';
        $('arPlanBox').hidden = false;
        updateAll();
      };
      img.onerror = function () {
        $('arNoPlan').textContent = 'Could not decode floor-plan image.';
        $('arNoPlan').style.display = '';
        $('arPlanBox').hidden = true;
        updateAll();
      };
      img.src = url;
    }).catch(function () {
      $('arNoPlan').textContent = 'No floor-plan image found.';
      $('arNoPlan').style.display = '';
      $('arPlanBox').hidden = true;
      updateAll();
    });
  }

  function loadFloorImage(floor) {
    if (S.floorImageUrls[floor.id]) {
      return Promise.resolve(S.floorImageUrls[floor.id]);
    }
    if (!floor.imageId) return Promise.reject('no imageId');
    var entry = S.zip.file('image-' + floor.imageId);
    if (!entry) return Promise.reject('missing image blob');
    return entry.async('uint8array').then(function (data) {
      var mime = WD.imageMime(data, S.imageFormats[floor.imageId]);
      var blob = new Blob([data], mime ? { type: mime } : undefined);
      var url = URL.createObjectURL(blob);
      S.floorImageUrls[floor.id] = url;
      return url;
    });
  }

  /* ── sorting algorithms ────────────────────────────────────────── */
  function getFloorAPs(fpId) {
    if (fpId === '__unplaced') {
      return S.aps.filter(function (a) { return !a.floorPlanId; });
    }
    return S.aps.filter(function (a) { return a.floorPlanId === fpId; });
  }

  /* The Line Spacing box's own minimum (min="10" in ap-rename.html). Typing
     "120" passes through "1" and "12", and the guides were drawn for each: one
     line every pixel is a wall across the plan, rebuilt per keystroke, that
     read as the box refusing a number. Below the minimum the box means Auto
     until the number is finished - the sort and the guides agree on that. */
  var MIN_SPACING_PX = 10;

  function spacingPx() {
    var px = parseInt($('arSpacing').value, 10);
    return px >= MIN_SPACING_PX ? px : 0;
  }

  /* Line spacing, in the floor's own coordinates, for the floor being sorted.

     This read the floor on screen and the image displayed for it, so every
     other floor was converted with the wrong floor's size - and with the
     Unplaced tab open, or a plan that failed to decode, spacing was quietly
     off everywhere. The download then depended on which tab was showing.
     The image's pixel size comes from the project (images.json), and where
     that is silent floorPlans.json's width/height are the image's pixels. */
  function getSpacingUnits(axis, floor) {
    var px = spacingPx();
    if (!px) return 0;
    if (!floor) return 0;
    var dim = axis === 'y' ? floor.height : floor.width;
    var res = floor.imageId && S.imageRes && S.imageRes[floor.imageId];
    var imgPx = res ? (axis === 'y' ? res.h : res.w) : 0;
    if (!imgPx) return px;
    return (px / imgPx) * dim;
  }

  /* `grouped` ('color' or 'model') numbers group by group, each in the chosen method.
     `among` is every AP on the floor when `aps` is one colour of it: rows,
     columns and the centre of the plan are read off the whole floor. */
  function sortAPs(aps, method, floor, grouped, among) {
    if (!aps.length) return [];
    if (grouped && method !== 'manual') return sortByGroup(aps, grouped, method, floor);
    var sorted = aps.slice();
    switch (method) {
      case 'row-ltr':   return sortByRow(sorted, false, floor, among);
      case 'row-rtl':   return sortByRow(sorted, true, floor, among);
      case 'proximity':  return sortProximity(sorted, floor ? S.startAp[floor.id] : null);
      case 'row-snake':  return sortSnake(sorted, floor, among);
      case 'col-ttb':    return sortByColumn(sorted, false, floor, among);
      case 'col-btt':    return sortByColumn(sorted, true, floor, among);
      case 'clockwise':  return sortRadial(sorted, true, among);
      case 'counter-clockwise': return sortRadial(sorted, false, among);
      case 'manual':     return sortManual(sorted);
    }
    return sorted;
  }

  /* ── manual click numbering ──────────────────────────────────────
     The number an AP gets is its position in S.manualOrder, which is
     append-on-click. Unnumbered APs are deliberately left out of the sorted
     list: everything downstream numbers whatever it is handed, so excluding
     them is what keeps an unclicked AP at its original name. */
  function sortManual(aps) {
    var rank = {};
    S.manualOrder.forEach(function (id, i) { rank[id] = i; });
    return aps.filter(function (ap) { return rank[ap.id] !== undefined; })
              .sort(function (a, b) { return rank[a.id] - rank[b.id]; });
  }

  function isManual() {
    var el = $('arOrder');
    return !!el && el.value === 'manual';
  }

  /* ── Nearest Neighbor: pick where the walk starts ────────────────
     One start per floor, kept in S.startAp. Clicking the AP that is already
     the start hands the choice back to Auto (nearest the top-left). */
  function isProximity() {
    var el = $('arOrder');
    return !!el && el.value === 'proximity';
  }

  window.arStartClick = function (apId) {
    if (!isProximity() || !S.currentFloor || S.currentFloor === '__unplaced') return;
    // The click that ends a pan lands on whatever was under the cursor.
    if (_zoom.suppressClick) { _zoom.suppressClick = false; return; }
    var ap = S.aps.find(function (a) { return a.id === apId; });
    if (S.startAp[S.currentFloor] === apId) {
      delete S.startAp[S.currentFloor];
      toast('Start is automatic again');
    } else {
      S.startAp[S.currentFloor] = apId;
      toast('Starting from ' + (ap ? ap.name : 'that AP'));
    }
    updateAll();
  };

  window.arStartReset = function () {
    if (!S.currentFloor || !S.startAp[S.currentFloor]) return;
    delete S.startAp[S.currentFloor];
    updateAll();
  };

  function updateStartPanel() {
    var panel = $('arStartPanel');
    if (!panel) return;
    var on = isProximity() && !!S.currentFloor && S.currentFloor !== '__unplaced';
    panel.hidden = !on;
    if (!on) return;
    var id = S.startAp[S.currentFloor];
    var ap = id && S.aps.find(function (a) { return a.id === id; });
    var byColour = !!groupByNow();
    $('arStartText').textContent = ap
      ? (byColour
          ? ap.name + ' (ringed on the plan) starts its group. The other groups start at their AP nearest the top-left.'
          : 'Starts at ' + ap.name + ' (ringed on the plan) and moves to the nearest unnumbered AP each time.')
      : (byColour
          ? 'Auto: each group starts at its AP nearest the top-left. Click an AP on the plan to start its group there instead.'
          : 'Auto: starts at the AP nearest the top-left. Click any AP on the plan to start there instead.');
    $('arStartReset').hidden = !ap;
  }

  function manualIndex(apId) {
    return S.manualOrder.indexOf(apId);
  }

  // Snapshots rather than inverse operations: the state being undone is a
  // short array of ids, so copying it is simpler and safer than replaying.
  function manualSnapshot() {
    S.manualUndo.push(S.manualOrder.slice());
    if (S.manualUndo.length > 200) S.manualUndo.shift();
  }

  window.arManualClick = function (apId) {
    if (!isManual()) return;
    // The click that ends a pan lands on whatever was under the cursor. If the
    // pan started on a marker, that is this one — ignore it. The flag has to
    // outlive mouseup, because click fires after it.
    if (_zoom.suppressClick) { _zoom.suppressClick = false; return; }
    var at = manualIndex(apId);
    manualSnapshot();
    if (at === -1) {
      S.manualOrder.push(apId);
    } else {
      // Re-clicking a numbered AP takes it out and shifts the rest down. One
      // rule covers both "I clicked the wrong one" and "drop this from the
      // middle of the run", and the renumber is visible immediately.
      var was = S.byId && S.byId[apId];
      S.manualOrder.splice(at, 1);
      /* Said out loud because the rule bites when a floor is gone over a second
         time: every AP clicked again loses its number, and the only ones left
         numbered are the ones that were skipped. The row going back to its old
         name was the only sign, and read as the tool miscounting. */
      toast('Removed ' + (was && was.num != null ? 'number ' + was.num + ' from ' : '')
        + (was && was.ap ? was.ap.name : 'that AP')
        + ' — the numbers after it moved down. Undo puts it back.');
    }
    updateAll();
  };

  /* The number the next click on the floor on screen will get, read off the
     sequence that does the numbering. Start plus clicks-so-far is only right
     for a continuous run; restarting per floor counts this floor's clicks. */
  function manualNextNum() {
    var settings = getSettings();
    var seq = buildSequence(settings);
    if (_scope === 'perFloor') {
      seq = seq.filter(function (step) { return step.floor.id === S.currentFloor; });
    }
    return getStartNum(settings) + seq.length;
  }

  window.arManualUndo = function () {
    if (!S.manualUndo.length) { toast('Nothing to undo'); return; }
    var before = S.manualOrder.slice();
    var numWas = {};
    (S.preview || []).forEach(function (it) { numWas[it.ap.id] = it.num; });
    S.manualOrder = S.manualUndo.pop();
    updateAll();
    // Name the number that came free, so a run of undos is followable without
    // reading the panel between each one.
    var released = before.filter(function (id) { return S.manualOrder.indexOf(id) < 0; });
    if (S.manualOrder.length < before.length) {
      var freed = released.length && numWas[released[0]] != null
        ? numWas[released[0]] : manualNextNum();
      toast('Released ' + freed + ' — next up again');
    } else {
      toast('Undo — next is ' + manualNextNum());
    }
  };

  window.arManualClear = function () {
    if (!S.manualOrder.length) return;
    if (!confirm('Clear all ' + S.manualOrder.length + ' manual numbers?')) return;
    manualSnapshot();
    S.manualOrder = [];
    updateAll();
  };

  /* The numbered APs on the floor on screen. Only that floor's: the other
     floors' clicks stay where they are, and under "restart each floor" their
     numbers do not move either. */
  function manualOnFloor(fpId) {
    var here = {};
    getFloorAPs(fpId).forEach(function (ap) { here[ap.id] = true; });
    return S.manualOrder.filter(function (id) { return here[id]; });
  }

  window.arManualClearFloor = function () {
    var onFloor = manualOnFloor(S.currentFloor);
    if (!onFloor.length) return;
    var name = floorName(S.currentFloor) || 'this floor';
    if (!confirm('Clear ' + (onFloor.length === 1 ? 'the 1 manual number' : 'the ' + onFloor.length + ' manual numbers') + ' on ' + name + '?')) return;
    manualSnapshot();
    var gone = {};
    onFloor.forEach(function (id) { gone[id] = true; });
    S.manualOrder = S.manualOrder.filter(function (id) { return !gone[id]; });
    updateAll();
    toast('Cleared ' + onFloor.length + ' on ' + name + ' — next is ' + manualNextNum());
  };


  /* The tally is for the floor on screen first. The whole-project figure alone
     read "22 of 39 numbered" over a floor with 19 APs and looked like the tool
     counting APs that are not there. */
  function manualCountText(placed) {
    var all = S.manualOrder.length + ' of ' + placed + ' numbered';
    if (!S.currentFloor || S.currentFloor === '__unplaced') return all;
    var here = getFloorAPs(S.currentFloor).length;
    var numberedHere = 0;
    var onFloor = {};
    getFloorAPs(S.currentFloor).forEach(function (ap) { onFloor[ap.id] = true; });
    S.manualOrder.forEach(function (id) { if (onFloor[id]) numberedHere++; });
    return numberedHere + ' of ' + here + ' on this floor · ' + all + ' in all';
  }

  function updateManualPanel() {
    var panel = $('arManualPanel');
    if (!panel) return;
    var on = isManual();
    panel.hidden = !on;
    if (!on) return;
    var placed = 0;
    S.floors.forEach(function (f) { placed += getFloorAPs(f.id).length; });
    $('arManualNext').textContent = String(manualNextNum());
    $('arManualCount').textContent = manualCountText(placed);
    $('arManualUndo').disabled = !S.manualUndo.length;
    $('arManualClear').disabled = !S.manualOrder.length;
    $('arManualClearFloor').disabled = !S.currentFloor || !manualOnFloor(S.currentFloor).length;
  }

  /* The control stays on screen in Manual, greyed with the reason, and keeps
     its choice for when the order changes back. */
  function updateGroupByControl() {
    var manual = isManual();
    var dim = $('arGroupBy').value;
    $('arGroupBy').disabled = manual;
    $('arGroupByNote').textContent = manual
      ? 'Not used with Manual: APs are numbered in the order clicked.'
      : (dim
          ? 'One ' + groupNoun(dim) + ' is numbered completely before the next, each in the order chosen above.'
          : '');
  }

  /* Number group by group, in the order the engineer chose.

     The sequence is theirs because it mirrors how the work is actually done -
     hang all the blues, come back for the oranges; mount every one of a model
     before opening the next box - and nothing fixed can know which comes first
     on this job.

     Groups present in the project but not placed in the sequence follow it
     (colours in palette order, models alphabetically), so nothing is silently
     dropped. APs with no colour, and APs with no model, are numbered last:
     they are the ones nobody marked, and putting them first would push the
     deliberate groups down the sequence.

     Within a group the chosen spatial ordering does the work - this changes
     which APs are handed to the numbering pass and in what order, nothing else. */

  /* What an AP is grouped on. A model is its vendor and model together, as the
     Report keys them: two vendors can sell a part with the same name. */
  function modelKey(ap) {
    var v = String(ap.vendor || '').trim(), m = String(ap.model || '').trim();
    return v || m ? v + '\u0000' + m : '';
  }

  function groupKeyOf(ap, dim) {
    return dim === 'model' ? modelKey(ap) : colorKey(ap.color);
  }

  // Ekahau's own word for the colour, from the shared table.
  function colorLabel(key) { return WD.ekahauColorName(key); }

  // As the Report writes a model: "Vendor · Model", never a bare separator.
  function modelLabel(key) {
    if (!key) return 'Unknown model';
    var cut = key.indexOf('\u0000');
    var v = key.slice(0, cut), m = key.slice(cut + 1);
    if (v && m) return v + ' · ' + m;
    if (v) return v + ' · Unknown model';
    return m;
  }

  function groupLabel(key, dim) { return dim === 'model' ? modelLabel(key) : colorLabel(key); }

  function orderFor(dim) { return dim === 'model' ? _modelOrder : _colorOrder; }

  /* ── group sequence panel ───────────────────────────────────────
     Only the groups actually in the project are offered. Showing all ten
     Ekahau colours would mostly be a list of things this job does not use.

     Every colour the project uses, Clear included. Clear is the first entry in
     Ekahau's Mark menu and he orders by it - "blue, then orange, then
     white/clear". It was being counted as "no colour set" and pinned to the
     end, which is the one place he could not move it to. An AP set to Clear
     and an AP never marked are the same thing in the file, so they are one
     row. */
  function projectGroups(dim) {
    var seen = {};
    (S.aps || []).forEach(function (ap) {
      var k = groupKeyOf(ap, dim);
      seen[k] = (seen[k] || 0) + 1;
    });
    /* Alphabetical by name, because that is a place to start looking rather
       than an order anyone wants: Ekahau's palette order is arbitrary to
       someone reading a list, and the whole point is that he drags it into
       the order the work is actually done in. Only ever the first-run
       default - once he has dragged, his order is what persists. An unknown
       model is last, where an unmarked AP belongs. */
    return Object.keys(seen).sort(function (a, b) {
      if (dim === 'model' && (a === '' || b === '')) return (a === '' ? 1 : 0) - (b === '' ? 1 : 0);
      return groupLabel(a, dim).localeCompare(groupLabel(b, dim), undefined,
                                              { sensitivity: 'base' });
    }).map(function (k) { return { key: k, count: seen[k] }; });
  }

  /* The sequence is one list per kind of group, holding every group the
     project actually uses, in the order they will be numbered. Drag a row, or
     use the arrows. Nothing to add because nothing is missing, nothing to
     remove because every AP has to be numbered - the only question is what
     comes first.

     Reconcile the saved sequence with the groups this project really has.
     Returns the keys that had to be appended so the panel can say so: a group
     quietly landing at the end would still be numbered, just not where he
     expected, which is the sort of thing nobody notices until the labels are
     printed. */
  function syncGroupOrder(dim) {
    var present = projectGroups(dim);
    var byKey = {};
    present.forEach(function (c) { byKey[c.key] = c.count; });
    var order = orderFor(dim);

    // A sequence carried over from another job may name groups this project
    // does not use. Those are dropped rather than shown as phantom rows.
    // With no project open there is nothing to reconcile against, and the saved
    // sequence usually arrives then: filtering here emptied it.
    if (present.length) {
      order = order.filter(function (k) { return byKey[k] != null; });
    }

    /* "Added" only means something against an order he actually had. On a
       first run the sequence is empty, so every group is new and badging all
       of them says nothing - the alphabetical starting order is the story
       there, not a list of surprises. */
    var hadOrder = order.length > 0;
    var added = [];
    present.forEach(function (c) {
      if (order.indexOf(c.key) < 0) {
        order.push(c.key);
        if (hadOrder) added.push(c.key);
      }
    });
    if (dim === 'model') _modelOrder = order; else _colorOrder = order;
    return { present: present, byKey: byKey, added: added, hadOrder: hadOrder, order: order };
  }

  function moveGroup(from, to) {
    var order = orderFor($('arGroupBy').value);
    if (to < 0 || to >= order.length || from === to) return;
    var item = order.splice(from, 1)[0];
    order.splice(to, 0, item);
    updateAll();
  }

  function renderGroupPanel() {
    var panel = $('arColorPanel');
    if (!panel) return;
    var dim = groupByNow();
    panel.hidden = !dim;
    updateGroupByControl();
    syncNestPanel();
    if (!dim) return;
    var noun = groupNoun(dim);

    var state = syncGroupOrder(dim);
    if (!state.present.length) {
      panel.innerHTML = '<div class="ar-col-note">No AP in this project has a ' +
        noun + ' set, so every AP is numbered by the order above alone.</div>';
      return;
    }

    var justAdded = {};
    state.added.forEach(function (k) { justAdded[k] = 1; });
    var order = state.order;
    var last = order.length - 1;

    /* One draggable tag per group, the same shape as a Quick Walls hotkey
       slot: colour down the left edge, its place in the order, the name.

       It had a grip glyph and a pair of up/down buttons as well. That is two
       mechanisms and a handle for a third, on a row you can already just pick
       up - which is what made ordering four colours feel like work. Grab the
       tag, drop it where you want it. Arrow keys still move the focused one,
       for a narrow window or no mouse, but they are not more chrome on screen. */
    var rows = order.map(function (k, i) {
      // A model has no colour of its own, so its tag is a neutral one.
      var hex = dim === 'model' ? '#64748b'
              : (k === WD.CLEAR_KEY ? WD.CLEAR_HEX : (resolveColor(k) || '#888'));
      // The number sits on the colour itself, the way it does on the plan, so
      // it needs real ink: a number on Ekahau green in white cannot be read.
      var ink = WD.readableOn(hex);
      var ring = WD.outlineOn(hex);
      var name = groupLabel(k, dim);
      return '<div class="ar-cseq-row" data-i="' + i + '"' +
        ' tabindex="0" role="listitem" style="--cseq-color:' + escAttr(hex) + '"' +
        ' title="Drag to reorder"' +
        ' aria-label="' + escAttr(name) + ', position ' + (i + 1) +
        ' of ' + (last + 1) + '. Drag to reorder, or use the arrow keys.">' +
        '<span class="ar-cseq-edge"></span>' +
        '<span class="ar-cseq-dot" style="background:' + escAttr(hex) +
          ';color:' + escAttr(ink) + ';border-color:' + escAttr(ring) + '">' + (i + 1) + '</span>' +
        '<span class="ar-cseq-name">' + esc(name) + '</span>' +
        '<span class="ar-cseq-ct">' + state.byKey[k] +
          ' AP' + (state.byKey[k] === 1 ? '' : 's') + '</span>' +
        (justAdded[k] ? '<span class="ar-cseq-new" title="This project uses a ' +
          noun + ' your saved order did not cover, so it was added at the end.">' +
          'added</span>' : '') +
      '</div>';
    }).join('');

    var note = '';
    if (state.added.length) {
      note += state.added.length + ' ' + noun + (state.added.length === 1 ? '' : 's') +
        ' in this project ' + (state.added.length === 1 ? 'was' : 'were') +
        ' not in your saved order, so ' +
        (state.added.length === 1 ? 'it was' : 'they were') +
        ' added at the end. ';
    }
    // Clear is in the list now, so it needs explaining once rather than a
    // running commentary about APs being pushed to the end.
    if (dim === 'color' && state.byKey[WD.CLEAR_KEY]) {
      note += 'Clear is Ekahau’s own first swatch and it sits in the ' +
        'order wherever you put it — it also covers any AP never marked ' +
        'at all, because the file stores those the same way. ';
    }
    if (dim === 'model' && state.byKey['']) {
      note += 'Unknown model is every AP whose file names no model. ';
    }
    panel.innerHTML =
      '<div class="ar-cseq-lab">Number the ' + noun + 's in this order' +
        (state.hadOrder ? '' : ' <span class="ar-cseq-hint">' +
          '— alphabetical to start; drag to reorder</span>') + '</div>' +
      '<div class="ar-cseq">' + rows + '</div>' +
      (note ? '<div class="ar-col-note">' + esc(note.trim()) + '</div>' : '');

    /* Drag the tag, same gesture as the Quick Walls hotkey slots and from the
       same implementation. Arrow keys move the focused tag for a narrow
       window or no mouse - a keyboard alternative, not a second set of
       controls taking up the row. */
    WD.mountDragReorder({
      container: panel,
      itemSelector: '.ar-cseq-row',
      onMove: moveGroup,
    });
    panel.querySelectorAll('.ar-cseq-row').forEach(function (row) {
      var i = parseInt(row.getAttribute('data-i'), 10);
      row.addEventListener('keydown', function (e) {
        var to = e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? i - 1
               : e.key === 'ArrowDown' || e.key === 'ArrowRight' ? i + 1 : null;
        if (to == null) return;
        e.preventDefault();
        moveGroup(i, to);
        // Re-rendered underneath us; keep the group he is moving in hand.
        var moved = panel.querySelectorAll('.ar-cseq-row')[Math.max(0,
          Math.min(orderFor(dim).length - 1, to))];
        if (moved) moved.focus();
      });
    });
  }
  window.arRenderColorPanel = renderGroupPanel;

  var _colorPanelSyncing = false;
  function syncColorPanelVisibility() {
    if (_colorPanelSyncing) return;
    _colorPanelSyncing = true;
    try { renderGroupPanel(); } finally { _colorPanelSyncing = false; }
  }

  /* Group APs and put the groups in the engineer's chosen order.

     Split out from sortByGroup because the two nestings need the same answer
     to "which group comes first" while walking the project in different
     orders: floor-major asks once per floor, group-major asks once for the
     whole building. One implementation of the ordering, two traversals over
     it. */
  function groupAPs(aps, dim, chosen) {
    // Colour keys are lower case already; a model is matched exactly as saved.
    var order = (chosen || []).map(function (c) {
      return dim === 'model' ? String(c) : String(c).toLowerCase().trim();
    });
    var groups = {};
    aps.forEach(function (ap) {
      var key = groupKeyOf(ap, dim);
      if (!groups[key]) groups[key] = [];
      groups[key].push(ap);
    });
    function rank(k) {
      /* Clear is a choice in Ekahau's menu, not a gap, so it takes whatever
         place in the sequence he gives it. Only when he has not placed it
         does it fall to the end - which is where an unmarked AP belongs. An
         AP with no model is the same: last unless he places it. */
      var i = order.indexOf(k);
      if (i >= 0) return i;                           // chosen sequence first
      if (k === (dim === 'model' ? '' : WD.CLEAR_KEY)) return 2e6;   // unplaced: last
      return 1e6 + (dim === 'model' ? 0 : colorSortKey(k));  // then the rest
    }
    var keys = Object.keys(groups).sort(function (a, b) {
      var d = rank(a) - rank(b);
      return d !== 0 ? d : (a < b ? -1 : 1);
    });
    return { keys: keys, groups: groups };
  }

  function sortByGroup(aps, dim, method, floor) {
    var g = groupAPs(aps, dim, orderFor(dim));
    var result = [];
    g.keys.forEach(function (k) {
      var one = sortAPs(g.groups[k], method, floor, '', aps);
      for (var i = 0; i < one.length; i++) result.push(one[i]);
    });
    return result;
  }

  /* Proximity: walk to whichever AP is nearest, the way the snake game eats.

     Two things make it usable rather than merely short. It always starts from
     the AP closest to the top-left of the group, so the same project numbers
     the same way every time instead of beginning wherever the topmost AP
     happened to land. And the greedy walk is cleaned up afterwards, because
     greedy strands outliers: it consumes a dense cluster, skips the AP just
     outside it, and has to cross the whole building to collect it at the end.
     On a real 29-AP floor that last hop was nearly three times the average.

     The cleanup is 2-opt plus or-opt, which is heavy-handed for a travelling
     salesman and completely free here - a floor has tens of APs, not
     thousands, so a few full passes cost nothing and remove exactly the long
     recrossing hops that make a sequence unfollowable. */
  function sortProximity(aps, startId) {
    /* A start he picked on the plan wins over the corner. It is only honoured
       while that AP is in this set, so a pick left over from a floor, colour
       or project that no longer holds it falls back to the corner instead of
       numbering from nowhere. */
    var picked = -1;
    if (startId != null) {
      for (var p = 0; p < aps.length; p++) {
        if (aps[p].id === startId) { picked = p; break; }
      }
    }
    if (!aps.length) return [];
    var tour = greedyWalk(aps, picked >= 0 ? picked : startCorner(aps));
    tour = twoOpt(tour);
    tour = orOpt(tour);
    return tour;
  }

  function dist2(a, b) {
    var dx = a.x - b.x, dy = a.y - b.y;
    return dx * dx + dy * dy;
  }
  function dist(a, b) { return Math.sqrt(dist2(a, b)); }

  // The AP nearest the top-left of the group's own bounding box, so the answer
  // does not move when the plan has empty canvas around it.
  function startCorner(aps) {
    var minX = Infinity, minY = Infinity;
    aps.forEach(function (a) {
      if (a.x < minX) minX = a.x;
      if (a.y < minY) minY = a.y;
    });
    var corner = { x: minX, y: minY };
    var best = 0, bestD = Infinity;
    for (var i = 0; i < aps.length; i++) {
      var d = dist2(aps[i], corner);
      // ties resolve the same way every time
      if (d < bestD - 1e-9 ||
          (Math.abs(d - bestD) <= 1e-9 && aps[i].y < aps[best].y)) {
        bestD = d; best = i;
      }
    }
    return best;
  }

  function greedyWalk(aps, startIdx) {
    var remaining = aps.slice();
    var result = [remaining.splice(startIdx, 1)[0]];
    while (remaining.length) {
      var last = result[result.length - 1];
      var bestIdx = 0, bestDist = Infinity;
      for (var i = 0; i < remaining.length; i++) {
        var d = dist2(remaining[i], last);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      result.push(remaining.splice(bestIdx, 1)[0]);
    }
    return result;
  }

  /* Reverse any run whose two end links cross. The first AP stays first - the
     starting corner is a promise, not something to optimise away. */
  function twoOpt(t) {
    var n = t.length, improved = true, guard = 0;
    while (improved && guard++ < 60) {
      improved = false;
      for (var i = 1; i < n - 2; i++) {
        for (var k = i + 1; k < n - 1; k++) {
          var before = dist(t[i - 1], t[i]) + dist(t[k], t[k + 1]);
          var after = dist(t[i - 1], t[k]) + dist(t[i], t[k + 1]);
          if (after < before - 1e-9) {
            for (var lo = i, hi = k; lo < hi; lo++, hi--) {
              var held = t[lo]; t[lo] = t[hi]; t[hi] = held;
            }
            improved = true;
          }
        }
      }
    }
    return t;
  }

  /* Lift a run of one to three APs out and drop it where it costs least. This
     is what actually rescues the stranded outlier: 2-opt can only reverse, so
     an AP sitting on its own needs moving rather than flipping. */
  function orOpt(t) {
    var improved = true, guard = 0;
    while (improved && guard++ < 60) {
      improved = false;
      for (var len = 1; len <= 3 && !improved; len++) {
        // i starts at 1: the first AP is the chosen corner and stays put.
        for (var i = 1; i + len <= t.length && !improved; i++) {
          var first = t[i], last = t[i + len - 1], after = t[i + len];
          // Taking the run out closes the gap it leaves behind. Links inside
          // the run survive the move, so they cancel and are left out.
          var saved = dist(t[i - 1], first);
          if (after) {
            saved += dist(last, after);
            saved -= dist(t[i - 1], after);
          }
          // A lone AP costs something wherever it goes back in.
          if (len === 1 && saved <= 1e-9) continue;

          /* The route without the run is read through `t` rather than copied:
             copying it for every run made 300 APs too slow to redraw on each
             keystroke. */
          var left = t.length - len;
          var bestGain = 1e-9, bestAt = -1, bestRev = false;
          for (var j = 1; j <= left; j++) {
            var prev = t[j - 1 < i ? j - 1 : j - 1 + len];
            var next = j < left ? t[j < i ? j : j + len] : null;
            var gain = saved - spliceCost(prev, next, first, last);
            if (gain > bestGain) { bestGain = gain; bestAt = j; bestRev = false; }
            if (len > 1) {
              gain = saved - spliceCost(prev, next, last, first);
              if (gain > bestGain) { bestGain = gain; bestAt = j; bestRev = true; }
            }
          }
          if (bestAt >= 0) {
            var moved = t.splice(i, len);
            if (bestRev) moved.reverse();
            t.splice.apply(t, [bestAt, 0].concat(moved));
            improved = true;
          }
        }
      }
    }
    return t;
  }

  // What it costs to drop a run, entered at `head`, between two APs.
  function spliceCost(prev, next, head, tail) {
    var add = dist(prev, head);
    if (next) {
      add += dist(tail, next);
      add -= dist(prev, next);
    }
    return add;
  }

  /* A real snake: rows top to bottom, every other row reversed, so the walk
     turns at the end of a row instead of flying back to the near edge. */
  function sortSnake(aps, floor, among) {
    if (aps.length < 2) return aps.slice();
    var rows = bandsOf(aps, 'y', floor, among);
    var result = [];
    rows.forEach(function (row, i) {
      row.sort(function (a, b) { return i % 2 ? b.x - a.x : a.x - b.x; });
      for (var j = 0; j < row.length; j++) result.push(row[j]);
    });
    return result;
  }

  /* The rows ('y') or columns ('x') in order, holding only the APs being
     sorted. They are found from every AP on the floor, so one colour is banded
     by the lines drawn on the plan and not by the gaps between its own APs. */
  function bandsOf(aps, axis, floor, among) {
    var all = among || aps;
    var sp = getSpacingUnits(axis, floor);
    var bands = sp > 0 ? clusterByFixedSpacing(all, axis, sp) : clusterByAxis(all, axis);
    bands.sort(function (a, b) { return avg(a, axis) - avg(b, axis); });
    if (!among) return bands;
    var wanted = {};
    aps.forEach(function (ap) { wanted[ap.id] = 1; });
    return bands.map(function (band) {
      return band.filter(function (ap) { return wanted[ap.id]; });
    }).filter(function (band) { return band.length; });
  }

  function sortByRow(aps, reverse, floor, among) {
    if (aps.length < 2) return aps.slice();
    var rows = bandsOf(aps, 'y', floor, among);
    var result = [];
    rows.forEach(function (row) {
      row.sort(function (a, b) {
        return reverse ? b.x - a.x : a.x - b.x;
      });
      for (var j = 0; j < row.length; j++) result.push(row[j]);
    });
    return result;
  }

  function sortByColumn(aps, reverse, floor, among) {
    if (aps.length < 2) return aps.slice();
    var cols = bandsOf(aps, 'x', floor, among);
    var result = [];
    cols.forEach(function (col) {
      col.sort(function (a, b) {
        return reverse ? b.y - a.y : a.y - b.y;
      });
      for (var j = 0; j < col.length; j++) result.push(col[j]);
    });
    return result;
  }

  function sortRadial(aps, clockwise, among) {
    if (aps.length < 2) return aps.slice();
    var cx = avg(among || aps, 'x');
    var cy = avg(among || aps, 'y');
    var withAngle = aps.map(function (a) {
      var dx = a.x - cx;
      var dy = a.y - cy;
      var angle = Math.atan2(dx, -dy);
      if (angle < 0) angle += 2 * Math.PI;
      return { ap: a, angle: angle };
    });
    withAngle.sort(function (a, b) {
      return clockwise ? a.angle - b.angle : b.angle - a.angle;
    });
    return withAngle.map(function (w) { return w.ap; });
  }

  /* A row is no taller (a column no wider) than half the usual distance from
     an AP to its nearest neighbour; a taller band is cut at its widest gap.

     The measure has to come from AP spacing. It used to be 2.5 times the median
     gap along the axis, and inside a real row those gaps are the few pixels by
     which hand-placed APs miss each other, so one slightly larger miss cut the
     row in two and numbering started part-way along it. */
  function clusterByAxis(aps, axis) {
    if (aps.length <= 1) return [aps.slice()];
    var sorted = aps.slice().sort(function (a, b) { return a[axis] - b[axis]; });
    var nearest = sorted.map(function (a, i) {
      var best = Infinity;
      sorted.forEach(function (b, j) {
        if (i === j) return;
        var d = (a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y);
        if (d < best) best = d;
      });
      return Math.sqrt(best);
    }).sort(function (a, b) { return a - b; });
    var tallest = Math.max(nearest[Math.floor(nearest.length / 2)] * 0.5, 0.001);

    var clusters = [];
    (function split(band) {
      if (band[band.length - 1][axis] - band[0][axis] <= tallest) {
        clusters.push(band);
        return;
      }
      var at = 1, widest = -1;
      for (var i = 1; i < band.length; i++) {
        var gap = band[i][axis] - band[i - 1][axis];
        if (gap > widest) { widest = gap; at = i; }
      }
      split(band.slice(0, at));
      split(band.slice(at));
    })(sorted);
    return clusters;
  }

  function clusterByFixedSpacing(aps, axis, spacing) {
    var buckets = {};
    aps.forEach(function (ap) {
      var idx = Math.floor(ap[axis] / spacing);
      if (!buckets[idx]) buckets[idx] = [];
      buckets[idx].push(ap);
    });
    var keys = Object.keys(buckets).sort(function (a, b) { return a - b; });
    return keys.map(function (k) { return buckets[k]; });
  }

  function avg(arr, key) {
    if (!arr.length) return 0;
    var sum = 0;
    for (var i = 0; i < arr.length; i++) sum += arr[i][key] || 0;
    return sum / arr.length;
  }

  /* ── naming ────────────────────────────────────────────────────── */
  function padNum(n, digits) {
    var s = String(n);
    while (s.length < digits) s = '0' + s;
    return s;
  }

  /* A counter may start at 0 - the box allows it - so a missing start is 1
     and a zero stays zero. `|| 1` turned 0 into 1. */
  function counterStart(v) {
    var n = parseInt(v, 10);
    return isNaN(n) ? 1 : n;
  }

  function generateName(settings, floor, num, ap) {
    if (settings.mode === 'structured') return buildStructuredName(floor, num, ap);
    if (settings.mode === 'mac')        return buildMacName(num);
    return settings.prefix + settings.sep + padNum(num, settings.digits);
  }

  function getStartNum(settings) {
    if (settings.mode === 'structured') {
      for (var i = 0; i < _segments.length; i++) {
        if (_segments[i].type === 'counter') return counterStart(_segments[i].start);
      }
      return 1;
    }
    if (settings.mode === 'mac') return 1;
    return settings.startNum;
  }

  /* The order APs are handed to the numbering pass, as a flat list of
     {floor, ap}. Two nestings, because "do all the blues" means two different
     jobs depending on how the work is actually done:

       floor-major  floor 1's blues, greens, greys; then floor 2's, and so on.
                    You finish a floor before going up a ladder to the next.
       colour-major all the blues on every floor, then every green, then every
                    grey. You carry one box of hardware through the building.

     Only the sequence changes. generatePreview() below remains the single
     place a number is decided - this returns who is next, never what they are
     called. */
  function buildSequence(settings) {
    var seq = [];
    if (colorMajorFor(settings)) {
      var everyone = [];
      S.floors.forEach(function (floor) {
        getFloorAPs(floor.id).forEach(function (ap) {
          everyone.push({ floor: floor, ap: ap });
        });
      });
      var g = groupAPs(everyone.map(function (x) { return x.ap; }), settings.groupBy,
                       orderFor(settings.groupBy));
      var floorOf = {};
      everyone.forEach(function (x) { floorOf[x.ap.id] = x.floor; });
      g.keys.forEach(function (key) {
        // Within one colour, walk the floors in their own order, and each
        // floor in the chosen spatial ordering.
        var byFloor = {};
        g.groups[key].forEach(function (ap) {
          var fid = floorOf[ap.id].id;
          (byFloor[fid] = byFloor[fid] || []).push(ap);
        });
        S.floors.forEach(function (floor) {
          var here = byFloor[floor.id];
          if (!here) return;
          sortAPs(here, settings.order, floor, '', getFloorAPs(floor.id)).forEach(function (ap) {
            seq.push({ floor: floor, ap: ap });
          });
        });
      });
      return seq;
    }
    /* Manual and continuous: the clicks are the sequence, across floors.
       Walking floors first renumbered a run that started upstairs and came
       down by floor order instead of by the order he clicked. Restarting per
       floor numbers each floor's own clicks, which the floor walk below does. */
    if (settings.order === 'manual' && _scope !== 'perFloor') {
      var floorById = {}, apById = {};
      S.floors.forEach(function (f) { floorById[f.id] = f; });
      S.aps.forEach(function (ap) { apById[ap.id] = ap; });
      S.manualOrder.forEach(function (id) {
        var ap = apById[id];
        var floor = ap && floorById[ap.floorPlanId];
        if (floor) seq.push({ floor: floor, ap: ap });
      });
      return seq;
    }
    S.floors.forEach(function (floor) {
      sortAPs(getFloorAPs(floor.id), settings.order, floor, settings.groupBy).forEach(function (ap) {
        seq.push({ floor: floor, ap: ap });
      });
    });
    return seq;
  }

  function generatePreview() {
    var settings = getSettings();
    var allItems = [];
    var start = getStartNum(settings);
    var num = start;

    // One pass, one counter, whatever the traversal was.
    var seq = buildSequence(settings);
    var colorMajor = colorMajorFor(settings);
    var numbered = {};
    var byFloorItems = {};
    var lastFloorId = null;
    seq.forEach(function (step) {
      /* Restarting per floor only means anything while the walk stays on a
         floor until it is done. Colour-major leaves and comes back, so the
         two are mutually exclusive and the UI forces continuous there - this
         guard is the same rule stated where the counter actually lives. */
      if (_scope === 'perFloor' && !colorMajor && step.floor.id !== lastFloorId) {
        num = start;
      }
      lastFloorId = step.floor.id;
      numbered[step.ap.id] = 1;
      var item = { ap: step.ap, oldName: step.ap.name,
                   newName: generateName(settings, step.floor, num, step.ap),
                   floorId: step.floor.id, num: num };
      if (!floorIncluded(step.floor.id)) {
        item.newName = item.oldName;
        item.num = null;
        item.kept = true;
      }
      num++;
      /* Colour-major is listed in the order it will number, because that
         sequence is the thing being chosen and it is invisible anywhere else.
         Floor-major keeps the floor-by-floor table it has always had - which
         is also the only readable shape when the counter restarts per floor. */
      if (colorMajor) allItems.push(item);
      else (byFloorItems[step.floor.id] = byFloorItems[step.floor.id] || []).push(item);
    });

    // In manual mode sortAPs only returns the clicked APs, so the rest are
    // listed unchanged rather than silently vanishing from the preview.
    S.floors.forEach(function (floor) {
      if (!colorMajor) {
        (byFloorItems[floor.id] || []).forEach(function (it) { allItems.push(it); });
      }
      getFloorAPs(floor.id).forEach(function (ap) {
        if (!numbered[ap.id]) {
          allItems.push({ ap: ap, oldName: ap.name, newName: ap.name,
                          floorId: floor.id, unnumbered: true, num: null });
        }
      });
    });

    var unplaced = getFloorAPs('__unplaced');
    unplaced.forEach(function (ap) {
      allItems.push({ ap: ap, oldName: ap.name, newName: ap.name,
                      floorId: null, num: null });
    });

    S.preview = allItems;
    S.byId = {};
    allItems.forEach(function (it) { S.byId[it.ap.id] = it; });
    return allItems;
  }

  function updateSpacingVisibility() {
    updateManualPanel();
    updateStartPanel();
    var order = $('arOrder').value;
    var show = order === 'row-ltr' || order === 'row-rtl' ||
               order === 'col-ttb' || order === 'col-btt' ||
               order === 'row-snake';
    $('arSpacingRow').hidden = !show;
    if (show) updateSpacingHint(order);
  }

  /* The box reads "Auto" when empty, which looks like a fixed choice rather
     than a blank to type in. Say what Auto is doing and what typing does. */
  function updateSpacingHint(order) {
    var hint = $('arSpacingHint');
    if (!hint) return;
    var what = order.indexOf('col') === 0 ? 'column' : 'row';
    var raw = $('arSpacing').value.trim();
    var px = spacingPx();
    if (px) {
      hint.textContent = 'Fixed: a dashed line every ' + px + ' px of the plan image. Clear the box for Auto.';
    } else if (raw) {
      hint.textContent = 'Needs at least ' + MIN_SPACING_PX + ' px - using Auto until then.';
    } else {
      hint.textContent = 'Auto: dashed lines show where one ' + what + ' ends and the next begins. ' +
                         'Type a number of pixels to space them evenly instead.';
    }
  }

  /* ── render ────────────────────────────────────────────────────── */
  function updateAll() {
    updateSpacingVisibility();
    syncColorPanelVisibility();
    var items = generatePreview();
    renderMarkers();
    renderPreviewTable(items);
    updateDownloadBtn();
  }


  /* Where Auto puts its line breaks: halfway across each gap that
     clusterByAxis treats as the end of one row (or column) and the start of
     the next, in the floor's own coordinates. These are the breaks sortByRow /
     sortByColumn really use, so the lines are the explanation of the order
     rather than a second opinion about it. */
  function autoBreaks(aps, axis) {
    if (aps.length < 2) return [];
    var clusters = clusterByAxis(aps, axis);
    clusters.sort(function (a, b) { return avg(a, axis) - avg(b, axis); });
    var out = [];
    for (var i = 1; i < clusters.length; i++) {
      var before = clusters[i - 1], after = clusters[i];
      var hi = Math.max.apply(null, before.map(function (a) { return a[axis]; }));
      var lo = Math.min.apply(null, after.map(function (a) { return a[axis]; }));
      out.push((hi + lo) / 2);
    }
    return out;
  }

  function renderGuideLines(box, floor, order) {
    var old = box.querySelectorAll('.ar-guide');
    for (var i = 0; i < old.length; i++) old[i].remove();

    var isRow = order === 'row-ltr' || order === 'row-rtl' || order === 'row-snake';
    var isCol = order === 'col-ttb' || order === 'col-btt';
    if (!isRow && !isCol) return;

    function draw(pct) {
      var line = document.createElement('div');
      line.className = 'ar-guide ' + (isRow ? 'ar-guide-h' : 'ar-guide-v');
      if (isRow) line.style.top = pct;
      else       line.style.left = pct;
      box.appendChild(line);
    }

    var dim = isRow ? floor.height : floor.width;
    if (!dim) return;
    var axis = isRow ? 'y' : 'x';

    var units = getSpacingUnits(axis, floor);
    if (!units) {
      autoBreaks(getFloorAPs(floor.id), axis).forEach(function (at) {
        draw((at / dim * 100).toFixed(3) + '%');
      });
      return;
    }

    /* The lines sit where the numbering splits rows - multiples of the
       spacing in the floor's own units - not at multiples of the displayed
       image's size. This read img.naturalHeight, which is the plan's pixel
       height in Firefox and Chromium and its on-screen size in Safari: a
       600 px plan drawn at 496 px got a line every 12 px of 496, 41 lines
       where the numbering used 50, so the dashes showed rows that were not
       the ones being numbered. */
    var count = Math.floor(dim / units);
    for (var n = 1; n <= count; n++) draw((n * units / dim * 100).toFixed(3) + '%');
  }

  function renderMarkers() {
    var box = $('arPlanBox');
    var old = box.querySelectorAll('.ar-marker');
    for (var k = 0; k < old.length; k++) old[k].remove();

    if (!S.currentFloor || S.currentFloor === '__unplaced') return;
    var floor = S.floors.find(function (f) { return f.id === S.currentFloor; });
    if (!floor || !floor.width || !floor.height) return;

    var settings = getSettings();
    var manual = settings.order === 'manual';
    var pickStart = settings.order === 'proximity';
    renderGuideLines(box, floor, settings.order);
    var floorAPs = getFloorAPs(S.currentFloor);
    var sorted = sortAPs(floorAPs, settings.order, floor, settings.groupBy);
    S.sorted = sorted;

    // Manual mode still draws the APs nobody has clicked yet — you cannot pick
    // the next one if it is not on the plan.
    if (manual) {
      var clicked = {};
      sorted.forEach(function (ap) { clicked[ap.id] = 1; });
      floorAPs.forEach(function (ap) {
        if (clicked[ap.id]) return;
        var m = document.createElement('div');
        m.className = 'ar-marker is-unnumbered is-clickable';
        m.style.left = (ap.x / floor.width * 100) + '%';
        m.style.top  = (ap.y / floor.height * 100) + '%';
        // Ring the marker in its own AP colour. Without this every un-clicked
        // AP is the same white-with-a-dashed-ring, which makes "start with the
        // blue ones" impossible to do by eye - the one view where you are
        // picking APs by colour was the one view that did not show them.
        var uc = resolveColor(ap.color);
        if (uc) m.style.borderColor = uc;
        m.textContent = '+';
        m.setAttribute('data-ap-id', ap.id);
        m.onclick = function (e) { e.stopPropagation(); arManualClick(ap.id); };
        var t = document.createElement('span');
        t.className = 'ar-tip';
        t.textContent = ap.name + ' \u2014 click to number';
        m.appendChild(t);
        box.appendChild(m);
      });
    }

    sorted.forEach(function (ap, idx) {
      var item = S.byId[ap.id] || {};
      var num = item.num;
      var fracX = ap.x / floor.width;
      var fracY = ap.y / floor.height;
      var newName = item.newName || ap.name;

      var marker = document.createElement('div');
      var isStart = pickStart && S.startAp[S.currentFloor] === ap.id;
      marker.className = 'ar-marker' + (manual || pickStart ? ' is-clickable' : '') +
        (manual && idx === sorted.length - 1 ? ' is-last' : '') +
        (isStart ? ' is-last' : '') +
        (item.kept ? ' is-kept' : '');
      if (manual) {
        marker.onclick = function (e) { e.stopPropagation(); arManualClick(ap.id); };
      } else if (pickStart) {
        marker.onclick = function (e) { e.stopPropagation(); arStartClick(ap.id); };
      }
      marker.style.left = (fracX * 100) + '%';
      marker.style.top  = (fracY * 100) + '%';
      var numStr = num == null ? '\u2013' : String(num);
      marker.textContent = numStr;
      if (numStr.length >= 3) marker.classList.add('is-wide');
      marker.setAttribute('data-ap-id', ap.id);

      var resolved = resolveColor(ap.color);
      if (resolved) {
        marker.style.background = resolved;
        marker.style.color = WD.readableOn(resolved);
        // The default ring is white, which is fine on screen and disappears on
        // a white CAD plan the moment the fill is pale - yellow or cyan with a
        // white ring on white paper is the marker not being there at all. The
        // ring is darkened in proportion to how close the fill is to the paper.
        marker.style.borderColor = WD.outlineOn(resolved);
      } else {
        marker.classList.add('is-clear');
      }

      var tip = document.createElement('span');
      tip.className = 'ar-tip';
      tip.textContent = item.kept
        ? ap.name + '  (this floor keeps its names)'
        : ap.name + ' → ' + newName + (manual ? '  (click to remove)' : '') +
          (pickStart ? (isStart ? '  (start — click to make it automatic)' : '  (click to start here)') : '');
      marker.appendChild(tip);

      box.appendChild(marker);
    });
  }

  /* The structured pattern gives every AP on a floor the same leading
     segments - SITE1-01-00-01- - so the only thing that differs row to row is
     the tail. Hoisting that stem out of the rows is what makes the diff
     readable in a narrow panel instead of wrapping onto two lines.

     The stem is only taken at a separator boundary, so a name is never cut
     mid-segment, and only when it leaves something behind on every row. */

  function tailOf(full, stem) {
    if (!full || !stem || full.indexOf(stem) !== 0) return '';
    return full.slice(stem.length);
  }

  function commonStem(names) {
    if (names.length < 2) return '';
    var first = names[0];
    var i = 0;
    while (i < first.length) {
      var ch = first[i];
      var all = true;
      for (var k = 1; k < names.length; k++) {
        if (names[k][i] !== ch) { all = false; break; }
      }
      if (!all) break;
      i++;
    }
    var prefix = first.slice(0, i);
    var cut = Math.max(prefix.lastIndexOf('-'), prefix.lastIndexOf('_'),
                       prefix.lastIndexOf('.'), prefix.lastIndexOf(' '));
    if (cut < 0) return '';
    var stem = prefix.slice(0, cut + 1);
    if (stem.length < 4) return '';
    for (var j = 0; j < names.length; j++) {
      if (names[j].length <= stem.length) return '';
    }
    return stem;
  }

  function renderPreviewTable(allItems) {
    var items;
    if (S.currentFloor === '__unplaced') {
      items = allItems.filter(function (it) { return !it.floorId; });
    } else if (S.currentFloor) {
      items = allItems.filter(function (it) { return it.floorId === S.currentFloor; });
    } else {
      items = allItems;
    }
    if ($('arOrder').value === 'manual') {
      items = items.slice().sort(function (a, b) {
        var ra = manualIndex(a.ap.id), rb = manualIndex(b.ap.id);
        if (ra === -1 && rb === -1) return 0;
        if (ra === -1) return 1;
        if (rb === -1) return -1;
        return ra - rb;
      });
    }
    var changed = items.filter(function (it) { return it.oldName !== it.newName; }).length;
    var keptHere = S.currentFloor && S.currentFloor !== '__unplaced' && !floorIncluded(S.currentFloor);
    $('arPreviewHead').textContent = 'Preview (' + items.length + ' APs, ' + changed + ' labeled)'
      + (keptHere ? ' \u2014 this floor is not being renamed' : '');

    var stemOld = commonStem(items.map(function (it) { return it.oldName || ''; }));
    var stemNew = commonStem(items.map(function (it) { return it.newName || ''; }));
    var stemEl = $('arStem');
    if (stemEl) {
      if (stemOld || stemNew) {
        var sample = items[0] || {};
        var stemChanged = stemOld !== stemNew;
        function side(key, stem, full, cls) {
          var body = stem
            ? '<span class="ar-stem-body"><span class="ar-stem-val">' + esc(stem) + '</span>'
              + '<span class="ar-stem-tail">' + esc(tailOf(full, stem)) + '</span></span>'
            : '<span class="ar-stem-none">nothing in common</span>';
          return '<div class="ar-stem-line ' + cls + '">'
            + '<span class="ar-stem-key">' + key + '</span>' + body + '</div>';
        }
        stemEl.hidden = false;
        stemEl.innerHTML =
          '<div class="ar-stem-cap">Every name on this floor'
          + (stemChanged ? '<span class="ar-stem-chg">changing</span>' : '') + '</div>'
          + side('Current', stemOld, sample.oldName || '', '')
          + side('New', stemNew, sample.newName || '', 'is-new');
      } else {
        stemEl.hidden = true;
        stemEl.innerHTML = '';
      }
    }

    var body = $('arPreviewBody');
    var example = $('arExampleBody');
    var showAll = $('arShowAllBtn');
    if (!items.length) {
      body.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:16px;color:var(--text-2,#666)">No access points on this floor</td></tr>';
      if (example) example.innerHTML = '<tr><td class="ar-example-none">No access points on this floor</td></tr>';
      if (showAll) showAll.hidden = true;
      return;
    }
    var html = '';
    var manual = $('arOrder').value === 'manual';
    // Every AP, in the full list - which now lives in its own window
    // (arShowAllNames). The panel shows a few examples under the pattern
    // instead: "we don't really need to see every single solitary access
    // point we just need to see what it's going to look like ... if we want
    // to list all of them ... that should be a pop out". An earlier request
    // ("easily readable and lengthy" rather than cut short) still holds for
    // the list itself, which is complete and large in the window.
    var visCount = items.length;
    items.forEach(function (it, i) {
      if (i >= visCount) return;
      var isDiff = it.oldName !== it.newName;
      // In manual mode the left column is the assigned position, so an
      // unclicked AP reads as "-" rather than borrowing a row number.
      var seq = it.num == null ? '\u2013' : String(it.num);
      var swatch = '';
      var rc = resolveColor(it.ap.color);
      if (rc) {
        // Not WD.outlineOn(): that returns a black ring sized for white paper,
        // which is what the plan is. This swatch sits on the panel, which is
        // dark by default and light only under [data-theme=light] - so ring
        // the pale ones, which are the only ones the light theme can lose.
        var border = WD.needsDarkText(rc) ? '1px solid rgba(0,0,0,.2)' : 'none';
        // Named, not just coloured: a dot on its own says nothing, and the
        // name is the word he sees in Ekahau's own menu.
        swatch = '<span title="' + escAttr(colorLabel(colorKey(it.ap.color))) +
          '" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:' + escAttr(rc) + ';border:' + border + ';vertical-align:middle;margin-right:4px"></span>';
      } else {
        swatch = '<span title="' + escAttr(colorLabel(WD.CLEAR_KEY)) +
          '" style="display:inline-block;width:10px;height:10px;border-radius:50%;background:#fff;border:2px solid #222;vertical-align:middle;margin-right:4px;box-sizing:border-box"></span>';
      }
      var curTxt = it.oldName || '—';
      var newTxt = it.newName || '';
      /* The whole name, both sides.

         The rows used to fold each side's common prefix away, so a row read
         `EXMPL-B1-F01-STE101-AP002 -> AP002` and the fact that the suite was
         being rewritten to STE100 lived only in the banner above and in a
         tooltip. Folding is fine when what is folded is identical on both
         sides; it is exactly wrong when the folded part is the part that
         changes, which is the case worth seeing. The banner still summarises
         the stems - the row no longer depends on anyone having read it. */
      var curShown = curTxt;
      var newShown = newTxt;
      html += '<tr class="' + (isDiff ? 'changed' : '') +
        (it.unnumbered || it.kept ? ' unnumbered' : '') + '">' +
        '<td class="ar-num">' + seq + '</td>' +
        '<td class="ar-cur" title="' + escAttr(curTxt) + '">' + swatch + esc(curShown) + '</td>' +
        '<td class="ar-arrow">→</td>' +
        '<td class="ar-new" title="' + escAttr(newTxt) + '">' + esc(newShown) + '</td>' +
        '</tr>';
    });

    body.innerHTML = html;
    if (example) example.innerHTML = exampleRows(items);
    if (showAll) {
      showAll.hidden = false;
      showAll.textContent = 'Show all ' + items.length + ' name' + (items.length === 1 ? '' : 's');
    }
  }

  /* The examples under the pattern: the first, second and last name on the
     floor in the order they will be numbered, so both ends of the sequence
     are visible - the last one is where a counter that runs out of digits or
     a floor token that is wrong shows up. */
  var EXAMPLE_ROWS = 3;
  function exampleRows(items) {
    var pick = items.length <= EXAMPLE_ROWS ? items.slice()
      : items.slice(0, EXAMPLE_ROWS - 1).concat([items[items.length - 1]]);
    var out = '';
    pick.forEach(function (it, i) {
      if (i === EXAMPLE_ROWS - 1 && items.length > EXAMPLE_ROWS) {
        out += '<tr class="ar-example-gap"><td colspan="3">\u22ee</td></tr>';
      }
      out += '<tr class="' + (it.oldName !== it.newName ? 'changed' : '') + '">'
        + '<td class="ar-cur" title="' + escAttr(it.oldName || '') + '">' + esc(it.oldName || '\u2014') + '</td>'
        + '<td class="ar-arrow">\u2192</td>'
        + '<td class="ar-new" title="' + escAttr(it.newName || '') + '">' + esc(it.newName || '') + '</td>'
        + '</tr>';
    });
    return out;
  }

  window.arShowAllNames = function () {
    var m = $('arAllModal');
    if (!m) return;
    var floor = (S.floors || []).filter(function (f) { return f.id === S.currentFloor; })[0];
    $('arAllTitle').textContent = 'Every name' + (floor && floor.name ? ' on floor ' + floor.name : '');
    m.classList.add('active');
  };
  window.arCloseAllNames = function () {
    var m = $('arAllModal');
    if (m) m.classList.remove('active');
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var m = $('arAllModal');
      if (m && m.classList.contains('active')) window.arCloseAllNames();
    }
  });

  /* Two APs must never leave here with one name.

     The floor token defaulting to "00" on every floor is how this was found -
     three floors, Per Floor scope, and nine names used three times each - but
     that is one cause among several. A template with no Floor and no AP #
     segment does it, and so does a colour sequence numbered per floor. The
     code already knew this was the outcome to avoid: the comment on
     arSetNesting says so, and forcing continuous scope there is a guard
     against exactly one of the ways in.

     So the check is on the names themselves, at the end, where every path has
     already run. It names the collisions rather than reporting a count: a
     warning that says "9 duplicates" leaves him to find them. */
  function duplicateNames(items) {
    var seen = {}, dupes = [];
    items.forEach(function (it) {
      var n = it.newName || '';
      if (!n) return;
      if (seen[n] === 1) { dupes.push(n); seen[n] = 2; }
      else if (!seen[n]) { seen[n] = 1; }
    });
    return dupes;
  }

  function updateDownloadBtn() {
    renderSimulatedWarn(S.preview);
    var hasChanges = S.preview.some(function (it) { return it.oldName !== it.newName; });
    var dupes = duplicateNames(S.preview);
    var warn = $('arDupeWarn');
    if (warn) {
      if (dupes.length) {
        // All of them. A collision you cannot see is one you cannot fix, and
        // four was an arbitrary place to stop reading out the names.
        var shown = dupes.map(esc).join(', ');
        warn.innerHTML = '<b>' + dupes.length + ' name'
          + (dupes.length === 1 ? '' : 's')
          + ' would be used more than once</b> — ' + shown
          + '. Ekahau will take them, and you will not be able to tell those '
          + 'APs apart afterwards. Add a Floor segment, or switch Numbering to '
          + '"Continuous" so the counter keeps going instead of restarting.'
          + (_floorPick !== 'all'
             ? ' If a new name matches one on a floor that is not being renamed, rename that floor too.'
             : '');
        warn.hidden = false;
      } else {
        warn.hidden = true;
        warn.innerHTML = '';
      }
    }
    $('arDownloadBtn').disabled = !hasChanges;
    var note = $('arWillWrite');
    if (note) note.textContent = willWriteText(S.preview, dupes.length);
  }

  /* Ekahau names a newly placed AP "Simulated AP-47". Only that word is
     matched: a bare "AP-001" is exactly what the default pattern writes, so a
     generic-name test would flag every AP that was labelled correctly. A floor
     left out under Floors to rename is reported too, and says so: skipping it
     as "chosen" left a floor unnumbered with nothing on screen saying why. */
  var STILL_SIMULATED_RE = /^\s*simulated\b/i;

  function stillSimulated(items) {
    return (items || []).filter(function (it) {
      return STILL_SIMULATED_RE.test(it.newName || '');
    });
  }

  function stillSimulatedByFloor(items) {
    var order = [], by = {};
    stillSimulated(items).forEach(function (it) {
      var key = it.floorId || '__unplaced';
      if (!by[key]) { by[key] = { names: [], leftOut: !!it.kept }; order.push(key); }
      by[key].names.push(it.newName);
    });
    return order.map(function (key) {
      return { floorId: key, name: key === '__unplaced' ? 'Unplaced' : (floorName(key) || 'Unnamed'),
               names: by[key].names, leftOut: by[key].leftOut };
    });
  }

  window.arShowFloor = function (fpId) { showFloor(fpId); };

  /* "Did you mean to leave these?" - an AP missed by hand looks exactly like
     one left on purpose, until the file is opened again in Ekahau. */
  function renderSimulatedWarn(items) {
    var warn = $('arSimWarn');
    if (!warn) return;
    var groups = stillSimulatedByFloor(items);
    if (!groups.length) { warn.hidden = true; warn.innerHTML = ''; return; }
    var total = groups.reduce(function (n, g) { return n + g.names.length; }, 0);
    warn.innerHTML = '<b>' + total + ' access point' + (total === 1 ? ' is' : 's are')
      + ' still named “Simulated”</b> — Ekahau’s placeholder name. '
      + 'If one was missed, number it; if they are meant to stay as they are, nothing needs doing.'
      + (groups.some(function (g) { return g.leftOut; })
         ? ' A floor marked “not being renamed” is left out under <b>Floors to rename</b>; '
           + 'press <b>Whole project</b> there to include it.'
         : '')
      + '<div class="ar-sim-list">' + groups.map(function (g) {
        return '<div class="ar-sim-floor"><button type="button" class="ar-sim-jump" '
          + 'data-action="call" data-fn="arShowFloor" data-arg="' + escAttr(g.floorId) + '" '
          + 'title="Show this floor">' + esc(g.name) + ' (' + g.names.length + ')</button> '
          + (g.leftOut ? '<b>not being renamed</b> ' : '')
          + '<span class="ar-sim-names">' + g.names.map(esc).join(', ') + '</span></div>';
      }).join('') + '</div>';
    warn.hidden = false;
  }

  /* The footer says what the download will do, beside the button that does
     it - the same promise the workbench footer makes in Prep and PlanTrim. */
  function willWriteText(items, dupes) {
    if (!items || !items.length) return '';
    var n = items.filter(function (it) { return it.oldName !== it.newName; }).length;
    if (!n) return 'Nothing to rename: every access point already has the name this pattern gives it.';
    return n + ' of ' + items.length + ' access point' + (items.length === 1 ? '' : 's')
      + ' will be renamed'
      + (dupes ? ', with ' + dupes + ' name' + (dupes === 1 ? '' : 's') + ' used more than once' : '')
      + '. A new copy is downloaded; your file is not changed.';
  }

  window._arShowAll = function () {
    S._showAllPreview = !S._showAllPreview;
    // renderPreviewTable needs the items; called bare it threw on the first
    // line and the button did nothing at all, silently, every time.
    renderPreviewTable(S.preview || []);
  };

  /* ── download ──────────────────────────────────────────────────── */
  /* Every name when the list is short enough to read in a dialog; past that,
     the count per floor, and the list on the page names each one. */
  function simulatedConfirmText(groups) {
    var total = groups.reduce(function (n, g) { return n + g.names.length; }, 0);
    var lines = groups.map(function (g) {
      return g.name + ' (' + g.names.length + ')'
        + (g.leftOut ? ' — not being renamed (Floors to rename)' : '') + (total <= 12 ? ': ' + g.names.join(', ') : '');
    });
    return total + ' access point' + (total === 1 ? ' is' : 's are') + ' still named “Simulated”:\n\n'
      + lines.join('\n') + '\n\nDid you mean to leave ' + (total === 1 ? 'it' : 'them')
      + ' like that? OK downloads the file as it is; Cancel goes back to number '
      + (total === 1 ? 'it' : 'them') + '.'
      + (total > 12 ? ' Every name is listed under the preview.' : '');
  }

  window.arDownload = function () {
    if (!S.zip || !S.preview.length) return;

    var renameMap = {};
    S.preview.forEach(function (it) {
      if (it.oldName !== it.newName) {
        renameMap[it.ap.id] = it.newName;
      }
    });
    if (!Object.keys(renameMap).length) {
      toast('Nothing to label', 'error');
      return;
    }

    var left = stillSimulatedByFloor(S.preview);
    if (left.length && !confirm(simulatedConfirmText(left))) return;

    var modifiedAPs = JSON.parse(JSON.stringify(S.rawAPs));
    modifiedAPs.forEach(function (ap) {
      if (renameMap[ap.id] != null) ap.name = renameMap[ap.id];
    });

    var json = JSON.stringify({ accessPoints: modifiedAPs }, null, 1);
    S.zip.file('accessPoints.json', json);

    $('arDownloadBtn').disabled = true;
    $('arDownloadBtn').textContent = 'Building…';

    WD.stampEsxSaved(S.zip).then(function () {
      return S.zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    }).then(function (blob) {
      var name = S.file.name.replace(/\.esx$/i, '') + ' (labeled).esx';
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);

      $('arDownloadBtn').disabled = false;
      $('arDownloadBtn').textContent = 'Download labeled .esx';
      toast('Downloaded ' + name, 'success');
    }).catch(function (e) {
      $('arDownloadBtn').disabled = false;
      $('arDownloadBtn').textContent = 'Download labeled .esx';
      toast('Download failed: ' + e, 'error');
    });
  };

  /* ── control listeners ─────────────────────────────────────────── */
  $('arGroupBy').addEventListener('change', function () {
    if (syncScopeLock()) {
      toast('Numbering set to Continuous — colour-through-building is one continuous sequence', 'info');
    } else {
      updateAll();
    }
  });
  $('arOrder').addEventListener('change', syncScopeLock);

  ['arOrder', 'arPrefix', 'arSep', 'arStart', 'arDigits',
   'arSepStructured',
   'arMacAddr', 'arMacFormat', 'arMacOctets', 'arMacCase', 'arMacPrefix',
   'arSpacing'].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.addEventListener('change', updateAll);
    if (el.tagName === 'INPUT') el.addEventListener('input', updateAll);
  });

  $('arTemplateSelect').addEventListener('change', function () {
    var idx = parseInt(this.value, 10);
    if (isNaN(idx) || !S.templates[idx]) return;
    applySettings(S.templates[idx]);
    claimPattern();
    toast('Loaded template “' + S.templates[idx].name + '”', 'success');
  });

  /* ── zoom & pan ─────────────────────────────────────────────────── */
  var _zoom = { scale: 1, tx: 0, ty: 0, dragging: false, sx: 0, sy: 0, stx: 0, sty: 0,
               btn: -1, moved: false, suppressClick: false };
  var MIN_ZOOM = 0.5, MAX_ZOOM = 8;

  // Ctrl+Z steps back one click. Numbering a floor is a long run of clicks and
  // a misclick part-way through is certain, so this is bound globally rather
  // than only while the plan has focus.
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey)) return;
    var k = String(e.key || '').toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    var t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (!isManual()) return;
    e.preventDefault();
    if (k === 'z') arManualUndo();
  });

  function applyTransform() {
    var box = $('arPlanBox');
    box.style.transform = 'translate(' + _zoom.tx + 'px,' + _zoom.ty + 'px) scale(' + _zoom.scale + ')';
    box.style.transformOrigin = '0 0';
  }

  function resetZoom() {
    _zoom.scale = 1; _zoom.tx = 0; _zoom.ty = 0;
    applyTransform();
    $('arZoomLbl').textContent = '100%';
  }

  var planWrap = $('arPlanWrap');

  planWrap.addEventListener('wheel', function (e) {
    e.preventDefault();
    var rect = planWrap.getBoundingClientRect();
    var mx = e.clientX - rect.left;
    var my = e.clientY - rect.top;

    var oldScale = _zoom.scale;
    var delta = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    _zoom.scale = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, _zoom.scale * delta));

    var ratio = _zoom.scale / oldScale;
    _zoom.tx = mx - ratio * (mx - _zoom.tx);
    _zoom.ty = my - ratio * (my - _zoom.ty);
    applyTransform();
    $('arZoomLbl').textContent = Math.round(_zoom.scale * 100) + '%';
  }, { passive: false });

  // A press becomes a drag only once it travels this far. Below it the gesture
  // is a click. 6px clears ordinary hand tremor and the shake of pressing a
  // stiff mouse button, while a deliberate pan moves tens of pixels — so a
  // spurious undo mid-run, which would silently drop a number, cannot happen,
  // and a real click never feels dead.
  var DRAG_SLOP = 6;

  // The plan owns the right button, so the browser menu must not appear over
  // it — the same suppression Quick Walls does for its right-drag pan.
  planWrap.addEventListener('contextmenu', function (e) { e.preventDefault(); });

  planWrap.addEventListener('mousedown', function (e) {
    // Left drags the plan, right drags it too (matching Quick Walls and
    // Report). Which button it was decides what a *non*-drag means on release.
    if (e.button !== 0 && e.button !== 2) return;
    _zoom.dragging = true;
    _zoom.btn = e.button;
    _zoom.moved = false;
    _zoom.suppressClick = false;
    _zoom.sx = e.clientX; _zoom.sy = e.clientY;
    _zoom.stx = _zoom.tx; _zoom.sty = _zoom.ty;
    planWrap.style.cursor = 'grabbing';
    e.preventDefault();
  });

  window.addEventListener('mousemove', function (e) {
    if (!_zoom.dragging) return;
    var dx = e.clientX - _zoom.sx, dy = e.clientY - _zoom.sy;
    if (!_zoom.moved && Math.abs(dx) + Math.abs(dy) > DRAG_SLOP) _zoom.moved = true;
    if (!_zoom.moved) return;   // hold still until it is clearly a drag
    _zoom.tx = _zoom.stx + dx;
    _zoom.ty = _zoom.sty + dy;
    applyTransform();
  });

  window.addEventListener('mouseup', function (e) {
    if (!_zoom.dragging) return;
    var wasDrag = _zoom.moved;
    var btn = _zoom.btn;
    _zoom.dragging = false;
    _zoom.moved = false;
    // click fires after mouseup, so the decision has to be parked here.
    _zoom.suppressClick = wasDrag;
    planWrap.style.cursor = '';
    // Right-click with no travel is undo — it keeps the hand on the mouse
    // through a long numbering run instead of reaching for the keyboard.
    if (!wasDrag && btn === 2 && isManual()) arManualUndo();
  });

  window.arResetZoom = resetZoom;

  // Same splitter Visual Wall Swap uses — one implementation, lifted into
  // wd-shared.js rather than copied.
  if (WD.mountSplitter) {
    WD.mountSplitter({
      splitter: 'arSplitter',
      panel: 'arSidebar',
      container: '.ar-split',
      key: 'wd.aprename.sidebarWidth',
      min: 380,
      def: 480,
      maxRatio: 0.6
    });
  }

  /* Same folding as the Quick Walls panel, from the same implementation.
     Once the naming pattern is set it is just taking up column, and the
     colour sequence grows with the project - so being able to put Name
     Pattern away is what keeps this usable in a small window. */
  if (WD.mountFolds) {
    WD.mountFolds({ selector: '.ar-foldable', key: 'wd.aprename.folded' });
  }

  // Diagnostics hook, same shape as Quick Walls' __wallsSwap.
  window.__apLabeler = {
    state: function () {
      return {
        order: S.manualOrder.slice(),
        undoDepth: S.manualUndo.length,
        undoLengths: S.manualUndo.map(function (a) { return a.length; }),
        drag: { btn: _zoom.btn, moved: _zoom.moved, suppressClick: _zoom.suppressClick }
      };
    }
  };

  /* ── init ───────────────────────────────────────────────────────── */
  renderSegments();
  rememberOwnPattern();
  // Bounded: a server that never answers must not leave a project unopened.
  _defaultsReady = Promise.race([loadDefaults(),
    new Promise(function (r) { setTimeout(r, 5000); })]);

  window.__aprename = {
    loadFile: loadFile,
    getState: function () { return S; }
  };
})();
