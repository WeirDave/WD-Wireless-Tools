

function e(s) { return WD.esc(s); }
function a(s) { return WD.escAttr(s); }

/* A local path, normalised to forward slashes. `p` escapes it for a single
   attribute; `np` leaves it raw, for the values that go into a JSON argument
   list and are escaped once as that list.

   The normalisation is behaviour, not formatting: the handlers and the server
   routes compare these paths against forward-slash forms. Dropping it while
   converting away from inline handlers sent raw Windows paths through, which
   is what test_cloud_sync_direction caught. */
function np(s) { return String(s == null ? '' : s).replace(/\\/g, '/'); }
function p(s) { return a(String(s == null ? '' : s).replace(/\\/g, '/')); }


let currentTab = lastFilesKind();
let data = null;
let _outputDir = '';
let dupData = null;
let dupIndex = new Map();
let dupHighlightKey = null;
let activeFilter = 'all';
let activeLetter = null;
let filterUnassigned = false;
let renameTarget = null;
let deleteTarget = null;
let rowData = {};
let selected = new Set();
let collapsed = new Set();
let _searching = false;
let mergeState = {};
const PROJECT_DIR_STORAGE_KEY = 'wd-project-directory';

const API_MAP = {
  get_status: ['status', []],
  open_ekahau_login: ['open_login', []],
  forget_login: ['forget_login', []],
  get_data: ['get_data', ['kind']],
  rename_cloud: ['rename_cloud', ['kind', 'id', 'name']],
  copy_name_to_cloud: ['copy_name_to_cloud', ['path', 'cloudId', 'opId']],
  delete_cloud: ['delete_cloud', ['kind', 'id']],
  create_site: ['create_site', ['name']],
  create_local_folder: ['create_local_folder', ['name']],
  move_local_to_site: ['move_local_to_site', ['path', 'folder', 'tidySource']],
  rename_local: ['rename_local', ['path', 'name']],
  delete_local: ['delete_local', ['path']],
  merge_preview: ['merge_preview', ['src', 'dst']],
  merge_execute: ['merge_execute', ['src', 'dst', 'ops']],
  merge_preview_many: ['merge_preview_many', ['srcs', 'dst']],
  merge_execute_many: ['merge_execute_many', ['merges', 'dst']],
  pick_folder: ['pick_folder', []],
  set_folder: ['set_folder', ['path']],
  upload_project: ['upload_project', ['path', 'siteId', 'opId']],
  download_project: ['download_project', ['projectId', 'folder', 'opId', 'onExists']],
  assign_to_site: ['assign_to_site', ['siteId', 'datasetId']],
  reveal_in_explorer: ['reveal_in_explorer', ['path']],
  get_duplicates: ['get_duplicates', []],
  mark_not_match: ['mark_not_match', ['cloudId', 'localPath', 'cloudName', 'localName']],
  unmark_not_match: ['unmark_not_match', ['cloudId', 'localPath']],
  list_not_matches: ['list_not_matches', []],
  mark_manual_match: ['mark_manual_match', ['cloudId', 'localPath', 'cloudName', 'localName']],
  unmark_manual_match: ['unmark_manual_match', ['cloudId', 'localPath']],
  set_external_override: ['set_external_override', ['items', 'value']],
  clear_external_override: ['clear_external_override', ['items']],
  list_manual_matches: ['list_manual_matches', []],
  verify_replace_local: ['verify_replace_local', ['cloudId', 'localPath', 'overwriteLocal']],
  //: `dryRun` is second because it is the one argument that decides whether
  //: anything is written, and a positional map is easiest to get wrong in
  //: the middle. The server treats anything but an explicit `false` as a
  //: dry run, so a caller that forgets it previews rather than writes.
  reconcile_pairs: ['reconcile_pairs', ['cloudIds', 'dryRun', 'opId']],
  replace_cloud_project: ['replace_cloud_project', ['path', 'cloudId', 'opId', 'overwriteNewer', 'allowShort']],
  compare_with_cloud: ['compare_with_cloud', ['path', 'cloudId', 'opId', 'cloudMtime', 'dataOnly', 'withValues']],
  set_internal_project_name: ['set_internal_project_name', ['path', 'name', 'opId']],
  list_shares: ['list_shares', ['projectId']],
  add_share: ['add_share', ['projectId', 'email', 'role']],
  add_shares: ['add_shares', ['projectId', 'emails', 'role']],
  recent_recipients: ['recent_recipients', []],
  forget_recipient: ['forget_recipient', ['email']],
  forget_all_recipients: ['forget_all_recipients', []],
  remove_share: ['remove_share', ['projectId', 'email']],
  change_share_role: ['change_share_role', ['projectId', 'email', 'role']],
  toggle_group_share: ['toggle_group_share', ['projectId', 'groupId', 'groupName', 'role', 'enable']],
  transfer_ownership: ['transfer_ownership', ['projectId', 'newOwnerEmail']],
  bulk_share: ['bulk_share', ['projectIds', 'emails', 'role', 'shareWithGroup', 'groupId', 'groupName', 'groupRole']],
  get_my_group: ['get_my_group', ['groupName']],
  add_group_member: ['add_group_member', ['email', 'groupName']],
  remove_group_member: ['remove_group_member', ['email', 'groupName']],
  refresh_group_shares: ['refresh_group_shares', ['groupName', 'dryRun', 'projectIds']],
};
async function pyApi(method, ...args) {
  const entry = API_MAP[method];
  if (!entry) throw new Error('unknown api: ' + method);
  const [action, keys] = entry;
  const body = {};
  keys.forEach((k, i) => { body[k] = args[i]; });
  const r = await fetch('/api/cloud/' + action, {
    method: 'POST', headers: {
      'Content-Type': 'application/json',
      'X-WD-Wireless-Tools': '1',
    },
    body: JSON.stringify(body),
  });
  return await r.json();
}

const _ops = new Map();
const _opOrder = [];
let _deckPollTimer = null;
let _deckTickTimer = null;
let _postOpRefreshTimer = null;
const _UNDO_WINDOW_MS = 60_000;
const _DONE_LINGER_MS = 8_000;
const _POST_OP_REFRESH_MS = 400;

function _scheduleOpRefresh() {
  if (_postOpRefreshTimer) clearTimeout(_postOpRefreshTimer);
  _postOpRefreshTimer = setTimeout(() => {
    _postOpRefreshTimer = null;

    /* His action, so it lands on screen. Quiet - no "Loading…" flash over a
       list he is reading - but not queued behind the bar that exists for polls
       he did not ask for. */
    if (typeof refreshData === 'function') refreshData(true, { background: false });
  }, _POST_OP_REFRESH_MS);
}

function newOpId() {
  return 'op-' + Math.random().toString(36).slice(2, 12);
}

function _deckEl() { return document.getElementById('opsDeck'); }
function _deckBody() { return document.getElementById('opsDeckBody'); }

function _opIcon(op) {
  if (op.status === 'running')   return '↻';
  if (op.status === 'done')      return '✓';
  if (op.status === 'failed')    return '⚠';
  if (op.status === 'cancelled') return '⊘';
  return '⏸';
}
function _opActionsHtml(op) {
  const btns = [];
  if (op.status === 'queued') {
    btns.push(`<button class="op-btn" data-action="call" data-fn="opCancelQueued" data-arg="${a(op.id)}" title="Take this out of the queue before it runs">Remove</button>`);
  }
  /* **Opt-in, not opt-out.** Nothing forwards the cancel flag to the request
     and Ekahau has no cancel for an upload or a delete, so a running cloud
     write finishes whatever this button does. Offered by default, it told him
     an irreversible operation had been called off while the old cloud project
     was already gone - the worst version of a control that does nothing.

     Queued work is genuinely removable and still says so, above. An operation
     that can really be stopped says `cancelable: true` and stops. */
  if (op.status === 'running' && op.cancelable === true) {
    btns.push(`<button class="op-btn" data-action="call" data-fn="opCancel" data-arg="${a(op.id)}">Cancel</button>`);
  }
  if (op.status === 'failed' && op.retryFn) {
    btns.push(`<button class="op-btn primary" data-action="call" data-fn="opRetry" data-arg="${a(op.id)}">Retry</button>`);
  }
  if (op.status === 'done' && op.undoable && op.undoFn && Date.now() < op.undoExpiresAt) {
    const secLeft = Math.max(0, Math.ceil((op.undoExpiresAt - Date.now()) / 1000));
    btns.push(`<button class="op-btn primary" data-action="call" data-fn="opUndo" data-arg="${a(op.id)}">Undo</button><span class="op-undo-timer">${secLeft}s</span>`);
  }
  if (op.status === 'done' || op.status === 'failed' || op.status === 'cancelled') {
    btns.push(`<button class="op-btn" data-action="call" data-fn="_opRemove" data-arg="${a(op.id)}" title="Dismiss">&times;</button>`);
  }
  return btns.join('');
}

function _titleForStatus(op) {
  const t = op.title || 'Working…';
  if (op.status === 'running' || op.status === 'queued') return t;
  const inflections = [
    [/^Renaming /, 'Renamed '],
    [/^Moving /, 'Moved '],
    [/^Downloading /, 'Downloaded '],
    [/^Uploading /, 'Uploaded '],
    [/^Deleting /, 'Deleted '],
    [/^Merging /, 'Merged '],
    [/^Creating /, 'Created '],
    [/^Undo: /, 'Undid: '],
  ];
  if (op.status === 'done') {
    for (const [re, sub] of inflections) if (re.test(t)) return t.replace(re, sub);
    return t;
  }
  if (op.status === 'failed') {

    const failMap = [
      [/^Renaming /, 'Failed to rename '],
      [/^Moving /,   'Failed to move '],
      [/^Downloading /, 'Failed to download '],
      [/^Uploading /,   'Failed to upload '],
      [/^Deleting /, 'Failed to delete '],
      [/^Merging /,  'Failed to merge '],
      [/^Creating /, 'Failed to create '],
      [/^Undo: /,    'Undo failed: '],
    ];
    for (const [re, sub] of failMap) if (re.test(t)) return t.replace(re, sub);
    return 'Failed: ' + t;
  }
  if (op.status === 'cancelled') {
    const cancelMap = [
      [/^Renaming /, 'Cancelled rename: '],
      [/^Moving /,   'Cancelled move: '],
      [/^Downloading /, 'Cancelled download: '],
      [/^Uploading /,   'Cancelled upload: '],
    ];
    for (const [re, sub] of cancelMap) if (re.test(t)) return t.replace(re, sub);
    return 'Cancelled: ' + t;
  }
  return t;
}
function _opCardHtml(op) {
  const isIndeterminate = op.status === 'running' && (op.progress == null || op.progress === 0);
  const pct = Math.max(0, Math.min(100, op.progress || 0));
  const showBar = op.status === 'running' || op.status === 'queued';
  /* A waiting item says where it is in the line. "Waiting..." on four cards
     at once tells him nothing about which is next; "2 ahead" does, and it
     renumbers itself when something ahead is removed. */
  const ahead = op.status === 'queued' ? _opQueuePosition(op.id) - 1 : 0;
  const waitText = ahead > 0
    ? `Waiting — ${ahead} ahead`
    : (op.status === 'queued' ? 'Waiting — next' : op.stage);
  const stageLine = op.status === 'failed' && op.error
    ? `<div class="op-stage err">${e(op.error)}</div>`
    : (waitText ? `<div class="op-stage">${e(waitText)}</div>` : '');
  return `
    <div class="op-card status-${op.status}" data-op-id="${op.id}">
      <span class="op-icon">${_opIcon(op)}</span>
      <div class="op-mid">
        <div class="op-title">${e(_titleForStatus(op))}</div>
        ${stageLine}
        ${showBar ? `<div class="op-bar"><div class="op-bar-fill${isIndeterminate ? ' indeterminate' : ''}"${isIndeterminate ? '' : ` style="--op-progress:${pct}%"`}></div></div>` : ''}
      </div>
      <div class="op-actions">${_opActionsHtml(op)}</div>
    </div>`;
}
function _deckRender() {
  const deck = _deckEl();
  const body = _deckBody();
  if (!deck || !body) return;
  const ops = _opOrder.map(id => _ops.get(id)).filter(Boolean);
  if (!ops.length) {
    deck.dataset.state = 'hidden';
    return;
  }

  if (deck.dataset.state === 'hidden') deck.dataset.state = 'expanded';

  const running = ops.filter(o => o.status === 'running').length;
  const queued  = ops.filter(o => o.status === 'queued').length;
  const done    = ops.filter(o => o.status === 'done').length;
  const failed  = ops.filter(o => o.status === 'failed').length;
  const parts = [];
  if (running) parts.push(`${running} running`);
  if (queued)  parts.push(`${queued} queued`);
  if (done)    parts.push(`✓ ${done}`);
  if (failed)  parts.push(`⚠ ${failed}`);
  document.getElementById('opsDeckSummary').textContent =
    parts.length ? parts.join(' · ') : `${ops.length} operations`;

  body.innerHTML = ops.slice().reverse().map(_opCardHtml).join('');
}
function _deckToggle() {
  const deck = _deckEl();
  if (!deck) return;
  if (deck.dataset.state === 'hidden') return;
  deck.dataset.state = deck.dataset.state === 'collapsed' ? 'expanded' : 'collapsed';
}
function _deckHide() {
  const deck = _deckEl();
  if (deck) deck.dataset.state = 'hidden';
}
function _deckClearDone() {
  for (const id of [..._opOrder]) {
    const op = _ops.get(id);
    if (!op) continue;
    if (op.status === 'done' || op.status === 'failed' || op.status === 'cancelled') {
      _opRemove(id);
    }
  }

  if (_verifyFailedPairs.size) {
    _verifyFailedPairs.clear();
    if (typeof renderRows === 'function') renderRows();
  }
}

const _verifyFailedPairs = new Set();

function _verifyFailedKey(cloudId, localPath) {
  return String(cloudId || '') + '||' + String(localPath || '').replace(/\\/g, '/');
}
function _verifyFailedClass(r) {
  if (!r || !r.cloud || !r.local) return '';
  return _verifyFailedPairs.has(_verifyFailedKey(r.cloud.id, r.local.path)) ? ' verify-failed' : '';
}
function _opRemove(id) {
  /* Dismissing something that has not started yet has to take it out of the
     queue, not merely off the screen - otherwise its turn still arrives and it
     runs after he has told it not to. */
  const op = _ops.get(id);
  const pendingIdx = _opPending.indexOf(id);
  if (pendingIdx >= 0) _opPending.splice(pendingIdx, 1);
  if (op && op.status === 'queued' && op._release) {
    op.status = 'cancelled';
    const release = op._release;
    op._release = null;
    release();
  }
  _ops.delete(id);
  const idx = _opOrder.indexOf(id);
  if (idx >= 0) _opOrder.splice(idx, 1);
  _deckRender();
}

/* Cancelling a queued item is the same as dismissing it: it has not started,
   so there is nothing to interrupt and nothing to undo. */
function opCancelQueued(id) { _opRemove(id); }

function _ensureDeckTick() {
  if (_deckTickTimer) return;
  _deckTickTimer = setInterval(() => {
    let changed = false;
    const now = Date.now();
    for (const [id, op] of [..._ops.entries()]) {
      if (op.status === 'done') {
        if (op.undoable && op.undoFn) {
          if (now >= op.undoExpiresAt) {

            op.undoable = false;
            op.undoFn = null;
            op.finishedAt = op.finishedAt || now;
            changed = true;
          } else changed = true;
        } else if (op.finishedAt && now - op.finishedAt > _DONE_LINGER_MS) {
          _opRemove(id);
          changed = true;
        }
      }
    }
    if (changed) _deckRender();
    if (_ops.size === 0) {
      clearInterval(_deckTickTimer);
      _deckTickTimer = null;
    }
  }, 1000);
}

function _ensureDeckPoll() {
  if (_deckPollTimer) return;
  _deckPollTimer = setInterval(async () => {
    const running = _opOrder
      .map(id => _ops.get(id))
      .filter(o => o && o.status === 'running' && o.pollBackend);
    if (!running.length) {
      clearInterval(_deckPollTimer);
      _deckPollTimer = null;
      return;
    }
    let changed = false;
    for (const op of running) {
      try {
        const r = await fetch('/api/cloud/progress?id=' + encodeURIComponent(op.id));
        const p = await r.json();
        if (p && typeof p.current === 'number' && p.total) {
          const pct = Math.round(100 * p.current / p.total);
          if (pct !== op.progress) {
            op.progress = pct; changed = true; op.lastSignalAt = Date.now();
          }
        }
        if (p && p.message && p.message !== op.stage) {
          op.stage = p.message; changed = true; op.lastSignalAt = Date.now();
        }
      } catch (e) {  }
    }
    if (changed) _deckRender();
  }, 250);
}

/* One at a time, in the order the clicks arrived.

   `opEnqueue` used to start work the instant it was called, so clicking four
   renames in four seconds sent four concurrent writes to Ekahau Cloud and they
   landed in whatever order the network chose. The deck said "4 running", which
   was true and was not what anybody wanted.

   Concurrency is 1 on purpose. Every operation in this deck writes to a real
   project - rename, replace, delete, upload - and overlapping two of those is
   not throughput, it is a race. Ordered and boring is the requirement.

   Raising this above 1 would also break the ordering guarantee callers already
   rely on: bulk sync enqueues a download and then the rename that follows it,
   and those must not overlap. */
const OP_MAX_CONCURRENT = 1;
const _opPending = [];
let _opActive = 0;

function _opPump() {
  while (_opActive < OP_MAX_CONCURRENT && _opPending.length) {
    const id = _opPending.shift();
    const op = _ops.get(id);
    // Removed, or cancelled, while it sat in the queue. Skip it and take the
    // next: a dismissed item must not come back to life when its turn arrives.
    if (!op || op.status !== 'queued' || !op._release) continue;
    _opActive++;
    /* Flip to running here rather than letting the op do it when its
       continuation is scheduled. Otherwise there is a microtask in which the
       thing that has just been handed the slot still renders as "Waiting -
       next", which is a state that is never true. */
    op.status = 'running';
    op.startedAt = Date.now();
    op.lastSignalAt = op.startedAt;
    op.stage = 'Starting…';
    const release = op._release;
    op._release = null;
    release();
    return;
  }
}

/* How many are ahead of this one, for the card to show. Counted off the live
   queue rather than stored, so removing something renumbers the rest. */
function _opQueuePosition(id) {
  const i = _opPending.indexOf(id);
  return i < 0 ? 0 : i + 1;
}

/* A failed operation shows its reason on a card in the corner and nowhere
   else, so it is written to the log beside the toasts. `typeof` for the probes
   that slice the queue out on its own. */
function _logOpFailure(op) {
  if (typeof WD !== 'undefined' && WD.logNotice) {
    WD.logNotice('error', op.title + ': ' + op.error);
  }
}

function opEnqueue(spec) {
  const id = newOpId();
  const op = {
    id,
    title: spec.title || 'Working…',
    sub: spec.sub || '',
    type: spec.type || 'op',
    status: 'queued',
    progress: null,
    stage: 'Waiting…',
    error: null,
    undoable: !!spec.undoable,
    undoFn: spec.undoFn || null,
    retryFn: spec.retryFn || null,
    pollBackend: spec.pollBackend !== false,
    //: Opt in, not opt out. Every caller left this at its default and none of
    //: them read the flag, so every running upload, replace and cloud delete
    //: offered a Cancel that stopped nothing - see `_opActionsHtml`.
    cancelable: spec.cancelable === true,
    cancelFlag: { aborted: false },
    startedAt: null,
    finishedAt: null,
    undoExpiresAt: 0,
    //: The row this work marks as busy, and when the backend last reported
    //: anything about it. The row's "taking longer" clock reads both.
    busyKey: spec.busyRow ? _rowKey(spec.busyRow.cloudId, spec.busyRow.localPath) : '',
    lastSignalAt: null,
    _run: spec.run,
  };
  _ops.set(id, op);
  _opOrder.push(id);
  _opPending.push(id);

  // The gate this op waits behind. `_opPump` releases it when a slot frees.
  let release;
  const myTurn = new Promise(res => { release = res; });
  op._release = release;

  _deckRender();
  _ensureDeckTick();

  const promise = (async () => {
    await myTurn;
    /* Dismissed while it sat in the queue. Settle rather than run, so a caller
       awaiting this op is not left hanging on work that will never happen. */
    if (op.status !== 'running') {
      return { cancelled: true };
    }
    if (op.pollBackend) _ensureDeckPoll();
    /* The row's "taking longer than expected" clock starts when the work
       starts, not when it was queued.

       Callers mark the row busy and then enqueue, and only one op runs at a
       time - so during a bulk run the rows behind the first hit their own
       30-second ceiling while still waiting their turn, each one clearing its
       mark and toasting that it had taken too long, about work that had not
       begun and would go on to succeed. Twenty-nine rows, roughly two dozen
       error toasts. Re-marking here restarts the clock at the only moment
       that means anything. */
    if (spec.busyRow && typeof _setRowBusy === 'function') {
      _setRowBusy(spec.busyRow.cloudId, spec.busyRow.localPath,
                  spec.busyRow.label);
    }
    _deckRender();
    try {
      const result = await spec.run(id, op.cancelFlag);

      if (result && result.error) {
        op.status = 'failed';
        op.error = result.error;
        _logOpFailure(op);
        op.finishedAt = Date.now();
        _deckRender();
        _scheduleOpRefresh();
        return result;
      }
      /* **A run that returned did its work.** The upload happened, the
         project was deleted, the file was written. This read the cancel flag
         *after* awaiting the run, so setting it mid-flight relabelled
         completed, irreversible work as "Cancelled" - and the run body had
         already toasted that the old cloud copy was removed. The card and the
         toast disagreed, and the card was the one that was wrong.

         A genuine cancellation stops the work, and stopping it means the run
         throws; that is the `catch` below, which is where `cancelled` belongs
         once any operation can honour it. */
      op.status = 'done';
      op.progress = 100;
      op.stage = 'Done';
      op.finishedAt = Date.now();
      if (op.undoable && op.undoFn && op.status === 'done') {
        op.undoExpiresAt = Date.now() + _UNDO_WINDOW_MS;
      }
      _deckRender();
      _scheduleOpRefresh();
      return result;
    } catch (err) {
      /* Work that was genuinely stopped did not fail - it was stopped, and
         saying "Failed" about it would be its own small lie. Only an op that
         opted in to being cancellable can get here this way. */
      const stopped = op.cancelFlag.aborted && op.cancelable === true;
      op.status = stopped ? 'cancelled' : 'failed';
      op.stage = stopped ? 'Cancelled' : op.stage;
      op.error = stopped ? '' : ((err && err.message) || String(err) || 'Failed');
      if (!stopped) _logOpFailure(op);
      op.finishedAt = Date.now();
      _deckRender();
      _scheduleOpRefresh();
      throw err;
    } finally {
      /* Always, including the throw above. One failed item must not strand the
         rest of the queue - that is the same mistake as the all-or-nothing
         pass that threw away finished work because a later step refused. */
      _opActive--;
      _opPump();
    }
  })();
  _opPump();
  return { id, promise };
}

function opCancel(id) {
  const op = _ops.get(id);
  if (!op || op.status !== 'running') return;
  /* Only an operation that said it can be stopped may claim to be stopping.
     Setting the flag on anything else changed nothing except the label. */
  if (op.cancelable !== true) return;
  op.cancelFlag.aborted = true;
  op.stage = 'Cancelling…';
  _deckRender();
}

/* Nothing supplies `undoFn` today - every `opEnqueue` call site passes
   `undoable: false` - so this cannot currently be reached. It is left in
   place rather than deleted because the deck is built around it, and the
   expiry re-check below is the part that would have been wrong the first time
   something wired it up: `_opActionsHtml` only draws the button while
   `Date.now() < op.undoExpiresAt`, and the card is redrawn once a second, so
   a click landing in the second after the window closes used to run the undo
   anyway. The button's own condition is the one that has to hold. */
async function opUndo(id) {
  const op = _ops.get(id);
  if (!op || !op.undoable || !op.undoFn) return;
  if (op.undoExpiresAt && Date.now() >= op.undoExpiresAt) {
    op.undoable = false;
    op.undoFn = null;
    _deckRender();
    return;
  }
  const fn = op.undoFn;
  const title = 'Undo: ' + op.title;

  op.undoable = false;
  op.undoFn = null;
  _deckRender();
  opEnqueue({ title, type: 'undo', undoable: false, pollBackend: false, run: async () => fn() });
}

async function opRetry(id) {
  const op = _ops.get(id);
  if (!op || !op.retryFn) return;
  const fn = op.retryFn;
  const title = op.title;
  _opRemove(id);
  opEnqueue({ title, type: op.type, run: async (newId, flag) => fn(newId, flag) });
}

async function runWithProgress(opts, fn) {
  const { promise } = opEnqueue({
    title: opts.title,
    sub: opts.subtitle,
    type: opts.type || 'work',
    pollBackend: true,
    run: (opId) => fn(opId),
  });
  return promise;
}

function setAuthState(s) {
  document.getElementById('authChecking').style.display = s === 'checking' ? '' : 'none';
  document.getElementById('authLogin').hidden = s !== 'login';
  document.getElementById('authWaiting').hidden = s !== 'waiting';
}
async function startAuth() {
  setAuthState('checking');
  try {
    let s = await pyApi('get_status');
    const remembered = rememberedProjectDirectory();
    // The server's folder is the setting. The browser's copy only fills in a
    // server that has none, which is a first run or a settings reset. It used
    // to overwrite the server whenever the two differed, so a folder changed
    // in Settings was silently put back to the old one at the next start.
    if (remembered && !s.outputDir) {
      const restored = await pyApi('set_folder', remembered);
      if (restored && restored.path) s = { ...s, outputDir: restored.path };
      else forgetRememberedProjectDirectory();
    } else if (s.outputDir && remembered !== s.outputDir) {
      rememberProjectDirectory(s.outputDir);
    }
    if (s.connected) { showApp(s.email); return; }
  } catch (e) {}
  setAuthState('login');
}

function rememberedProjectDirectory() {
  try { return localStorage.getItem(PROJECT_DIR_STORAGE_KEY) || ''; } catch (e) { return ''; }
}
function rememberProjectDirectory(path) {
  if (!path) return;
  try { localStorage.setItem(PROJECT_DIR_STORAGE_KEY, path); } catch (e) {}
}
function forgetRememberedProjectDirectory() {
  try { localStorage.removeItem(PROJECT_DIR_STORAGE_KEY); } catch (e) {}
}
/* Waiting for the browser sign-in. One poll at a time, never two:

   * It used to be a `setInterval` of three seconds around an `await`, so a
     check that took longer than that - four browsers' cookie files read and
     each session tried against Ekahau, up to 15 seconds apiece - was joined
     by the next, and the next. Clicking the button again added a second
     interval that nothing would ever stop. Each tick now starts after the
     last one finished.
   * It swallowed every failure and said nothing, so "logged in, still not
     found" looked identical to "not logged in". After a short wait the
     screen now says what the last look found, browser by browser.
   * Coming back to this tab checks at once, and there is a button for it:
     the browser writes its cookies to disk a little after the page has
     them, and nobody should have to wait out the interval to learn that. */
const LOGIN_POLL_MS = 2000;
const LOGIN_SAY_AFTER_MS = 12000;
const LOGIN_GIVE_UP_MS = 10 * 60 * 1000;
let _loginPoll = null;

function stopLoginPoll() {
  if (!_loginPoll) return;
  _loginPoll.stopped = true;
  clearTimeout(_loginPoll.timer);
  _loginPoll = null;
}

function _setLoginWaitDetail(text) {
  const el = document.getElementById('authWaitingDetail');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
}

async function _loginTick(poll) {
  if (poll.stopped || poll.busy) return;
  poll.busy = true;
  let s = null, failed = '';
  try {
    s = await pyApi('get_status');
  } catch (e) {
    failed = 'The tool’s own server did not answer.';
  }
  poll.busy = false;
  if (poll.stopped) return;
  if (s && s.connected) {
    stopLoginPoll();
    showApp(s.email);
    return;
  }
  const waited = Date.now() - poll.started;
  if (waited >= LOGIN_GIVE_UP_MS) {
    stopLoginPoll();
    setAuthState('login');
    toast('No Ekahau Cloud sign-in was found after 10 minutes. Log in again when you are ready.', 'error');
    return;
  }
  if (waited >= LOGIN_SAY_AFTER_MS) {
    const found = failed || (s && s.detail) || '';
    _setLoginWaitDetail(found
      ? 'Not found yet — ' + found + '. Still checking.'
      : 'Not found yet. Still checking.');
  }
  poll.timer = setTimeout(() => _loginTick(poll), LOGIN_POLL_MS);
}

function checkLoginNow() {
  if (!_loginPoll) return;
  clearTimeout(_loginPoll.timer);
  _loginTick(_loginPoll);
}

function cancelLogin() {
  stopLoginPoll();
  setAuthState('login');
}

async function openEkahauLogin() {
  stopLoginPoll();
  _setLoginWaitDetail('');
  setAuthState('waiting');
  const poll = { stopped: false, busy: false, timer: null, started: Date.now() };
  _loginPoll = poll;
  let opened = null;
  try { opened = await pyApi('open_ekahau_login'); } catch (e) {}
  if (opened && opened.error) {
    toast('The browser could not be opened: ' + opened.error, 'error');
  }
  poll.timer = setTimeout(() => _loginTick(poll), LOGIN_POLL_MS);
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('focus', () => { if (_loginPoll) checkLoginNow(); });
}

async function forgetCloudLogin() {
  if (!confirm('Forget the saved Ekahau Cloud login on this computer?\n\nYou can reconnect at any time using your browser.')) return;
  const result = await pyApi('forget_login');
  if (result.error) {
    toast(result.error, 'error');
    return;
  }
  backToSignIn();
}

/* The sign-in screen, from wherever he was. Used by Forget login and by a
   listing that comes back `sessionExpired`: an expired cookie used to leave
   him on an empty list under a raw "401 Client Error" toast, with Live
   polling the same dead session every 30 seconds and nothing on screen that
   would fix it. */
function backToSignIn(msg) {
  stopLoginPoll();
  stopLive();
  data = null;
  dupData = null;
  _drawnData = null;
  _drawnFingerprint = '';
  document.getElementById('appScreen').style.display = 'none';
  document.getElementById('setupScreen').hidden = true;
  document.getElementById('loginScreen').style.display = '';
  setAuthState('login');
  if (msg) toast(msg, 'error');
}

async function showApp(email) {
  const status = await pyApi('get_status');
  _outputDir = status.outputDir || '';
  rememberProjectDirectory(_outputDir);
  if (!status.outputDir) {
    document.getElementById('loginScreen').style.display = 'none';
    document.getElementById('setupScreen').hidden = false;
    document.getElementById('setupEmail').textContent = email || '';
    return;
  }
  goToDashboard(email);
}
async function goToDashboard(email) {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('setupScreen').hidden = true;
  document.getElementById('appScreen').style.display = 'flex';
  document.getElementById('userEmail').textContent = email || 'Connected';
  // Before the first listing is drawn, not after, or the page shows
  // everything and then hides half of it a moment later.
  await loadDefaultOwnerFilter();
  await loadTreeOpenMode();
  // Same reason: the merge rule and refresh interval have to be the saved ones
  // before anything can act on them.
  await loadCloudPrefs();
  syncOwnerToggle();
  _syncTabUI(currentTab);
  refreshData();
  if (liveWanted()) startLive();
}

// Backed by settings.json, loaded once at login by loadCloudPrefs().
function liveMs() { return _liveMs; }
let liveTimer = null;
let liveCountdown = 0;

function liveWanted() { try { return localStorage.getItem('wd-live') !== 'off'; } catch (e) { return true; } }
function applyLiveUI() {
  const b = document.getElementById('liveBtn');
  if (!b) return;
  const on = liveTimer !== null;
  if (on) {
    /* A tick that finds him busy skips the poll and starts over, so a
       countdown that runs to zero and does nothing looked like a broken Live.
       Say it is held, and why it would be. */
    b.textContent = liveBusy() ? 'Live · paused' : `Live ● ${liveCountdown}s`;
  } else {
    b.textContent = 'Live';
  }
  b.classList.toggle('live-on', on);
}
function startLive() {
  if (!liveTimer) {
    liveCountdown = liveMs() / 1000;
    liveTimer = setInterval(liveTick, 1000);
  }
  applyLiveUI();
}
function stopLive() { if (liveTimer) { clearInterval(liveTimer); liveTimer = null; } applyLiveUI(); }
function toggleLive() {
  if (liveTimer) {
    stopLive(); try { localStorage.setItem('wd-live', 'off'); } catch (e) {}
  } else {
    startLive(); try { localStorage.setItem('wd-live', 'on'); } catch (e) {}
    toast(`Live on — re-pulls from Ekahau Cloud every ${liveMs()/1000}s while idle`, 'info');
  }
}
function liveBusy() {
  if (document.querySelector('.modal-overlay.active')) return true;
  if (selected.size > 0) return true;
  //: The Duplicates tab's ticks live in the DOM, not in `selected`, so a
  //: refresh redrew the clusters and cleared them under him.
  if (document.querySelector('.dup-item-check:checked')) return true;
  const sb = document.getElementById('searchBox');
  if (sb && document.activeElement === sb && sb.value) return true;
  return false;
}
function liveTick() {
  liveCountdown--;
  if (liveCountdown <= 0) {
    liveCountdown = liveMs() / 1000;
    if (!liveBusy()) refreshData(true);
  }
  applyLiveUI();
}
async function setupPickFolder() {
  try {
    const r = await pyApi('pick_folder');
    if (r.path) {
      document.getElementById('setupFolderPath').textContent = r.path;
      document.getElementById('setupFolderPath').hidden = false;
      document.getElementById('setupContinueBtn').hidden = false;
    }
  } catch (err) { toast(err.message, 'error'); }
}
async function setupContinue() { const s = await pyApi('get_status'); goToDashboard(s.email); }
function setupSkip() { goToDashboard(document.getElementById('setupEmail').textContent); }

function lastFilesKind() {
  try { return localStorage.getItem('wd-files-kind') || 'sites'; } catch (e) { return 'sites'; }
}
/* The tabs that are not the cloud/local file lists. Both of them hide the
   owner toggle, the site controls and the cloud-shaped filters, so asking the
   question once is what keeps a third tab from being added to four of the six
   places that care and missed by the other two. */
function isLocalOnlyTab(kind) { return kind === 'duplicates'; }

function _syncTabUI(kind) {
  document.getElementById('tabFilesGroup').classList.toggle('active', !isLocalOnlyTab(kind));
  document.getElementById('viewTreeBtn').classList.toggle('active', kind === 'sites');
  document.getElementById('viewFlatBtn').classList.toggle('active', kind === 'projects');
  document.getElementById('tabDuplicates').classList.toggle('active', kind === 'duplicates');
  document.getElementById('addNewBtn').style.display = kind === 'sites' ? '' : 'none';
  document.getElementById('expandAllBtn').hidden = kind !== 'sites';
  document.getElementById('collapseAllBtn').hidden = kind !== 'sites';
  const ownerEl = document.getElementById('ownerToggle');
  if (ownerEl) ownerEl.hidden = isLocalOnlyTab(kind);
  renderOwnerFilterNotice();

  /* And the A-Z rail, which indexes site names. Neither of these two tabs
     draws through `renderRows` on the way in - each goes straight to its own
     renderer - so the rail the ledger put up stayed up, twenty-six letters
     over a list that none of them selects. */
  //: The row, not the rail: Expand and Collapse live on the same line, and
  //: hiding only the letters would leave an empty bordered strip behind.
  const jump = document.getElementById('jumpRow');
  if (jump && isLocalOnlyTab(kind)) jump.style.display = 'none';

  const dupTbBtn = document.getElementById('dupDeleteAllToolbarBtn');
  if (dupTbBtn && kind !== 'duplicates') dupTbBtn.hidden = true;
  _markActiveFilter();
}
function switchTab(kind) {
  /* No argument means the Files group header, which re-opens whichever of
     sites/projects was last used. The markup used to say
     `switchTab(lastFilesKind())`, which is a function call in an attribute -
     exactly what a policy without 'unsafe-inline' forbids. The default lives
     here now, where it can be read. */
  if (!kind) kind = lastFilesKind();
  if (kind === currentTab) return;
  currentTab = kind;
  if (kind === 'sites' || kind === 'projects') {
    try { localStorage.setItem('wd-files-kind', kind); } catch (e) {}
  }
  /* A filter chosen on the tab you are leaving does not mean anything on the
     one you are arriving at, and `updateDashboard` hides the chip rather than
     clearing it - so it would go on filtering invisibly. */
  if (activeFilter.indexOf('dup-') === 0 && kind !== 'duplicates') activeFilter = 'all';
  _syncTabUI(kind);
  refreshData();
}

function expandAllSites() {
  collapsed.clear();
  _treeVisit().all = 'open';
  _treeMarkAllSeen();
  renderRows();
}

/* The sites this visit to the tab has already decided about, and whether
   Expand all or Collapse all is in force.

   The list opens site-first, and each site is decided once per visit - not
   once per data set. Keyed by data set, as it was, two things went wrong:
   Expand all cleared the record, so the refresh after his next action closed
   every site again; and any action that changed a count made a "new" data
   set, which shut the sites he had opened by hand. Now a site is decided the
   first time it is seen, Expand all and Collapse all hold until he leaves
   the tab, and a site that appears later follows whichever is in force. */
let _treeClosedFor = null;

function _treeVisit() {
  if (!_treeClosedFor || _treeClosedFor.tab !== currentTab) {
    _treeClosedFor = { tab: currentTab, seen: new Set(), all: '' };
  }
  return _treeClosedFor;
}

function _treeSiteKeys() {
  const keys = [];
  if (!data) return keys;
  (data.matched || []).forEach(p => keys.push('site:' + p.cloud.id));
  (data.cloudOnly || []).forEach(s => keys.push('site:' + s.id));
  (data.localOnly || []).forEach(f => keys.push('folder:' + f.path));
  return keys;
}

function _treeMarkAllSeen() {
  const visit = _treeVisit();
  _treeSiteKeys().forEach(k => visit.seen.add(k));
}

function closeSitesOnFirstSight() {
  if (!data) return;
  if (!_treeClosedFor || _treeClosedFor.tab !== currentTab) {
    _treeClosedFor = { tab: currentTab, seen: new Set(), all: '' };
  }
  const visit = _treeClosedFor;

  /* A site that wants something opens; a site that is finished stays shut.

     Closing all of them made the page open on a list of names rather than on
     his work - "at least before I understood what was going on even if it was
     ugly" - and the digest line does not make up for it: "2 need a decision"
     says a site is worth opening, not what is inside it.

     Opening all of them is the wall the site-first change was for. So the
     split is by whether there is anything to do: the first thing on screen is
     the work that wants him, and the sites with nothing to say keep quiet.
     Expand all and Collapse all still override this. */
  const wantsHim = (children) => {
    const d = siteDigest(children);
    return !!d && (d.attention > 0 || d.unpaired > 0);
  };
  const shut = (key, children) => {
    if (visit.seen.has(key)) return;        // decided already, this visit
    visit.seen.add(key);
    if (visit.all === 'open') return;
    if (visit.all === 'shut') { collapsed.add(key); return; }
    //: His choice, and `attention` is only one of the three.
    if (_treeOpenMode === 'all') return;
    if (_treeOpenMode === 'none' || !wantsHim(children)) collapsed.add(key);
  };
  (data.matched || []).forEach(p => shut('site:' + p.cloud.id,
    (p.cloud && p.cloud.children) || (p.local && p.local.children)));
  (data.cloudOnly || []).forEach(s => shut('site:' + s.id, s.children));
  (data.localOnly || []).forEach(f => shut('folder:' + f.path, f.children));
}
function collapseAllSites() {
  if (!data) return;
  _treeVisit().all = 'shut';
  _treeMarkAllSeen();
  _treeSiteKeys().forEach(k => collapsed.add(k));
  renderRows();
}

/* `silent` means "do not flash Loading…". It has never meant "this is a
   background poll", and since v2.119.0 the difference matters: a background
   poll queues behind the changed-since-drawn bar instead of redrawing.

   An action's own follow-up refresh is not a poll - he pressed the button, and
   the result of pressing it should not need a second click to appear. So the
   two are separate now: `quiet` suppresses the flicker, `background` decides
   whether he is asked. */
function refreshData(silent, opts) {
  const background = opts ? !!opts.background : !!silent;
  if (!silent) {
    clearSelection();
    /* He asked for the list again, so rows he answered last time go back to
       being ordinary rows. Deliberately not done on a silent refresh: the
       live poll and the refresh that follows his own comparison both come
       through here, and clearing on those would take the row away 400ms
       after the answer appeared - which is the complaint. */
    forgetAnsweredHere();
    restartDataVerify();
    document.getElementById('rowsContainer').innerHTML = '<div class="empty-msg">Loading…</div>';
  }
  const tab = currentTab;
  if (tab === 'duplicates') {
    pyApi('get_duplicates')
      .then(d => onDuplicates(tab, JSON.stringify(d)))
      .catch(err => { if (!silent) toast('Load failed: ' + err.message, 'error'); });
  } else {
    const seq = ++_dataSeq;
    if (!background) _dataSeqAsked = seq;
    pyApi('get_data', tab)
      .then(d => {
        /* Answers can arrive out of order: two actions finishing close
           together each ask for the list, and the first, slower listing
           landed last and drew the list as it was before the second. An
           answer older than one already applied is dropped. A newer
           background answer stands in for an older one he asked for, so his
           action's result still lands on screen rather than behind the bar. */
        if (seq < _dataSeqApplied) return;
        const owed = _dataSeqAsked > _dataSeqApplied && _dataSeqAsked <= seq;
        _dataSeqApplied = seq;
        onData(tab, JSON.stringify(d), { background: background && !owed });
      })
      .catch(err => { if (!silent) toast('Load failed: ' + err.message, 'error'); });

    refreshDupIndex();
  }
}

/* `get_data` requests in the order they were sent: the newest sent, the
   newest applied, and the newest one he asked for (not a background poll). */
let _dataSeq = 0;
let _dataSeqApplied = 0;
let _dataSeqAsked = 0;

/* What the last background poll found and has not been allowed to apply. */
let _pendingData = null;

/* Everything the list actually draws from, as one comparable string.

   The whole payload is not usable for this: `get_data` returns fresh
   timestamps and re-derived ids on every call, so comparing it raw reports a
   change every nine seconds and the bar never goes away. What matters is what
   he would see differently. */
function _viewFingerprint(d) {
  if (!d) return '';
  const sig = [];
  /* What a row shows about one side, not only which row it is.

     This signed ids and paths alone, so a project saved again from Ekahau -
     same id, newer date, different size - compared as "nothing changed": the
     poll finished without raising the bar, the counter ran to zero and
     started over, and the list stayed as it was until F5. Name, modified
     date, size and owner are all stable between two polls of unchanged data
     (they are Ekahau's own `history.modifiedAt` and the file on disk), so
     they can be compared. */
  const side = (x) => !x ? '' : '|' + (x.name || '') + '|' + (x.mtime || 0)
    + '|' + (x.size || 0) + '|' + (x.owner || '');
  const pair = (p) => (p.cloud && p.cloud.id) + '|' + (p.local && p.local.path)
    + '|' + (p.namesDiffer ? 'n' : '') + '|' + (p.staleness || '')
    + '|' + (p.matchType || '') + side(p.cloud) + side(p.local);
  const kids = (c) => {
    if (!c) return;
    (c.matched || []).forEach(p => sig.push('m' + pair(p)));
    (c.cloudOnly || []).forEach(x => sig.push('c' + x.id + side(x)));
    (c.localOnly || []).forEach(x => sig.push('l' + x.path + side(x)));
    (c.heldBack || []).forEach(h => sig.push('h' + (h.cloud && h.cloud.id)
      + '|' + (h.local && h.local.path)));
  };
  (d.matched || []).forEach(p => { sig.push('M' + pair(p));
    kids((p.cloud && p.cloud.children) || (p.local && p.local.children)); });
  (d.cloudOnly || []).forEach(x => { sig.push('C' + x.id + side(x)); kids(x.children); });
  (d.localOnly || []).forEach(x => { sig.push('L' + x.path + side(x)); kids(x.children); });
  kids(d.orphans);
  (d.heldBack || []).forEach(h => sig.push('H' + (h.cloud && h.cloud.id)
    + '|' + (h.local && h.local.path)));
  return sig.join(',');
}

/* Apply what the last poll found, because he asked for it. */
function applyPendingData() {
  if (!_pendingData) return;
  const payload = _pendingData;
  _pendingData = null;
  _showRefreshBar(false);
  onData(currentTab, payload, { force: true });
}

function _showRefreshBar(on, what) {
  const el = document.getElementById('staleDataBar');
  if (!el) return;
  el.hidden = !on;
  if (on) {
    const msg = el.querySelector('.sdb-text');
    if (msg) msg.textContent = what || 'Ekahau Cloud has changed since this list was drawn.';
  }
}

function onData(kind, jsonStr, opts) {
  if (kind !== currentTab) return;
  /* Parsed into a local until it is known to be good.

     This assigned straight into `data`, and the error branch returned with
     the error object still sitting there. An error object has no `matched`,
     so every later re-render - typing in the search box, a filter chip, a row
     marking itself busy - quietly drew an empty list, while the selection bar
     went on reporting rows nobody could see. */
  let next;
  try {
    next = JSON.parse(jsonStr);
  } catch (err) { toast('Bad data payload', 'error'); return; }

  const background = !!(opts && opts.background) && !(opts && opts.force);

  if (next && next.sessionExpired) { backToSignIn(next.error); return; }
  if (next && next.error) {
    /* And a poll he did not ask for does not get to take the list away. The
       whole point of the deferred apply below is that an unrequested refresh
       never rewrites what he is reading; an unrequested one that *failed* has
       even less claim to. It says so once and leaves the list alone. */
    if (!_drawnData) {
      //: Nothing has ever been drawn, so there is nothing to keep - but an
      //: empty shape rather than the error object, so renders stay safe.
      data = { matched: [], cloudOnly: [], localOnly: [], orphans: { cloudOnly: [] } };
    }
    if (!background) {
      const el = document.getElementById('rowsContainer');
      if (el) el.innerHTML = '<div class="empty-msg">' + e(next.error) + '</div>';
      toast(next.error, 'error');
    } else if (next.error !== _lastPollError) {
      //: Once per run of the same failure. With Live on this arrives every 30
      //: seconds, and a toast that repeats itself is one he stops reading.
      toast(next.error, 'error');
    }
    _lastPollError = next.error;
    return;
  }
  _lastPollError = '';
  data = next;
  /* A poll he did not ask for does not rewrite the page.

     It arrives, it is compared against what is drawn, and if it differs it
     waits behind a bar he can press. "I was reading through them and then it
     automatically just had those files go away" is what the other behaviour
     looks like from his side - and the held-back candidates are exactly the
     thing the matcher can recompute differently between two polls. */
  //: Only when something has been drawn. After a failed first load there is
  //: nothing he is reading, and setting `data` back to the never-drawn null
  //: broke every later render.
  if (background && _drawnData) {
    const now = _viewFingerprint(data);
    if (now === _drawnFingerprint) { _pendingData = null; _showRefreshBar(false); return; }
    _pendingData = jsonStr;
    data = _drawnData;          // keep drawing what he is looking at
    _showRefreshBar(true);
    return;
  }

  _drawnData = data;
  _drawnFingerprint = _viewFingerprint(data);
  _pendingData = null;
  _showRefreshBar(false);

  /* Each step on its own, so one of them cannot cost him the others.

     v2.113.0 put a stale element id inside `updateDashboard`, which sits
     between the data arriving and the list being drawn - so a counter he
     barely looks at took the whole tool down, and the page sat on "Loading"
     with a header above it. Four releases. The list is the product; nothing
     decorative above it gets to veto drawing it. */
  _step('indexing the rows', indexRowData);
  _step('the owner filter', reconcileOwnerFilterWithData);
  _step('opening the sites that need you', closeSitesOnFirstSight);
  _step('the counters', updateDashboard);
  _step('the list', renderRows);
  _step('comparing the data', () => {
    if (typeof verifyPairData === 'function') verifyPairData(data);
  });
}

/* Run one step of the load. A step that throws is reported once and skipped;
   everything after it still runs.

   It is deliberately noisy in the console and quiet on screen: a fault that
   nothing reports is how a broken counter survived four releases, and a fault
   that shouts at him mid-job is how he stops reading them. */
let _stepFailures = new Set();
function _step(what, fn) {
  try {
    fn();
    _stepFailures.delete(what);
  } catch (err) {
    console.error('[wd] Cloud Manager could not finish ' + what + ':', err);
    if (!_stepFailures.has(what)) {
      _stepFailures.add(what);
      try {
        toast('Part of the page (' + what + ') could not be drawn — the rest '
              + 'still works. Details are in the browser console.', 'error');
      } catch (e) { /* a toast is not worth a second failure */ }
    }
  }
}

//: What is on screen, so a poll can tell whether it would change anything.
let _drawnData = null;
let _drawnFingerprint = '';
/* The last error a background poll reported, so a failure that repeats every
   30 seconds is said once rather than every tick. Cleared by the next good
   poll. */
let _lastPollError = '';

function onDuplicates(kind, jsonStr) {
  if (kind !== currentTab) return;
  let d;
  try { d = JSON.parse(jsonStr); }
  catch (err) { toast('Bad data payload', 'error'); return; }
  if (d.sessionExpired) { backToSignIn(d.error); return; }
  if (d.error) {
    document.getElementById('rowsContainer').innerHTML = '<div class="empty-msg">' + e(d.error) + '</div>';
    toast(d.error, 'error'); return;
  }
  dupData = d;

  buildDupIndexFromData(d);
  updateDashboard();
  renderDuplicates();
}

function indexRowData() {
  rowData = {};
  (data.matched || []).forEach(p => {
    //: `data.matched` is sites on the Sites tab and projects on the Projects
    //: tab, and this used to say 'sites' for both. The Local -> Cloud planner
    //: skips the ownership check for a site, so on the Projects tab every
    //: colleague's project went into the rename run and answered 403. The
    //: server sets `isDir` on both sides, and a folder is what a site is.
    const entityKind = p.local.isDir ? 'sites' : 'projects';
    rowData['p:' + p.cloud.id] = {
      kind: 'pair', cloudId: p.cloud.id, cloudName: p.cloud.name,
      localName: p.local.name, localPath: p.local.path,
      mismatch: p.namesDiffer,
      matchType: p.matchType,
      differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated,
      /* Which side is newer, and both dates, travel with the row you can
         select. They used to exist only on the render row, so Sync - which
         reads rowData - could not see that a pair needed content moved and
         silently did nothing but rename. */
      staleness: p.staleness || null,
      cloudMtime: Number(p.cloud.mtime) || 0,
      localMtime: Number(p.local.mtime) || 0,
      comparison: p.comparison || null,

      cloudOwner: (p.cloud.owner || ''),
      //: Where a download lands: the folder the server paired with this
      //: project's cloud site, where there is one - see `siteFolder`.
      siteName: p.cloud.siteFolder || p.cloud.siteName || '',
      entityKind,
    };
    // Independent per-side entries — same pattern as the ct-c:/ct-l: keys
    // nested project rows already use — so a matched site's cloud side and
    // local side can be selected (and bulk deleted) independently instead
    // of only as a single all-or-nothing pair.
    rowData['s-c:' + p.cloud.id] = {
      kind: 'cloud', id: p.cloud.id, name: p.cloud.name,
      cloudOwner: (p.cloud.owner || ''),
      //: Where a download lands: the folder the server paired with this
      //: project's cloud site, where there is one - see `siteFolder`.
      siteName: p.cloud.siteFolder || p.cloud.siteName || '',
      entityKind,
    };
    rowData['s-l:' + p.local.path] = {
      //: `data.matched` is sites on the Sites tab and projects on the
      //: Projects tab, and both sides of a matched project now use these
      //: same per-side keys - so this cannot be hardcoded true, or a delete
      //: confirmation would call an .esx a folder. The server sets `isDir`
      //: explicitly on both: true for a site folder, false for a project.
      kind: 'local', path: p.local.path, name: p.local.name,
      isDir: !!p.local.isDir,
      entityKind,
    };
  });
  (data.cloudOnly || []).forEach(s => {
    rowData['c:' + s.id] = {
      kind: 'cloud', id: s.id, name: s.name,
      cloudOwner: (s.owner || ''),

      siteName: s.siteFolder || s.siteName || '',
      // Carried so bulk Sync can create the missing local folder AND move
      // every cloud project already sitting under this site in one shot.
      children: s.children,
    };
  });
  /* Unassigned projects, the tree's last group. They had no checkbox and no
     entry here, so the projects that land there - above all the ones a
     colleague shared, which cannot be assigned to a site - could not be
     ticked one by one, and Select all passed over them. */
  ((data.orphans && data.orphans.cloudOnly) || []).forEach(o => {
    rowData['op:' + o.id] = {
      kind: 'cloud', id: o.id, name: o.name,
      cloudOwner: (o.owner || ''),
      siteName: '',
      entityKind: 'projects',
    };
  });
  (data.localOnly || []).forEach(f => {
    rowData['l:' + f.path] = {
      kind: 'local', path: f.path, name: f.name, isDir: f.isDir,
      // Same idea in the other direction: create the missing cloud site
      // and upload every local .esx already sitting in this folder.
      children: f.children,
    };
  });

  const indexChildren = (children, parentSite, parentSiteId) => {
    if (!children) return;
    (children.matched || []).forEach(p => {

      rowData['ct:' + p.cloud.id] = {
        kind: 'pair', cloudId: p.cloud.id, cloudName: p.cloud.name,
        localName: p.local.name, localPath: p.local.path,
        mismatch: p.namesDiffer,
        matchType: p.matchType,
        staleness: p.staleness || null,
        cloudMtime: Number(p.cloud.mtime) || 0,
        localMtime: Number(p.local.mtime) || 0,
        comparison: p.comparison || null,
        cloudOwner: (p.cloud.owner || ''),
        siteName: parentSite || p.cloud.siteName || '',
        entityKind: 'projects',
      };
      rowData['ct-c:' + p.cloud.id] = {
        kind: 'cloud', id: p.cloud.id, name: p.cloud.name,
        cloudOwner: (p.cloud.owner || ''),
        siteName: parentSite || p.cloud.siteName || '',
        entityKind: 'projects',
      };
      rowData['ct-l:' + p.local.path] = {
        kind: 'local', path: p.local.path, name: p.local.name, isDir: false,
        entityKind: 'projects',
      };
    });
    (children.cloudOnly || []).forEach(c => {
      rowData['ct:' + c.id] = {
        kind: 'cloud', id: c.id, name: c.name,
        cloudOwner: (c.owner || ''),
        siteName: parentSite || c.siteName || '',
        entityKind: 'projects',
      };
    });
    (children.localOnly || []).forEach(l => {
      rowData['ct:' + l.path] = {
        kind: 'local', path: l.path, name: l.name, isDir: !!l.isDir,
        entityKind: 'projects',
        // Lets a plain (non-site-creating) upload of this file auto-assign
        // to the site whose folder it's already sitting in, instead of
        // landing as a fresh unassigned cloud project every time.
        parentSiteId: parentSiteId || null,
      };
    });
  };
  /* A child's `siteName` is where a download of it lands, so for a matched
     site it is the paired local folder, not the cloud site's name. A site
     paired with a folder of another name - by code, or linked by hand - got
     a second folder named after the cloud site on every download. */
  (data.matched || []).forEach(p => indexChildren(p.cloud && p.cloud.children,
    (p.local && p.local.isDir && p.local.name) || p.cloud.name, p.cloud.id));
  (data.cloudOnly || []).forEach(s => indexChildren(s.children, s.name, s.id));
  (data.localOnly || []).forEach(f => indexChildren(f.children, f.name, null));
}

/* Which filter looks like the one in force.

   This was `document.querySelectorAll('.dash-card')`, written twice - once
   here and once in the tab switcher - and the header redesign removed the
   cards. So from v2.113.0 nothing on the page showed which filter was on: he
   could narrow a hundred rows down to seven and have no way to see that he
   had, which is the list telling him something untrue about his account.

   Addressing the control by `data-filter` rather than by the class of the box
   round it means the markup can change shape without this going quiet again -
   and there is one copy of it now, because two copies is how the first attempt
   at this fix went into the wrong one. */
function _markActiveFilter() {
  document.querySelectorAll('[data-filter]').forEach(el => {
    const on = el.dataset.filter === activeFilter;
    el.classList.toggle('active', on);
    if (el.tagName === 'BUTTON') el.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  /* There used to be a second half here that wrote the chosen filter onto the
     closed "More filters" button, because a filter inside a dropdown is
     invisible the moment it shuts. Every filter is a chip with its count on
     it now, so the highlight is the whole answer and there is nothing left to
     annotate. Code for a control that no longer exists is how `.dash-card`
     went on matching nothing for four releases. */
}

function _passOwnerForCounts(cloudObj, localObj) {
  const own = ownerFilter();
  if (own === 'all') return true;
  const me = ((data && data.currentUser) || '').toLowerCase();
  if (!me) return true;
  const co = (cloudObj && cloudObj.owner || '').toLowerCase();
  const lo = (localObj && localObj.owner || '').toLowerCase();
  //: The cloud owner alone wherever there is a cloud side - see buildPassOwner.
  const other = cloudObj ? !!(co && co.indexOf('@') > -1 && co !== me)
                         : !!(lo && lo.indexOf('@') > -1 && lo !== me);
  if (own === 'mine')   return !other;
  if (own === 'others') return other;
  return true;
}


/* Is this pair out of sync? One answer, for the chip and for the list.

   "3 out of sync" over a list of six rows, every one of them wanting an
   action. The chip and the filter were asking different questions:

   * the chip skipped any pair whose comparison came back `!designDiffers`;
   * the filter kept every pair with a `staleness` flag, compared or not.

   Three of his six had been compared and found to hold the same design under
   different names - so they vanished from the number and stayed in the list,
   and the header contradicted the thing it was sitting on top of. This is the
   same shape as "0 unpaired" over two rows, and the same rule applies: a
   count is the length of its own list.

   Which of the two was right? Neither. `designDiffers` is the wrong question,
   because "the design matches, the name inside the file does not" is not
   settled - it is the pair that has a **`Set the name inside the file to
   match`** button on it, and dropping those from the count hid the work rather
   than the noise. `identical` is the settled one: contents, metadata and name
   all agree, and the row itself says "Nothing to do".

   That still answers the complaint this test was written for - renaming a
   fleet of cloud projects used to read 29 out of sync over pure date drift.
   Once each rename is applied the pair is `identical` and drops out. Until
   then it is 29 files wanting one click each, which is a true number. */
function comparisonIsSettled(cmp) {
  /* The one definition of "there is nothing left to do here", shared by the
     chip, the filter, the site digest and the row's own actions.

     It has now been wrong in both directions in two days.

     `!designDiffers` was too generous: it dropped the pairs whose design
     matches but whose *name inside the file* is still the old one, and those
     are precisely the rows carrying a `Set the name inside the file to match`
     button. Three of his six vanished from the count and stayed in the list.

     `identical` was too strict, which is the other end of the same mistake:
     "No design change - only bookkeeping differs (dates, revision history)"
     is not identical, and it is also not a decision - there is no button on
     that row, nothing to click, nothing to choose. Making it count meant a
     site he had just finished comparing still read "1 of 3 files - 1 needs a
     decision", which is the tool asking for something it cannot name.

     Settled is: the design matches, and the name does not need writing. That
     is exactly the test `stalenessBadgeHtml` already used to decide whether to
     offer any action at all, so the badge, the count and the row now agree by
     construction rather than by three people remembering to. */
  /* Two copies that both lack the same survey samples differ in nothing, so
     "the design matches" is true of them - and they are not settled. */
  return !!(cmp && !cmp.designDiffers && cmp.nameState !== 'internal_only'
            && !cmp.surveyDataIncomplete);
}

function isOutOfSync(row) {
  /* A local file missing the samples its surveys point at is out of step with
     the cloud whatever the dates say: they match the cloud's whatever is
     missing, which is how such files read as "same" for as long as they did. */
  if (row && row.local && Number(row.local.surveyGaps) > 0) return true;
  if (!row) return false;
  //: Through the same retirement test the row's own controls use, or the chip
  //: would go on counting a pair as settled from a measurement that no longer
  //: describes it.
  const cmp = compareResultFor(row);
  //: Contents measured as different are out of step whatever the dates say. A
  //: site read "all in sync" over a file whose check had just found its access
  //: points differ, because the two saved dates agreed.
  if (cmp && cmp.designDiffers) return true;
  if (!row.staleness) return false;
  return !comparisonIsSettled(cmp);
}


/* Is this cloud project filed under no site in Ekahau?

   "I clicked on not assigned because it says two not assigned, and the whole
   entire list is still just there."

   The filter read `!row.cloud.hasSite`, and `hasSite` is a **project** field:
   `build_sites_data` never puts one on a site, so every site row evaluated
   `!undefined` - true - and the filter selected all ninety-nine of them. The
   chip counted the two projects the backend had actually set aside, so the
   number and the list were answers to different questions again.

   Absence is not evidence here, which is why this tests for the fact rather
   than for the missing field: `unassigned` is set by the backend on a project
   it moved into a site because the local .esx lives there, and `hasSite` is an
   explicit `false` on one it could not file at all. A project that simply has
   neither field - every ordinary child of a site - is assigned. */
function _isUnassignedProject(cloudObj) {
  return !!(cloudObj && (cloudObj.unassigned === true || cloudObj.hasSite === false));
}

/* A site is never unassigned - assignment is something a project has. It is
   listed here when it holds one, the same shape as External. */
/* Does this site hold a project that matches, *and that he can see*?

   Every site-level question in this file is really this one question with a
   different predicate, and each copy of it had the same hole: it walked the
   children and never asked the owner filter, while `renderTreeChildren` draws
   them through `passOwner`. So on Mine, a colleague's project inside one of
   his sites made the site match, made the chip count it, and was then not
   drawn - "it says there's three items, and when I click it there's only two
   ESX files showing", and "local only, which also has a three, and quite
   literally nothing shows".

   One helper, because three copies of a rule is three chances to fix two of
   them. `pred(cloud, local)` is the project-level question. */
function _siteHoldsVisible(cloudObj, localObj, pred) {
  const kids = (cloudObj && cloudObj.children) || (localObj && localObj.children) || null;
  if (!kids) return false;
  const ok = (row) => _passOwnerForCounts(row.cloud, row.local) && pred(row);
  return (kids.matched || []).some(p => ok({
           status: p.namesDiffer ? 'mismatch' : 'synced', cloud: p.cloud,
           local: p.local, matchType: p.matchType,
           staleness: p.staleness || null, namesDiffer: !!p.namesDiffer,
           comparison: p.comparison || null,
           differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated }))
      || (kids.cloudOnly || []).some(c => ok({
           status: 'orphan', cloud: c, local: null }))
      || (kids.localOnly || []).some(l => ok({
           status: 'orphan', cloud: null, local: l }));
}

function _siteHasUnassigned(cloudObj, localObj) {
  return _siteHoldsVisible(cloudObj, localObj, (r) => _isUnassignedProject(r.cloud));
}

/* Ekahau will not let him change somebody else's project, so nor will this.

   "I was on All when I see those things, so maybe those particular esx files
   are actually someone else's, and I can't assign them to my site - which
   makes sense absolutely. But it also shouldn't try to auto-assign them if
   they're somebody else's files."

   Auto-assign offered three assignments and Ekahau answered `403 Forbidden`
   to all three, because the candidate set was gated on the **owner filter**
   and he had it on All. A filter is a view, not a permission: All is the
   correct thing to be on when you want to see everything, and it must not
   become consent to act on it.

   `''` means allowed; a non-empty string is the reason it is not, shown on
   the control rather than discovered a second later in an error panel.

   The unknown case is deliberately permissive. A project with no owner
   recorded is not evidence that it is someone else's, and refusing on
   missing data is the guard-that-fires-on-his-normal-case failure. */
/* Ownership is three states, and the third is not the second.

   A project is mine, provably somebody else's, or unproven. Reading
   "unproven" as "somebody else's" is what let a bulk share offer three
   projects out of thirty-three: every one of the other thirty was his, the
   row displayed as his, and the selection dropped them before anything was
   sent because their owner field was empty.

   `mine` and `unknown` are both actionable. Ekahau answers 403 for a project
   that is not ours, and a refusal he can read and retry is better than a
   control that quietly did nothing - the same reasoning as "Unrecoverable
   earns friction, not refusal", one step further down.

   **The three answers are written as string literals rather than named
   constants, and that is not an oversight.** Several probes slice these
   functions out of this file and `eval` them one at a time; a module-level
   `const` is not inside any of those slices, so a named constant turns every
   one of them into a ReferenceError. `ownershipOf` therefore sits directly
   below `ownershipBlock`, inside the same sliced range, and neither reaches
   for anything above it. */
function ownershipBlock(cloudObj) {
  if (ownershipOf(cloudObj) !== 'theirs') return '';
  return 'Owned by ' + (cloudObj.owner || 'someone else')
       + '. Ekahau only lets the owner change a project.';
}

function ownershipOf(cloudObj) {
  //: `typeof` because this is sliced out of the file by several probes, and
  //: a bare reference to an undeclared `data` is a ReferenceError rather
  //: than undefined.
  const d = (typeof data !== 'undefined' && data) || null;
  const me = ((d && d.currentUser) || '').toLowerCase();
  const owner = (cloudObj && cloudObj.owner || '').toLowerCase();
  if (!me || !owner || owner.indexOf('@') < 0) return 'unknown';
  return owner === me ? 'mine' : 'theirs';
}

function iOwn(cloudObj) {
  return !ownershipBlock(cloudObj);
}

/* One key per project, however it is reachable: Ekahau's cloud id where there
   is one - it survives a rename on either side - and the normalised local path
   otherwise, which is all a local-only file has. The same shape the server
   files overrides under; both ends have to agree, or a mark he set silently
   applies to nothing. */
function _ovKey(cloudObj, localObj) {
  const cid = cloudObj && cloudObj.id;
  if (cid) return 'c:' + cid;
  const p = (localObj && localObj.path) || '';
  return p ? 'l:' + String(p).replace(/\\/g, '/').toLowerCase() : '';
}

function _externalOverride(cloudObj, localObj) {
  const d = (typeof data !== 'undefined' && data) || null;
  const map = (d && d.externalOverrides) || null;
  if (!map) return '';
  const key = _ovKey(cloudObj, localObj);
  return (key && map[key]) || '';
}

/* Whether this is somebody else's work.

   **Ownership metadata answers a different question from the one being asked.**
   It says whose account a project sits in; "is this external" is about who is
   responsible for it, and the two part company often enough to need an answer
   he can give himself.

   The case that most obviously needs it: when the account comes back with no
   `currentUser` there is nothing to compare an owner against, so every project
   used to read as internal and the External count was a confident zero rather
   than an unknown. A project can also arrive carrying no owner at all.

   So a mark he has set wins, in both directions - External on a project the
   file says is his, Mine on one it says is not. It is an annotation on this
   installation's view and changes neither copy of the project, which is the
   same class of thing as a manual match. */
function _isExternal(cloudObj, localObj) {
  const ov = _externalOverride(cloudObj, localObj);
  if (ov) return ov === 'external';
  const me = ((data && data.currentUser) || '').toLowerCase();
  if (!me) return false;
  const co = (cloudObj && cloudObj.owner || '').toLowerCase();
  const lo = (localObj && localObj.owner || '').toLowerCase();
  //: The cloud owner alone wherever there is a cloud side - see buildPassOwner.
  return cloudObj ? !!(co && co.indexOf('@') > -1 && co !== me)
                  : !!(lo && lo.indexOf('@') > -1 && lo !== me);
}


/* Projects you own that nobody else can see.

   This is an oversight filter, not a browsing convenience: it is for finding
   the survey you finished and never sent, while somebody waits on it. So the
   definition has to be the one that makes that question answerable, and there
   are three cases the obvious version gets wrong.

   `sharedWith` already excludes the OWNER role, so it is "everyone else with
   access". Then:

   - **You have to own it.** A project someone else owns and shared *with you*
     has `sharedWith == [you]`; subtracting yourself would leave it empty and
     call it unshared, which is exactly backwards - it is shared, that is how
     you can see it. It is also not something you could have failed to share.
   - **Owning it has to be shown, not merely not contradicted.** This used to
     rule out only a *different* owner, so a project with no owner recorded
     passed, and so did one he had marked External by hand - and the card said
     55 over a list of three. A project nobody can say is his is not one he
     failed to share. His own mark wins in both directions, as it does for
     the External card (`_isExternal`).
   - **Shared only with yourself counts as unshared**, because nobody other
     than you has access, which is the thing being asked.
   - **It has to exist in the cloud.** A local-only file is not "unshared", it
     is un-uploaded, and the Local-Only card already answers that. Counting it
     here would make this number mean two different things at once.

   Group shares are covered without special handling: toggling the sharing
   group adds every member as a dataset user, so they arrive in `sharedWith`
   like anyone else. */
function _isUnshared(cloudObj) {
  if (!cloudObj) return false;                 // local-only: a different question
  const me = ((data && data.currentUser) || '').toLowerCase();
  if (!me) return false;                       // cannot tell yours from theirs
  //: `typeof` because the probes slice this function out on its own.
  const mark = typeof _externalOverride === 'function'
    ? _externalOverride(cloudObj, null) : '';
  if (mark === 'external') return false;       // he said it is not his
  const owner = (cloudObj.owner || '').toLowerCase();
  if (mark !== 'mine' && owner !== me) return false;   // not shown to be his
  const others = (cloudObj.sharedWith || [])
    .map(x => String(x || '').toLowerCase())
    .filter(x => x && x !== me);
  return others.length === 0;
}

/* A site is not unshared, because a site is not shared. It survives this
   filter only as somewhere to hang the projects that match. */
function _siteHasUnshared(cloudObj, localObj) {
  return _siteHoldsVisible(cloudObj, localObj, (r) => _isUnshared(r.cloud));
}

/* And a site is not external either.

   "the weird thing about the three external is that the site names are
   exactly that - just site names. So site names should not be external. We
   should only be concerned with projects."

   He is right, and it is the same category error as sharing. Ekahau shares
   *projects*; a site in an account belongs to that account. This used to open
   with `if (_isExternal(cloudObj, localObj)) return true`, which asked a
   project question of a site, and the chip then counted the site as one
   external item - so "3 external" was three sites, a number no list of
   projects could ever add up to. The site survives the filter only as
   somewhere to hang the projects that match. */
function _siteHasExternal(cloudObj, localObj) {
  return _siteHoldsVisible(cloudObj, localObj, (r) => _isExternal(r.cloud, r.local));
}

function _siteOwnedVisible(cloudObj, localObj) {
  const children = (cloudObj && cloudObj.children) || (localObj && localObj.children) || null;
  const own = ownerFilter();
  const hasKids = !!children && (children.matched.length || children.cloudOnly.length || children.localOnly.length);
  if (!hasKids) return own !== 'others';
  return (children.matched || []).some(p => _passOwnerForCounts(p.cloud, p.local))
      || (children.cloudOnly || []).some(c => _passOwnerForCounts(c, null))
      || (children.localOnly || []).some(l => _passOwnerForCounts(null, l));
}

/* A filter is identified by what it filters, not by the furniture round it.

   These used to be `document.getElementById('dDupAllCard').hidden = ...`, and
   when the header redesign replaced those wrappers the getElementById returned
   null, the assignment threw, and every count below it silently stopped being
   written. Addressing the control by `data-filter` means the markup can change
   shape - card, chip, button, menu item - without the counting code caring, and
   `_setCount` writing through one place means a control that genuinely is not
   on this page costs that one number rather than all twenty-one. */
function _filterEls(key) {
  return document.querySelectorAll('[data-filter="' + key + '"]');
}

function _showFilter(key, visible) {
  _filterEls(key).forEach(el => { el.hidden = !visible; });
}

function _setCount(id, n) {
  const el = document.getElementById(id);
  if (el) el.textContent = n;
}

function updateDashboard() {
  const isDup = currentTab === 'duplicates';
  const isProj = currentTab === 'projects';
  //: Every filter on the summary line belongs to one list or the other.
  //: `cloudy` is the everyday set, named once so a tab added later cannot be
  //: wired into some of the rules and missed by the rest.
  const cloudy = !isDup;

  /* The everyday filters, hidden where they mean nothing.

     This matched `.dash-card`, which the redesign removed, so since v2.113.0
     "items", "name mismatches" and the rest went on being offered on the
     Duplicates tab - where none of them applies. Addressed by what they filter
     now, like everything else. */
  ['all', 'mismatches', 'orphans', 'orphans-cloud', 'orphans-local'].forEach(key => {
    _showFilter(key, cloudy);
  });

  ['dup-all', 'dup-mixed', 'dup-local', 'dup-cloud'].forEach(key => {
    _showFilter(key, isDup);
  });

  /* These four are shown from inside the cloud-count branch, which does not
     run on the Duplicates tab at all - so whatever they last said stayed on
     screen, a number about a list that is no longer there. */
  if (!cloudy) {
    ['stale', 'external', 'unshared', 'unmatched-sites'].forEach(key => {
      _showFilter(key, false);
    });
  }

  /* The dots between the groups of chips. They are punctuation for a line
     that is not there on the Duplicates tab, and they were reading as
     "· · ·" floating above the list. */
  document.querySelectorAll('.sum-sep').forEach(el => { el.hidden = !cloudy; });

  if (isDup) {
    const s = (dupData && dupData.summary) || { total: 0, mixed: 0, localOnly: 0, cloudOnly: 0 };
    _setCount('dDupAll', s.total);
    _setCount('dDupMixed', s.mixed);
    _setCount('dDupLocal', s.localOnly);
    _setCount('dDupCloud', s.cloudOnly);
  } else if (data && data.summary) {

    const ownerVisible = currentTab === 'sites' ? _siteOwnedVisible : _passOwnerForCounts;
    const _countsAsStale = isOutOfSync;

    let matched = 0, mismatches = 0, cloudOnly = 0, localOnly = 0, nameMatches = 0;
    let staleCount = 0;
    let externalCount = 0;

    const typeCount = { Design: 0, Measured: 0, Hybrid: 0 };
    const bumpType = (a, b) => {
      const t = (a && a.projectType) || (b && b.projectType);
      if (t && typeCount[t] !== undefined) typeCount[t]++;
    };





    const isSitesTab = currentTab === 'sites';
    /* On the Sites tab the external count is `kidExternal` - the projects,
       gathered by `walkKids`. A site is never itself external. */
    const rowIsExternal = (c, l) => !isSitesTab && _isExternal(c, l);
    /* On the Sites tab every count is about the projects inside the sites.

       "sites should not be counted in those - we should only have a button for
       unmatched sites." Two of these already walked in and counted files;
       mismatches, cloud-only and local-only counted folders, which is what had
       "cloud only" reading 0 while showing two projects. */
    let kidMismatches = 0, kidCloudOnly = 0, kidLocalOnly = 0;
    let kidExternal = 0;
    /* Through the owner filter, the same as the rows.

       This walked every child of every visible site and counted the lot.
       `renderTreeChildren` draws them through `passOwner`, so on any setting
       but All the chip and the list were counting different sets - which is
       "cloud only says three and two show", and "local only says three and
       nothing shows" for a site whose loose files belong to a colleague. */
    const walkKids = (kids) => {
      if (!kids) return;
      const mine = (c, l) => _passOwnerForCounts(c, l);
      (kids.matched || []).forEach(p => {
        if (!mine(p.cloud, p.local)) return;
        if (p.matchType === 'exact') nameMatches++;
        if (_countsAsStale(p)) staleCount++;
        if (p.namesDiffer) kidMismatches++;
        if (_isExternal(p.cloud, p.local)) kidExternal++;
        bumpType(p.cloud, p.local);
      });
      (kids.cloudOnly || []).forEach(c => {
        if (!mine(c, null)) return;
        kidCloudOnly++;
        if (_isExternal(c, null)) kidExternal++;
        bumpType(c, null);
      });
      (kids.localOnly || []).forEach(l => {
        if (!mine(null, l)) return;
        kidLocalOnly++;
        if (_isExternal(null, l)) kidExternal++;
        bumpType(null, l);
      });
    };
    let externalOrphans = 0;
    (data.matched || []).forEach(p => {
      if (!ownerVisible(p.cloud, p.local)) return;
      matched++;
      if (p.namesDiffer && !isSitesTab) mismatches++;
      if (rowIsExternal(p.cloud, p.local)) externalCount++;
      if (isSitesTab) {
        walkKids((p.cloud && p.cloud.children) || (p.local && p.local.children));
      } else {
        if (p.matchType === 'exact') nameMatches++;
        if (_countsAsStale(p)) staleCount++;
        bumpType(p.cloud, p.local);
      }
    });
    (data.cloudOnly || []).forEach(c => {
      if (!ownerVisible(c, null)) return;
      cloudOnly++;
      if (rowIsExternal(c, null)) { externalCount++; externalOrphans++; }
      if (isSitesTab) walkKids(c.children);
      else bumpType(c, null);
    });
    (data.localOnly || []).forEach(l => {
      if (!ownerVisible(null, l)) return;
      localOnly++;
      if (rowIsExternal(null, l)) { externalCount++; externalOrphans++; }
      if (isSitesTab) walkKids(l.children);
      else bumpType(null, l);
    });
    /* A site with nothing on the other side. The only site-level question
       left, and the only chip that asks one. */
    const unmatchedSites = isSitesTab ? (cloudOnly + localOnly) : 0;

    _setCount('dAll', matched + cloudOnly + localOnly);
    _setCount('dMismatches', isSitesTab ? kidMismatches : mismatches);
    _setCount('dUnmatchedSites', unmatchedSites);
    _showFilter('unmatched-sites', isSitesTab);
    _setCount('dStale', staleCount);
    _showFilter('stale', cloudy && staleCount > 0);
    _setCount('dNameMatches', nameMatches);

    _setCount('dOrphans', Math.max(0, cloudOnly + localOnly - externalOrphans));
    /* A cloud project Ekahau has filed under no site is still a cloud project
       with nothing matching it on disk, and the list has always drawn it here.
       The count was the only thing that did not look. */
    /* Cloud-only and local-only are about *projects* here, so they count the
       files inside the sites plus the ones Ekahau filed under no site - not
       the sites themselves, which "unmatched sites" now covers. */
    let looseCloud = 0;
    if (isSitesTab) {
      /* The no-site band holds projects too, and the list draws them under
         every project filter they answer - so they are counted under each
         one as well, not only under cloud-only. */
      ((data.orphans && data.orphans.cloudOnly) || []).forEach(c => {
        if (!_passOwnerForCounts(c, null)) return;
        looseCloud++;
        if (_isExternal(c, null)) kidExternal++;
      });
    }
    _setCount('dCloudOnly', isSitesTab ? (kidCloudOnly + looseCloud) : cloudOnly);
    _setCount('dLocalOnly', isSitesTab ? kidLocalOnly : localOnly);
    /* One number decides both, or the chip disagrees with itself.
       `externalCount` is only ever incremented through `rowIsExternal`, which
       begins `!isSitesTab` - so on the Sites tab it is always zero, and the
       chip was hidden however many external projects the count beside it had
       just been given. That is the default view, and the chip's own tooltip
       describes Sites-tab behaviour nobody could reach. */
    const externalShown = isSitesTab ? kidExternal : externalCount;
    _setCount('dExternal', externalShown);
    _showFilter('external', cloudy && externalShown > 0);

    // Counted through the owner filter, like every other card, so the number
    // on the card is the number of rows the list will actually show.
    /* Sharing is a property of a project. "you don't actually share sites on
       Ekahau" - and counting a site because something inside it was unshared
       gave him 97, the number of his folders, and then listed folders he
       cannot share. On this tab the rows that answer this question are the
       projects, so those are what is counted. */
    let unsharedCount = 0;
    const countUnshared = (c, l) => {
      if (_isUnshared(c) && _passOwnerForCounts(c, l)) unsharedCount++;
    };
    if (isSitesTab) {
      const walkForShares = (kids) => {
        if (!kids) return;
        (kids.matched || []).forEach(p => countUnshared(p.cloud, p.local));
        (kids.cloudOnly || []).forEach(c => countUnshared(c, null));
      };
      (data.matched || []).forEach(p => walkForShares(
        (p.cloud && p.cloud.children) || (p.local && p.local.children)));
      (data.cloudOnly || []).forEach(c => walkForShares(c.children));
      (data.localOnly || []).forEach(l => walkForShares(l.children));
      ((data.orphans && data.orphans.cloudOnly) || []).forEach(c => countUnshared(c, null));
    } else {
      (data.matched || []).forEach(p => countUnshared(p.cloud, p.local));
      (data.cloudOnly || []).forEach(c => countUnshared(c, null));
    }
    _setCount('dUnshared', unsharedCount);
    // Hidden when there are none to find, and when we do not know who he is -
    // without that, "yours" is unanswerable and the filter would silently
    // mean something else.
    _showFilter('unshared', cloudy && !!((data && data.currentUser) || '')
                         && unsharedCount > 0);
    _setCount('dTypeDesign', typeCount.Design);
    _setCount('dTypeMeasured', typeCount.Measured);
    _setCount('dTypeHybrid', typeCount.Hybrid);
  }

  ['name-matches', 'type-design', 'type-measured', 'type-hybrid'].forEach(key => {
    _showFilter(key, cloudy);
  });
  /* Offered wherever those rows can appear. It was Projects-only, while the
     rows themselves render on the Sites tab - so on the tab where he could see
     them, nothing selected them and the wrong chip did. */
  _showFilter('unassigned', cloudy);
  if (cloudy && data) {
    let noSite = 0;
    if (isProj) {
      (data.matched || []).forEach(p => {
        if (p.cloud && !p.cloud.hasSite && _passOwnerForCounts(p.cloud, p.local)) noSite++;
      });
      (data.cloudOnly || []).forEach(c => {
        if (!c.hasSite && _passOwnerForCounts(c, null)) noSite++;
      });
    } else {
      /* On the Sites tab the same question has a different shape: the backend
         has already set these aside as the projects it could not file under
         any site. Counting the set the list actually draws is what keeps the
         number and the rows agreeing - counting it a second way is how they
         came apart. */
      ((data.orphans && data.orphans.cloudOnly) || []).forEach(c => {
        if (_passOwnerForCounts(c, null)) noSite++;
      });
      /* And the ones the backend filed *inside* a site because their local
         .esx lives in that site's folder - they are still assigned to no site
         in Ekahau, they are what the auto-assign banner offers to fix, and the
         filter shows the sites holding them. Leaving them out of the count was
         the other half of the number disagreeing with the list. */
      const _seenUn = new Set();
      const _walkUn = (kids) => {
        if (!kids) return;
        (kids.matched || []).forEach(pr => {
          if (_isUnassignedProject(pr.cloud) && _passOwnerForCounts(pr.cloud, pr.local)
              && !_seenUn.has(pr.cloud.id)) { _seenUn.add(pr.cloud.id); noSite++; }
        });
        (kids.cloudOnly || []).forEach(c => {
          if (_isUnassignedProject(c) && _passOwnerForCounts(c, null)
              && !_seenUn.has(c.id)) { _seenUn.add(c.id); noSite++; }
        });
      };
      (data.matched || []).forEach(pr => _walkUn(
        (pr.cloud && pr.cloud.children) || (pr.local && pr.local.children)));
      (data.cloudOnly || []).forEach(c => _walkUn(c.children));
      (data.localOnly || []).forEach(l => _walkUn(l.children));
    }
    _setCount('dUnassigned', noSite);
  }
  /* `unassigned` is offered on both cloud tabs, so it is not reset on either.

     This read `!isProj`, and he works on the Sites tab - so every call to
     `updateDashboard` silently put him back on All: "I clicked one and it
     took me out of the filter and put me back to All, which is bad
     behaviour." A filter lasts until he changes it. The guard below stays
     because that one is about a filter whose question cannot be asked at
     all - no signed-in user means no "mine" to compare against. */
  if (activeFilter === 'unshared' && !((data && data.currentUser) || '')) {
    activeFilter = 'all';
  }
  _markActiveFilter();
}
function setFilter(f) {

  if (f === 'synced') f = 'all';
  activeFilter = activeFilter === f ? 'all' : f;
  //: Moving away. A row held in place so he could read its answer has no
  //: claim on the next filter's list.
  forgetAnsweredHere();
  /* The third copy of this rule, and the one that runs when he clicks.

     It read `.dash-card`, which the v2.113.0 header redesign removed. v2.118.0
     converted the two copies in the tab switcher and in `updateDashboard` and
     missed this one - so the highlight was painted on load and then never
     moved, which is exactly what he reported: "when you click those it doesn't
     highlight that you're on those either."

     One rule, one copy. That was the point of `_markActiveFilter` and it only
     works if every caller uses it. */
  _markActiveFilter();
  renderRows();
}

function charDiff(a, b) {
  if (a === b) return { a: e(a), b: e(b) };
  if (!a) return { a: '', b: '<mark>' + e(b) + '</mark>' };
  if (!b) return { a: '<mark>' + e(a) + '</mark>', b: '' };
  const m = a.length, n = b.length, dp = [];
  for (let i = 0; i <= m; i++) dp[i] = new Uint16Array(n + 1);
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++)
    dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] + 1 : Math.max(dp[i-1][j], dp[i][j-1]);
  const aK = new Uint8Array(m), bK = new Uint8Array(n);
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (a[i-1] === b[j-1]) { aK[i-1] = 1; bK[j-1] = 1; i--; j--; }
    else if (dp[i-1][j] >= dp[i][j-1]) i--; else j--;
  }
  const toH = (s, k) => {
    let o = '', d = false;
    for (let x = 0; x < s.length; x++) {
      if (!k[x] && !d) { o += '<mark>'; d = true; }
      if (k[x] && d) { o += '</mark>'; d = false; }
      const c = s[x]; o += c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '&' ? '&amp;' : c;
    }
    if (d) o += '</mark>'; return o;
  };
  return { a: toH(a, aK), b: toH(b, bK) };
}

function renderRows() {
  _dupSigDrawn = _dupSig;
  /* Before the dispatch, not after it. Both of the local-folder tabs return
     early, so the rail was drawn for the ledger and then left standing over a
     list it does not index - twenty-six letters that select nothing. */
  _renderJumpNav();
  /* Before the dispatch, for the same reason the rail is: Duplicates returns
     early, so a notice left standing there would describe a list that is no
     longer on screen. `renderSearchNotice` hides itself on that tab. */
  renderSearchNotice();
  if (currentTab === 'duplicates') { renderDuplicates(); return; }
  /* No list yet: still loading, or the first load failed. The toolbar works
     before then, and drawing threw - which also stopped whatever the caller
     had left to do, so a press of Mine was applied and never saved. What is
     on screen ("Loading…", or the error) stays; the filter, search and letter
     are all read again when the list arrives. */
  if (!data) return;
  /* Rebuilding the list scrolls him back to the top of ninety-eight sites,
     which is its own way of losing his place. */
  const _scroller = document.scrollingElement || document.documentElement;
  const _wasAt = _scroller ? _scroller.scrollTop : 0;
  lastChkIndex = null;
  const el = document.getElementById('rowsContainer');
  const q = document.getElementById('searchBox').value.toLowerCase();
  const hit = n => !q || (n || '').toLowerCase().includes(q);
  /* A closed site would hide its own search hits, which reads as the search
     being broken. Searching opens whatever matched, for as long as the box has
     something in it. */
  _searching = !!q;

  const legend = document.querySelector('.col-legend');
  if (legend) legend.style.display = 'none';
  el.innerHTML = renderLedger(hit);
  //: After the render, because it reports what the render actually drew.
  renderSearchNotice();
  updateBulkBar(); refreshSelAll();
  _renderJumpNav();
  if (_scroller && _wasAt) _scroller.scrollTop = _wasAt;
}

let _jumpNavPresentCache = new Set();
function _renderJumpNav() {
  const nav = document.getElementById('jumpNav');
  if (!nav) return;
  const row = document.getElementById('jumpRow') || nav;
  if (isLocalOnlyTab(currentTab)) { row.style.display = 'none'; return; }
  row.style.display = '';
  const container = document.getElementById('rowsContainer');

  if (!activeLetter) {
    const fresh = new Set();
    //: Every band in the list now has rows under it, so every band is a
    //: letter he has. The `empty-letter` exclusion that used to be here went
    //: with the placeholders it existed to skip.
    container.querySelectorAll('[data-jump-letter]').forEach(el => {
      fresh.add(el.dataset.jumpLetter);
    });
    if (fresh.size) _jumpNavPresentCache = fresh;
  }
  const present = new Set(_jumpNavPresentCache);

  if (activeLetter) present.add(activeLetter);
  const letters = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];

  const allActive = activeLetter === null;
  const allChip = `<button class="jump-letter jump-all${allActive ? ' active' : ''}"
                           data-action="call" data-fn="_clearJumpLetter"
                           title="${allActive ? 'Showing all letters' : 'Clear letter filter — show all'}">All</button>`;
  const letterChips = letters.map(L => {
    const enabled = present.has(L);
    const isActive = activeLetter === L;
    const cls = 'jump-letter'
      + (enabled ? '' : ' disabled')
      + (isActive ? ' active' : '');
    const title = isActive
      ? 'Showing only ' + L + ' — click to clear'
      : (enabled ? 'Show only ' + L : 'No sites here');
    return `<button class="${cls}" data-letter="${a(L)}"
                    ${enabled ? `data-action="call" data-fn="_jumpToLetter" data-arg="${a(L)}"` : 'disabled tabindex="-1"'}
                    title="${a(title)}">${e(L)}</button>`;
  }).join('');
  nav.innerHTML = allChip + letterChips;
}
function _clearJumpLetter() {
  if (activeLetter === null) return;
  activeLetter = null;
  renderRows();
  const rc = document.getElementById('rowsContainer');
  if (rc) rc.scrollTop = 0;
}

function _jumpToLetter(L) {
  activeLetter = (activeLetter === L) ? null : L;
  renderRows();

  const rc = document.getElementById('rowsContainer');
  if (rc) rc.scrollTop = 0;
}

function refreshDupIndex() {

  pyApi('get_duplicates')
    .then(d => {
      if (!d || d.error) return;
      buildDupIndexFromData(d);

      /* Not a reason to redraw the list. This exists to colour duplicate
         hints; on v2.113.0-v2.117.0 it was accidentally the only thing that
         ever rendered the ledger, because `updateDashboard` threw before
         `onData` reached `renderRows()`. Whether the page came up at all then
         depended on which of two parallel requests answered first, which is
         exactly the intermittency he described. */
      if (currentTab === 'duplicates' || _pendingData) return;
      if (_dupSig === _dupSigDrawn) return;
      if (_rowMenuOpen()) { _dupRedrawOwed = true; return; }
      renderRows();
    })
    .catch(() => {});
}

/* Why the duplicate scan redraws only when a hint changed, and never under an
   open row menu.

   It used to redraw after every refresh - the first one after a page load and
   every Live poll - and a redraw replaces the row, so a menu he had opened
   vanished while the pointer travelled to "Rename". Three tries, and he had to
   catch it between redraws.

   `_dupSigDrawn` is the hints as they were when the list was last drawn;
   a redraw owed to a hint that arrived while a menu was open waits for the
   menu to close. */
let _dupSig = '';
let _dupSigDrawn = '';
let _dupRedrawOwed = false;
function _rowMenuOpen() { return !!document.querySelector('details.row-menu[open]'); }
function _redrawOwedToTheDuplicateIndex() {
  if (!_dupRedrawOwed || _rowMenuOpen()) return;
  _dupRedrawOwed = false;
  if (currentTab === 'duplicates' || _pendingData) return;
  if (_dupSig !== _dupSigDrawn) renderRows();
}
//: `toggle` does not bubble, so it is heard on the way down.
document.addEventListener('toggle', _redrawOwedToTheDuplicateIndex, true);

function buildDupIndexFromData(d) {
  dupIndex = new Map();
  (d.clusters || []).forEach(cl => {
    cl.items.forEach(item => {
      const k = item.id || item.path;
      if (k) dupIndex.set(k, cl.key);
    });
  });
  _dupSig = [...dupIndex].map(([k, v]) => k + '=' + v).sort().join('|');
}

function dupHintFor(idOrPath) {
  if (!idOrPath) return '';
  const key = dupIndex.get(idOrPath);
  if (!key) return '';
  return ` <span class="dup-hint" title="Part of a duplicate cluster — click to inspect" data-action="call" data-fn="jumpToCluster" data-arg="${a(key)}" data-stop="1">&#8776;</span>`;
}

function jumpToCluster(clusterKey) {
  dupHighlightKey = clusterKey;
  if (currentTab === 'duplicates') {

    scrollToCluster(clusterKey);
  } else {
    switchTab('duplicates');

  }
}

function scrollToCluster(key) {
  const el = document.querySelector(`.dup-cluster[data-key="${cssEscape(key)}"]`);
  if (!el) return;
  el.classList.add('expanded');
  el.classList.add('dup-highlight');
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => el.classList.remove('dup-highlight'), 1500);
}
function cssEscape(s) {
  return String(s).replace(/["\\]/g, '\\$&');
}

/* The clusters the Duplicates tab is showing: the chip and the search, once.
   "Delete all N extras" acts on exactly these - it used to walk every
   cluster in the account while the list showed a filtered few. */
function _dupVisibleClusters() {
  const clusters = (dupData && dupData.clusters) || [];
  let filtered = clusters;
  if (activeFilter === 'dup-mixed')      filtered = clusters.filter(c => c.shape === 'mixed');
  else if (activeFilter === 'dup-local') filtered = clusters.filter(c => c.shape === 'local-only');
  else if (activeFilter === 'dup-cloud') filtered = clusters.filter(c => c.shape === 'cloud-only');

  const q = (document.getElementById('searchBox').value || '').toLowerCase();
  if (q) {
    filtered = filtered.filter(c => c.items.some(i => (i.name || '').toLowerCase().includes(q))
                                  || (c.key || '').includes(q));
  }
  return filtered;
}

/* What "extra" means in one cluster. Where a matched pair exists, every
   unmatched copy. Where nothing is matched - a cloud-only or local-only
   cluster - every copy is unmatched, so "the unmatched ones" was all of them;
   the newest is kept, as the cluster's own "Keep newest" does. A cluster whose
   newest cannot be found gives nothing rather than everything. */
function _dupExtrasOf(cl) {
  if (cl.items.some(i => i.matched)) {
    return cl.items.filter(i => !i.matched && !_dupTheirs(i));
  }
  const keeper = _dupKeeper(cl, 'newest');
  if (!keeper) return [];
  return cl.items.filter(i => i !== keeper && !_dupTheirs(i));
}

/* A cloud copy somebody else provably owns. Ekahau refuses its delete with
   403, so it is never offered as an extra and never chosen as the one copy
   to keep. Unproven ownership is attempted, as everywhere else in the tool:
   an owner that is missing, or no signed-in account to compare with, is not
   evidence that it is someone else's. */
function _dupTheirs(it) {
  if (!it || it.side !== 'cloud') return false;
  const me = String((typeof dupData !== 'undefined' && dupData && dupData.currentUser)
    || (typeof data !== 'undefined' && data && data.currentUser) || '').toLowerCase();
  const owner = String(it.owner || '').toLowerCase();
  return !!(me && owner.indexOf('@') > -1 && owner !== me);
}

/* The copy a cluster keeps: the newest (or largest) the server named, unless
   that is a colleague's - then the newest (or largest) of the copies he can
   act on. Keeping the colleague's copy deleted every one of his own and left
   him with nothing of his. Null when there is nothing to choose from. */
function _dupKeeper(cl, mode) {
  const field = mode === 'largest' ? 'size' : 'mtime';
  const wanted = mode === 'largest' ? cl.largestId : cl.newestId;
  const named = cl.items.find(i => (i.id || i.path) === wanted);
  if (!named) return null;
  if (!_dupTheirs(named)) return named;
  const his = cl.items.filter(i => !_dupTheirs(i));
  if (!his.length) return null;
  return his.reduce((a, b) => ((Number(b[field]) || 0) > (Number(a[field]) || 0) ? b : a));
}

function renderDuplicates() {
  const el = document.getElementById('rowsContainer');
  const legend = document.querySelector('.col-legend');
  if (legend) legend.style.display = 'none';

  const clusters = (dupData && dupData.clusters) || [];
  const filtered = _dupVisibleClusters();
  const tbBtn = document.getElementById('dupDeleteAllToolbarBtn');
  const tbCount = document.getElementById('dupDeleteAllToolbarCount');

  if (!filtered.length) {
    if (tbBtn) tbBtn.hidden = true;
    if (tbCount) tbCount.textContent = 0;
    el.innerHTML = `<div class="dup-empty">
      <div class="dup-empty-icon">&#128193;</div>
      <div class="dup-empty-title">${clusters.length ? 'No duplicates match this filter' : 'No duplicates found'}</div>
      <div class="dup-empty-sub">${clusters.length
        ? 'Clear the search or pick a different filter to see other clusters.'
        : 'Every project has a unique normalized name across the cloud and your local folder. Nice.'}</div>
    </div>`;
    return;
  }

  const totalExtras = filtered.reduce((n, cl) => n + _dupExtrasOf(cl).length, 0);
  if (tbBtn) tbBtn.hidden = totalExtras <= 0;
  if (tbCount) tbCount.textContent = totalExtras;

  let h = `<div class="dup-explain">
    <div class="dup-explain-title">What am I looking at?</div>
    <div class="dup-explain-body">
    Clusters of files that share a <b>normalized name</b> <span class="dup-explain-hint">(punctuation, spacing, and case ignored — so <code>SITE1-100-Baseline</code> matches <code>SITE1 100 Baseline</code>)</span> AND have <b>at least one extra copy beyond the normal cloud↔local pair</b>.
      Every row is bookended in <b class="blue">blue</b> (cloud) or <b class="green">green</b> (local). Rows tagged <span class="dup-pill matched">matched</span> are the cloud↔local pair you should keep. Rows with an <b class="amber">amber outline</b> are the extras — those are the ones to delete or merge.
    </div>
    <div class="dup-explain-legend">
      <span class="dup-explain-tag mixed">Mixed</span> — matched pair PLUS at least one extra copy on one side &nbsp;·&nbsp;
      <span class="dup-explain-tag local-only">Local only</span> — same file saved in <b>multiple local folders</b> &nbsp;·&nbsp;
      <span class="dup-explain-tag cloud-only">Cloud only</span> — same project uploaded to Ekahau <b>more than once</b>
    </div>
  </div>
  <div id="dupBulkBar" class="dup-bulk-bar">
    <label class="dup-bulk-selall"><input type="checkbox" id="dupBulkSelAll" data-action-change="call" data-fn="dupBulkSelectAll" data-arg-checked="1"> Select all across clusters</label>
    <span class="spacer"></span>
    <span id="dupBulkCount" class="dup-bulk-count">0 selected</span>
    <button class="btn btn-red btn-sm" data-action="call" data-fn="dupBulkDelete">Delete checked</button>
  </div>
  <div class="dup-container">`;
  filtered.forEach(cl => h += renderCluster(cl));
  h += '</div>';
  el.innerHTML = h;
  updateDupBulkBar();

  if (dupHighlightKey) {
    const target = dupHighlightKey;
    dupHighlightKey = null;
    requestAnimationFrame(() => scrollToCluster(target));
  }
}

function renderCluster(cl) {
  /* Attribute-escaped, not JS-escaped. It is read back by the dispatcher and
     matched against the raw key by `cssEscape(key)` below, so `data-key` and
     the handler's argument have to be the same value. */
  const kAttr = a(cl.key);
  const shapeLabel = cl.shape === 'mixed' ? 'Mixed' : cl.shape === 'local-only' ? 'Local only' : 'Cloud only';
  let h = `<div class="dup-cluster expanded" data-key="${kAttr}">`;
  h += `<div class="dup-head" data-action="call" data-fn="toggleCluster" data-arg="${kAttr}">`;
  h += `<span class="dup-chevron">&#9656;</span>`;
  h += `<span class="dup-title">${e(cl.displayName)}</span>`;
  h += `<span class="dup-shape ${cl.shape}">${shapeLabel}</span>`;
  h += `<span class="dup-counts">`;
  if (cl.sides.cloud) h += `<span class="dup-count-pill">&#9729; <b>${cl.sides.cloud}</b> cloud</span>`;
  if (cl.sides.local) h += `<span class="dup-count-pill">&#128187; <b>${cl.sides.local}</b> local</span>`;
  h += `</span></div>`;

  h += `<div class="dup-body">`;
  h += `<div class="dup-actions-bar">`;

  const matchedCount = cl.items.filter(i => i.matched).length;
  const extraCount = cl.items.length - matchedCount;
  const hasPair = matchedCount >= 2 && extraCount >= 1;
  const allExtras = matchedCount === 0;
  h += `<span class="manual-count" id="dupManual-${kAttr}">0 selected</span>`;
  h += `<span class="spacer"></span>`;

  if (cl.shape !== 'mixed' && allExtras) {

    h += `<button class="btn btn-sec btn-sm" data-action="call" data-fn="dupKeep" data-arg="${kAttr}" data-arg2="newest">Keep newest — delete rest</button>`;
    h += `<button class="btn btn-sec btn-sm" data-action="call" data-fn="dupKeep" data-arg="${kAttr}" data-arg2="largest">Keep largest — delete rest</button>`;
  } else if (hasPair) {

    h += `<button class="btn btn-amber btn-sm" data-action="call" data-fn="dupDeleteExtras" data-arg="${kAttr}" title="Deletes only the ${extraCount} unmatched extra${extraCount !== 1 ? 's' : ''} — the matched cloud↔local pair stays intact.">&#128465; Delete ${extraCount} extra${extraCount !== 1 ? 's' : ''} (keep the pair)</button>`;
  }
  h += `<button class="btn btn-red btn-sm" data-action="call" data-fn="dupDeleteChecked" data-arg="${kAttr}">Delete checked</button>`;
  h += `</div>`;

  h += `<div class="dup-items">`;
  cl.items.forEach((it, idx) => {
    const iid = it.id || it.path;
    const sideCls = it.side === 'cloud' ? 'cloud' : 'local';
    const sideIcon = it.side === 'cloud' ? '&#9729;' : '&#128187;';
    const rowCls = ['dup-item', 'side-' + sideCls];

    if (it.matched) rowCls.push('is-matched');
    else rowCls.push('is-extra');
    // The relative part is only added while it says something the full date
    // does not; past a week fmtRelDate returns a short date, which printed the
    // same day twice ("September 21, 2026 at 2:13 PM · Sep 21, 2026").
    const ageDays = it.mtime ? (Date.now() / 1000 - it.mtime) / 86400 : 0;
    const dateStr = !it.mtime ? '—'
      : ageDays < 7 ? `${fmtExactDate(it.mtime)} · ${fmtRelDate(it.mtime)}`
      : fmtExactDate(it.mtime);
    const sizeStr = fmtBytes(it.size);

    h += `<div class="${rowCls.join(' ')}" data-iid="${a(iid)}">`;
    h += `<input type="checkbox" class="dup-item-check" data-action-change="call" data-fn="dupChkChanged" data-arg="${kAttr}">`;
    h += `<span class="dup-item-side ${sideCls}">${sideIcon}</span>`;

    const loc = it.location || (it.side === 'cloud' ? '(no site)' : '');
    const dupMe = ((data && data.currentUser) || '').toLowerCase();
    const dupOther = it.owner && dupMe && String(it.owner).toLowerCase() !== dupMe;
    const owner = it.owner ? `<span class="dup-item-owner${dupOther ? ' is-other' : ''}">· ${e(it.owner)}</span>` : '';
    const matchedPill = it.matched ? '<span class="dup-pill matched">matched</span>' : '';
    h += `<div>
      <div class="dup-item-name">${e(it.name)}${matchedPill}</div>
      <div class="dup-item-loc">${e(loc)} ${owner}</div>
    </div>`;
    h += `<div class="dup-item-size">${e(sizeStr)}</div>`;
    h += `<div class="dup-item-date">${e(dateStr)}</div>`;
    h += `<div class="dup-item-actions">`;
    if (it.side === 'local') {
      h += `<button class="icon-btn" title="Show in Explorer/Finder" data-action="call" data-fn="revealInExplorer" data-arg="${p(it.path)}">&#128193;<span class="ib-label">Show</span></button>`;
    } else {
      h += `<button class="icon-btn" title="View site contents" data-action="call" data-fn="openCloudPeek" data-arg="${a(it.id)}" data-arg2="${a(it.location)}">&#128065;<span class="ib-label">View</span></button>`;
    }

    const iidAttr = it.side === 'local' ? p(iid) : a(iid);
    h += `<button class="icon-btn del" title="Delete" data-action="call" data-fn="dupDeleteOne" data-arg="${kAttr}" data-arg2="${iidAttr}">&#128465;<span class="ib-label">Delete</span></button>`;
    h += `</div>`;
    h += `</div>`;
  });
  h += `</div></div></div>`;
  return h;
}

function toggleCluster(key) {
  const el = document.querySelector(`.dup-cluster[data-key="${cssEscape(key)}"]`);
  if (el) el.classList.toggle('expanded');
}
function dupChkChanged(key) {
  const el = document.querySelector(`.dup-cluster[data-key="${cssEscape(key)}"]`);
  if (!el) return;
  const n = el.querySelectorAll('.dup-item-check:checked').length;
  const c = el.querySelector('.manual-count');
  if (c) c.textContent = `${n} selected`;
  updateDupBulkBar();
}

function updateDupBulkBar() {
  const bar = document.getElementById('dupBulkBar');
  if (!bar) return;
  const all = document.querySelectorAll('.dup-item-check');
  const checked = document.querySelectorAll('.dup-item-check:checked');
  bar.style.display = checked.length ? '' : 'none';
  const cnt = document.getElementById('dupBulkCount');
  if (cnt) cnt.textContent = `${checked.length} selected across ${new Set(Array.from(checked).map(cb => cb.closest('.dup-cluster')?.dataset.key)).size} cluster${checked.length === 1 ? '' : 's'}`;
  const selAll = document.getElementById('dupBulkSelAll');
  if (selAll) selAll.checked = all.length > 0 && all.length === checked.length;
}

function dupBulkSelectAll(on) {
  document.querySelectorAll('.dup-item-check').forEach(cb => { cb.checked = !!on; });

  document.querySelectorAll('.dup-cluster').forEach(el => {
    const n = el.querySelectorAll('.dup-item-check:checked').length;
    const c = el.querySelector('.manual-count');
    if (c) c.textContent = `${n} selected`;
  });
  updateDupBulkBar();
}

function dupBulkDelete() {

  const items = [];
  document.querySelectorAll('.dup-cluster').forEach(el => {
    const key = el.dataset.key;
    const cl = _findCluster(key);
    if (!cl) return;
    const norm = s => String(s || '').replace(/\\/g, '/').toLowerCase();
    el.querySelectorAll('.dup-item-check:checked').forEach(cb => {
      const row = cb.closest('.dup-item');
      if (!row) return;
      const iid = norm(row.dataset.iid);
      const it = cl.items.find(i => norm(i.id || i.path) === iid);
      if (it) items.push(it);
    });
  });
  if (!items.length) { toast('No items checked', 'info'); return; }
  _bulkDeleteItems(items, null);
}

function _findCluster(key) {
  return ((dupData && dupData.clusters) || []).find(c => c.key === key);
}

async function _bulkDeleteItems(items, clusterKey) {
  if (!items.length) return;
  /* A colleague's cloud copy is left out and named, never sent: Ekahau
     answers 403 to anyone but the owner. */
  const notMine = items.filter(_dupTheirs);
  items = items.filter(it => !_dupTheirs(it));
  const leftOut = notMine.length
    ? _notMineSentence(notMine.map(it => ({ name: it.name || it.id, owner: it.owner || '' })),
                       'delete')
    : '';
  if (!items.length) { toast(leftOut, 'info'); return; }
  /* The same dialog the rest of the tool deletes through.

     This was `confirm()` with a newline-joined list of names and sizes - for
     the same `delete_cloud` the main list wraps in a dialog naming the site,
     the date and who else has access. Three things were wrong with that on a
     delete nobody can undo: browsers truncate a long native dialog, so "keep
     newest, delete the rest" across every cluster could be deciding on a list
     it was not showing him; a size is the one field `_row_meta` deliberately
     leaves off, because cloud projects are stored uncompressed and local .esx
     are deflated, so the same project reads several times different; and
     nothing said who would lose access. */
  const anyCloud = items.some(it => it.side === 'cloud');
  const entries = items.map(it => (it.side === 'cloud'
    ? _cloudDeleteEntry(it.id, it.name, false)
    //: A local duplicate's whole point is that the same name exists in more
    //: than one folder, so the folder is the only thing that tells them apart.
    : { name: it.name,
        siteName: String(it.path || '').replace(/\\/g, '/')
                    .split('/').slice(-2, -1)[0] || '',
        modified: 'on this computer', sharedLine: '' }));
  const nCloud = items.filter(it => it.side === 'cloud').length;
  const nLocal = items.length - nCloud;
  const parts = [];
  if (nCloud) parts.push(`<b>${nCloud}</b> cloud project${nCloud === 1 ? '' : 's'}`);
  if (nLocal) parts.push(`<b>${nLocal}</b> local .esx file${nLocal === 1 ? '' : 's'}`);
  const body = `<p>Permanently delete ${parts.join(' and ')}.`
    + (anyCloud
        ? ' Once this runs, the cloud side will not exist anymore, for anyone.'
          + ' There is no trash to recover it from.'
        : ' This cannot be undone.')
    + '</p>' + _deleteWhatHtml(entries)
    + (leftOut ? '<p class="sub">' + e(leftOut) + '</p>' : '');
  const go = await showConfirmModal(
    anyCloud ? 'Delete from Ekahau Cloud?' : 'Delete?',
    body,
    anyCloud && !nLocal ? 'Delete from cloud' : 'Delete');
  if (!go) return;
  let ok = 0, fail = 0;
  for (const it of items) {
    try {
      const r = it.side === 'cloud'
        ? await pyApi('delete_cloud', 'projects', it.id)
        : await pyApi('delete_local', it.path);
      if (r && r.error) { fail++; toast(r.error, 'error'); }
      else ok++;
    } catch (err) { fail++; toast(err.message, 'error'); }
  }
  toast(`Deleted ${ok}${fail ? ` — ${fail} failed` : ''}`, fail ? 'error' : 'success');
  refreshData();
}

function dupKeep(key, mode) {
  const cl = _findCluster(key);
  if (!cl) return;
  const keeper = _dupKeeper(cl, mode === 'newest' ? 'newest' : 'largest');
  if (!keeper) {
    toast('Nothing in this cluster was deleted — every copy belongs to someone '
          + 'else, and Ekahau only lets a project\'s owner delete it.', 'info');
    return;
  }
  const toDelete = cl.items.filter(it => it !== keeper);
  _bulkDeleteItems(toDelete, key);
}

function dupDeleteExtras(key) {
  const cl = _findCluster(key);
  if (!cl) return;
  const toDelete = cl.items.filter(it => !it.matched);
  if (!toDelete.length) { toast('No unmatched extras in this cluster', 'info'); return; }
  _bulkDeleteItems(toDelete, key);
}

function dupDeleteAllExtras() {
  const toDelete = [];
  _dupVisibleClusters().forEach(cl => { toDelete.push(..._dupExtrasOf(cl)); });
  if (!toDelete.length) { toast('No extras in the clusters shown', 'info'); return; }
  _bulkDeleteItems(toDelete, null);
}
function dupDeleteChecked(key) {
  const el = document.querySelector(`.dup-cluster[data-key="${cssEscape(key)}"]`);
  if (!el) return;
  const cl = _findCluster(key);
  if (!cl) return;
  const checkedIids = new Set();
  el.querySelectorAll('.dup-item-check:checked').forEach(cb => {
    const row = cb.closest('.dup-item');
    if (row) checkedIids.add(row.dataset.iid);
  });
  if (!checkedIids.size) { toast('No files checked in this cluster', 'info'); return; }
  const toDelete = cl.items.filter(it => checkedIids.has(it.id || it.path));
  _bulkDeleteItems(toDelete, key);
}
function dupDeleteOne(key, iid) {
  const cl = _findCluster(key);
  if (!cl) return;

  const norm = s => String(s || '').replace(/\\/g, '/').toLowerCase();
  const target = norm(iid);
  const it = cl.items.find(i => norm(i.id || i.path) === target);
  if (it) _bulkDeleteItems([it], key);
  else toast('Could not locate that item', 'error');
}

function fmtBytes(b) {

  if (!b) return 'size unknown';
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b/1024).toFixed(1) + ' KB';
  if (b < 1073741824) return (b/1048576).toFixed(1) + ' MB';
  return (b/1073741824).toFixed(2) + ' GB';
}
function fmtRelDate(ts) {
  if (!ts) return '—';
  const now = Math.floor(Date.now() / 1000);
  const diff = now - ts;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff/60) + ' min ago';
  if (diff < 86400) return Math.floor(diff/3600) + ' hr ago';
  if (diff < 604800) return Math.floor(diff/86400) + ' days ago';

  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtExactDate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
    + ' at ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function toggleFolder(fn) {
  if (collapsed.has(fn)) collapsed.delete(fn); else collapsed.add(fn);
  renderRows();
}
/* How much the search box is hiding, filled by whichever view drew the list.
   The chips count the account rather than the search - making them follow it
   would mean a second spelling of the search predicate living in the counting
   code, which is the shape of bug this file has paid for more than once - so
   the narrowing is stated in words above the list instead. */
let _searchTotalBeforeSearch = 0;
let _searchShownNow = 0;

function renderLedger(hit) {
  const isSites = currentTab === 'sites';

  const showSynced = activeFilter === 'all' || activeFilter === 'stale';
  const showMis = activeFilter === 'all' || activeFilter === 'mismatches' || activeFilter === 'stale';
  /* `orphans` is no longer a filter he can choose - "cloud only" and "local
     only" say which side is missing, and an umbrella over them was a third
     word for the same axis. The value is still accepted so an old bookmark or
     a saved state does not land on an empty list. */
  const showOrph = activeFilter === 'all' || activeFilter === 'orphans';
  const showOrphCloud = activeFilter === 'orphans-cloud';
  const showOrphLocal = activeFilter === 'orphans-local';
  const showUnmatchedSites = activeFilter === 'unmatched-sites';
  const showUnassigned = activeFilter === 'unassigned';
  const showNameMatches = activeFilter === 'name-matches';
  const showExternal = activeFilter === 'external';
  const showUnshared = activeFilter === 'unshared';
  const showStale = activeFilter === 'stale';

  const typeFilter = /^type-(design|measured|hybrid)$/.test(activeFilter)
    ? activeFilter.slice(5).replace(/^./, c => c.toUpperCase())
    : null;

  const directMatchesType = (row) => {
    if (!typeFilter) return false;
    const t = (row && row.cloud && row.cloud.projectType) || (row && row.local && row.local.projectType);
    return t === typeFilter;
  };
  const directIsNameMatch = (row) =>
    !!(row && row.cloud && row.local && row.matchType === 'exact');
  //: The same predicate the chip counts with - see `isOutOfSync`. Two
  //: spellings of this is what made the header say three over a list of six.
  //:
  //: Plus the pairs he answered while standing here, which stay listed with
  //: their result rather than vanishing as he reads it - see `_answeredHere`.
  //: The chip goes on counting what is genuinely out of sync, because the
  //: number he is being told to act on must not include rows that are done.
  const directIsStale = (row) => isOutOfSync(row) || answeredHere(row);

  /* `anyChildMatches` and the three `rowIs…` wrappers that used it are gone.
     Each one existed to let a site answer a project's question, and
     `_siteHoldsVisible` is that idea done once and through the owner
     filter. */
  /* One question about a project, asked of a project.

     "the unit of work in this tool is the project. Sites are how projects are
     organised." Every filter but one is a question about a project, so this
     is that question - and a **site** is visible under it exactly when it
     holds at least one project that answers it and that he can see.

     That single rule replaces a per-filter site clause each of which had its
     own idea of what a site was: three of them let a site answer on its own
     behalf, and none of them asked the owner filter, which is how a chip came
     to count rows the list would not draw. */
  const projPass = (st, row) => {
    if (typeFilter) return directMatchesType(row);
    if (showStale) return directIsStale(row);
    if (showNameMatches) return directIsNameMatch(row);
    if (showUnassigned) return _isUnassignedProject(row && row.cloud);
    if (showUnshared) return _isUnshared(row && row.cloud);
    if (showExternal) return _isExternal(row && row.cloud, row && row.local);
    if (showOrphCloud) return st === 'orphan' && !!(row && row.cloud && !row.local);
    if (showOrphLocal) return st === 'orphan' && !!(row && row.local && !row.cloud);
    if (showMis && st === 'mismatch') return true;
    if (showOrph && st === 'orphan'
        && _isExternal(row && row.cloud, row && row.local)) return false;
    return (st === 'synced' && showSynced) || (st === 'mismatch' && showMis)
        || (st === 'orphan' && showOrph);
  };

  const pass = (st, row) => {
    /* A site with nothing on the other side, either way round. The one chip
       that asks about folders and sites, and it says so in its name. */
    if (showUnmatchedSites) {
      return isSites && !!(row && ((row.cloud && !row.local) || (row.local && !row.cloud)));
    }
    if (!isSites) return projPass(st, row);

    /* Under All a site stands on its own - an empty site is still a site he
       may want to file something into. Under any narrower filter it earns its
       place by holding a matching project. */
    if (activeFilter === 'all') return projPass(st, row);
    return _siteHoldsVisible(row && row.cloud, row && row.local,
                             (kid) => projPass(kid.status, kid));
  };

  const own = ownerFilter();
  const me = ((data && data.currentUser) || '').toLowerCase();
  const passOwner = buildPassOwner(own, me);

  /* `projPass` goes through too. `pass` answers "should this *site* be
     drawn"; the rows inside a site are projects and are filtered by the
     project question itself. Handing the site predicate to the children
     asked each project whether it contained a matching project, which
     nothing does, so every child disappeared. */
  if (isSites) return renderSitesTree(hit, pass, passOwner, own !== 'all' && !!me, projPass);

  const rows = [];
  (data.matched || []).forEach(p => rows.push({
    status: p.namesDiffer ? 'mismatch' : 'synced', key: 'p:' + p.cloud.id, kind: 'projects',
    matchType: p.matchType, staleness: p.staleness || null,
    /* What a comparison last found about this pair, carried from the server.
       Every tab builds its own row object out of named fields, so a field
       the server adds reaches the screen only where it is copied - and a
       missed one is silent: the row renders perfectly and simply never knows
       it has been answered. */
    comparison: p.comparison || null,
    differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated,
    cloud: p.cloud, local: p.local, sort: (p.cloud.name || p.local.name || ''),
    /* One key per side, the same as the Sites tab and nested project rows.
       Without these both cells fell back to `r.key`, so the two checkboxes
       carried the same `data-k`: one tick selected the pair, `bulkDelete`
       expanded that pair into a cloud item *and* a local item, and ticking
       the cloud box deleted the local .esx while the local box beside it
       still rendered unticked. A cloud delete cannot be undone and a local
       one can be, so they are not one decision. */
    cloudCheckKey: 's-c:' + p.cloud.id, localCheckKey: 's-l:' + p.local.path,
  }));
  (data.cloudOnly || []).forEach(s => rows.push({ status: 'orphan', key: 'c:' + s.id, kind: 'projects', cloud: s, local: null, sort: s.name || '' }));
  (data.localOnly || []).forEach(f => rows.push({ status: 'orphan', key: 'l:' + f.path, kind: 'projects', cloud: null, local: f, sort: f.name || '' }));

  const cloudCodes = new Set(rows.map(r => r.cloud && r.cloud.code).filter(Boolean));
  const localCodes = new Set(rows.map(r => r.local && r.local.code).filter(Boolean));

  //: Split for the same reason as the tree view - see the note there.
  const passesButForSearch = rows.filter(r => pass(r.status, r) && passOwner(r));
  const visible = passesButForSearch
    .filter(r => hit(r.cloud && r.cloud.name) || hit(r.local && r.local.name))
    .sort((x, y) => x.sort.localeCompare(y.sort, undefined, { sensitivity: 'base' }));
  _searchTotalBeforeSearch = passesButForSearch.length;
  const groupOf = (s) => {
    const ch = String(s || '').trim().charAt(0).toUpperCase();
    return (ch >= 'A' && ch <= 'Z') ? ch : '#';
  };
  /* The letter narrows the list, so it narrows the number over the list and
     decides whether the list is empty. Counting before it meant the head said
     three over one row, and a letter matching nothing drew no rows, no
     headings and no message. */
  const shown = visible.filter(r => !activeLetter || groupOf(r.sort) === activeLetter);
  _searchShownNow = shown.length;
  const nCloud = shown.filter(r => r.cloud).length, nLocal = shown.filter(r => r.local).length;

  let h = uncomparedBandHtml(collectUncomparedStale(shown));
  h += `<div class="ledger">`;
  h += `<div class="ledger-head"><div class="lh-cell cloud">Cloud Projects (${nCloud})</div><div class="lh-gut"></div><div class="lh-cell local">Local .esx (${nLocal})</div></div>`;
  if (!shown.length) { h += emptyLedgerMessage() + `</div>`; return h; }

  const flatByLetter = new Map();
  visible.forEach(r => {
    const g = groupOf(r.sort);
    if (!flatByLetter.has(g)) flatByLetter.set(g, []);
    flatByLetter.get(g).push(r);
  });
  const _emitFlatHeader = (g) =>
      `<div class="ledger-group-head" role="separator" data-jump-letter="${a(g)}" aria-label="Section ${a(g)}">`
    +   `<span class="glh-letter cloud">${e(g)}</span>`
    +   `<span class="glh-gap"></span>`
    +   `<span class="glh-letter local">${e(g)}</span>`
    + `</div>`;
  const allFlatLetters = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];

  const letterFilter = (L) => !activeLetter || L === activeLetter;
  let z = 0;
  allFlatLetters.forEach(letter => {
    if (!letterFilter(letter)) return;
    const groupRows = flatByLetter.get(letter);
    /* A letter with nothing under it emits nothing. It used to emit a faded
       band anyway, and it is the A-Z bar that answers "which letters do I
       have" - that bar already greys the absent ones, and it deliberately
       ignored these placeholders when working out which letters exist, so
       they carried no information at all. What they did carry was length:
       site codes cluster on a handful of first letters, so a real list opens
       on three or four empty bands before its first row and scatters another
       twenty through the rest. */
    if (!groupRows || !groupRows.length) { z = 0; return; }
    h += _emitFlatHeader(letter);
    z = 0;
    groupRows.forEach(r => {
      {
      const _stripe = (z++ % 2) === 1;
      const _det = _isExternal(r.cloud, r.local)
        //: The band under the row carries the row's owner colour too - see
        //: `.row-detail.is-external` in wd-tools.css.
        ? rowDetailHtml(r, _stripe).replace('class="row-detail ', 'class="row-detail is-external ')
        : rowDetailHtml(r, _stripe);
      h += `<div class="ledger-row ${r.status}${_stripe ? ' stripe' : ''}${_verifyFailedClass(r)}${_isExternal(r.cloud, r.local) ? ' is-external' : ''}${_det ? ' has-detail' : ''}">${cloudCell(r, localCodes)}${gutCell(r)}${localCell(r, cloudCodes)}</div>${_det}`;
    }
    });
  });

  /* Outside the ledger, not at the end of it. Appending the band inside
     `<div class="ledger">` made the DOM say these rows were part of the list,
     which is exactly how they were read. */
  h += `</div>`;
  const heldBack = _collectHeldBack(passOwner);
  if (heldBack.length && !activeLetter) h += renderHeldBackSection(heldBack);
  return h;
}

function renderSitesTree(hit, pass, passOwner, ownerFilterActive, projPass) {
  const rows = [];
  (data.matched || []).forEach(p => rows.push({
    status: p.namesDiffer ? 'mismatch' : 'synced', key: 'p:' + p.cloud.id, kind: 'sites',
    matchType: p.matchType, staleness: p.staleness || null,
    comparison: p.comparison || null,
    differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated,
    cloud: p.cloud, local: p.local, sort: (p.cloud.name || p.local.name || ''),
    cloudCheckKey: 's-c:' + p.cloud.id, localCheckKey: 's-l:' + p.local.path,
  }));
  (data.cloudOnly || []).forEach(s => rows.push({ status: 'orphan', key: 'c:' + s.id, kind: 'sites', cloud: s, local: null, sort: s.name || '' }));
  (data.localOnly || []).forEach(f => rows.push({ status: 'orphan', key: 'l:' + f.path, kind: 'sites', cloud: null, local: f, sort: f.name || '' }));

  const cloudCodes = new Set(rows.map(r => r.cloud && r.cloud.code).filter(Boolean));
  const localCodes = new Set(rows.map(r => r.local && r.local.code).filter(Boolean));

  const nameHit = (o) => o && hit(o.name);
  const childHit = (children) => !!children && (
    (children.matched || []).some(m => nameHit(m.cloud) || nameHit(m.local)) ||
    (children.cloudOnly || []).some(nameHit) ||
    (children.localOnly || []).some(nameHit)
  );
  const childrenOf = (r) => (r.cloud && r.cloud.children) || (r.local && r.local.children) || null;
  const hasKids = (children) => !!(children && (children.matched.length || children.cloudOnly.length || children.localOnly.length));

  const childOwnerHit = (children) => {

    if (!hasKids(children)) return ownerFilter() !== 'others';
    return (children.matched || []).some(p => passOwner({ cloud: p.cloud, local: p.local }))
        || (children.cloudOnly || []).some(c => passOwner({ cloud: c, local: null }))
        || (children.localOnly || []).some(l => passOwner({ cloud: null, local: l }));
  };

  /* Split in two so the search's effect can be stated rather than guessed at.
     The chips count the account; the search narrows the list without touching
     them, so something has to say so - the same reason the owner filter has a
     notice above the list. */
  const passesButForSearch = rows.filter(r => pass(r.status, r)
      && childOwnerHit(childrenOf(r)));
  const visible = passesButForSearch
    .filter(r => hit(r.cloud && r.cloud.name) || hit(r.local && r.local.name)
      || childHit(childrenOf(r)))
    .sort((x, y) => x.sort.localeCompare(y.sort, undefined, { sensitivity: 'base' }));
  _searchTotalBeforeSearch = passesButForSearch.length;

  const treeGroupOf = (s) => {
    const ch = String(s || '').trim().charAt(0).toUpperCase();
    return (ch >= 'A' && ch <= 'Z') ? ch : '#';
  };





  /* Cloud projects Ekahau has filed under no site.

     These used to be selected by `pass('orphan', ...)`, which is the *pairing*
     test - "this has no counterpart on the other side". They are a different
     thing: they have no **site**, which is Ekahau's own idea and Ekahau's own
     word. Sharing the test meant the "unpaired" chip counted one set and
     displayed another, so it read 0 and then showed two rows.

     They answer to the filter that names them, and to All. */
  /* Those projects are both things at once: filed under no site, and present
     in the cloud with nothing matching on disk. Both filters select them, and
     both counts include them - "which is correct, which means the number
     should actually be 2, not 0". */
  /* A cloud project filed under no site is a project like any other, so it
     answers to the project filter rather than to a list of two filters that
     were remembered. Naming the filters here meant "not shared" counted
     these and then drew none of them, because the band was only rendered for
     `unassigned` and `orphans-cloud`. */
  const orphans = ((data.orphans && data.orphans.cloudOnly) || [])
    .filter(o => hit(o.name) && passOwner({ cloud: o, local: null })
      && (!activeLetter || treeGroupOf(o.name) === activeLetter)
      && (activeFilter === 'all' || !projPass
          || projPass('orphan', { cloud: o, local: null })));

  /* The A-Z letter applies here too, or the head counts one set and the list
     draws another. `orphans` above is already letter-filtered, so the two
     halves of this number were built from different filter states: with a
     letter selected the head said "Cloud Sites (3)" over a single row.

     It also decides the empty state below, so a letter that selects nothing
     now says so instead of rendering zero rows, zero headings and nothing
     else at all. */
  const shown = visible.filter(r => !activeLetter || treeGroupOf(r.sort) === activeLetter);
  _searchShownNow = shown.length + orphans.length;
  const nCloud = shown.filter(r => r.cloud).length + orphans.length;
  const nLocal = shown.filter(r => r.local).length;

  /* The same set the Flat view offers, gathered out of the sites - a pair
     asking an unanswered question is the same pair whichever view he is in. */
  const childPairs = [];
  visible.forEach(r => {
    const kids = childrenOf(r);
    if (!kids) return;
    (kids.matched || []).forEach(p => {
      const row = { status: p.namesDiffer ? 'mismatch' : 'synced',
                    cloud: p.cloud, local: p.local, matchType: p.matchType,
                    staleness: p.staleness || null,
                    comparison: p.comparison || null,
                    differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated };
      if (passOwner && !passOwner(row)) return;
      if (activeFilter !== 'all' && !(projPass || pass)(row.status, row)) return;
      childPairs.push(row);
    });
  });

  let h = uncomparedBandHtml(collectUncomparedStale(childPairs));
  h += `<div class="ledger tree">`;

  /* Stored at render time, and the button runs exactly this set.

     `autoAssignAllMatched` used to rebuild it from `data` through
     `_visibleSiteRowsForBatch()`, which applied no filter, no search and no
     letter - "visible" in name only. A search that narrowed the banner to one
     project therefore left the button assigning every unassigned project in
     the account, to Ekahau, with none of the others named anywhere on screen.

     Same shape as `_uncomparedNow` above: captured where the filter
     predicates exist, which is the only place that knows what is on screen.
     Assigned unconditionally, so a render that draws no banner clears it
     rather than leaving the previous one armed. */
  const autoAssignable = _collectAutoAssignable(visible, passOwner);
  _autoAssignNow = autoAssignable;
  if (autoAssignable.length) {

    const n = autoAssignable.length;
    const verb = n === 1 ? 'matches a local file/folder but is' : 'match local files/folders but are';

    const autoOpen = _autoAssignDetailsOpen();
    const detailRows = autoAssignable.map(it =>
      `<div class="aab-detail-row"><span class="aab-project">${e(it.projectName)}.esx</span><span class="aab-destination">&#8594; ${e(it.siteName)}</span></div>`
    ).join('');
    h += `<div class="auto-assign-row" role="status">`
       +   `<div class="auto-assign-banner">`
       +     `<button class="aab-chevron${autoOpen ? ' open' : ''}" data-action="call" data-fn="toggleAutoAssignDetails" title="${autoOpen ? 'Hide' : 'Show'} projects and destinations" aria-expanded="${autoOpen}"><span class="aab-chevron-icon">&#9656;</span>${autoOpen ? 'Hide' : 'Show'} list</button>`
       +     `<button class="btn btn-blue aab-btn" data-action="call" data-fn="autoAssignAllMatched" title="Assign each of these to the site its local .esx already lives in"><span class="aab-btn-icon">&#128206;</span> Auto-assign ${n}</button>`
       +     `<span class="aab-text"><b>${n}</b> unassigned cloud project${n === 1 ? '' : 's'} ${verb} not assigned to a site. Do you want to automatically assign ${n === 1 ? 'it' : 'them'} to a site?</span>`
       +   `</div>`
       +   `<div class="aab-details"${autoOpen ? '' : ' hidden'}>${detailRows}</div>`
       + `</div>`;
  }
  const localPath = _outputDir ? ` <span class="lh-path">- ${e(_outputDir)}</span>` : '';
  h += `<div class="ledger-head"><div class="lh-cell cloud">Cloud Sites (${nCloud})</div><div class="lh-gut"></div><div class="lh-cell local"${_outputDir ? ` title="${a(_outputDir)}"` : ''}>Local Folders (${nLocal})${localPath}</div></div>`;
  if (!shown.length && !orphans.length) { h += emptyLedgerMessage() + `</div>`; return h; }

  const _emitHeader = (g) =>
      `<div class="ledger-group-head" role="separator" data-jump-letter="${a(g)}" aria-label="Section ${a(g)}">`
    +   `<span class="glh-letter cloud">${e(g)}</span>`
    +   `<span class="glh-gap"></span>`
    +   `<span class="glh-letter local">${e(g)}</span>`
    + `</div>`;
  const allLetters = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];
  const visibleByLetter = new Map();
  visible.forEach(r => {
    const g = treeGroupOf(r.sort);
    if (!visibleByLetter.has(g)) visibleByLetter.set(g, []);
    visibleByLetter.get(g).push(r);
  });

  const letterFilter = (L) => !activeLetter || L === activeLetter;
  let z = 0;
  allLetters.forEach(letter => {
    if (!letterFilter(letter)) return;
    const groupRows = visibleByLetter.get(letter);
    //: Same as Flat - see the note there. A band with nothing under it is
    //: length rather than information, and the A-Z bar is the index.
    if (!groupRows || !groupRows.length) { z = 0; return; }
    h += _emitHeader(letter);
    z = 0;
    groupRows.forEach(r => {
      const children = childrenOf(r);
      const kids = hasKids(children);
      const siteKey = r.cloud ? ('site:' + r.cloud.id) : ('folder:' + r.local.path);
      const open = (_searching && childHit(children)) || !collapsed.has(siteKey);
      r.toggle = { key: siteKey, open, hasKids: kids };
      /* The digest is computed here because this is where the predicates
         live, and it is given exactly the two `renderTreeChildren` filters
         its rows with - so the header counts the rows underneath it rather
         than the contents of the site. */
      /* `projPass`, not `pass`. The digest counts the rows drawn underneath,
         and those are projects - handing it the site predicate asks each
         project whether it contains a matching project, which reads 0 for
         every site. */
      r.digest = siteDigest(children, {
        passOwner,
        ownerMode: ownerFilter(),
        passFilter: activeFilter === 'all' ? null : (projPass || pass),
      });
      {
      const _stripe = (z++ % 2) === 1;
      const _det = _isExternal(r.cloud, r.local)
        //: The band under the row carries the row's owner colour too - see
        //: `.row-detail.is-external` in wd-tools.css.
        ? rowDetailHtml(r, _stripe).replace('class="row-detail ', 'class="row-detail is-external ')
        : rowDetailHtml(r, _stripe);
      /* The whole row opens the site.

         "it seems the only way I can expand a site is to use the chevron,
         which really seems crazy." A 20px target, ninety-eight times, for the
         most frequent action in the layout. The row carries a checkbox for
         selecting, so the row body is free to mean "open this"; the chevron
         stays as the affordance that shows which way it is. */
      h += `<div class="ledger-row tree-parent is-openable ${r.status}${_stripe ? ' stripe' : ''}${_verifyFailedClass(r)}${_isExternal(r.cloud, r.local) ? ' is-external' : ''}${_det ? ' has-detail' : ''}"`
         + ` data-toggle="${a(r.toggle.key)}" role="button" tabindex="0"`
         + ` aria-expanded="${r.toggle.open}"`
         + ` title="${r.toggle.open ? 'Collapse' : 'Expand'} this site — click anywhere on the row">`
         + `${cloudCell(r, localCodes)}${gutCell(r)}${localCell(r, cloudCodes)}</div>${_det}`;
    }

      /* Does this site match on its own account, or only through its
         children?

         "I'm just seeing 3 folders that don't have projects underneath them."
         A site owned by somebody else matches "external" by itself, and then
         the same test was applied to every project inside it - all of which
         are his - so the row survived and its contents did not.

         Matched by itself: show everything in it. Matched through a child:
         show the children that matched. */
      const siteMatchesAlone = _siteMatchesFilterAlone(r);
      /* The search gets the same treatment as the filter, one line above:
         a site matched by its own name shows everything in it, and a site
         that is only here because a project inside it matched shows the
         projects that matched. `renderTreeChildren` took `hit` and never
         looked at it, so searching for one survey in a site of a dozen
         returned all twelve. */
      const siteNameHit = hit(r.cloud && r.cloud.name) || hit(r.local && r.local.name);
      if (open) {
        h += renderTreeChildren(children, siteNameHit ? null : hit, passOwner,
                                r.cloud && r.cloud.id, r.cloud && r.cloud.name,
                                siteMatchesAlone ? null : (projPass || pass));
      }
    });
  });

  if (orphans.length) {

    h += `<div class="ledger-group-head tree-orphan-head" role="separator" aria-label="Unassigned projects — no site">`
       +   `<span class="glh-letter cloud">&#9888; Unassigned Projects — no site (${orphans.length})</span>`
       +   `<span class="glh-gap"></span>`
       +   `<span class="glh-letter local"></span>`
       + `</div>`;
    orphans.forEach((o, i) => {
      const r = { status: 'orphan', key: 'op:' + o.id, kind: 'projects', cloud: o, local: null };
      {
      const _stripe = (i % 2) === 1;
      const _det = _isExternal(r.cloud, r.local)
        //: The band under the row carries the row's owner colour too - see
        //: `.row-detail.is-external` in wd-tools.css.
        ? rowDetailHtml(r, _stripe).replace('class="row-detail ', 'class="row-detail is-external ')
        : rowDetailHtml(r, _stripe);
      h += `<div class="ledger-row orphan${_stripe ? ' stripe' : ''}${_isExternal(r.cloud, r.local) ? ' is-external' : ''}${_det ? ' has-detail' : ''}">${cloudCell(r, localCodes)}${gutCell(r)}${localCell(r, cloudCodes)}</div>${_det}`;
    }
    });
  }

  //: Outside the tree - see the note on the same move in renderLedger.
  h += `</div>`;

  const heldBack = _collectHeldBack(passOwner);
  if (heldBack.length && !activeLetter) {
    h += renderHeldBackSection(heldBack);
  }
  return h;
}

function _collectHeldBack(passOwner) {
  const pass = passOwner || (() => true);
  const seen = new Set();
  const out = [];
  const push = (h, kind) => {
    const key = (h.cloud && h.cloud.id) + '||' + (h.local && h.local.path);
    if (seen.has(key)) return;
    seen.add(key);
    if (!pass({ cloud: h.cloud, local: h.local })) return;
    out.push({ ...h, kind });
  };
  (data.heldBack || []).forEach(h => push(h, 'sites'));
  (data.matched || []).forEach(p => {
    ((p.cloud && p.cloud.children && p.cloud.children.heldBack) || [])
      .forEach(h => push(h, 'projects'));
  });
  (data.cloudOnly || []).forEach(s => {
    ((s.children && s.children.heldBack) || []).forEach(h => push(h, 'projects'));
  });
  (data.localOnly || []).forEach(f => {
    ((f.children && f.children.heldBack) || []).forEach(h => push(h, 'projects'));
  });
  ((data.orphans && data.orphans.heldBack) || []).forEach(h => push(h, 'projects'));
  return out;
}

/* One file, its candidates, and the answer that is usually right.

   Grouped by the local file rather than by the pairing, because the pairing is
   not the subject: he is looking at one file and being asked which cloud
   project it is, if any. Five rows repeating the same filename is what made
   this read as five files.

   `heldBack` entries that share a local path are one question. Anything with
   no local side falls back to its own group so nothing is dropped. */
function _groupHeldBack(heldBack) {
  const byLocal = new Map();
  heldBack.forEach(h => {
    const key = (h.local && h.local.path) || ('cloud:' + (h.cloud && h.cloud.id));
    if (!byLocal.has(key)) byLocal.set(key, { local: h.local, kind: h.kind, candidates: [] });
    byLocal.get(key).candidates.push(h);
  });
  return [...byLocal.values()];
}

function renderHeldBackSection(heldBack) {
  const groups = _groupHeldBack(heldBack);
  const nFiles = groups.length;

  const body = groups.map((g, gi) => {
    const l = g.local;
    const label = g.kind === 'sites' ? 'site' : 'project';
    const name = l ? e(l.name) + (l.isDir ? '' : '.esx') : '(no local file)';

    const candidates = g.candidates.map(h => {
      const c = h.cloud;
      return `<li class="hbc-row">
        <span class="hbc-name" title="${a(c.name)}">${e(c.name)}</span>
        <span class="hbc-reason" title="Why WD did not pair these automatically">${e(h.reason)}</span>
        <span class="hbc-actions">
          <button class="btn btn-blue btn-sm" title="Say this cloud ${label} is the same one as ${a(name)}"
                  data-action="call" data-fn="markManualMatch" data-args-json="${a(JSON.stringify([c.id, np(l && l.path), c.name, l && l.name]))}">This is the one</button>
          <button class="btn btn-secondary btn-sm" title="Never suggest this pair again"
                  data-action="call" data-fn="markNotMatch" data-args-json="${a(JSON.stringify([c.id, np(l && l.path), c.name, l && l.name]))}">Not this one</button>
        </span>
      </li>`;
    }).join('');

    const n = g.candidates.length;
    /* The answer that is usually right, as one button. Every candidate here
       was rejected for a stated reason, so "none of them" is the likely
       truth - and dismissing five rows one at a time to say it is exactly the
       tedium he keeps hitting. */
    const none = (l && n)
      ? `<button class="btn btn-secondary btn-sm hb-none"
                 title="Dismiss all ${n} suggestion${n === 1 ? '' : 's'} for this file. It stays unpaired and WD stops offering ${n === 1 ? 'this one' : 'these'}."
                 data-action="call" data-fn="heldBackNoneOfThese" data-arg="${p(l.path)}">None of these</button>`
      : '';

    return `<div class="hb-group${(gi % 2) ? ' stripe' : ''}">
      <div class="hb-file">
        <span class="hb-tag local">LOCAL FILE</span>
        <span class="hb-name" title="${a((l && l.path) || '')}">${name}</span>
        ${none}
      </div>
      <div class="hb-q">WD found <b>${n}</b> possible ${label}${n === 1 ? '' : 's'} in the cloud and was not confident enough to pair ${n === 1 ? 'it' : 'any of them'}. Pick one, or none.</div>
      <ul class="hbc-list">${candidates}</ul>
    </div>`;
  }).join('');

  const isOpen = _heldBackOpen();
  /* Its own region, outside the tree.

     It used to be appended inside `.ledger.tree` immediately after the sites,
     in the ledger's own column shape, which is what made it look like the
     contents of the site above it. Nothing here belongs to a site - these are
     questions about what pairs with what. */
  return `<div class="hb-section${isOpen ? ' open' : ''}">
      <button class="hb-head" data-action="call" data-fn="toggleHeldBack" aria-expanded="${isOpen}">
        <span class="hb-toggle${isOpen ? ' open' : ''}">&#9656;</span>
        <span class="hb-title">Not paired yet — ${nFiles} local file${nFiles === 1 ? '' : 's'} we could not match on ${nFiles === 1 ? 'its' : 'their'} own</span>
        <span class="hb-sub">These are not part of any site above. Each one is a question: which cloud project is it?</span>
      </button>
      <div class="hb-list"${isOpen ? '' : ' hidden'}>${body}</div>
    </div>`;
}

/* "None of these", once per file.

   Every candidate was already rejected by the matcher for a stated reason, so
   this is the likely answer and it should cost one click rather than five.
   Each dismissal is the same `markNotMatch` the individual button makes - one
   operation, not a second implementation of it. */
async function heldBackNoneOfThese(localPath) {
  const group = _groupHeldBack(_collectHeldBack(buildPassOwner(ownerFilter(),
    (data && data.currentUser) || ''))).find(
      //: The button carries the path through `p()`, which turns backslashes into
      //: slashes; the group holds it as the server sent it. Compare like with like.
      g => g.local && np(g.local.path) === np(localPath));
  if (!group || !group.candidates.length) return;

  const n = group.candidates.length;
  const ok = await showConfirmModal(
    'None of these?',
    '<p>Stop suggesting ' + (n === 1 ? 'this pairing' : 'these ' + n + ' pairings')
    + ' for <b>' + e(group.local.name) + '</b>.</p>'
    + '<p class="sub">The file stays where it is and stays unpaired. Nothing is '
    + 'uploaded, downloaded, renamed or deleted. If you change your mind, '
    + 'undo it from <b>Manage Not-a-Match</b> in the main menu.</p>',
    'None of these');
  if (!ok) return;

  for (const h of group.candidates) {
    await markNotMatch(h.cloud.id, group.local.path, h.cloud.name, group.local.name,
                       { silent: true });
  }
  toast('Dismissed ' + n + ' suggestion' + (n === 1 ? '' : 's') + ' for "'
        + group.local.name + '"', 'success');
  refreshData(true);
}

function _heldBackOpen() {
  try { return localStorage.getItem('wd-heldback-open') !== '0'; } catch (e) { return true; }
}

function _autoAssignDetailsOpen() {
  try { return localStorage.getItem('wd-auto-assign-open') === '1'; } catch (e) { return false; }
}
function toggleAutoAssignDetails() {
  try { localStorage.setItem('wd-auto-assign-open', _autoAssignDetailsOpen() ? '0' : '1'); } catch (e) {}
  renderRows();
}
function toggleHeldBack() {
  const now = _heldBackOpen() ? '0' : '1';
  try { localStorage.setItem('wd-heldback-open', now); } catch (e) {}
  renderRows();
}

/* An empty list has to say what emptied it.

   "Nothing here for this filter" is true and useless when the filter doing
   the emptying is one the page applied by itself at startup: an account with
   no projects of its own opens on Mine, sees nothing, and has no reason to
   suspect a filter. Name it, and offer the way out. */
/* What the search box is hiding, in words, above the list.

   The chips count the account and the search does not change them, so while a
   search is active the number on a chip and the length of the list under it
   are answers to different questions. The owner filter has had a notice for
   exactly this reason; this is the same thing for the other narrowing that was
   visible nowhere. */
function renderSearchNotice() {
  const el = document.getElementById('searchNotice');
  if (!el) return;
  const term = _activeSearchTerm();
  const hiddenN = Math.max(0, _searchTotalBeforeSearch - _searchShownNow);
  if (!term || isLocalOnlyTab(currentTab) || !hiddenN) {
    el.hidden = true; el.innerHTML = ''; return;
  }
  const noun = currentTab === 'sites' ? 'site' : 'project';
  el.hidden = false;
  el.className = 'owner-notice is-info';
  el.innerHTML = 'Showing <b>' + _searchShownNow + '</b> of <b>'
    + _searchTotalBeforeSearch + '</b> ' + noun
    + (_searchTotalBeforeSearch === 1 ? '' : 's')
    + ' — <b>' + e(term) + '</b> is hiding ' + hiddenN
    + '. The counts above are for everything.'
    + ' <button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="clearSearch">Clear search</button>';
}

/* Whatever is in the search box right now, or ''. */
function _activeSearchTerm() {
  const box = document.getElementById('searchBox');
  return box ? String(box.value || '').trim() : '';
}

/* The words on the active chip, so an empty list can name the filter the way
   its control is labelled rather than by its internal key. */
function _activeFilterLabel() {
  const el = document.querySelector('[data-filter="' + activeFilter + '"] .sum-l');
  return el ? String(el.textContent || '').trim() : '';
}

/* An empty list has to name the thing that emptied it, and there are four
   candidates. This looked only at the owner filter and at `unshared`, so a
   list emptied by the search or by a chip was blamed on the owner filter -
   offering a button that would not bring the rows back - and a letter that
   matched nothing produced no message at all.

   Narrowest cause first, because the last thing narrowed is the first thing
   worth undoing. */
function emptyLedgerMessage() {
  const cur = ownerFilter();
  const alsoNarrowed = activeFilter !== 'all' || !!activeLetter || cur !== 'all';
  const term = _activeSearchTerm();
  /* Each button carries its handler's name written out in full, rather than
     coming from a helper that takes the call as a parameter. The ratchet that
     checks every event attribute names something that exists reads the
     source, so an event attribute whose opening quote is in one string
     literal and whose value arrives by concatenation leaves it scanning past
     the closing quote and reporting every word it meets as a missing handler.
     A helper here costs that check its coverage of the whole file. */
  if (term) {
    return '<div class="empty-msg">Nothing here matches <b>' + e(term) + '</b>'
      + (alsoNarrowed ? ', with the other filters you have on' : '') + '.'
      + '<br><button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="clearSearch">Clear search</button></div>';
  }
  if (activeLetter) {
    return '<div class="empty-msg">Nothing here starts with <b>'
      + e(activeLetter) + '</b>.'
      + '<br><button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="_clearJumpLetter">Show every letter</button></div>';
  }
  /* Only sayable when nothing else is narrowing the list - otherwise it is a
     claim about his whole account made from a filtered view, and the chip
     above it may be saying a different number. */
  if (activeFilter === 'unshared') {
    return '<div class="empty-msg">Everything you own has been shared with someone.'
      + '<br><button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="setFilter" data-arg="unshared">Show all projects</button></div>';
  }
  if (activeFilter !== 'all') {
    const lbl = _activeFilterLabel();
    return '<div class="empty-msg">Nothing here matches the <b>'
      + e(lbl || 'selected') + '</b> filter.'
      + '<br><button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="setFilter" data-arg="all">Show everything</button></div>';
  }
  if (cur === 'all') return '<div class="empty-msg">Nothing here yet.</div>';
  return '<div class="empty-msg">Nothing here owned by '
    + (cur === 'mine' ? 'you' : 'anyone else')
    + ' — the owner filter is on <b>' + e(OWNER_FILTER_LABEL[cur]) + '</b>'
    + (_ownerFilterOverridden ? '' : ', your saved default')
    + '.<br><button class="btn btn-secondary own-empty-btn" data-action="call" data-fn="setOwnerFilterUI" data-arg="all">Show all owners</button></div>';
}

function buildPassOwner(own, me) {
  return (row) => {
    if (own === 'all' || !me) return true;

    const co = (row.cloud && row.cloud.owner || '').toLowerCase();
    const lo = (row.local && row.local.owner || '').toLowerCase();
    /* **Where there is a cloud side, its owner decides alone.** The local
       file's owner is `history.createdBy`, the person who made it, and
       ownership can be transferred without the creator moving with it. A
       project a colleague made and handed to him was hidden under Mine,
       shown under Others and counted External. The creator is all a
       local-only file has, so it still answers there. Same rule in
       `_passOwnerForCounts` and `_isExternal`. */
    const other = row.cloud ? !!(co && co.indexOf('@') > -1 && co !== me)
                            : !!(lo && lo.indexOf('@') > -1 && lo !== me);
    if (own === 'mine')   return !other;
    if (own === 'others') return other;
    return true;
  };
}

/* Every unassigned project the banner is currently offering, filled at render
   time - see the note at the call site. Read by `autoAssignAllMatched`, so
   what the button does is what the list says. */
let _autoAssignNow = [];

function _collectAutoAssignable(visibleSiteRows, passOwner) {
  const out = [];
  const pass = passOwner || (() => true);
  (visibleSiteRows || []).forEach(r => {
    const siteId = r.cloud && r.cloud.id;
    const siteName = r.cloud && r.cloud.name;
    if (!siteId) return;
    const children = (r.cloud && r.cloud.children) || (r.local && r.local.children);
    if (!children || !children.matched) return;
    children.matched.forEach(p => {
      /* `iOwn`, as well as the view filter. The view filter was the only
         gate here, so on All the banner proposed three assignments Ekahau
         refused with 403 - "it also shouldn't try to auto-assign them if
         they're somebody else's files". */
      if (p.cloud && p.cloud.unassigned && p.cloud.id && iOwn(p.cloud)
          && pass({ cloud: p.cloud, local: p.local })) {
        out.push({ projectId: p.cloud.id, projectName: p.cloud.name || '', siteId, siteName: siteName || '' });
      }
    });
  });
  return out;
}

async function autoAssignAllMatched() {

  /* The set the banner drew, not a fresh sweep of everything. See the note
     where it is stored. */
  const items = _autoAssignNow.slice();
  if (!items.length) { toast('Nothing to auto-assign', 'info'); return; }
  toast(`Assigning ${items.length} project${items.length === 1 ? '' : 's'}…`, 'info');
  for (const it of items) {
    opEnqueue({
      title: `Assigning "${it.projectName}" to ${it.siteName}`,
      type: 'op', pollBackend: false, undoable: false,
      retryFn: async () => pyApi('assign_to_site', it.siteId, it.projectId),
      run: async () => pyApi('assign_to_site', it.siteId, it.projectId),
    });
  }
}

/* Whether a site satisfies the active filter without help from its
   contents. Only the filters that can be true of a site itself are asked -
   everything else is a question about a file, and a site can only answer it
   through its children. */
/* Can a site be the answer to this filter, on its own?

   "site names should not be considered projects." For all but one filter the
   answer is no: the unit of work is the project, and a site appears only as
   the heading its matching projects hang under. A site that answered a
   project filter by itself put a row in front of him he could not act on in
   the way the filter implied, and added itself to a count of projects.

   `unmatched-sites` is the exception, deliberately and by name - it is the
   one chip that asks a question about folders and sites. */
function _siteMatchesFilterAlone(r) {
  const c = r && r.cloud, l = r && r.local;
  if (activeFilter === 'unmatched-sites') return !!((c && !l) || (l && !c));
  return false;
}

function renderTreeChildren(children, hit, passOwner, parentSiteId, parentSiteName, passFilter) {
  const rows = [];
  (children.matched || []).forEach(p => rows.push({
    status: p.namesDiffer ? 'mismatch' : 'synced', matchType: p.matchType, staleness: p.staleness || null, comparison: p.comparison || null, differenceKind: p.differenceKind || null, localEditedUndated: !!p.localEditedUndated, cloud: p.cloud, local: p.local, sort: (p.cloud.name || p.local.name || '')
  }));
  (children.cloudOnly || []).forEach(c => rows.push({ status: 'orphan', cloud: c, local: null, sort: c.name || '' }));
  (children.localOnly || []).forEach(l => rows.push({ status: 'orphan', cloud: null, local: l, sort: l.name || '' }));
  const totalBeforeOwner = rows.length;
  const rows2 = passOwner ? rows.filter(passOwner) : rows;

  const rowsFiltered = (passFilter && activeFilter !== 'all')
    ? rows2.filter(r => passFilter(r.status, r))
    : rows2;
  /* `hit` is null when the site matched the search by its own name - then its
     whole contents are what was asked for. Otherwise only the projects that
     matched are drawn. */
  const rows3 = hit
    ? rowsFiltered.filter(r => hit(r.cloud && r.cloud.name) || hit(r.local && r.local.name))
    : rowsFiltered;
  if (!rows3.length) {
    let msg;
    if (rowsFiltered.length && !rows3.length) msg = 'No projects here match your search.';
    else if (rows2.length && !rowsFiltered.length) msg = 'No projects here match this filter.';
    else if (totalBeforeOwner) msg = 'No projects match the owner filter.';
    else msg = 'No projects here yet.';
    return `<div class="ledger-row tree-child-empty"><div class="lr-cell child-row empty-child">${msg}</div></div>`;
  }
  rows3.sort((x, y) => x.sort.localeCompare(y.sort, undefined, { sensitivity: 'base' }));
  const cloudCodes = new Set(rows3.map(r => r.cloud && r.cloud.code).filter(Boolean));
  const localCodes = new Set(rows3.map(r => r.local && r.local.code).filter(Boolean));
  let h = '';
  rows3.forEach((r, i) => {

    r.kind = 'projects'; r.indent = true;
    r.key = 'ct:' + (r.cloud ? r.cloud.id : r.local.path);
    if (r.cloud && r.local) {
      r.cloudCheckKey = 'ct-c:' + r.cloud.id;
      r.localCheckKey = 'ct-l:' + r.local.path;
    }
    r.parentSiteId = parentSiteId;
    r.parentSiteName = parentSiteName;
    {
      const _stripe = (i % 2) === 1;
      const _det = _isExternal(r.cloud, r.local)
        //: The band under the row carries the row's owner colour too - see
        //: `.row-detail.is-external` in wd-tools.css.
        ? rowDetailHtml(r, _stripe).replace('class="row-detail ', 'class="row-detail is-external ')
        : rowDetailHtml(r, _stripe);
      h += `<div class="ledger-row tree-child ${r.status}${_stripe ? ' stripe' : ''}${_verifyFailedClass(r)}${_isExternal(r.cloud, r.local) ? ' is-external' : ''}${_det ? ' has-detail' : ''}">${cloudCell(r, localCodes)}${gutCell(r)}${localCell(r, cloudCodes)}</div>${_det}`;
    }
  });
  return h;
}


/* One icon set, drawn on one grid, at one weight.

   What was here before was emoji: ⮕ at 24px next to 12px text, plus a bin,
   a paperclip, an eye, a flag, a pair of people and a link, each of them
   rendered by whatever font the operating system chose. Two of them were
   colour-emoji on Windows and monochrome on macOS. They never shared a stroke
   weight or an optical size with each other or with the type around them,
   which is most of why this list read as something assembled rather than
   designed.

   These are 16-unit paths stroked at 1.5 in `currentColor`, so they inherit
   the colour and the disabled state of whatever they sit in, and they scale
   with the type rather than fighting it.

   **None of them appears alone.** Every one sits beside its own text label or
   inside a menu item that is text - "I forgot what hybrid meant, or external
   for that matter" applies just as much to a glyph with no word next to it.
   The single exception is the row menu's own ⋯, which is the one symbol
   with a settled meaning across every application he uses, and it carries a
   title and an aria-label. */
const ICONS = {
  chevron:   'M6 3.4 10.6 8 6 12.6',
  rename:    'M11.1 2.6a1.65 1.65 0 0 1 2.3 2.3L5.9 12.4 2.8 13.2l.8-3.1z',
  trash:     'M2.8 4.4h10.4M6.3 4.4V2.9h3.4v1.5M4.3 4.4l.6 8.3a1 1 0 0 0 1 .9h4.2a1 1 0 0 0 1-.9l.6-8.3',
  move:      'M2.4 8h8.2M8.1 5.1 11 8l-2.9 2.9M13.4 2.9v10.2',
  share:     'M6 7.4a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM2.4 13.1c0-2 1.6-3.3 3.6-3.3s3.6 1.3 3.6 3.3M11 4.1a1.7 1.7 0 1 1 0 3.4M12.1 9.8c1.2.3 2 1.2 2 2.5',
  folder:    'M1.9 12.6V3.7h4L7.3 5.5h6.8v7.1z',
  //: A funnel, for the one line that says it is showing a selection.
  filter:    'M2.4 3.2h11.2L9.3 8.1v4.9l-2.6-1.5V8.1z',
  eye:       'M1.5 8S3.8 4.2 8 4.2 14.5 8 14.5 8 12.2 11.8 8 11.8 1.5 8 1.5 8ZM8 9.6a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Z',
  flag:      'M3.9 13.6V2.6h8.2l-1.6 2.7 1.6 2.7H3.9',
  merge:     'M3.9 2.6v3.8a3 3 0 0 0 3 3h5.4M9.8 6.5l2.9 2.9-2.9 2.9',
  link:      'M6.4 9.6 9.6 6.4M6.7 4.5 8.3 2.9a2.7 2.7 0 0 1 3.8 3.8l-1.6 1.6M9.3 11.5l-1.6 1.6a2.7 2.7 0 0 1-3.8-3.8l1.6-1.6',
  down:      'M8 2.9v8.2M4.9 8 8 11.1 11.1 8M2.8 13.4h10.4',
  up:        'M8 13.1V4.9M4.9 8 8 4.9 11.1 8M2.8 2.6h10.4',
  plus:      'M8 3.2v9.6M3.2 8h9.6',
  more:      'M4 8h.01M8 8h.01M12 8h.01',
  check:     'M2.9 8.4 6.2 11.7 13.1 4.8',
  alert:     'M8 2.6 14.4 13.4H1.6zM8 6.6v3.1M8 11.6v.01',
  arrowR:    'M2.6 8h10.8M9.9 4.5 13.4 8l-3.5 3.5',
  arrowL:    'M13.4 8H2.6M6.1 4.5 2.6 8l3.5 3.5',
  notEqual:  'M3.2 6.4h9.6M3.2 9.6h9.6M10.4 2.6 5.6 13.4',
  swap:      'M2.6 5.6h9.2L9.3 3.1M13.4 10.4H4.2l2.5 2.5',
};

function ic(name, cls) {
  const d = ICONS[name];
  if (!d) return '';
  return `<svg class="ic${cls ? ' ' + cls : ''}" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="${d}"/></svg>`;
}

/* Every action a row can take, in one menu, in words.

   Each side of a row carried up to seven circular buttons that appeared on
   hover - and to make room for them the file's date was faded out, so mousing
   down the list swapped content in and out on every line. That flicker was the
   loudest thing on the page.

   One control at rest per side. It opens on a click, never on hover, and every
   item inside it is a labelled word: rename, move, share, delete. `<details>`
   gives that for nothing and is keyboard reachable without a line of script.
   The date stays where it is. */
function rowMenu(items, label) {
  const body = items.filter(Boolean).join('');
  if (!body) return '';
  const l = label || 'More actions';
  return `<details class="row-menu"><summary class="row-menu-btn" title="${a(l)}" aria-label="${a(l)}">${ic('more')}</summary>`
       + `<div class="row-menu-items">${body}</div></details>`;
}

/* `opts.blocked` is a reason the action cannot succeed.

   "technically we should block all items that are not things that you should
   be able to do... I don't want the user to be the bug catcher."

   The item stays on the menu, named and greyed, carrying its reason - rather
   than vanishing, which leaves him hunting for a control he has used before,
   or staying live and returning a 403. It is not `disabled` in the HTML
   sense: a disabled button swallows the click, and the click is how he asks
   why. `_wireDisabledBulkReasons` turns the click into the explanation, the
   same as `rdUnavailable`. */
/* `fn` is a handler's name and `args` its arguments, rather than a string of
   JavaScript to put in an attribute. The page carries a policy that forbids
   inline script, so the call is declared - `data-fn` plus one JSON argument
   list - and the shared dispatcher makes it.

   The values go in raw. They used to be run through an escJsStr wrapper at every
   call site to survive being pasted into a quoted JS expression; there is no
   expression now, so there is nothing to escape them for. `a()` on the
   encoded list is the attribute escaping, and it is in one place instead of
   twenty-five. */
function menuItem(icon, label, fn, args, opts) {
  const o = opts || {};
  if (o.blocked) {
    return `<button class="row-menu-item is-disabled" aria-disabled="true"`
         + ` title="${a(o.blocked)}">${ic(icon)}<span>${label}</span></button>`;
  }
  return `<button class="row-menu-item${o.danger ? ' danger' : ''}"`
       + ` data-action="call" data-stop="1" data-fn="${a(fn)}"`
       + ` data-args-json="${a(JSON.stringify(args || []))}"`
       + `${o.title ? ` title="${a(o.title)}"` : ''}>${ic(icon)}<span>${label}</span></button>`;
}

/* An action in the detail row: an icon, a full label, one height, one shape.

   The row underneath used to mix a filled pill, an outlined button and a
   bare-text button side by side, which is what made it look like three
   different features had each added a control and none of them had looked at
   the others. */
/* `opts.writes` is the side this action **changes**, and it decides which
   lane of the band the button is drawn in - see `rowDetailHtml`.

   It is the side written to, never the side the value is read from. "Set the
   name inside the file to match" takes its new name from the cloud project and
   writes it into the local .esx: it reads cloud, it writes local, and it is a
   local action. Getting that backwards is the whole reason the option exists.

   Omitting it means the action changes neither file - a comparison, a pairing,
   a refusal to pair - and those stay with the sentence on the left. */
/* Same contract as `menuItem`: a handler name and its arguments, declared
   rather than written out as script in an attribute. */
function rdAction(icon, label, fn, args, opts) {
  const o = opts || {};
  const side = o.writes === 'cloud' || o.writes === 'local' ? o.writes : '';
  return `<button class="rd-btn${o.primary ? ' primary' : ''}${o.danger ? ' danger' : ''}${o.quiet ? ' quiet' : ''}"`
       + `${side ? ` data-writes="${side}"` : ''}`
       + ` data-action="call" data-stop="1" data-fn="${a(fn)}"`
       + ` data-args-json="${a(JSON.stringify(args || []))}"`
       + `${o.title ? ` title="${a(o.title)}"` : ''}>`
       + `${ic(icon)}<span>${label}</span></button>`;
}


/* Split a run of rendered action buttons into the two lanes.

   The marker is on the rendered button (`data-writes`), so the split reads the
   same markup the browser will, and an action added later without a side
   simply stays on the left rather than disappearing. */
function _rdSplitBySide(html) {
  const out = { cloud: '', local: '', neutral: '' };
  const re = /<button class="rd-btn[\s\S]*?<\/button>/g;
  const found = String(html || '').match(re) || [];
  found.forEach(btn => {
    const m = /data-writes="(cloud|local)"/.exec(btn);
    if (m) out[m[1]] += btn; else out.neutral += btn;
  });
  return out;
}


/* What is inside this site, and how much of it wants him.

   "the user doesn't really care about all of the files all at once - they only
   care about individual sites and files", and he works one site at a time. So
   the sites are closed when the page opens and the flat list is an index
   rather than the workspace.

   A closed site has to earn being opened, which means its one line must answer
   "is there anything for me in here". It counts what is inside: a pair whose
   names disagree, or whose dates have moved, or that only exists on one side,
   is something he has to decide about; everything else is done. When there is
   nothing, the line says so quietly and he moves on. */
/* `opts.passFilter` / `opts.passOwner` are the *same* predicates the children
   are drawn with, so the digest describes the rows he can see.

   "at the top it says three files, one needs a decision, and I only see one
   file. So where are the three files?"

   It counted the whole site while the list underneath showed the rows that
   survived the filter, so with "out of sync" applied the header said three and
   the list said one, and the two other files - correctly hidden, because they
   are in sync - existed only as a number he could not reconcile against
   anything. The header was true about the site and false about the screen, and
   the screen is what he is reading.

   Both counts are kept: `shown` is what is on screen and `total` is what is in
   the site, so the line can say "1 of 3" rather than quietly dropping the
   context. */
function siteDigest(children, opts) {
  if (!children) return null;
  const o = opts || {};
  const rows = [];
  (children.matched || []).forEach(p => rows.push({
    status: p.namesDiffer ? 'mismatch' : 'synced', cloud: p.cloud, local: p.local,
    matchType: p.matchType, staleness: p.staleness || null,
    comparison: p.comparison || null,
    namesDiffer: !!p.namesDiffer, paired: true,
  }));
  (children.cloudOnly || []).forEach(c => rows.push({
    status: 'orphan', cloud: c, local: null, paired: false }));
  (children.localOnly || []).forEach(l => rows.push({
    status: 'orphan', cloud: null, local: l, paired: false }));

  const total = rows.length;
  const ownerVisible = o.passOwner ? rows.filter(o.passOwner) : rows;
  let visible = ownerVisible;
  if (o.passFilter) visible = visible.filter(r => o.passFilter(r.status, r));

  let attention = 0, unpaired = 0, checking = 0, unchecked = 0;
  visible.forEach(r => {
    //: `typeof` for the probes that slice this function out on its own.
    const read = r.paired && typeof pairDataState === 'function' ? pairDataState(r) : '';
    if (read === 'pending') checking++;
    else if (read === 'failed') unchecked++;
    if (!r.paired) unpaired++;
    //: `isOutOfSync` rather than the raw flag, for the same reason the chip
    //: uses it: a pair already compared and settled is not a decision.
    else if (r.namesDiffer || isOutOfSync(r)) attention++;
  });
  const shown = visible.length;
  /* Who hid them. "2 of 7 files" with only two rows underneath left five
     files that existed as a number and nowhere else: they belonged to other
     people, and the Owner filter on Mine was hiding them. A count that
     narrows has to say which control did it, so the two causes are kept
     apart - `byOwner` is the Owner toggle, `byFilter` is the status filter. */
  return { total, shown, narrowed: shown !== total,
           byOwner: total - ownerVisible.length,
           byFilter: ownerVisible.length - shown,
           ownerMode: o.ownerMode || 'all',
           attention, unpaired, checking, unchecked,
           ok: shown - attention - unpaired };
}

function siteDigestHtml(r) {
  /* `renderSitesTree` computes this where the filter predicates are in
     scope and hangs it on the row, the same way it hangs `toggle`. Falling
     back to the unfiltered count keeps the function usable on its own. */
  const children = (r.cloud && r.cloud.children) || (r.local && r.local.children) || null;
  const d = r.digest || siteDigest(children);
  if (!d || !d.total) {
    return `<span class="cell-meta site-digest is-empty">empty</span>`;
  }

  const plural = (n) => `${n} file${n === 1 ? '' : 's'}`;
  if (d.narrowed) {
    /* Name the control that is hiding the rest. Owner first: it is the one
       that is on by default (Mine) and the one a reader does not connect to
       a count in a site's header. */
    const ownerWord = d.ownerMode === 'mine' ? 'Mine'
                    : d.ownerMode === 'others' ? 'Others' : '';
    const ownerWho = d.ownerMode === 'others'
      ? `${d.byOwner} of yours`
      : `${d.byOwner} owned by someone else`;
    const why = [];
    if (d.byOwner) {
      why.push(`${ownerWho} ${d.byOwner === 1 ? 'is' : 'are'} hidden by the Owner filter${ownerWord ? ' (' + ownerWord + ')' : ''}`
        + ' - choose All in the toolbar to see ' + (d.byOwner === 1 ? 'it' : 'them'));
    }
    if (d.byFilter) {
      why.push(`${d.byFilter} ${d.byFilter === 1 ? 'is' : 'are'} hidden by the status filter you have on`);
    }
    const title = `This site holds ${plural(d.total)}; ${d.shown} ${d.shown === 1 ? 'is' : 'are'} shown. `
      + (why.length ? why.join('. ') + '.' : 'The rest are hidden by a filter.');
    const parts = [`${d.shown} of ${plural(d.total)}`];
    if (d.byOwner) {
      parts.push(d.ownerMode === 'others' ? `${d.byOwner} yours hidden`
                                          : `${d.byOwner} from other owners hidden`);
    }
    if (d.byFilter) parts.push(`${d.byFilter} hidden by filter`);
    if (d.attention) parts.push(`${d.attention} need${d.attention === 1 ? 's' : ''} a decision`);
    if (d.unpaired) parts.push(`${d.unpaired} unpaired`);
    /* No "all in sync" under a filter. That is a claim about the site, and
       what is on screen is a selection from it. */
    return `<span class="cell-meta site-digest ${d.attention + d.unpaired ? 'is-attention' : 'is-filtered'}" title="${a(title)}">`
         + `${ic(d.attention + d.unpaired ? 'alert' : 'filter')}${parts.join(' · ')}</span>`;
  }

  const files = plural(d.total);
  const needs = d.attention + d.unpaired;
  if (!needs && (d.checking || d.unchecked)) {
    const what = d.checking ? `checking ${d.checking}` : `${d.unchecked} not checked`;
    return `<span class="cell-meta site-digest is-filtered" title="The project data has not been read from both copies of every file in this site yet.">`
         + `${ic(d.checking ? 'swap' : 'alert')}${files} · ${what}</span>`;
  }
  if (!needs) {
    return `<span class="cell-meta site-digest is-clear" title="Every file in this site is paired, and its project data matches on both sides.">`
         + `${ic('check')}${files} · all in sync</span>`;
  }
  const parts = [];
  if (d.attention) parts.push(`${d.attention} need${d.attention === 1 ? 's' : ''} a decision`);
  if (d.unpaired) parts.push(`${d.unpaired} unpaired`);
  return `<span class="cell-meta site-digest is-attention" title="${a('Open this site to deal with ' + (needs === 1 ? 'it' : 'them') + '.')}">`
       + `${ic('alert')}${files} · ${parts.join(' · ')}</span>`;
}

function matchBadgeHtml(r, kind) {

  const rowKind = kind || r.kind;
  const isSite = rowKind === 'sites';
  const spec = (isSite && r.matchType === 'exact')
    ? MATCH_BADGE_SPEC_SITE_EXACT
    : (MATCH_BADGE_SPEC[r.matchType] || MATCH_BADGE_SPEC.exact);
  const c = r.cloud, l = r.local;
  const isManual = r.matchType === 'manual';
  const onclick = isManual
    ? `data-action="call" data-fn="unmarkManualMatch" data-args-json="${a(JSON.stringify([c && c.id || '', np(l && l.path || ''), c && c.name || '', l && l.name || '']))}"`
    : '';
  const cursor = isManual ? ' clickable' : '';
  return `<span class="match-badge mb-${spec.cls}${cursor}" title="${a(spec.title)}"${onclick ? ' ' + onclick : ''}>${spec.label}</span>`;
}
/* The label is words; the coloured dot in front of it is the marker.

   These each carried a glyph of their own - a tick, a tilde, a question mark,
   a star - from when the chip was a filled pill and the glyph was the only
   thing distinguishing one colour from another at a glance. With a dot in
   front of every one of them, the row read "* / Same file". */
/* Each label says what was *determined*, not how sure it feels.

   "instead of 'same file' we should have, you know, exact match." He is right,
   and the same vagueness ran through all of them. "Same file" was the name of
   a *pairing* - the two carry Ekahau's id - and nothing had been compared, so
   it claimed more than was known. `Exact match` is reserved for the finding
   that earns it: a content comparison that came back identical. */
const MATCH_BADGE_SPEC = {
  manual: { cls: 'manual', label: 'You linked it', title: 'You paired these by hand. Click to unlink and go back to auto-matching.' },
  id:     { cls: 'id',     label: 'Same project',  title: 'One project in two places: both .esx files carry the same Ekahau project ID. That is who they are — it does not say the contents match. Use Check what differs for that.' },
  exact:  { cls: 'exact',  label: 'Same name',     title: 'The two names are identical. Nothing else has been checked — no shared Ekahau ID, and the contents have not been compared.' },
  code:   { cls: 'code',   label: 'Same site code', title: 'The site codes match and the names are close. Probably the same project; nothing is proven.' },
  fuzzy:  { cls: 'fuzzy',  label: 'Similar name',  title: 'Some words in common. A guess from the wording alone — worth a look before syncing.' },
};

const MATCH_BADGE_SPEC_SITE_EXACT = {
  cls: 'id',
  label: 'Same name',
  title: 'The two names match. A site has no stronger identity to compare - a folder carries no internal ID - so for a site pair this is as far as matching goes.',
};

/* Which pairings may be overwritten from the cloud.

   An id match is proven - the same Ekahau project id is stamped inside both
   .esx files - and a manual match is one the user made deliberately. A code or
   fuzzy match is only our reading of the names, and overwriting a file on a
   guess is how someone loses the wrong project, so those stay unactionable and
   say so. Confirming such a pair by hand promotes it to manual, which is
   actionable - the gate is something you can satisfy, not a wall. */
const PULLABLE_MATCH_TYPES = new Set(['id', 'manual', 'exact']);

/* Which pairings may be pushed *up* over the cloud copy.

   Narrower than pulling, on purpose. A pull replaces a local file with the
   cloud copy, and the cloud still holds that copy afterwards - the wrong pull
   is re-pullable. A push *deletes* the cloud project it replaced, and a cloud
   delete does not come back - so the pair has to be proven rather than
   guessed. An id match is Ekahau's own stamp and a manual match is one he made
   deliberately; a bare name match is neither, and "SITE1 Building 2" matching
   the wrong "SITE1 Building 2" would destroy the wrong project.

   The same asymmetry the delete confirmations already use: recoverable one way,
   not the other, so the friction is not symmetric either.

   **`exact` was excluded at first and that was the bug.** It made the control
   unusable for the case he actually has. A project built locally and uploaded
   gets Ekahau's id stamped into the *cloud* copy; the local file only carries
   it once the project has been downloaded back. So "local is newer and there
   is no shared id" is not an oddity, it is the normal state of a project he
   has worked on since the last download - and it was the one thing refused.

   It is allowed and it asks first, naming the cloud project it will delete.
   Unrecoverable earns friction, not a wall. A `code` or `fuzzy` pairing is
   still refused: there the two names do not even match, so there is nothing
   for him to confirm against. */
const PUSHABLE_MATCH_TYPES = new Set(['id', 'manual', 'exact']);

//: Which of those are proven rather than inferred. The rest get a confirm.
const PROVEN_MATCH_TYPES = new Set(['id', 'manual']);

/* Replacing the cloud copy uploads and then **deletes** the old project, so
   it needs ownership as well as a proven pair. Pulling does not: a download
   writes only to his disk. */
function canPushToCloud(r) {
  return !!(r && r.cloud && r.local && (r.kind || currentTab) !== 'sites'
            && /\.esx$/i.test(String(r.local.path || ''))
            && iOwn(r.cloud)
            && PUSHABLE_MATCH_TYPES.has(r.matchType));
}

function canPullFromCloud(r) {
  return !!(r && r.cloud && r.local && (r.kind || currentTab) !== 'sites'
            && PULLABLE_MATCH_TYPES.has(r.matchType));
}

/* What a comparison found, so the row can show it at rest.

   Keyed by the pair, not the row, because the ledger re-renders constantly and
   an answer he waited on should survive that. Cleared when the pair changes on
   either side, since the answer is then about a file that no longer exists. */
const _compareResults = new Map();
function _compareKey(cloudId, localPath) {
  return String(cloudId || '') + '\u0000' + String(localPath || '').replace(/\\/g, '/').toLowerCase();
}
/* The dates the pair carried when a comparison was taken, so the answer can
   be retired when it stops being about the same two files. */
function _pairMtimes(cloudId, localPath) {
  /* Before any list has been rendered there is nothing to read the dates
     from, and that is an ordinary state rather than a fault - it is what a
     comparison started from a deep link or a restored session sees. It used
     to be called only after the request had gone out, so a throw here cost
     nothing; called before it, to stamp the request, a throw would mean the
     comparison never ran at all. */
  if (typeof rowData === 'undefined' || !rowData) return null;
  const lp = String(localPath || '').replace(/\\/g, '/').toLowerCase();
  const cid = String(cloudId || '');
  for (const k of Object.keys(rowData)) {
    const d = rowData[k];
    if (!d || d.kind !== 'pair') continue;
    if (String(d.cloudId || '') !== cid) continue;
    if (String(d.localPath || '').replace(/\\/g, '/').toLowerCase() !== lp) continue;
    return { c: Number(d.cloudMtime) || 0, l: Number(d.localMtime) || 0 };
  }
  return null;
}

/* Does a stored comparison still describe the pair in front of us?

   It is a measurement of two files at a moment. The comment above this map
   has always said it is "cleared when the pair changes on either side", and
   nothing cleared it - so a pair compared at 09:00 and edited in Ekahau at
   10:00 went on reporting the 09:00 answer. That answer feeds
   `comparisonIsSettled`, which feeds `isOutOfSync` and the row's own actions,
   and a settled row draws no action at all: the newer cloud copy became
   invisible until the page was reloaded.

   Either date moving is enough to retire it. Re-asking costs one button; not
   asking costs him the change somebody else made. */
function _compareStillApplies(res, r) {
  if (!res || !res._seen) return true;
  if (res._size !== undefined && res._size !== (Number(r && r.local && r.local.size) || 0)) return false;
  const c = Number(r && r.cloud && r.cloud.mtime) || 0;
  const l = Number(r && r.local && r.local.mtime) || 0;
  return res._seen.c === c && res._seen.l === l;
}

/* Pairs he answered in this sitting, so the row does not leave while he is
   reading the answer.

   "there are three files that say they needed to be checked, and when I check
   them they just go away."

   He is under the filter for rows that need a decision, and the filter is
   right: a pair whose contents have been proven identical is no longer out of
   sync, so it stops matching. The trouble is that answering the question was
   what removed the row - the result arrived and left in the same instant, and
   the thing he pressed the button to find out was never on screen.

   So a row answered here keeps its place under the filter and shows its
   result. It is not the filter being switched off: the row is listed because
   its answer is known and displayed, and the moment he changes filter, tab or
   reloads the list it is gone like any other settled pair. `clear()` is
   called from exactly those three places. */
const _answeredHere = new Set();

/* When the comparison on this row was taken.

   A row that is calm about a date difference has to say why it is calm. The
   dates still disagree - that is what put the row in front of him - and
   "Exact match" without a date reads as the tool having an opinion. "Exact
   match - the contents and the name are the same on both sides. Nothing to
   do. · checked 21 Sep" is the evidence for the opinion, and it is the thing
   that tells him whether the answer predates the change he is thinking of.

   Empty when there is no stamp, which is a comparison taken before this was
   recorded. Silence is right there: inventing today's date for an answer of
   unknown age would be worse than not saying. */
function checkedWhen(cmp) {
  const t = Number(cmp && cmp.checkedAt) || 0;
  if (!t) return '';
  const d = new Date(t * 1000);
  if (isNaN(d.getTime())) return '';
  return ' · checked ' + d.toLocaleDateString(undefined,
                                              { day: 'numeric', month: 'short' });
}

function answeredHere(r) {
  return !!(r && r.cloud && r.local
            && _answeredHere.has(_compareKey(r.cloud.id, r.local.path)));
}

function forgetAnsweredHere() {
  _answeredHere.clear();
}

function compareResultFor(r) {
  if (!r || !r.cloud || !r.local) return null;
  const res = _compareResults.get(_compareKey(r.cloud.id, r.local.path)) || null;
  if (_compareStillApplies(res, r)) {
    if (res) return res;
    /* Nothing from this page session. The server keeps the last comparison
       against the dates both sides carried when it was taken, and hands it
       back on the row only while it still describes them - so an answer he
       gave yesterday is still an answer today, and one that has been
       overtaken by an edit is not offered at all. Before this, the verdict
       lived in the Map above and nowhere else: every reload asked him the
       same question and threw away what he had already paid a full project
       download to learn. */
    return (r.comparison && typeof r.comparison === 'object')
      ? r.comparison : null;
  }
  return null;
}

/* Every pair's data is read, not assumed from its dates.

   "the local copy and the cloud copy are matching up as the same project but
   the cloud project has differing AP heights". A pair sharing Ekahau's id
   whose saved dates agreed was shown as in step, and its site as "all in
   sync", with nothing having opened either copy - `compare_with_cloud` only
   ran when he pressed Check. So each pair the dates call fine is now compared
   as soon as the list is drawn, record for record, without the image and
   sample files. Until a pair has been read it does not say it is in step.

   A pass lasts until he asks for the list again. The cloud's date is not
   trusted to move when the cloud copy does. */
let _verifyPass = 1;
let _verifyWorkers = 0;
let _verifyRenderTimer = null;
const _verifyQueue = [];
const _verifyPending = new Set();
const _verifyFailed = new Map();
const VERIFY_WORKERS = 2;

function restartDataVerify() {
  _verifyPass++;
  _verifyQueue.length = 0;
  _verifyPending.clear();
  _verifyFailed.clear();
}

/* 'verified', 'differs', 'pending', 'failed', or '' where there is nothing to
   say: not a pair of files, or a date difference the row already asks about. */
function pairDataState(r) {
  if (!r || !r.cloud || !r.local) return '';
  if (!/\.esx$/i.test(String(r.local.path || ''))) return '';
  //: A file short of its survey samples is already flagged by the row.
  if (Number(r.local.surveyGaps) > 0) return '';
  const cmp = compareResultFor(r);
  if (cmp && cmp.designDiffers) return 'differs';
  if (r.staleness) return '';
  if (cmp && cmp._pass === _verifyPass) return 'verified';
  return _verifyFailed.has(_compareKey(r.cloud.id, r.local.path)) ? 'failed' : 'pending';
}

function verifyPairData(list) {
  if (!list) return;
  const take = (pr) => {
    const state = pairDataState(pr);
    //: A difference remembered from before this pass has no values with it.
    const bare = state === 'differs' && (compareResultFor(pr) || {})._pass !== _verifyPass;
    if (state !== 'pending' && !bare) return;
    const key = _compareKey(pr.cloud.id, pr.local.path);
    if (_verifyPending.has(key)) return;
    _verifyPending.add(key);
    _verifyQueue.push({ key, bare, pass: _verifyPass, cloudId: pr.cloud.id, path: pr.local.path,
                        c: Number(pr.cloud.mtime) || 0, l: Number(pr.local.mtime) || 0,
                        size: Number(pr.local.size) || 0 });
  };
  const kids = (x) => { if (x) (x.matched || []).forEach(take); };
  (list.matched || []).forEach(pr => {
    take(pr);
    kids((pr.cloud && pr.cloud.children) || (pr.local && pr.local.children));
  });
  (list.cloudOnly || []).forEach(x => kids(x.children));
  (list.localOnly || []).forEach(x => kids(x.children));
  kids(list.orphans);
  while (_verifyWorkers < VERIFY_WORKERS && _verifyWorkers < _verifyQueue.length) {
    _verifyWorker();
  }
}

async function _verifyWorker() {
  _verifyWorkers++;
  while (_verifyQueue.length) {
    const job = _verifyQueue.shift();
    if (job.pass !== _verifyPass) continue;
    let res = null, why = '';
    try {
      //: Re-reading a remembered difference sends no date, so a reading that
      //: leaves the images out cannot overwrite one that found an image.
      res = await pyApi('compare_with_cloud', job.path, job.cloudId, '',
                        job.bare ? 0 : job.c, true, true);
      if (!res || res.error) why = (res && res.error) || 'No answer';
      else if (typeof res.designDiffers !== 'boolean') why = 'No comparison came back';
    } catch (err) {
      why = err.message || String(err);
    }
    if (job.pass !== _verifyPass) continue;
    if (!job.bare) _verifyPending.delete(job.key);
    if (job.bare && (why || !res.designDiffers)) continue;
    if (why) {
      _verifyFailed.set(job.key, why);
      //: Signed out: every remaining request would fail the same way.
      if (res && res.sessionDead) {
        _verifyQueue.splice(0).forEach(j => { _verifyFailed.set(j.key, why); _verifyPending.delete(j.key); });
      }
    } else {
      res._seen = { c: job.c, l: job.l };
      res._size = job.size;
      res._pass = job.pass;
      _compareResults.set(job.key, res);
    }
    _renderAfterVerify();
  }
  _verifyWorkers--;
}

/* Answers arrive one a second or so; the list is redrawn for a batch of them. */
function _renderAfterVerify() {
  if (_verifyRenderTimer) return;
  _verifyRenderTimer = setTimeout(() => {
    _verifyRenderTimer = null;
    if (typeof renderRows === 'function') renderRows();
  }, 1500);
}

/* What reading the two copies found, in the column that names the match. */
const DATA_BADGE_SPEC = {
  verified: { cls: 'id',     label: 'Data matches',  title: 'Every project data record was read from both copies and they agree. Floor plan images and survey sample files are compared by Check what differs.' },
  differs:  { cls: 'orphan', label: 'Data differs',  title: 'The two copies hold different project data. The row below says what.' },
  pending:  { cls: 'fuzzy',  label: 'Checking data', title: 'Reading the cloud copy. Until that finishes, nothing says these two match.' },
  failed:   { cls: 'code',   label: 'Data not checked', title: 'The cloud copy could not be read, so nothing says these two match.' },
};

function dataBadgeHtml(r) {
  const state = pairDataState(r);
  if (!state) return '';
  const spec = DATA_BADGE_SPEC[state];
  const why = state === 'failed'
    ? ' ' + (_verifyFailed.get(_compareKey(r.cloud.id, r.local.path)) || '') : '';
  return `<span class="match-badge mb-${spec.cls}" title="${a(spec.title + why)}">${spec.label}</span>`;
}

/* Download the cloud copy and diff it against the local file.

   This is the answer to "are we able to actually analyse the contents ...
   kind of like a hashing situation". Hashing the archive cannot work - the
   cloud assembles a ZIP on demand and stores uncompressed while a local .esx
   is deflated - but comparing the contents is straightforward, and it turns
   "the cloud timestamp is later" into "three access points and a floor plan
   image differ", which is a fact rather than an inference.

   It is read-only and writes nothing to disk on either side, so it is safe to
   run across a whole selection before deciding anything. */
/* Rows that are mid-action, so the click is visible the instant it lands. */
const _rowBusy = new Map();

/* Keyed on whichever side exists.

   This used to build the key from both, and `rowIsBusy` returned null unless
   the row had both - so an unpaired row could never say it was working. The
   actions that were still silent are exactly the ones that operate on unpaired
   rows: download a cloud project with no local copy, link a local file with no
   project. The mechanism was excluding its own remaining cases. */
function _rowKey(cloudId, localPath) {
  return _compareKey(cloudId || '', localPath || '');
}

function rowIsBusy(r) {
  if (!r) return null;
  const id = (r.cloud && r.cloud.id) || '';
  const path = (r.local && r.local.path) || '';
  if (!id && !path) return null;
  return _rowBusy.get(_rowKey(id, path)) || null;
}

/* Mark a row for as long as something is running on it.

   Takes the promise the action already has and clears the mark when it
   settles, whichever way it settles. An action that forgets to clear its own
   mark is the stuck spinner, which is the failure this exists to prevent. */
function _busyWhile(cloudId, localPath, label, promise) {
  _setRowBusy(cloudId, localPath, label);
  const done = () => _setRowBusy(cloudId, localPath, null);
  if (promise && typeof promise.then === 'function') {
    promise.then(done, done);
  } else {
    done();
  }
  return promise;
}

/* Long enough that a slow upload is not interrupted, short enough that he is
   never left watching a spinner with nothing behind it. */
const ROW_BUSY_CEILING_MS = 30000;
const ROW_BUSY_OP_SILENCE_MS = 300000;
const _rowBusyTimers = new Map();

/* **The 30 seconds is for a row with nothing behind it.** A row marked
   "working" while no operation holds it is the stuck-spinner failure, and half
   a minute is the right patience for that.

   It is the wrong patience for a row an operation in the queue is working on.
   Replacing a large project uploads the file and then waits for Ekahau to
   process it, which takes minutes by design, and the clock cried "taking
   longer than expected" at 30 seconds over work that was going fine - while
   the Working panel beside it showed the progress. So while an operation that
   marks this row is queued, or running and still reporting, the clock re-arms
   and says nothing. It speaks only when the operation has gone quiet for
   `ROW_BUSY_OP_SILENCE_MS`, which is what a hang looks like. */
function _setRowBusy(cloudId, localPath, what) {
  const k = _rowKey(cloudId, localPath);
  const timer = _rowBusyTimers.get(k);
  if (timer) { clearTimeout(timer); _rowBusyTimers.delete(k); }

  if (what) {
    _rowBusy.set(k, what);
    /* A row that says "Working" forever is the original complaint wearing a
       spinner. If nothing settles it, it stops claiming and says so. */
    const arm = (ms) => {
      _rowBusyTimers.set(k, setTimeout(() => {
        _rowBusyTimers.delete(k);
        if (_rowBusy.get(k) !== what) return;
        const holder = (typeof _opOrder !== 'undefined')
          ? _opOrder.map(id => _ops.get(id))
              .find(o => o && o.busyKey === k
                         && (o.status === 'queued' || o.status === 'running'))
          : null;
        if (holder) {
          const quiet = holder.status === 'running'
            ? Date.now() - (holder.lastSignalAt || holder.startedAt || Date.now())
            : 0;
          if (quiet < ROW_BUSY_OP_SILENCE_MS) {
            arm(ROW_BUSY_CEILING_MS);
            return;
          }
        }
        _rowBusy.delete(k);
        toast(holder
          ? 'Ekahau Cloud has not reported any progress on this for 5 minutes — the row '
            + 'no longer says it is working. Use Re-check to find out where it got to.'
          : 'That is taking longer than expected — the row no longer says it '
            + 'is working. Use Re-check to find out where it got to.', 'error');
        if (typeof renderRows === 'function') renderRows();
      }, ms));
    };
    arm(ROW_BUSY_CEILING_MS);
  } else {
    _rowBusy.delete(k);
  }
  /* Marking a row must never be able to break the action it is decorating.
     This is decoration on top of an operation; if the list is not there to
     redraw, the operation still runs. */
  if (typeof renderRows === 'function') renderRows();
}

/* Re-evaluate one pair and draw what it now is.

   This is the whole answer to "you don't have any idea if it worked". An
   action owns the state it changed: it re-runs the comparison for its own pair
   - one call, not ninety-eight - and renders the result, so the row he is
   looking at states the outcome of the thing he just did. He never has to
   press Check a second time to find out whether the first one worked, and he
   never waits on a background poll to be told what he already did. */
async function settlePair(cloudId, localPath, opts) {
  const o = opts || {};
  try {
    /* `path` first, then `cloudId` - the order `API_MAP` maps positionally
       onto, and the order `compare_with_cloud(local_path, cloud_project_id)`
       takes. Sent the other way round, the cloud id arrived as the local path,
       `_assert_inside` refused it, and every confirmation this function exists
       to make failed with "Local path is outside the configured folder". */
    /* The dates the pair carries now. They stamp the answer here and go to
       the server with the request, which records the comparison against the
       same two numbers - so the stored answer retires on exactly the movement
       this page retires it on, rather than on a second idea of "changed". */
    const seen = _pairMtimes(cloudId, localPath);
    const r = await pyApi('compare_with_cloud', localPath, cloudId, '',
                          (seen && seen.c) || 0, false, true);
    if (r && !r.error) {
      //: Stamped with the dates the pair carried, so the answer retires when
      //: either side moves - see `_compareStillApplies`.
      r._seen = seen;
      if (typeof _verifyPass === 'number') r._pass = _verifyPass;
      _compareResults.set(_compareKey(cloudId, localPath), r);
      _answeredHere.add(_compareKey(cloudId, localPath));
      /* A comparison is measured where a date is inferred, so a proven
         identical pair stops being reported as out of sync. Nothing is
         rewritten on disk - this is the tool declining to keep asking a
         question it has just answered. */
      if (!r.designDiffers && r.nameState !== 'internal_only') {
        _clearStaleness(cloudId);
      }
    } else if (r && r.error && !o.quiet) {
      toast('Could not confirm the result: ' + r.error, 'error');
    }
  } catch (err) {
    if (!o.quiet) toast('Could not confirm the result: ' + err.message, 'error');
  } finally {
    _setRowBusy(cloudId, localPath, null);
  }
}

/* Stop the pair differing, rather than remembering that the difference does
   not matter.

   "Why are we not fixing the difference, if it's something we can identify -
   like a date, or the internal project number or name?"

   The comparison already says what differs. When nothing in the design has
   moved, what is left is the project name written inside the .esx and the
   modified date, and both of those are ours to write. Writing them ends the
   question instead of annotating it.

   **It writes the local file and never the cloud**, which is the part worth
   being explicit about. Renaming the cloud project would stamp its own
   `modifiedAt`, so the pair would read "cloud newer" again the moment it was
   fixed - the discrepancy moved rather than removed. Taking the cloud's name
   and date into the local file leaves both sides saying the same thing and
   neither of them newer.

   **`tools/cloud_realign.py` does the work**, scoped to a selection. It was
   written as a function taking a `CloudManager` for exactly this, and there
   is no second copy of "write to his project files" anywhere. (The dev
   toolbar's whole-account sweep over the same function was a one-off repair
   and was removed in v2.193.0.)

   Two passes, and the first one is the real work: the preview downloads and
   compares every pair and then writes nothing, so what he agrees to is the
   decision itself rather than a guess about it. The live run re-derives
   everything - a file can change between the two, and the proof has to be
   current at the moment of writing. */
async function reconcilePairs(pairs) {
  const list = (pairs || []).filter(p => p && p.cloudId);
  if (!list.length) { toast('Nothing to reconcile', 'info'); return; }
  const ids = list.map(p => p.cloudId);
  const n = ids.length;

  let preview;
  try {
    preview = await opEnqueue({
      title: `Checking ${n} pair${n === 1 ? '' : 's'}`,
      sub: 'Comparing contents. Nothing is changed by this pass.',
      type: 'compare', undoable: false, pollBackend: false,
      run: async (opId) => {
        const r = await pyApi('reconcile_pairs', ids, true, opId);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
    }).promise;
  } catch (err) {
    toast('Could not check: ' + err.message, 'error');
    return;
  }
  if (!preview) return;
  /* Removed from the queue before it ran. That settles as `{cancelled}`,
     which has no `aligned` - and read on as a result it said "Nothing
     needed changing" about pairs nobody had looked at. */
  if (preview.cancelled) {
    toast('Check cancelled — nothing was compared or changed', 'info');
    return;
  }

  const willFix = preview.aligned || [];
  const wontFix = preview.skipped || [];
  const broke = preview.failed || [];

  if (!willFix.length) {
    /* Nothing to do is an answer, and it has a reason per row. Saying only
       "nothing to reconcile" over a row he just pressed a button on is the
       silence this tool keeps being caught by. */
    const why = (wontFix[0] && wontFix[0].reason)
      || (broke[0] && broke[0].error)
      || 'Nothing needed changing.';
    toast(n === 1 ? why : `None of the ${n} could be made to match — ${why}`,
          'info');
    return;
  }

  //: Every file named, with the specific edits to it. Never "and 12 more":
  //: this writes to his projects, and the list is the thing he is agreeing
  //: to.
  const rows = willFix.map(a =>
    `<li><b>${e(a.name || a.cloudId)}</b>`
    + (a.folder ? ` <span class="dim">— ${e(a.folder)}</span>` : '')
    + '<ul>' + (a.actions || []).map(x => `<li>${e(x)}</li>`).join('') + '</ul>'
    + '</li>').join('');
  const held = wontFix.length
    ? `<p class="sub"><b>${wontFix.length} left alone.</b></p><ul class="sub">`
      + wontFix.map(s => `<li>${e(s.name || s.cloudId)} — ${e(s.reason)}</li>`)
        .join('') + '</ul>'
    : '';

  const ok = await showConfirmModal(
    willFix.length === 1 ? 'Make these two match?'
                         : `Make ${willFix.length} pairs match?`,
    '<p>The contents were compared and are identical. Only these details '
    + 'differ, and they will be written into your local file:</p>'
    + `<ul class="confirm-list">${rows}</ul>`
    + '<p class="sub"><b>Nothing on Ekahau Cloud changes</b>, and no design '
    + 'content is touched — a pair whose design really differs is never '
    + 'offered here.</p>'
    + '<p class="sub">No copy is kept — the cloud copy is the other copy.</p>'
    + held,
    willFix.length === 1 ? 'Make them match'
                         : `Make ${willFix.length} pairs match`);
  if (!ok) return;

  let done;
  try {
    done = await opEnqueue({
      title: `Making ${willFix.length} pair${willFix.length === 1 ? '' : 's'} match`,
      sub: 'Writing the cloud’s name and date into your local files.',
      type: 'reconcile', undoable: false, pollBackend: false,
      run: async (opId) => {
        //: The ids the preview actually approved, not the original
        //: selection - anything it set aside must not be swept in by the
        //: live pass.
        const approved = willFix.map(a => a.cloudId);
        const r = await pyApi('reconcile_pairs', approved, false, opId);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
    }).promise;
  } catch (err) {
    toast('Could not finish: ' + err.message, 'error');
    return;
  }
  if (!done) return;
  if (done.cancelled) {
    toast('Cancelled — none of your local files were changed', 'info');
    return;
  }
  _reportReconcile(done);
}

/* What a live reconcile did, in words. Shared by the row and the bulk path so
   the two cannot drift apart about what "done" says. */
function _reportReconcile(done) {
  const fixed = (done.aligned || []).length;
  if (fixed) {
    toast(fixed === 1
      ? `“${(done.aligned[0].name) || 'That pair'}” now matches the cloud — the row will stop asking`
      : `${fixed} pairs now match the cloud — those rows will stop asking`,
      'success');
  }
  (done.failed || []).forEach(f =>
    toast(`${f.name || f.cloudId}: ${f.error}`, 'error'));
  (done.aligned || []).filter(a => a.warning).forEach(a =>
    toast(`${a.name}: ${a.warning}`, 'info'));
  const late = (done.skipped || []).length;
  if (late && !fixed) {
    toast(`${late} needed no change`, 'info');
  }
  _scheduleOpRefresh();
}

/* The row's own "Make them match": one pair, no preview, no confirm.

   "Why does the make them match button prompt me again to make them match?"
   Because it ran the bulk path, which previews - a second download and
   compare - and then asks with a button carrying the same label. On a single
   row that bought nothing. The row only offers this once a comparison has
   already proved the designs identical, so he has seen the proof; what gets
   written is the cloud's name and date into his local file, never design
   content and never the cloud; and the live pass re-downloads and
   re-compares before it writes, so a pair that changed since the comparison
   is refused by the server rather than by a dialog. The server is the guard.

   Bulk keeps its preview: those rows may never have been compared, and the
   list of files is what he is agreeing to. */
async function reconcileNow(pair) {
  if (!pair || !pair.cloudId) { toast('Nothing to reconcile', 'info'); return; }
  const label = pair.name || 'this pair';
  let done;
  try {
    done = await opEnqueue({
      title: `Making “${label}” match the cloud`,
      sub: 'Re-checking the contents, then writing the cloud’s name and date into your local file.',
      type: 'reconcile', undoable: false, pollBackend: false,
      run: async (opId) => {
        const r = await pyApi('reconcile_pairs', [pair.cloudId], false, opId);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
    }).promise;
  } catch (err) {
    toast('Could not finish: ' + err.message, 'error');
    return;
  }
  if (!done) return;
  if (done.cancelled) {
    toast(`${label}: cancelled — your local file was not changed`, 'info');
    return;
  }
  //: A refusal is an answer with a reason - the design moved since the
  //: comparison, or the local copy became the newer one. Say which.
  if (!(done.aligned || []).length && !(done.failed || []).length) {
    const why = ((done.skipped || [])[0] || {}).reason || 'Nothing needed changing.';
    toast(`${label}: ${why}`, 'info');
    _scheduleOpRefresh();
    return;
  }
  _reportReconcile(done);
}

/* Every selected pair a comparison has already proved identical. */
function bulkReconcile() {
  const picked = selectedSyncItems().filter(isFilePairItem);
  if (!picked.length) {
    toast('Select some matched rows first', 'info');
    return;
  }
  clearSelection();
  reconcilePairs(picked.map(d => ({ cloudId: d.cloudId,
                                    name: d.cloudName || d.localName || '' })));
}

function checkRealDifference(cloudId, localPath, label) {
  const key = _compareKey(cloudId, localPath);
  opEnqueue({
    title: `Comparing "${label}" with the cloud copy`,
    sub: 'Downloading the cloud copy to compare. Nothing is changed.',
    type: 'compare', pollBackend: true, undoable: false,
    run: async (opId) => {
      const seen = _pairMtimes(cloudId, localPath);
      const r = await pyApi('compare_with_cloud', localPath, cloudId, opId,
                            (seen && seen.c) || 0, false, true);
      if (r && r.error) throw new Error(r.error);
      //: Same stamp as the settle path - the measurement is about these two
      //: files as they are now.
      r._seen = seen;
      if (typeof _verifyPass === 'number') r._pass = _verifyPass;
      _compareResults.set(key, r);
      //: He asked this question; the row keeps its place while he reads the
      //: answer. See `_answeredHere`.
      _answeredHere.add(key);
      _scheduleOpRefresh();
      return r;
    },
  });
}

/* Every row on screen that is asking a question nothing has answered.

   "not compared yet" is honest and it is not a place to leave him across
   ninety projects - he has already said he will not recheck things twice, and
   being told the answer is unknown, row after row, is a version of that. So
   the whole set is offered as one action.

   **It is offered rather than done.** A comparison downloads the cloud copy of
   the project to compare it member by member, so running it automatically over
   a list this size would pull tens or hundreds of megabytes off Ekahau, on a
   work network, without being asked. Read-only is not the same as free. The
   band says how many and what it costs; the click is his.

   Filled at render time, because that is when the filter predicates exist and
   it is exactly the set he can see. */
let _uncomparedNow = [];

function collectUncomparedStale(rows) {
  const out = [];
  (rows || []).forEach(r => {
    if (!r || !r.cloud || !r.local || !r.staleness) return;
    if (r.differenceKind === 'renamed') return;   // already classified
    if (compareResultFor(r)) return;              // already answered
    out.push({ cloudId: r.cloud.id, localPath: r.local.path,
               label: r.cloud.name || r.local.name || '' });
  });
  return out;
}

function uncomparedBandHtml(pairs) {
  _uncomparedNow = pairs || [];
  const n = _uncomparedNow.length;
  if (n < 2) return '';   // one row's own button is closer than a banner
  return `<div class="uncompared-bar">`
    + `<span class="ub-icon">${ic('swap')}</span>`
    + `<span class="ub-text"><b>${n} of these have a date difference that has not been checked.</b> `
    + `Whether the design really changed, or something was only renamed, is still unknown on each of them.</span>`
    + `<button class="rd-btn primary" data-action="call" data-fn="checkAllUncompared" `
    + `title="Compares each pair's contents and reports what actually differs. Read-only — nothing is changed on either side. Each one downloads the cloud copy to compare it.">`
    + `${ic('swap')}<span>Check all ${n}</span></button>`
    + `</div>`;
}

async function checkAllUncompared() {
  const pairs = _uncomparedNow.slice();
  if (!pairs.length) { toast('Nothing left to check', 'info'); return; }
  /* Naming the cost, because read-only is not the same as cheap and he works
     on a network he does not control. */
  const ok = await showConfirmModal(
    `Check all ${pairs.length}?`,
    '<p>Compares each pair and reports what actually differs.</p>'
    + '<p class="sub"><b>Nothing is changed</b> on either side — not the cloud, '
    + 'not your local files.</p>'
    + '<p class="sub">Each comparison downloads that project\'s cloud copy to '
    + 'compare it, so ' + pairs.length + ' downloads will run. They are queued '
    + 'and each reports its own result.</p>',
    `Check all ${pairs.length}`);
  if (!ok) return;
  pairs.forEach(p => checkRealDifference(p.cloudId, p.localPath, p.label));
  toast(`Comparing ${pairs.length} file${pairs.length === 1 ? '' : 's'} — nothing will be changed`, 'info');
}

/* His immediate job is sixty of these, so one at a time is not the unit. Each
   file is its own queued operation with its own result - a single aggregate
   "done" across sixty comparisons would hide exactly the one that differs. */
function bulkCheckDifferences() {
  const pairs = selectedSyncItems().filter(
    d => d.kind === 'pair' && /\.esx$/i.test(String(d.localPath || '')));
  if (!pairs.length) {
    toast('Select some matched rows first', 'info');
    return;
  }
  clearSelection();
  pairs.forEach(d => checkRealDifference(
    d.cloudId, d.localPath, d.cloudName || d.localName || ''));
  toast(`Comparing ${pairs.length} file${pairs.length === 1 ? '' : 's'} — nothing will be changed`, 'info');
}

/* Write the cloud's project name into the local .esx.

   The third name, and the invisible one. Renaming a file on disk does not
   touch `project.json`, so after renaming a fleet of projects to a new
   convention every row reports a difference over a field he cannot see - for
   ever, because nothing he can do from the file manager will ever change it.

   The rebuild is written to a temp file and renamed over the top, so the
   `.esx` is never half-replaced. */
/* The action he walked through end to end, and the one that sent him round
   the loop twice. It now finishes by saying what is true. */
function fixInternalName(localPath, cloudName, label, cloudId) {
  //: The click landed. Visibly, now, rather than in nine seconds.
  if (cloudId) _setRowBusy(cloudId, localPath, 'Setting the name inside the file\u2026');
  const { promise } = opEnqueue({
    title: `Setting the project name inside "${label}" to "${cloudName}"`,
    sub: 'Rewrites the name stored in the .esx. The cloud still holds the project.',
    type: 'rename', pollBackend: false, undoable: false,
    //: The row's ceiling starts when this starts, not when it was queued.
    busyRow: { cloudId, localPath, label: 'Setting the name inside the file…' },
    run: async (opId) => {
      const r = await pyApi('set_internal_project_name', localPath, cloudName, opId);
      if (r && r.error) throw new Error(r.error);
      // The stored comparison is about a file that has just changed.
      _compareResults.delete(_compareKey('', localPath));
      for (const key of Array.from(_compareResults.keys())) {
        if (key.endsWith('\u0000' + String(localPath).replace(/\\/g, '/').toLowerCase())) {
          _compareResults.delete(key);
        }
      }
      _scheduleOpRefresh();
      return r;
    },
  });

  /* The action owns the row it changed. It re-runs the comparison for this one
     pair and renders the answer, so the row states the outcome of what he just
     did - instead of going on asserting the state he changed until a poll
     notices. "I shouldn't have to recheck twice." */
  promise.then(() => {
    if (cloudId) return settlePair(cloudId, localPath);
    _setRowBusy(cloudId, localPath, null);
    _scheduleOpRefresh();
  }).catch(() => {
    // Whether or not the row has a cloud side: the mark is keyed on both, and
    // one that is never cleared fires the 30 s "taking longer" toast later.
    _setRowBusy(cloudId, localPath, null);
  });
}

/* His fleet is in this state, not one file of it: 29 rows out of sync and 97
   local folders. One at a time would be an afternoon, so the selection is the
   unit - and each file is its own queued operation with its own result,
   because a single "done" across 29 writes would hide the one that failed. */
function bulkFixInternalNames() {
  const rows = selectedSyncItems().filter(
    d => d.kind === 'pair' && /\.esx$/i.test(String(d.localPath || ''))
         && (d.cloudName || '').trim());
  if (!rows.length) {
    toast('Select some matched rows first', 'info');
    return;
  }
  clearSelection();
  rows.forEach(d => fixInternalName(
    d.localPath, d.cloudName, d.localName || d.cloudName, d.cloudId));
  toast(`Setting the project name inside ${rows.length} file`
    + (rows.length === 1 ? '' : 's'), 'info');
}

/* Copying a name from one side of a pair to the other.

   A file renamed in Explorer or Finder shows as a name mismatch, and the two
   bulk Sync buttons are about contents first: they skip a pair whose cloud
   date is later, and leave a pairing that no longer matches exactly - which a
   rename is the usual way to produce. These move names and nothing else, and
   the dialog shows both names of every pair before anything is sent. */
function nameCopyPlan(items, dir) {
  const ready = [], theirs = [], localNewer = [];
  items.forEach(d => {
    if (!d || d.kind !== 'pair' || !d.cloudId || !d.localPath) return;
    const local = String(d.localName || '').trim();
    const cloud = String(d.cloudName || '').trim();
    if (!local || !cloud || local === cloud) return;
    if (dir === 'to-cloud' && /\.esx$/i.test(String(d.localPath))) {
      if (!iOwn({ owner: d.cloudOwner })) { theirs.push(d); return; }
      //: Refused only where a comparison has already found the newer local
      //: file differs. Otherwise the server looks, and renames it if the two
      //: designs turn out to be the same.
      if (d.staleness === 'local_newer' && typeof compareResultFor === 'function') {
        const cmp = compareResultFor({
          cloud: { id: d.cloudId, mtime: d.cloudMtime },
          local: { path: d.localPath, mtime: d.localMtime },
          comparison: d.comparison || null });
        if (cmp && cmp.designDiffers) { localNewer.push(d); return; }
      }
    }
    ready.push(d);
  });
  return { ready, theirs, localNewer };
}

//: `plain` drops the markup for a tooltip or a toast.
function _nameCopyRefusals(plan, plain) {
  const b = (t) => plain ? t : '<b>' + t + '</b>';
  const names = (list) => list
    .map(d => plain ? (d.localName || '') : e(d.localName || '')).join(', ');
  const parts = [];
  const t = plan.theirs.length;
  if (t) {
    parts.push(b(t + ' cloud project' + (t === 1 ? ' belongs' : 's belong')
      + ' to somebody else') + ' and Ekahau lets only the owner rename '
      + (t === 1 ? 'it' : 'them') + ': ' + names(plan.theirs) + '.');
  }
  const n = plan.localNewer.length;
  if (n) {
    parts.push(b(n + (n === 1 ? ' name is' : ' names are') + ' not copied')
      + ' because the local copy is newer and holds changes the cloud one does '
      + 'not, and renaming the cloud project would date it later than that work: '
      + names(plan.localNewer) + '. Use ' + b('Local newer · replace cloud')
      + ' on the row, which sends the file up under its new name (on a pair '
      + 'matched by similar wording, ' + b('Confirm this pair') + ' first).');
  }
  return parts.join(' ');
}

//: One pair, one direction. A warning from the server is shown, not dropped.
async function _copyNameToCloud(cloudId, localPath, localName, opId) {
  const r = /\.esx$/i.test(String(localPath || ''))
    ? await pyApi('copy_name_to_cloud', localPath, cloudId, opId || '')
    : await pyApi('rename_cloud', 'sites', cloudId, localName);
  if (r && r.error) {
    //: A refusal may have recorded what differs, and the row should show it.
    _scheduleOpRefresh();
    throw new Error(r.error);
  }
  if (r && r.warning) toast(r.warning, 'warn');
  return r;
}

async function _copyNameToLocal(localPath, cloudName) {
  const r = await pyApi('rename_local', localPath, cloudName);
  if (r && r.error) throw new Error(r.error);
  //: A file carries its name inside it as well; a folder does not.
  if (/\.esx$/i.test(String(localPath || ''))) {
    await _alignInternalName((r && r.newPath) || '', cloudName);
  }
  return r;
}

function _nameCopyRowsHtml(rows, up) {
  return rows.map((d, i) => '<tr>'
    + '<td class="sync-plan-pick"><input type="checkbox" class="sync-pick"'
    //: As with site renames: a pairing on similar wording arrives unticked.
    + (d.matchType === 'fuzzy' ? '' : ' checked')
    + ' data-kind="name" data-idx="' + i + '" data-action-change="call" data-fn="_namePickUpdate"></td>'
    + '<td class="sync-plan-name">' + e(up ? d.cloudName : d.localName)
    + (d.matchType === 'fuzzy' ? ' <span class="sub">(paired on similar wording)</span>'
       : d.matchType === 'code' ? ' <span class="sub">(paired by site code)</span>' : '')
    + '</td>'
    + '<td class="sync-plan-dir">&rarr;</td>'
    + '<td class="sync-plan-name">' + e(up ? d.localName : d.cloudName) + '</td>'
    + '</tr>').join('');
}

function _namePickUpdate() {
  const boxes = _syncPickBoxes('name');
  const n = boxes.filter(box => box.checked).length;
  const btn = document.getElementById('confirmActionOkBtn');
  if (btn) {
    btn.textContent = n ? ('Rename ' + n) : 'Nothing selected';
    btn.disabled = !n;
  }
  const head = document.getElementById('nameAll');
  if (head) {
    head.checked = !!n && n === boxes.length;
    head.indeterminate = n > 0 && n < boxes.length;
  }
}

function _namePickAll(on) {
  _syncPickBoxes('name').forEach(box => { box.checked = !!on; });
  _namePickUpdate();
}

async function bulkCopyNames(dir) {
  const up = dir === 'to-cloud';
  const plan = nameCopyPlan(selectedSyncItems(), dir);
  if (!plan.ready.length) {
    toast(_nameCopyRefusals(plan, true) || 'Select matched rows whose names differ', 'info');
    return;
  }
  const guessed = plan.ready.filter(d => d.matchType === 'fuzzy').length;
  let body = '<p class="sub">'
    + (up ? 'Only names change; nothing is uploaded or deleted. Where needed, the '
            + 'cloud copy is fetched and checked against your file, so a pair with '
            + 'the same design ends in step.'
          : 'Only names change. Nothing is uploaded, downloaded or deleted.')
    + ' The new name is also written inside each .esx file.</p>'
    + '<p class="sync-plan-lead"><label class="sync-plan-all">'
    + '<input type="checkbox" id="nameAll" data-action-change="call" '
    + 'data-fn="_namePickAll" data-arg-checked="1"> All '
    + plan.ready.length + '</label></p>'
    + '<div class="sync-plan-wrap"><table class="sync-plan"><thead><tr><th></th>'
    + '<th>' + (up ? 'Cloud name now' : 'Local name now') + '</th><th></th>'
    + '<th>' + (up ? 'Renamed to your local name' : 'Renamed to the cloud name') + '</th>'
    + '</tr></thead><tbody>' + _nameCopyRowsHtml(plan.ready, up) + '</tbody></table></div>';
  if (guessed) {
    body += '<p class="sub warn"><b>' + guessed + ' of these '
      + (guessed === 1 ? 'was' : 'were') + ' paired on similar wording only</b>, so '
      + (guessed === 1 ? 'it arrives' : 'they arrive') + ' unticked. Check both '
      + 'names are the same project, then tick.</p>';
  }
  const refused = _nameCopyRefusals(plan, false);
  if (refused) body += '<p class="sub warn">' + refused + '</p>';

  //: The dialog empties its body as it closes, so the ticks are read on the way
  //: out.
  let picked = [];
  const grab = () => { picked = _syncPicked('name'); };
  const okBtn = document.getElementById('confirmActionOkBtn');
  if (okBtn) okBtn.addEventListener('click', grab, { once: true });
  const shown = showConfirmModal(
    up ? 'Rename in Ekahau Cloud to match your local names?'
       : 'Rename your local copies to match the cloud?', body, 'Rename');
  _namePickUpdate();
  const ok = await shown;
  if (okBtn) okBtn.removeEventListener('click', grab);
  if (!ok) return;
  const rows = picked.map(i => plan.ready[i]).filter(Boolean);
  if (!rows.length) return;
  clearSelection();

  const queue = (d) => opEnqueue({
    title: up ? `Renaming cloud "${d.cloudName}" to "${d.localName}"`
              : `Renaming local "${d.localName}" to "${d.cloudName}"`,
    type: 'rename', undoable: false,
    pollBackend: up && /\.esx$/i.test(String(d.localPath)),
    run: async (opId) => {
      const r = up
        ? await _copyNameToCloud(d.cloudId, d.localPath, d.localName, opId)
        : await _copyNameToLocal(d.localPath, d.cloudName);
      _scheduleOpRefresh();
      return r;
    },
  }).promise.catch(() => {});   // the operation card reports it
  //: Files before folders: renaming a folder moves every file in it, and the
  //: paths held here would no longer point at them.
  const isFile = (d) => /\.esx$/i.test(String(d.localPath));
  await Promise.all(rows.filter(isFile).map(queue));
  rows.filter(d => !isFile(d)).forEach(queue);
}

/* Send the local file up over the cloud project it is paired with.

   No confirm dialog for a single row: the button says what it does, and the
   backend's ordering is what makes it safe rather than a prompt. Nothing is
   deleted until the new copy is uploaded *and* verified to be his file.

   Every outcome is reported as itself. The one that matters most is the
   partial: upload succeeded, delete of the old one did not. That leaves two
   projects with the same name, which is precisely the duplicate situation he
   has been bitten by twice, so it is said in words - including which of the
   two is the good one - rather than reported as a bare failure.
*/
/* The operation itself, with no question attached.

   It is split out because the bulk run has already asked - once, in the plan
   dialog, naming every cloud project it will delete - and asking again per
   file would be the Prep pass all over again. Writing a second copy of the
   upload-verify-delete sequence for the bulk path is how this repo grows two
   implementations of one operation, and the row and the planner disagreeing is
   exactly what this commit is fixing. */
function _enqueuePushLocalOverCloud(cloudId, localPath, localName, cloudName, overwriteNewer, allowShort) {
  _setRowBusy(cloudId, localPath, 'Uploading your local copy and replacing the cloud project…');
  const handle = opEnqueue({
    title: `Replacing cloud "${cloudName || localName}" with your local copy`,
    sub: 'Uploading, verifying, then removing the old cloud copy.',
    type: 'push', pollBackend: true, undoable: false,
    busyRow: { cloudId, localPath,
               label: 'Uploading your local copy and replacing the cloud project…' },
    run: async (opId) => {
      /* One place issues the call the operation is made of, however many
         times it is sent. */
      const send = (force, short) => pyApi('replace_cloud_project', localPath, cloudId, opId,
                                           force === true, short === true);
      let r = await send(overwriteNewer, allowShort);

      /* The file is missing signal and noise samples its surveys refer to, and
         the cloud project may be the only place they still are. The row asks
         before it gets here; the bulk runs do not, so the server's answer is
         what asks them - the same file is not refused one way and sent the
         other. */
      if (r && r.error === 'missing_survey_data' && allowShort !== true) {
        const ok = await showConfirmModal(
          'Replace the cloud copy with a file missing survey data?',
          '<p><b>' + e(localName || '') + '</b> is missing ' + Number(r.surveyGaps || 0)
          + ' file' + (Number(r.surveyGaps) === 1 ? '' : 's') + ' of signal and noise samples '
          + 'that its surveys refer to.</p>'
          + '<p class="sub">The cloud project <b>' + e(cloudName || '') + '</b> may still hold them. '
          + 'Replacing it uploads this file and then deletes that project, and a cloud delete '
          + 'cannot be undone.</p>',
          'Replace it anyway');
        if (!ok) {
          throw new Error('Not replaced — the file is missing survey data and you chose to keep the cloud copy. Nothing was uploaded and nothing was deleted.');
        }
        allowShort = true;
        r = await send(overwriteNewer, true);
      }

      /* The server read the record of what the two sides last looked like
         and found the cloud copy has changed since - something two dates
         cannot show. It has uploaded nothing and deleted nothing. The one way
         past is a confirm that names what is lost; it is asked here, from the
         server's own answer, rather than from whatever the page believed when
         the list was drawn, so no row can reach the delete without it. */
      if (r && r.error === 'diverged' && overwriteNewer !== true) {
        const ok = await showConfirmModal(
          'Replace a cloud copy that has changed?',
          '<p>The cloud project <b>' + e(cloudName || localName || '') + '</b> has been changed since '
          + 'it was last the same as your local file'
          + (r.divergence === 'both_changed' ? ', and so has the local file' : '') + '.</p>'
          + '<p>Replacing it means <b>the changes made in the cloud are lost</b>. '
          + 'Use <b>Check</b> on the row first if you are not sure what differs.</p>'
          + '<p class="sub">Your local file is uploaded and checked first; the old cloud project '
          + 'is deleted only after that succeeds. A cloud delete cannot be undone, '
          + 'and anyone it was shared with loses access.</p>',
          'Replace the cloud copy');
        if (!ok) {
          throw new Error('Not replaced — you chose to keep the cloud copy. Nothing was uploaded and nothing was deleted.');
        }
        r = await send(true, allowShort);
      }

      if (r && r.error) {
        /* The server re-reads both dates before it deletes anything, because
           the row's `staleness` was decided when the list was drawn.
           `cloud_newer` is a machine code: alone on a card it reads as a
           malfunction rather than as the tool declining to throw work away,
           so the sentence sent beside it is what he gets. Same shape the pull
           direction already uses for `local_newer`. */
        if (r.error === 'cloud_newer') {
          throw new Error('Not replaced — the cloud copy is the newer one. '
            + (r.message || 'Nothing was uploaded and nothing was deleted.'));
        }
        /* The cloud copy was changed since the two were last the same, which
           the dates alone cannot show. The row asks before sending this
           (`pushLocalOverCloud`), so reaching here means the page's picture
           was out of date - say so rather than overwrite on a guess. */
        if (r.error === 'diverged') {
          throw new Error('Not replaced — ' + (r.message
            || 'the cloud copy has changed since the two were last the same.')
            + ' Refresh the list and try again.');
        }
        /* `note` is where the backend says what state the cloud is actually in
           - "nothing was deleted", or "there are now two copies and the new
           one is good". Dropping it would turn the most important sentence
           into a generic failure. */
        const detail = r.note ? (r.error + ' ' + r.note) : r.error;
        if (r.note) toast(detail, 'error');
        throw new Error(detail);
      }

      _clearStaleness(cloudId);
      _scheduleOpRefresh();
      toast(`Cloud copy of "${r && r.name ? r.name : (cloudName || localName)}" replaced`
            + (r && r.deletedOld ? ' — the old one was removed.' : '.'), 'success');
      /* A `note` on a *successful* replace is the consequence he did not ask
         for: the old project's shares went with it, because a share belongs
         to the project id and this makes a new project. Success is not a
         reason to drop the one sentence he has to act on. */
      if (r && r.note) toast(r.note, 'warn');
      /* `warning` is the upload's own partial: the new copy could not be put
         in the old project's site, or could not be downloaded back over the
         local file. The replace still succeeded, and that is not all of it. */
      if (r && r.warning) {
        toast('"' + (r.name || cloudName || localName || 'This project') + '": ' + r.warning, 'warn');
      }
      return r;
    },
  });

  /* Same contract as the pull: the pair is re-evaluated and the row says what
     is now true, rather than waiting for a poll to notice. */
  /* Once the old project has been removed, the id this row carried names
     nothing: comparing against it ended every successful replace on "Could not
     confirm the result". The server verified the new copy before it deleted,
     and the refresh draws the new pair. */
  handle.promise.then(r => (r && r.deletedOld
    ? _setRowBusy(cloudId, localPath, null)
    : settlePair(cloudId, localPath)))
        .catch(() => _setRowBusy(cloudId, localPath, null));
  return handle;
}

/* The cloud copy is newer and he wants the older local file to win anyway.

   "I started off working on one file ... made a copy of that file and started
   working on that ... now I want to take the local copy that was before my
   changes and overwrite it on the cloud." The later cloud edits live on in
   the copy, so throwing them away here is the decision, not an accident.

   The server refuses a newer cloud copy by default, which protects the
   ordinary push from a save that lands after the list was drawn. This is the
   one route past it, and it asks once, naming the project and both dates -
   friction for something that cannot be undone, not a refusal. */
async function replaceNewerCloudWithLocal(cloudId, localPath, localName, cloudName, cloudMtime, localMtime) {
  const ok = await showConfirmModal(
    'Replace the newer cloud copy?',
    '<p>Upload your local <b>' + e(localName || '') + '.esx</b> and replace the cloud project '
    + '<b>' + e(cloudName || '') + '</b>.</p>'
    + '<p>The cloud copy was saved <b>' + e(fmtExactDate(cloudMtime) || 'more recently') + '</b>; '
    + 'your local file was saved <b>' + e(fmtExactDate(localMtime) || 'earlier') + '</b>. '
    + 'Every change made in the cloud since your local save is lost.</p>'
    + '<p class="sub">Your local file is uploaded and checked first; the old cloud project '
    + 'is deleted only after that succeeds. It keeps its site. A cloud delete cannot be undone, '
    + 'and anyone it was shared with loses access.</p>',
    'Replace the cloud copy');
  if (!ok) return;
  _enqueuePushLocalOverCloud(cloudId, localPath, localName, cloudName, true);
}

/* Same saved date, different contents. It asks, naming the project it will
   delete, and does not send `overwriteNewer`: the server's own refusals still
   apply if the cloud copy has moved since the list was drawn. */
async function replaceDifferingCloudWithLocal(cloudId, localPath, localName, cloudName) {
  const ok = await showConfirmModal(
    'Replace the cloud copy with your local file?',
    '<p>Upload your local <b>' + e(localName || '') + '.esx</b> and replace the cloud project '
    + '<b>' + e(cloudName || '') + '</b>.</p>'
    + '<p>The two have different contents and the same saved date. Anything changed only in '
    + 'the cloud copy is lost.</p>'
    + '<p class="sub">Your local file is uploaded and checked first; the old cloud project '
    + 'is deleted only after that succeeds. It keeps its site. A cloud delete cannot be undone, '
    + 'and anyone it was shared with loses access.</p>',
    'Replace the cloud copy');
  if (!ok) return;
  _enqueuePushLocalOverCloud(cloudId, localPath, localName, cloudName);
}

async function pushLocalOverCloud(cloudId, localPath, localName, cloudName, matchType, surveyGaps) {
  /* A local file that has lost its survey samples would replace a cloud
     project that may still hold them. It can be what he means - the samples
     may be gone everywhere - so it asks once, and says what it will delete. */
  if (Number(surveyGaps) > 0) {
    const ok = await showConfirmModal(
      'Replace the cloud copy with a file missing survey data?',
      '<p><b>' + e(localName || '') + '</b> is missing ' + Number(surveyGaps)
      + ' file' + (Number(surveyGaps) === 1 ? '' : 's') + ' of signal and '
      + 'noise samples that its surveys refer to.</p>'
      + '<p class="sub">The cloud project <b>' + e(cloudName || '') + '</b> may '
      + 'still hold them. Replacing it uploads this file and then deletes that '
      + 'project, and a cloud delete cannot be undone. To get the samples back '
      + 'instead, use <b>Re-download survey data</b> on the row.</p>',
      'Replace it anyway');
    if (!ok) return;
  }
  /* No dialog on a proven pair - the ordering is what makes it safe, and he
     performs this constantly. On a name-only pair the question is not whether
     the operation is safe but whether these two are the same project, and that
     is a question only he can answer, so it is asked once and names the
     project that will be deleted. */
  if (matchType && !PROVEN_MATCH_TYPES.has(matchType)) {
    const ok = await showConfirmModal(
      'Replace the cloud copy?',
      '<p>Upload <b>' + e(localName || '') + '</b> and replace the cloud project '
      + '<b>' + e(cloudName || '') + '</b>.</p>'
      + '<p class="sub">These two are paired on their names rather than on '
      + 'Ekahau\'s own id, so the tool cannot prove they are the same project. '
      + 'Check the name above is the one you mean.</p>'
      + '<p class="sub">The new copy is uploaded and checked first; the old '
      + 'cloud project is deleted only after that succeeds. A cloud delete '
      + 'cannot be undone.</p>',
      'Replace it');
    if (!ok) return;
  }
  _enqueuePushLocalOverCloud(cloudId, localPath, localName, cloudName,
                             false, Number(surveyGaps) > 0);
}

/* The badge used to be the whole story: it said the cloud copy was newer and
   then offered nothing to do about it. It is the thing being read, so it is
   the thing to click. */
/* The row underneath the file name: what was found, and what to do about it.

   "yes, another row underneath the file name and slightly a different color
   would be really good."

   Everything used to be stacked into the gutter between two name columns, and
   his project names are long, so that lane is a few characters wide - the
   verdict, the staleness action, Check, and Re-check all wrapping over each
   other. The pair identifies the row; the findings and the actions are *about*
   the row, so they get their own full-width line directly beneath it.

   It renders when there is something to say: a comparison has been run, or the
   row is stale and therefore needs an action. A project that matches cleanly
   gets nothing - adding an empty line to all ninety-seven would make the list
   harder to scan, which is the opposite of the point.

   `stripe` is the parent row's banding. The detail takes the same banding and
   lifts it slightly, so it reads as attached to the row above rather than as
   another project. */

/* What a comparison actually found, one line per part of the project.

   "Real changes: access points, antenna types, application profiles, areas
   and 13 more" - and nothing to open. The result already carried a count per
   part and is now told which fields moved, so he can see whether three access
   points were moved or every item gained one bookkeeping field before he
   decides which copy to keep. Native <details>: no handler, nothing to wire. */
function compareDetailsHtml(cmp) {
  const diffs = (cmp && cmp.designDiffers && Array.isArray(cmp.differences))
    ? cmp.differences : [];
  if (!diffs.length) return '';
  const words = s => String(s || '').replace(/\.json$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const line = d => {
    if (d.kind === 'floor plan image') return 'A floor plan image differs.';
    if (d.state === 'only in local') return words(d.member) + ': only in your local file.';
    if (d.state === 'only in cloud') return words(d.member) + ': only in the cloud copy.';
    const bits = [];
    if (d.changed) bits.push(d.changed + ' different');
    if (d.removed) bits.push(d.removed + ' only in local');
    if (d.added) bits.push(d.added + ' only in cloud');
    let text = words(d.noun || d.member) + (bits.length ? ': ' + bits.join(', ') : ': differs');
    if (d.newIdsOnly) {
      text += ' (' + d.newIdsOnly + ' of those are the same item under a new ID)';
    }
    if (Array.isArray(d.fields) && d.fields.length) {
      text += ' - fields: ' + d.fields.join(', ');
    }
    return text;
  };
  return `<details class="rd-diffs"><summary>What differs (${diffs.length})</summary><ul>`
    + diffs.map(d => `<li>${e(line(d))}</li>`).join('')
    + `</ul></details>`;
}

/* What each copy actually holds, on the row, each in its own column.

   "access points 76 change Fields: name", drawn on the cloud side of the row:
   which copy had the change? The line could not say - it sits there by layout,
   and "changed" meant only that the two disagree. "without actually opening
   the files I have no way of knowing". There is no third copy to say who
   moved, so every differing value is written out: the cloud's under Cloud and
   the local file's under Local, one line per difference. */
const SIDE_LINES_SHOWN = 8;

function sideValuesHtml(r, cmp) {
  const rows = (r && r.cloud && r.local && cmp && cmp.designDiffers && cmp.sideBySide) || [];
  if (!rows.length) return '';
  const words = s => String(s || '').replace(/s$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const side = (x, which) => {
    const value = x[which];
    if (value === null || value === undefined) return '<i>not in this copy</i>';
    const item = x[which + 'Item'];
    const what = x.field ? words(x.field) : '';
    const lead = [words(x.noun), x.field ? item : '', what].filter(Boolean).join(' · ');
    return `${e(lead)}: <b>${e(value)}</b>`;
  };
  const line = (cloud, local) => `<div class="row-detail rd-plain rd-values status-${r.status || ''}">`
    + `<span class="rd-lane cloud"><span class="rd-text">${cloud}</span></span>`
    + `<span class="rd-gut"></span>`
    + `<span class="rd-lane local"><span class="rd-text">${local}</span></span>`
    + `</div>`;
  const lines = rows.map(x => line(side(x, 'cloud'), side(x, 'local')));
  const total = Number(cmp.sideBySideTotal) || rows.length;
  const rest = lines.slice(SIDE_LINES_SHOWN);
  return line('<b>In the cloud</b>', '<b>In your local file</b>')
    + lines.slice(0, SIDE_LINES_SHOWN).join('')
    + (rest.length
      ? `<details class="rd-diffs rd-more"><summary>Show the other ${rest.length} differences</summary>${rest.join('')}</details>`
      : '')
    + (total > rows.length
      ? line(`The first ${rows.length} of ${total} differences are listed.`, '')
      : '');
}

function rowDetailHtml(r, stripe) {
  /* The row that needs him, and what he can do about it.

     This band began as somewhere to put a comparison result - "another row
     underneath the file name and slightly a different color would be really
     good" - and it turned out to be the answer to the crowded middle column as
     well. A decision needs a sentence and two or three labelled buttons; there
     is no width for that between two project names, and there is plenty of it
     across the whole row.

     So the two mechanisms are one. Anything that asks something of him renders
     here: names that disagree, a copy that only exists on one side, a date that
     has moved, a comparison he has run. A row with nothing to say has no band
     at all, which is what keeps a list of ninety-seven folders scannable - the
     ones that need him are the ones with a second line. */
  const kind = r.kind || currentTab;
  if (kind === 'sites') return siteDetailHtml(r, stripe);

  const cmp = compareResultFor(r);
  const stale = r.staleness;
  const c = r.cloud, l = r.local;
  const sentences = [];
  const acts = [];
  let tone = 'rd-plain', icon = 'alert';

  if (r.status === 'mismatch' && c && l) {
    tone = 'rd-differs'; icon = 'notEqual';
    sentences.push('The names disagree. Pick the one to keep, or say these are not the same project.');
    acts.push(rdAction('arrowR', 'Cloud → Local',
      'syncRow', ['to-local', c.id, c.name, np(l.path), kind],
      { writes: 'local', title: 'Rename the local file so it matches the cloud project.' }));
    //: Renaming a cloud project is a change to it, and Ekahau lets only the
    //: owner make one - so on somebody else's project this was offered and
    //: then answered with a 403. The row still names the control, with why.
    const notMine = ownershipBlock(c);
    if (notMine) {
      acts.push(rdUnavailable('arrowL', 'Local → Cloud',
        notMine + ' Rename your local file instead, or ask the owner.', 'cloud'));
    } else if (!(stale === 'local_newer' && cmp && cmp.designDiffers)) {
      acts.push(rdAction('arrowL', 'Local → Cloud',
        'syncRow', ['to-cloud', c.id, l.name, np(l.path), kind],
        { writes: 'cloud', title: 'Rename the cloud project so it matches your local file. Where the two designs are the same, the pair ends in step with nothing else to do.' }));
    } else if (PUSHABLE_MATCH_TYPES.has(r.matchType)) {
      //: A guessed pair says this through the staleness control below, which
      //: draws its own unavailable Local → Cloud beside Confirm this pair.
      acts.push(rdUnavailable('arrowL', 'Local → Cloud',
        'Your local copy is newer and holds changes the cloud one does not. '
        + 'Renaming the cloud project would date it later than your work. Local '
        + 'newer · replace cloud sends your file up under its new name.', 'cloud'));
    }
    acts.push(rdAction('notEqual', 'Not a match',
      'markNotMatch', [c.id, np(l.path), c.name, l.name],
      { quiet: true, title: 'Never pair these two again.' }));
  } else if (r.status === 'orphan' && c && !l) {
    icon = 'down';
    /* Why it is unpaired, when the reason is a decision he made.
       "a cloud-only filtered item said only in cloud - said no match existed
       - but trying to download we encountered 'already existed'."
       Both were true and the row was the one lying: a rejected pairing is
       honoured by every matching pass, so the project lands here and the
       sentence reported his own decision as a fact about the disk. The file
       is still there, which is why the download then refused. */
    //: Raw text: `sentences` is escaped once where it lands (`e(sentences
    //: .join(' '))`) and `rdAction` escapes its title, so escaping here too
    //: showed "R&D Lab" as "R&amp;D Lab".
    if (c.rejectedPairing) {
      sentences.push('Unpaired because you marked this and '
        + (c.rejectedLocalName || 'a local file')
        + ' as not a match. That file is still on disk.');
      acts.push(rdAction('link', 'Undo not-a-match',
        'undoNotMatch', [c.id, np(c.rejectedLocalPath || '')],
        { primary: true, title: 'Pair these two again. ' + (c.rejectedLocalPath || '') }));
    } else if (c.nameCollision) {
      /* Nothing he did - two cloud projects share a name and the other one
         took the local file. Nothing *pairs* with this project, which is
         what unpaired means, but a file of its own name is sitting there
         and the download is about to say so. */
      sentences.push('Nothing is paired with this project, but a file of the '
        + 'same name is already on disk: ' + (c.collidingLocalName || '')
        + '. Downloading will ask what to do about it.');
    } else {
      sentences.push(kind === 'sites'
        ? 'This cloud site has no matching folder on disk.'
        : 'This cloud project has nothing matching it on disk.');
    }
    acts.push(rdAction('down', 'Download',
      'downloadThenMove', [c.id, c.name],
      { primary: !c.rejectedPairing, writes: 'local', title: 'Download the .esx from Ekahau Cloud. You choose the local folder first, and see the full path before anything is fetched.' }));
    acts.push(rdAction('link', 'Link to a local file…',
      'openLinkPicker', ['cloud', c.id, c.name],
      { quiet: true, title: 'Pair this cloud project with a local .esx yourself.' }));
  } else if (r.status === 'orphan' && l && !c) {
    icon = 'up';
    sentences.push('This local file has nothing matching it in Ekahau Cloud.');
    //: The site the file's folder is paired with, so it does not land
    //: unassigned - the same id bulk Sync's upload already passes.
    acts.push(rdAction('up', 'Upload',
      'uploadFromLocal', [np(l.path), l.name, r.parentSiteId || null],
      { primary: true, writes: 'cloud', title: 'Upload this .esx to Ekahau Cloud as a new project.' }));
    acts.push(rdAction('link', 'Link to a cloud project…',
      'openLinkPicker', ['local', np(l.path), l.name],
      { quiet: true, title: 'Pair this local file with a cloud project yourself.' }));
  }

  const where = locationBand(r);
  if (where) {
    if (tone === 'rd-plain') tone = 'rd-differs';
    sentences.push(where.sentence);
    acts.push(where.acts);
  }

  /* A file whose surveys point at samples it does not contain.

     The signal-strength and noise samples are separate members of the .esx,
     and for as long as Cloud Manager built a download from the batch and the
     floor plans alone, every project it downloaded or synced back arrived
     without them. Nothing on the row said so: the dates match the cloud's
     whatever is missing, so it read as the same file, and a comparison of two
     copies built the same way found them identical. This reads the archive
     itself, so it does not depend on the other side at all.

     Offered as a download only on a proven pair, and not when the date
     already puts a download on the row. */
  const gaps = Number(l && l.surveyGaps) || 0;
  if (gaps && l && !cmp) {
    tone = 'rd-differs'; icon = 'alert';
    sentences.push('Survey data is missing from this local file: ' + gaps
      + (gaps === 1 ? ' file' : ' files') + ' of signal and noise samples '
      + (gaps === 1 ? 'its surveys refer to is' : 'its surveys refer to are')
      + ' not in it.');
    if (c && canPullFromCloud(r) && !stale) {
      acts.push(rdAction('down', 'Re-download survey data',
        'verifyReplaceLocal', [c.id, np(l.path), c.name, Number(c.mtime) || 0, Number(l.mtime) || 0],
        { primary: true, writes: 'local',
          title: 'Takes the cloud copy over this local file, including every survey’s signal and noise samples. Your local file is replaced by the copy Ekahau is holding; if your local file turns out to be the newer one, nothing is changed.' }));
    }
  }

  /* A measured comparison outranks anything inferred from a date, so it speaks
     first and the download it contradicts is demoted rather than removed. */
  if (cmp) {
    tone = cmp.designDiffers ? 'rd-differs' : 'rd-same';
    icon = cmp.designDiffers ? 'notEqual' : 'check';
    /* Settled, and saying so. A comparison that came back identical in content
       *and* name is the end of the question, so the row states the finding
       rather than describing what was inspected - and the actions that no
       longer apply are not offered. */
    //: The comparison's own verdict - design, metadata and name all the
    //: same. Deriving it from two other fields called "renamed only"
    //: settled, and that is a pair whose rename still has to be applied.
    if (cmp.identical) {
      sentences.push('Exact match — the contents and the name are the same on both sides. Nothing to do.'
                     + checkedWhen(cmp));
    } else if (cmp.summary) {
      /* Which copy is the later one, beside what differs. The summary names
         what moved and on which side it exists; it says nothing about which
         copy was saved last, and that is the other half of choosing. The
         date sentence this replaced answered it, and was dropped the moment
         a comparison existed. */
      sentences.push(cmp.summary + checkedWhen(cmp));
      if (!stale && cmp.designDiffers && c && l) {
        sentences.push('The saved dates match, so neither copy is marked newer. '
          + 'Choose which one to keep.');
      }
    }
  } else if (stale === 'cloud_newer') {
    /* "what is the decision? Is that the last line where it says the cloud
       copy has a later date...?"

       He had to ask, and the sentence is why: it described a situation and
       stopped. "Not compared yet, so whether the design actually differs is
       unknown" states an open question without asking it, names no option and
       recommends nothing, while two buttons sat at the far end of the same
       line. So it asks the question and names the answer: the recommended
       action is the read-only one, because it is cheap and it settles the
       thing the row is actually uncertain about. */
    sentences.push(r.differenceKind === 'renamed'
      /* Already classified by the backend, so there is no question left to
         ask and asking one anyway would send him to compare something we
         have told him we know. */
      ? 'The cloud copy was renamed — that is what moved its date, and no '
        + 'design change was detected. Downloading brings the new name across.'
      /* Short, because it repeats down the whole filtered list and the button
         beside it is the rest of the sentence. Measured at his density: the
         long form put the same two lines of prose on seven consecutive rows,
         which is the noise this band exists to avoid. */
      : 'A real change, or just a rename?');
  } else if (stale === 'local_newer' && r.localEditedUndated) {
    /* The dates on this row agree, so a date-based sentence would be false. The file
       changed size since it was last synced, and Ekahau left the date inside
       it alone - which is the edit the dates alone could never show. */
    sentences.push('Your local copy has been saved since it was last synced, '
      + 'although the date inside it did not change.');
  } else if (stale === 'local_newer') {
    sentences.push(r.differenceKind === 'renamed'
      ? 'Your local copy was renamed — that is what moved its date, and no '
        + 'design change was detected.'
      : 'A real change, or only the name?');
  }

  /* Proven identical in content, and still reported as different.

     "Once a pair is checked and determined that there's not really a
     difference between the two, why would it come up unless something is
     different? How come we're not fixing the difference, if it's something
     we can identify - like a date, or the internal project number or name?"

     He is right, and remembering the answer is the lesser fix. The things
     that still differ here are the name written inside the .esx and the
     modified date, and both are ours to write. So the pair stops differing
     instead of being annotated as a difference that does not matter.

     Offered only when a comparison has proved the designs identical - the
     check is `cmp`, not the date, because writing to his project files on a
     guess is the thing this must never do. */
  if (cmp && !cmp.designDiffers && stale === 'cloud_newer' && c && l) {
    acts.push(rdAction('check', 'Make them match',
      'reconcileNow', [{cloudId:c.id,name:c.name || l.name || ''}],
      { primary: true, writes: 'local',
        title: 'The contents are identical - only the name recorded inside your local file and its modified date still differ. This writes the cloud’s name and date into your local .esx so the two genuinely agree and this row stops asking. Nothing on Ekahau Cloud changes.' }));
  } else if (cmp && !cmp.designDiffers && cmp.nameState === 'internal_only' && c && c.name && l) {
    /* Same content, same date, and only the name inside the file is wrong.
       There is no date to carry over, so the narrower action is the whole
       job. */
    acts.push(rdAction('rename', 'Set the name inside the file to match',
      'fixInternalName', [np(l.path), c.name, l.name || '', c.id],
      { primary: true, writes: 'local',
        title: 'Renaming a file on disk does not change the project name stored inside it. This writes the cloud project’s name into your local .esx. Nothing on Ekahau Cloud changes.' }));
  }

  /* The staleness control keeps its own wording and its own reasoning - it is
     the one action here that deletes or replaces something. */
  const stalenessAction = stalenessBadgeHtml(r);

  /* Matched on name alone, both sides current: the overwrite that upgrades the
     pair to a proven one. It used to hang off the middle lane. */
  const _settled = !!(cmp && cmp.identical);
  if (!stale && !_settled && !(cmp && cmp.designDiffers)
      && r.status === 'synced' && r.matchType === 'exact' && c && l) {
    acts.push(rdAction('down', 'Download over local',
      'verifyReplaceLocal', [c.id, np(l.path), c.name, Number(c.mtime) || 0, Number(l.mtime) || 0],
      { quiet: true, writes: 'local',
        title: 'These matched on name alone. Taking the cloud copy over your local file makes them byte-identical, so the pair upgrades to Same file. Your local file is replaced by the cloud copy, which Ekahau still holds.' }));
    if (!sentences.length) {
      sentences.push('Matched by name only — nothing has proved these are the same file. '
        + 'Download over local replaces your file with the cloud copy, so the two become identical.');
    }
  }

  /* A row with nothing to say gets no band at all, and that is the rule the
     whole list leans on: a second line means this one wants something.

     Comparing is offered on every pair, so adding it here unconditionally gave
     every in-sync row a band holding a warning icon, no sentence and one
     button - which is exactly the noise this band was built to remove. It
     lives in the row menu instead, where it is always reachable, and it joins
     the band only once the band exists for another reason. */
  /* Mid-action, and saying so on the row he is looking at rather than only in
     the ops deck in the corner. */
  const busy = rowIsBusy(r);
  if (busy) {
    //: Same three lanes as the settled band below, so the row does not shift
    //: sideways the moment he clicks something.
    return `<div class="row-detail rd-plain is-busy status-${r.status || ''}">`
      + `<span class="rd-lane cloud">`
      +   `<span class="rd-icon">${ic('swap')}</span>`
      +   `<span class="rd-text">${e(busy)}</span>`
      +   `<span class="rd-actions"><span class="rd-busy">Working</span></span>`
      + `</span>`
      + `<span class="rd-gut"></span>`
      + `<span class="rd-lane local"></span>`
      + `</div>`;
  }

  if (!sentences.length && !stalenessAction && !acts.length) return '';

  /* The recommended answer to the question the row just asked.

     A date difference that has not been compared is the one case where the
     read-only action is strictly better: it is cheap, it changes nothing, and
     it settles whether the other action is even wanted. Presenting it as an
     equal alternative to a download that overwrites his local file was the
     tool declining to have an opinion where it has one.

     Once the comparison exists, or the backend has already classified the
     difference as a rename, the question is answered and Re-check goes back to
     being the quiet one. */
  const asksToCompare = !!(c && l && stale && !cmp && r.differenceKind !== 'renamed');
  if (c && l) {
    acts.push(rdAction('swap', cmp ? 'Re-check' : 'Check what differs',
      'checkRealDifference', [c.id, np(l.path), c.name || l.name || ''],
      { primary: asksToCompare, quiet: !asksToCompare,
        title: 'Compare the two files’ contents and report what actually differs. Read-only — nothing is changed on either side.' }));
  }

  /* Order is the recommendation. When the read-only check is the advice it
     comes first, and the action that overwrites something follows it. */
  const actions = asksToCompare
    ? acts.join('') + stalenessAction
    : stalenessAction + acts.join('');

  /* The band lines up with the row it belongs to, and each action sits under
     the side it changes.

     "the blue buttons are all on the left hand side" - and one of them was
     `Set the name inside the file to match`, which writes the cloud project's
     name into his **local** .esx. Drawn under the Cloud column, it read as a
     cloud action; when it then failed on a local file permission, the error
     made no sense against the place the button was sitting. "I think that's
     exactly backwards."

     It was never a cloud lane - the band was one flex row spanning the whole
     width, so everything in it piled up at the left margin and the entire
     right half was empty. That is worse than a wrong label: it looks like a
     column and is not one, so it invites exactly the reading he gave it.

     Three lanes now, on the same widths as the row above (`flex: 1`, a fixed
     140px gutter, `flex: 1`). The sentence and anything read-only stay left,
     because a comparison changes nothing and has no side. Everything that
     writes is drawn beneath the side it writes to. */
  const split = _rdSplitBySide(actions);
  const left = split.cloud + split.neutral;

  return `<div class="row-detail ${tone}${stripe ? ' stripe' : ''} status-${r.status || ''}">`
    + `<span class="rd-lane cloud">`
    +   `<span class="rd-icon">${ic(icon)}</span>`
    +   `<span class="rd-text">${e(sentences.join(' '))}${compareDetailsHtml(cmp)}</span>`
    +   `<span class="rd-actions">${left}</span>`
    + `</span>`
    + `<span class="rd-gut"></span>`
    + `<span class="rd-lane local">`
    +   `<span class="rd-actions">${split.local}</span>`
    + `</span>`
    + `</div>`
    //: `typeof` for the probes that slice the row band out on its own.
    + (typeof sideValuesHtml === 'function' ? sideValuesHtml(r, cmp) : '');
}
/* Do the two sides agree about where this project lives?

   His projects are named after their site, so a tag repeating it is the same
   crowding in a smaller font. What Flat can say that the tree cannot is when
   the two *disagree* - a .esx in the wrong folder, a project assigned to the
   wrong site - so that is when the location is worth the row.

   **The tab decides this, not the row.** It used to read `r.kind`, and
   `renderTreeChildren` sets `kind: 'projects'` on every child so that the row
   menu offers project actions rather than site actions. So the Flat-only tag
   rendered on every row of the Tree as well, and it had nothing true to say
   there: `build_sites_data` gives a tree child a `folder` and no `siteName`,
   because on the Tree the site *is* the row above it. Every child therefore
   compared '' against its folder, disagreed, and drew both halves - the folder
   name again on the local side, and on the cloud side the words **no site**,
   underneath the very site it is filed in. "they weren't assigned to a site on
   the cloud and yet they're listed underneath the site on the cloud side."

   A project genuinely filed under no site still says so, and says it in the
   place that can act on it: the `Not assigned` tag on its name, the
   `Assign to "<site>"` item in its menu, and the auto-assign banner above the
   list. Those are about assignment. This tag was about location, and on the
   Tree the location is not in question. */
function locationDiffers(r) {
  if (currentTab !== 'projects') return false;
  if (!r.cloud || !r.local) return false;
  const site = String((r.cloud && r.cloud.siteName) || '').trim().toLowerCase();
  const folder = String((r.local && r.local.folder) || '').trim().toLowerCase();
  return site !== folder;
}

/* A project whose cloud site and local folder disagree, and the way to settle it.

   "if you rename a folder on your drive it shows changed local against the
   cloud version but there is no way to change the cloud to match the local."

   On the Projects tab a renamed folder shows on every project inside it as a
   site on one side and a different folder on the other - `locationHtml` draws
   both - and nothing on the row could act on it. The Sites tab could rename
   the site, but only if the renamed folder still paired with it; a bigger
   rename leaves the two unpaired there, and this tab was where he saw it.

   Which action is right depends on what happened, and the listing can tell:

   * **The folder was renamed** - every project the cloud site holds sits in
     this one folder, no folder carries the site's name any more, and no cloud
     site already has the folder's name. Rename the site, or the folder back.
     Either one settles every project in it at once.
   * **The project was moved** - anything else. Assign the cloud project to
     the site named like the folder, or move the file into the site's folder.
     Where no site has that name the control is shown unavailable with the
     reason, rather than creating a site he did not ask for. */
function locationBand(r) {
  if (!locationDiffers(r)) return null;
  const c = r.cloud, l = r.local;
  const site = String(c.siteName || '').trim();
  const folder = String(l.folder || '').trim();
  if (!folder) return null;
  const low = (s) => String(s || '').trim().toLowerCase();
  const d = (typeof data !== 'undefined' && data) || {};
  const siteIds = d.siteIds || {};
  const siteIdByName = (name) => {
    const k = Object.keys(siteIds).find(n => low(n) === low(name));
    return k ? siteIds[k] : '';
  };
  const folderSiteId = siteIdByName(folder);
  const localPath = np(l.path);
  const folderPath = localPath.slice(0, localPath.lastIndexOf('/'));

  const localFolders = new Set();
  (d.matched || []).forEach(p => p.local && localFolders.add(low(p.local.folder)));
  (d.localOnly || []).forEach(x => localFolders.add(low(x.folder)));
  const siteFolders = new Set((d.matched || [])
    .filter(p => p.cloud && p.local && c.siteId && p.cloud.siteId === c.siteId)
    .map(p => low(p.local.folder)));
  const renamed = !!(site && c.siteId && folderPath && !folderSiteId
    && siteFolders.size === 1 && siteFolders.has(low(folder))
    && !localFolders.has(low(site)));

  if (renamed) {
    return {
      sentence: 'The folder "' + folder + '" and the cloud site "' + site
        + '" are named differently, and every project in that site is in this '
        + 'folder, so the folder looks renamed. Pick the name to keep.',
      acts: rdAction('arrowR', 'Rename folder to match',
          'syncRow', ['to-local', c.siteId, site, folderPath, 'sites'],
          { writes: 'local', title: 'Rename the local folder "' + folder + '" back to "' + site + '". The files inside it move with it.' })
        + rdAction('arrowL', 'Rename cloud site to match',
          'syncRow', ['to-cloud', c.siteId, folder, folderPath, 'sites'],
          { writes: 'cloud', title: 'Rename the cloud site "' + site + '" to "' + folder + '". Every project in it stays where it is.' }),
    };
  }

  const label = c.name || l.name || '';
  let toCloud;
  const notMine = ownershipBlock(c);
  if (!folderSiteId) {
    toCloud = rdUnavailable('arrowL', 'Move cloud project to match',
      'No cloud site is named "' + folder + '". Create it from the folder\'s '
      + 'row on the Sites tab, or move the file instead.', 'cloud');
  } else if (notMine) {
    toCloud = rdUnavailable('arrowL', 'Move cloud project to match',
      notMine + ' Move your local file instead, or ask the owner.', 'cloud');
  } else {
    toCloud = rdAction('arrowL', 'Move cloud project to match',
      'settleLocation', ['cloud', c.id, folderSiteId, localPath, folder, label],
      { writes: 'cloud', title: 'Assign the cloud project to the site "' + folder + '", where your local file is.' });
  }
  const toLocal = site
    ? rdAction('arrowR', 'Move file to match',
        'settleLocation', ['local', c.id, '', localPath, site, label],
        { writes: 'local', title: 'Move your local .esx into the folder "' + site + '", matching its cloud site. The folder is created if it is not there.' })
    : '';
  return {
    sentence: site
      ? 'This project is in the cloud site "' + site + '" but the folder "'
        + folder + '" on disk. Move one side to match the other.'
      : 'This project is in no cloud site, and in the folder "' + folder
        + '" on disk.',
    acts: toLocal + toCloud,
  };
}

async function settleLocation(side, cloudId, siteId, localPath, dest, label) {
  opEnqueue({
    title: side === 'cloud'
      ? `Moving "${label}" to cloud site "${dest}"`
      : `Moving "${label}.esx" into folder "${dest}"`,
    type: 'op', pollBackend: false, undoable: false,
    run: async () => {
      const r = side === 'cloud'
        ? await pyApi('assign_to_site', siteId, cloudId)
        : await pyApi('move_local_to_site', localPath, dest);
      if (r && r.error) throw new Error(r.error);
      _scheduleOpRefresh();
      return r;
    },
  });
}

/* A site whose folder and cloud names disagree, and the two ways to settle it.

   A site row had no band at all, so a folder renamed on disk had no control
   that renamed its cloud site. Sites carry no Ekahau id, so a renamed folder
   can only pair with its site by shared site code or similar wording - which
   is exactly what bulk Local -> Cloud refuses to rename since v2.176.0, with a
   message sending him to "the row's own Local -> Cloud". On a site row that
   control did not exist, so the only route up was one the tool refused.

   The refusal is right for a bulk run nobody reads. Here the two names are on
   screen side by side, which is the check the refusal asks for, so the rename
   is offered and the sentence says how the pair was found. Only the names
   band: content, comparison and staleness are about files, not folders. */
function siteDetailHtml(r, stripe) {
  const c = r.cloud, l = r.local;
  if (r.status === 'orphan' && l && !c) return unpairedFolderHtml(r, stripe);
  if (r.status !== 'mismatch' || !c || !l) return '';
  const guessed = !PUSHABLE_MATCH_TYPES.has(r.matchType);
  const sentence = 'The folder and the cloud site are named differently. '
    + (guessed
      ? 'They were paired by a shared site code or similar wording, so check '
        + 'both names first. Pick the one to keep, or say these are not the same site.'
      : 'Pick the one to keep, or say these are not the same site.');
  const acts = [
    rdAction('arrowR', 'Cloud → Local',
      'syncRow', ['to-local', c.id, c.name, np(l.path), 'sites'],
      { writes: 'local', title: 'Rename the local folder so it matches the cloud site. The files inside it move with it.' }),
    rdAction('arrowL', 'Local → Cloud',
      'syncRow', ['to-cloud', c.id, l.name, np(l.path), 'sites'],
      { writes: 'cloud', title: 'Rename the cloud site so it matches your local folder. The projects in it stay where they are.' }),
    rdAction('notEqual', 'Not a match',
      'markNotMatch', [c.id, np(l.path), c.name, l.name],
      { quiet: true, title: 'Never pair this folder and this site again.' }),
  ].join('');
  const split = _rdSplitBySide(acts);
  return `<div class="row-detail rd-differs${stripe ? ' stripe' : ''} status-${r.status}">`
    + `<span class="rd-lane cloud">`
    +   `<span class="rd-icon">${ic('notEqual')}</span>`
    +   `<span class="rd-text">${e(sentence)}</span>`
    +   `<span class="rd-actions">${split.cloud + split.neutral}</span>`
    + `</span>`
    + `<span class="rd-gut"></span>`
    + `<span class="rd-lane local">`
    +   `<span class="rd-actions">${split.local}</span>`
    + `</span>`
    + `</div>`;
}

/* A folder with no cloud site, when there is a cloud site with no folder.

   "add the link picker for unpaired sites too." A folder renamed far enough
   in Explorer or Finder stops pairing with its site at all - no shared code,
   not enough words in common - and the two sat on the list as "Local folder
   only" and "Cloud site only", with "+ Cloud site" as the only offer. That
   creates a second site; the one he wanted to rename was the one on the row
   below.

   Linking them by hand makes a pair he made himself, and a mismatched pair
   already carries Local → Cloud and Cloud → Local in its own band.

   Only on the folder, and only while some cloud site is unpaired: a folder
   that could not be linked to anything has nothing to ask. The cloud side
   carries the same action in its row menu rather than a band, because
   colleagues' sites are cloud-only by the dozen and a band on each is
   noise. */
function unpairedFolderHtml(r, stripe) {
  const l = r.local;
  const d = (typeof data !== 'undefined' && data) || {};
  if (!(d.cloudOnly || []).length) return '';
  const acts = rdAction('link', 'Link to a cloud site…',
    'openLinkPicker', ['local', np(l.path), l.name, 'sites'],
    { primary: true, title: 'Pick the cloud site this folder is - for a folder that was renamed. Nothing is renamed until you choose to.' });
  return `<div class="row-detail rd-plain${stripe ? ' stripe' : ''} status-orphan">`
    + `<span class="rd-lane cloud">`
    +   `<span class="rd-icon">${ic('link')}</span>`
    +   `<span class="rd-text">${e('No cloud site matches this folder. If you renamed it, link it to its site; otherwise create one.')}</span>`
    +   `<span class="rd-actions">${acts}</span>`
    + `</span>`
    + `<span class="rd-gut"></span>`
    + `<span class="rd-lane local"></span>`
    + `</div>`;
}

/* The action that is refused, drawn as itself: named, greyed, and carrying
   its own reason. It is not disabled in the HTML sense - a disabled button
   swallows the click, and the click is how he asks why. It is marked
   unavailable, and `_wireDisabledBulkReasons` turns the click into the
   explanation. */
function rdUnavailable(icon, label, why, writes) {
  //: A control that is unavailable still belongs in the lane it would write
  //: to. Moving when it becomes available would be worse than useless - he
  //: would have to find it twice.
  const side = writes === 'cloud' || writes === 'local' ? ` data-writes="${writes}"` : '';
  return `<button class="rd-btn is-disabled" aria-disabled="true"${side} title="${a(why)}">`
       + `${ic(icon)}<span>${label}</span></button>`;
}

//: And the one control that lifts it, so the key sits beside the lock.
function rdConfirmPair(r, unlocks) {
  return `<button class="rd-btn" title="${a('Say these two really are the same project. That promotes the pair to a match you made yourself, and ' + unlocks + ' becomes available. You can undo it from the badge in the middle column.')}" `
       + `data-action="call" data-stop="1" data-fn="markManualMatch" data-args-json="${a(JSON.stringify([r.cloud.id, np(r.local.path), r.cloud.name || '', r.local.name || '']))}">`
       + `${ic('link')}<span>Confirm this pair</span></button>`;
}

function stalenessBadgeHtml(r) {
  const s = r.staleness;
  if (!s) return sameDateChoiceHtml(r);

  /* If he has already asked what really differs, that answer outranks
     everything below it - it is measured where the rest is inferred. It goes
     in the row rather than a tooltip, because evidence he has waited for
     should not need hovering to read. */
  const cmp = compareResultFor(r);
  /* The verdict and the actions used to be stacked into the middle column
     between two wide name columns, where his long project names leave a narrow
     lane - "you can see how we're jamming things into these lines". The pair
     identifies the row; the findings and the actions are *about* the row and
     get the full width underneath it. `rowDetailHtml` renders that band; what
     stays here is the short badge for the collapsed case. */
  /* The verdict is the detail row's own text now, in full. Repeating a
     short form inside the action group put "same design" right next to a
     sentence already saying so - visible only by rendering it. */
  const cmpHtml = '';
  /* The check control lives in the detail row now. Leaving a copy here as
     well put two of them side by side, one reading "Check" and one "Check what
     differs" - found by measuring the rendered row, not by reading this. */
  const checkBtn = '';

  /* "Newer" and "renamed" are different statements and used to share one
     label. A rename moves `history.modifiedAt`, so renaming a hundred cloud
     projects produced a hundred rows reading "Cloud newer" - the same words
     the tool uses for somebody having redesigned the thing. That is the
     reason the labels stopped being trusted: one of them was not true.

     The backend classifies the difference now (`differenceKind`), and the
     evidence is in the row at rest rather than in a tooltip. */
  const renamedOnly = r.differenceKind === 'renamed';

  if (s === 'cloud_newer') {
    if (canPullFromCloud(r)) {
      /* If the contents have been compared and found identical, offering
         "download" as the primary action contradicts the finding directly
         above it. The comparison is measured where the date is inferred, so it
         wins: the action is demoted to a quiet secondary. */
      /* Proven identical, name and all: there is nothing to download.

         It used to be demoted to "Download anyway", which he hit three times
         and asked the only sensible question about - "which of those things is
         right?". A quieter wrong option is still a wrong option, and "anyway"
         implies overriding advice nobody gave. A settled row says it is
         settled and offers Recheck. */
      const provenSame = cmp && !cmp.designDiffers;
      const settled = comparisonIsSettled(cmp);
      if (settled) return '';
      const label = provenSame
        ? 'Download anyway'
        : renamedOnly
          ? 'Cloud renamed · replace local'
          : 'Cloud newer · replace local';
      const why = renamedOnly
        ? 'The cloud copy was RENAMED, which is why its date moved - the name stored inside your local file is the old one. No design change was detected. Downloading brings the rename across and replaces your local file with the copy Ekahau is holding.'
        : 'The cloud copy was edited more recently and the names agree, so this is a real change rather than a rename. Downloading replaces your local one with the copy Ekahau is holding.';
      /* Neither direction is filled. Download and "replace cloud" are one
         question asked from both ends - which copy do you keep - and they used
         to disagree about its weight: one filled, the other `quiet`, which has
         no border and no background, so the second did not read as a button at
         all. "I couldn't even tell that was a button." Both are the same
         outlined control, mirrored across the row; the filled button is kept
         for the read-only check, the one action here with an opinion behind it
         (a date on its own does not say the design changed, which is the whole
         reason Check exists). */
      /* The mirror of "Local newer · replace cloud", and drawn the same way: it
         is filled once something has actually been compared, and not on a date
         alone. The two used to disagree - one filled, one outlined - so the
         same situation read as a recommendation from one side and as nothing
         from the other. */
      const weight = provenSame ? ' is-demoted' : (cmp ? ' primary' : '');
      /* The other answer to "the cloud is newer": keep the local one. Gated on
         owning the project because the replace deletes it. */
      const notMine = ownershipBlock(r.cloud);
      const keepLocal = notMine
        ? rdUnavailable('up', 'Replace cloud with local…',
            notMine + ' Replacing it would delete their project.', 'cloud')
        : `<button class="rd-btn" data-writes="cloud" title="${a('Keep your local file instead: upload it over the newer cloud copy. You are asked to confirm first, with both dates shown.')}" data-action="call" data-fn="replaceNewerCloudWithLocal" data-args-json="${a(JSON.stringify([r.cloud.id, np(r.local.path), r.local.name || '', r.cloud.name || '', Number(r.cloud.mtime) || 0, Number(r.local.mtime) || 0]))}" data-stop="1">${ic('up')}<span>Replace cloud with local…</span></button>`;
      return cmpHtml + keepLocal
        + `<button class="rd-btn${weight}${renamedOnly ? ' is-renamed' : ''}" data-writes="local" title="${a(provenSame ? 'The contents were compared and match. Downloading would replace your local file with an identical one. ' + why : why)}" data-action="call" data-fn="verifyReplaceLocal" data-args-json="${a(JSON.stringify([r.cloud.id, np(r.local.path), r.cloud.name, Number(r.cloud.mtime) || 0, Number(r.local.mtime) || 0]))}" data-stop="1">${ic('down')}<span>${label}</span></button>`
        + checkBtn;
    }
    /* Shown and unavailable, never absent - and the thing that lifts the
       refusal sits next to it rather than being described in a tooltip. */
    const noPull = 'The cloud copy was edited more recently, but these two were '
      + 'paired on name similarity rather than a proven match. Downloading over '
      + 'your local file is not offered here because it could overwrite a '
      + 'different project. Confirm the pair and it becomes available.';
    return `<span class="rd-note" title="Your cloud copy was edited more recently than the local one.">${ic('down')}<span>Cloud newer</span></span>`
      + rdUnavailable('down', 'Download over local', noPull, 'local')
      + rdConfirmPair(r, 'the download');
  }

  if (s === 'local_newer') {
    /* A status with no adjacent remedy reads as a broken control.

       He clicked "Local newer" expecting it to do something, then ticked the
       checkbox and pressed Sync and got nothing: "I can't click it to do
       anything... I thought we fixed that." The label was the app stating a
       difference and offering no way out.

       It is a real action now. `replace_cloud_project` landed in v2.104.6 with
       its server route and nothing called it, so this row kept saying "not
       built yet" about code that was sitting right there. It is built: upload,
       verify, then delete the old - in that order, because a delete that runs
       first turns a failed upload into a missing shared project, while a
       delete that runs last turns one into a duplicate that can be removed.

       It is offered only on a proven pair. Replacing the cloud copy deletes
       the old project and cloud deletes do not come back, so a name-only match
       gets the disabled control and an explanation instead. */
    if (canPushToCloud(r)) {
      /* What it will do, in the row, at rest - not only in the tooltip. The
         order is the safety: nothing is removed until the replacement is up
         and checked. */
      const plan = 'Uploads your local file as a new cloud project, checks it '
        + 'landed and is really your file, and only then removes the old cloud '
        + 'copy. If the upload fails nothing is deleted; if the delete fails '
        + 'you are told there are two and which one is good.';
      /* Same reasoning as the download, and more so: this one deletes the old
         cloud project. It is the recommendation once something has actually
         been compared, not on a date alone. */
      const weight = cmp ? ' primary' : '';
      return cmpHtml
        + `<button class="rd-btn${weight}" data-writes="cloud" title="${a(plan)}" data-action="call" data-fn="pushLocalOverCloud" data-args-json="${a(JSON.stringify([r.cloud.id, np(r.local.path), r.local.name || '', r.cloud.name || '', r.matchType || ''].concat(Number(r.local.surveyGaps) > 0 ? [Number(r.local.surveyGaps)] : [])))}" data-stop="1">${ic('up')}<span>Local newer · replace cloud</span></button>`
        + checkBtn;
    }
    /* Only a guessed pairing reaches here now - same site code, or similar
       words. The two names are not the same, so there is nothing to confirm
       against and Link is the honest route. */
    /* Only a guessed pairing reaches here - same site code, or similar
       wording. Replacing the cloud copy deletes the old one and that does not
       come back, so it stays refused; but the control that lifts the refusal
       sits right here rather than being described in a tooltip. The old text
       pointed at a "Link button" that is only ever drawn on an *unpaired* row,
       so on this row it named a control that did not exist. */
    /* Two different reasons reach here and they have different remedies, so
       the row must not offer the wrong one. Confirming the pair lifts a
       guessed pairing; it does nothing about a project belonging to somebody
       else, and offering it there would send him round a loop that ends in
       the 403 anyway. */
    const notMine = ownershipBlock(r.cloud);
    if (notMine) {
      return `<span class="rd-note" title="Your local copy was edited more recently than the cloud one.">${ic('up')}<span>Local newer</span></span>`
        + rdUnavailable('arrowL', 'Local → Cloud',
            notMine + ' Replacing it would delete their project, which Ekahau '
            + 'refuses. Your local copy is yours to keep or rename.', 'cloud');
    }
    const unproven = 'Your local copy is newer, but these two were paired by '
      + 'guesswork - a shared site code or similar wording, not the same name '
      + 'and not Ekahau\'s id. Replacing the cloud copy deletes the old one and '
      + 'that cannot be undone, so it is not offered until you confirm the pair. '
      + 'Confirm this pair, or Link them yourself, and it becomes available.';
    return `<span class="rd-note" title="Your local copy was edited more recently than the cloud one.">${ic('up')}<span>Local newer</span></span>`
      + rdUnavailable('arrowL', 'Local → Cloud', unproven, 'cloud')
      + rdConfirmPair(r, 'replacing the cloud copy');
  }
  return '';
}


/* The saved dates agree and a comparison found the contents do not.

   A tool that renames access points and leaves the saved date alone produces
   exactly this, and the row answered it with the finding and no way to act on
   it: neither side was "newer", so neither replace button was drawn and the
   bulk Local -> Cloud was off. Which copy to keep is his call, so both are
   offered and each asks first. */
function sameDateChoiceHtml(r) {
  const cmp = compareResultFor(r);
  if (!cmp || !cmp.designDiffers || !r.cloud || !r.local) return '';
  if (!/\.esx$/i.test(String(r.local.path || ''))) return '';
  const upLabel = 'Replace cloud with local…';
  const downLabel = 'Replace local with cloud…';
  if (!PUSHABLE_MATCH_TYPES.has(r.matchType)) {
    const why = 'These two were paired by guesswork - a shared site code or '
      + 'similar wording - so replacing either one could overwrite a different '
      + 'project. Confirm the pair and both become available.';
    return rdUnavailable('up', upLabel, why, 'cloud')
      + rdUnavailable('down', downLabel, why, 'local')
      + rdConfirmPair(r, 'replacing either copy');
  }
  const notMine = ownershipBlock(r.cloud);
  const up = notMine
    ? rdUnavailable('up', upLabel,
        notMine + ' Replacing it would delete their project.', 'cloud')
    : rdAction('up', upLabel, 'replaceDifferingCloudWithLocal',
        [r.cloud.id, np(r.local.path), r.local.name || '', r.cloud.name || ''],
        { writes: 'cloud',
          title: 'Keep your local file: upload it over the cloud copy. You are asked to confirm first.' });
  return up + rdAction('down', downLabel, 'verifyReplaceLocal',
    [r.cloud.id, np(r.local.path), r.cloud.name || '', Number(r.cloud.mtime) || 0,
     Number(r.local.mtime) || 0, true],
    { writes: 'local',
      title: 'Keep the cloud copy: download it over your local file. You are asked to confirm first.' });
}


function gutCell(r) {
  /* The verdict, and nothing else.

     "the new process flow has a little Check Link in the center column, which
     by the way is getting rather crowded now."

     He was looking at a lane a few characters wide between two long names,
     with up to four controls stacked into it - so a row that needed a decision
     stood three times the height of the ones around it, and the list had a
     ragged edge down its middle that no amount of colour was going to fix.

     Every action moved to the row underneath, which is full width and already
     existed for exactly this purpose. What is left here is the one thing this
     column is for: which kind of match WD thinks this is. One line, every row,
     every state. */
  const kind = r.kind || currentTab;
  if (r.status === 'mismatch' || r.status === 'synced') {
    //: A proven pairing gives the column to what reading the data found. A
    //: hand-made or guessed one keeps saying how it was paired as well.
    const data = dataBadgeHtml(r);
    const proven = r.matchType === 'id' || r.matchType === 'exact';
    const match = data && proven ? '' : matchBadgeHtml(r, kind);
    return `<div class="lr-gut">${match}${data}${externalBadgeHtml(r)}</div>`;
  }
  const side = r.cloud ? 'cloud' : 'local';
  const label = (kind === 'sites')
    ? (r.cloud ? 'Cloud site only' : 'Local folder only')
    : (r.cloud ? 'Cloud only' : 'Local only');
  return `<div class="lr-gut"><span class="match-badge mb-orphan" title="${a(
      r.cloud
        ? 'This exists in Ekahau Cloud with nothing matching it on disk.'
        : 'This exists on disk with nothing matching it in Ekahau Cloud.'
    )}"><span class="mb-dot"></span>${label}</span>${externalBadgeHtml(r)}</div>`;
}

/* A mark he set by hand, shown where it is in force and cleared from there.

   A persistent decision that leaves no trace on the row is the worst of both:
   the count changes, the stripe changes, and nothing says why or how to undo
   it. So the badge is only drawn where an override exists - a row reading
   External because the owner really is somebody else has nothing to say here
   - and clicking it takes the mark off, the same way the "You linked it"
   badge unlinks a manual match. */
function externalBadgeHtml(r) {
  const ov = _externalOverride(r && r.cloud, r && r.local);
  if (!ov) return '';
  const c = (r && r.cloud) || null, l = (r && r.local) || null;
  const label = ov === 'external' ? 'Marked External' : 'Marked mine';
  const why = ov === 'external'
    ? 'You marked this as somebody else’s work, whatever the owner on the '
      + 'file says. It is counted and filtered as External. Click to take the mark off.'
    : 'You marked this as yours, whatever the owner on the file says. It is '
      + 'counted and filtered as internal. Click to take the mark off.';
  return `<span class="match-badge mb-ovr ovr-${ov} clickable" title="${a(why)}" `
       + `data-action="call" data-stop="1" data-fn="clearExternalMark" data-arg="${a(c && c.id || '')}" data-arg2="${p(l && l.path || '')}">`
       + `<span class="mb-dot"></span>${label}</span>`;
}

/* Where this project lives, on this side.

   Only the Flat tab shows it, and only because that is what the Flat tab is
   *for*: it pairs a cloud project with a local .esx wherever either one
   happens to be, so the place each one sits is the question rather than a
   detail. On the Tree tab the answer is the row above and repeating it would
   be noise.

   Two icons rather than one word, because the two sides mean different things
   and he has to be able to see that they disagree: a cloud project belongs to
   a **site**, a local file sits in a **folder**. */
function locationHtml(where, side) {
  const name = String(where || '').trim();
  if (!name) {
    return `<span class="cell-where is-none" title="${
      side === 'cloud' ? 'Not assigned to a site in Ekahau.'
                       : 'Loose in the project folder, not inside a site folder.'
    }">${side === 'cloud' ? 'no site' : 'no folder'}</span>`;
  }
  return `<span class="cell-where" title="${a(
    side === 'cloud' ? 'The Ekahau site this project is assigned to'
                     : 'The folder this .esx sits in')}">${
    ic(side === 'cloud' ? 'eye' : 'folder')}${e(name)}</span>`;
}

function cloudCell(r, localCodes) {
  const isSites = (r.kind || currentTab) === 'sites';
  const kindAttr = r.kind || currentTab;

  const chkKey = (r.cloudCheckKey && r.cloud) ? r.cloudCheckKey : r.key;
  const chk = r.noCheckbox ? '' : `<input type="checkbox" class="rowchk" data-k="${a(chkKey)}" ${selected.has(chkKey) ? 'checked' : ''}>`;
  const indentCls = r.indent ? ' child-row' : '';
  const chevron = r.toggle
    ? `<button class="tree-chevron${r.toggle.open ? ' open' : ''}" data-action="call" data-fn="toggleFolder" data-arg="${a(r.toggle.key)}" data-stop="1" title="${r.toggle.open ? 'Collapse this site' : 'Expand this site'}" aria-expanded="${r.toggle.open}">${ic('chevron')}</button>`
    : '';
  if (!r.cloud) {
    if (isSites) {
      return `<div class="lr-cell cloud empty${indentCls}">${chevron}<button class="ghost-add" title="Create a cloud site from this folder" data-action="call" data-fn="createFromLocal" data-arg="${a(r.local.name)}">${ic('plus')}<span>Cloud site</span></button></div>`;
    }
    /* No Upload here. The band underneath carries it, in this same cloud lane,
       with the sentence and the Link control - and this cell used to carry a
       second, fainter one. Two Uploads for one file, in two rows, left him not
       knowing which was the real one. A cloud-only project has always left its
       empty local cell empty for the same reason, so the two orphans now match. */
    return `<div class="lr-cell cloud empty${indentCls}">${chevron}</div>`;
  }
  const c = r.cloud, isMis = r.status === 'mismatch', thing = isSites ? 'cloud site' : 'cloud project';
  const me = ((data && data.currentUser) || '').toLowerCase();
  const owner = (c.owner || '').toLowerCase();
  const createdBy = (c.createdBy || '').toLowerCase();

  const ownerTitle = createdBy && createdBy !== owner
    ? `Current owner (from Ekahau share list). Originally created by ${createdBy}.`
    : 'Current owner (from Ekahau share list)';
  /* Only when it is not him.

     This rendered on every row that had an owner, and every project he owns
     has one - so a hundred rows each carried the same thirty-character address
     of the person reading them, which at 1366 pushed the file name onto a
     second line. An owner tag is worth the space when the answer is somebody
     else; when the answer is "you", it is the most predictable string on the
     page. The Owner toggle above the list is how he asks the other question. */
  /* Sites carry an owner too, so the edge applies there as well. Only
     the written-out address stays off them, which is what the comment
     below is about. */
  const ownState = ownershipOf(c);
  const ownerHtml = !isSites && ownState === 'theirs'
    ? ` <span class="owner-tag other" title="${a(ownerTitle)}">${e(owner)}</span>`
    : (!isSites && ownState === 'unknown'
        /* The state that had no mark at all, and is the one worth marking.
           A project Ekahau lists no owner for looked exactly like one he
           owns, so thirty of his own projects being read as somebody else's
           was invisible on screen - and it is a short tag rather than an
           address because there is no address to show. */
        ? ` <span class="owner-tag unknown" title="Ekahau lists no owner for`
          + ` this project. That is ordinary for one nobody has shared.`
          + ` Actions are still offered; Ekahau decides.">owner unknown</span>`
        : '');

  const typeHtml = (!isSites && c.projectType)
    ? ` <span class="ptype-tag pt-${e(c.projectType.toLowerCase().replace(/\s+/g, '-'))}" title="Project type (from Ekahau)">${e(c.projectType)}</span>`
    : '';

  const planHtml = (!isSites && c.planType)
    ? ` <span class="ptype-tag pt-plan" title="Ekahau also has a ${e(c.planType)} dataset under this same name — matched by name, not a guaranteed link">+ ${e(c.planType)}</span>`
    : '';
  const shared = (!isSites && c.sharedWith) || [];
  const sharedHtml = shared.length
    ? ` <span class="shared-tag" title="Also shared with: ${a(shared.join(', '))}">${shared.length} shared</span>`
    : '';

  const iOwnCloud = ownState !== 'theirs';
  const unassignedHtml = (!isSites && c.unassigned && iOwnCloud)
    ? ` <span class="ptype-tag pt-unassigned" title="This cloud project has no site parent in Ekahau. Assign it so it lives inside the right site.">Not assigned</span>`
    : '';
  /* Colour is never the only signal, and the words live here rather than in
     a helper beside this function: several probes slice `cloudCell` out on
     its own and evaluate it, so anything it calls from above is a
     ReferenceError in exactly the tests that check this row renders. */
  const ownWords = ownState === 'theirs'
    ? 'Owned by ' + (owner || 'somebody else')
      + '. Ekahau only lets the owner change a project.'
    : ownState === 'unknown'
      ? 'Ekahau lists no owner for this project, which is ordinary for one '
        + 'nobody has shared. Actions are still offered; Ekahau decides.'
      : 'Yours.';
  /* Beside the name, not inside it. The dot is row state rather than part
     of the project's name, and nesting it in `.cell-name` put an empty span
     in front of every name - which reads to anything parsing the rendered
     row as a row with no name at all. */
  const ownDot = `<span class="own-dot" data-own="${ownState}" `
    + `title="${a(ownWords)}"></span>`;
  /* A site name is copied far more often than it is read: it goes into a
     ticket, a chat, a filename, Ekahau's own search box. The whole row
     already opens the site, so the name itself is the one place a click can
     mean "copy" without taking that away - the row toggle ignores buttons.
     Inline rather than a helper, for the reason given above `ownWords`. */
  const cloudNameText = isMis ? charDiff(c.name, r.local.name).a : e(c.name);
  const cloudNameCore = isSites
    ? `<button type="button" class="name-copy" data-action="call" data-fn="copySiteName" data-arg="${a(c.name)}" data-stop="1" title="Copy the site name">${cloudNameText}</button>`
    : cloudNameText + '.esx';
  const nameHtml = cloudNameCore + typeHtml + planHtml + unassignedHtml + ownerHtml + sharedHtml + dupHintFor(c.id);
  const dup = r.status === 'orphan' && c.code && localCodes.has(c.code);

  /* On a site row the meta is the digest: what is inside, and how much of it
     wants him. That is the whole point of closing the sites by default - the
     line has to answer "is there anything for me in here" without being
     opened. On a file row it stays the date, and it stays put: it used to fade
     out to make room for the hover buttons. */
  /* On Flat, where the project lives is the point of the view, so it is
     shown; on Tree the site is the row above. */
  const where = locationDiffers(r) ? locationHtml(c.siteName, 'cloud') : '';
  /* Which side is newer is said on the side, not in a sentence under the row.
     "The cloud copy has the later date" made him ask which one that meant, and
     a word beside the date answers it where he is already looking. Only while
     the pair is still out of step: a pair whose comparison settled it has
     nothing newer about it any more. Inline, because probes slice this
     function out on its own. */
  const newerTag = (!isSites && r.staleness === 'cloud_newer' && isOutOfSync(r))
    ? ` <span class="newer-tag" title="The cloud copy was saved more recently than the local file.">Newer</span>` : '';
  const meta = isSites ? siteDigestHtml(r)
    : `${newerTag}${where}<span class="cell-meta">${e(c.meta || '')}</span>`;

  /* Everything below that writes to Ekahau is refused up front on a project
     somebody else owns. `Check what differs` is not - it downloads a copy and
     compares it, and reading someone's project is exactly what being shared
     it allows. */
  const notMine = isSites ? '' : ownershipBlock(c);
  const menu = rowMenu([
    isSites && (c.datasets && c.datasets.length)
      ? menuItem('eye', 'View the projects in this site', 'openCloudPeek', [c.id, c.name],
          { title: `${c.datasets.length} project${c.datasets.length > 1 ? 's' : ''} in Ekahau Cloud` })
      : '',
    (isSites && !r.local && !r.indent)
      ? menuItem('link', 'Link to a local folder…', 'openLinkPicker', ['cloud', c.id, c.name, 'sites'],
          { title: 'Pair this cloud site with a folder yourself - for a folder that was renamed.' })
      : '',
    (!isSites && c.unassigned && r.parentSiteId)
      ? menuItem('plus', `Assign to “${e(r.parentSiteName || '')}”`,
          'assignOrphanToSite', [c.id, r.parentSiteId, c.name, r.parentSiteName || ''],
          { blocked: notMine })
      : '',
    !isSites ? menuItem('share', `Sharing…${(c.sharedWith || []).length ? ` (${(c.sharedWith || []).length})` : ''}`,
          'openManageShares', [c.id, c.name],
          { title: 'Manage who this cloud project is shared with', blocked: notMine }) : '',
    !isSites ? menuItem('move', 'Move to a site…', 'startMoveToSite', [c.id, c.name],
          { blocked: notMine }) : '',
    (!isSites && r.local) ? menuItem('swap', 'Check what differs…',
        'checkRealDifference', [c.id, np(r.local.path), c.name || ''],
        { title: 'Compare this against the local file and report what actually differs. Read-only.' }) : '',
    menuItem('rename', `Rename this ${thing}…`, 'startRename', ['cloud', c.id, c.name, kindAttr],
      { blocked: notMine }),
    menuItem('trash', `Delete this ${thing}`, 'startDelete', ['cloud', c.id, c.name, false, kindAttr],
      { danger: true, title: 'A cloud delete cannot be undone.', blocked: notMine }),
  ], `Actions for this ${thing}`);

  /* Ownership as colour on the cell itself, so a list of ninety answers
     "whose is this" without a hover and without a column of addresses. */
  return `<div class="lr-cell cloud own-${ownState}${dup ? ' dup' : ''}${indentCls}"${dup ? ` title="A local ${isSites ? 'folder' : '.esx'} shares code ${a(c.code)} — likely the same place"` : ''}>`
    + `${chevron}${chk}${ownDot}<span class="cell-name">${nameHtml}</span>${meta}${menu}</div>`;
}

function localCell(r, cloudCodes) {
  const isSites = (r.kind || currentTab) === 'sites';
  const kindAttr = r.kind || currentTab;

  const chkKey = (r.localCheckKey && r.local) ? r.localCheckKey : r.key;
  const chk = r.noCheckbox ? '' : `<input type="checkbox" class="rowchk" data-k="${a(chkKey)}" ${selected.has(chkKey) ? 'checked' : ''}>`;
  const indentCls = r.indent ? ' child-row' : '';
  if (!r.local) {
    return isSites
      ? `<div class="lr-cell local empty${indentCls}"><button class="ghost-add" title="Create a matching local folder" data-action="call" data-fn="createLocalFolder" data-arg="${a(r.cloud.name)}">${ic('plus')}<span>Local folder</span></button></div>`
      : `<div class="lr-cell local empty${indentCls}"></div>`;
  }
  const l = r.local, isMis = r.status === 'mismatch', thing = isSites ? 'local folder' : '.esx file';
  const me = ((data && data.currentUser) || '').toLowerCase();
  const owner = (l.owner || '').toLowerCase();

  const localIsOther = owner && owner.indexOf('@') > -1 && owner !== me;
  //: Same reasoning as the cloud side: his own name on every row says nothing.
  const ownerHtml = (!isSites && localIsOther)
    ? ` <span class="owner-tag other" title="Author (from project.history.createdBy)">${e(owner)}</span>`
    : '';

  const localTypeHtml = (!isSites && l.projectType)
    ? ` <span class="ptype-tag pt-${e(l.projectType.toLowerCase().replace(/\s+/g, '-'))}" title="Project type (detected from .esx contents)">${e(l.projectType)}</span>`
    : '';
  //: Same as the cloud side: on a site row the name copies, the row opens.
  const localNameText = isMis ? charDiff(r.cloud.name, l.name).b : e(l.name);
  const localNameCore = isSites && l.isDir
    ? `<button type="button" class="name-copy" data-action="call" data-fn="copySiteName" data-arg="${a(l.name)}" data-stop="1" title="Copy the folder name">${localNameText}</button>`
    : localNameText + (l.isDir ? '' : '.esx');
  const nameHtml = localNameCore + localTypeHtml + ownerHtml + dupHintFor(l.path);
  const dup = r.status === 'orphan' && l.code && cloudCodes.has(l.code);
  const hasContents = isSites && l.src && l.src.total > 0;
  const flagged = l.name.charAt(0) === '!';
  const srcUI = hasContents ? previewBadge(l) : '';
  const where = locationDiffers(r) ? locationHtml(l.folder, 'local') : '';
  /* Which side is newer is said on the side, not in a sentence under the row.
     "The cloud copy has the later date" made him ask which one that meant, and
     a word beside the date answers it where he is already looking. Only while
     the pair is still out of step: a pair whose comparison settled it has
     nothing newer about it any more. Inline, because probes slice this
     function out on its own. */
  const newerTag = (!isSites && r.staleness === 'local_newer' && isOutOfSync(r))
    ? ` <span class="newer-tag" title="The local file was saved more recently than the cloud copy.">Newer</span>` : '';
  const meta = `${newerTag}${where}<span class="cell-meta">${e(l.meta || '')}</span>`;

  const menu = rowMenu([
    menuItem('folder', `Show in ${navigator.platform.indexOf('Mac') >= 0 ? 'Finder' : 'Explorer'}`, 'revealInExplorer', [np(l.path)]),
    isSites ? menuItem('flag', flagged ? 'Remove the review flag' : 'Flag this folder for review',
        'flagReview', [np(l.path), l.name],
        { title: flagged ? 'Removes the ! prefix' : 'Adds a ! prefix so it sorts to the top here and in Explorer' }) : '',
    (!isSites && !l.isDir) ? menuItem('move', 'Move to another site folder…',
        'startMoveLocalToSite', [np(l.path), l.name]) : '',
    (isSites && !r.cloud && !r.indent)
      ? menuItem('link', 'Link to a cloud site…', 'openLinkPicker', ['local', np(l.path), l.name, 'sites'],
          { title: 'Pair this folder with a cloud site yourself - for a folder that was renamed.' })
      : '',
    isSites ? menuItem('merge', 'Merge into another folder…', 'startMerge', [np(l.path), l.name]) : '',
    menuItem('rename', `Rename this ${thing}…`, 'startRename', ['local', np(l.path), l.name, kindAttr]),
    //: Only a row with a cloud side has a cloud copy to download again.
    menuItem('trash', `Delete this ${thing}${isSites ? ' and its contents' : ''}`,
      'startDelete', ['local', np(l.path), l.name, l.isDir, kindAttr],
      { danger: true, title: r.cloud
          ? 'A local delete can be undone by downloading the cloud copy again.'
          : 'There is no cloud copy of this, so a local delete cannot be undone.' }),
  ], `Actions for this ${thing}`);

  return `<div class="lr-cell local${dup ? ' dup' : ''}${indentCls}"${dup ? ` title="A cloud ${isSites ? 'site' : 'project'} shares code ${a(l.code)} — likely the same place"` : ''}>`
    + `${chk}<span class="cell-name">${nameHtml}</span>${srcUI}${meta}${menu}</div>`;
}
/* Copies a site or folder name exactly as stored - not the rendered markup,
   which on a mismatched pair carries the character-diff highlighting.
   The textarea route is for a page served somewhere the async clipboard is
   refused; on localhost it is not reached. */
function copySiteName(name) {
  const text = String(name == null ? '' : name);
  const done = () => toast(`Copied "${text}"`, 'success');
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) done(); else toast('Could not copy - select the name and copy it by hand.', 'error');
    } catch (err) {
      toast('Could not copy - select the name and copy it by hand.', 'error');
    }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).then(done, fallback);
  }
  fallback();
  return Promise.resolve();
}
function localByPath(path) {

  const norm = s => String(s || '').replace(/\\/g, '/');
  const target = norm(path);
  let item = null;
  (data.matched || []).forEach(pr => { if (pr.local && norm(pr.local.path) === target) item = pr.local; });
  (data.localOnly || []).forEach(f => { if (norm(f.path) === target) item = f; });
  return item;
}
function previewBadge(l) {
  const s = l.src || {};
  if (!s.total) return '';
  let tip, cls = 'src-badge';
  if (s.srcCount) {
    const bits = [];
    if (s.plans) bits.push(s.plans + ' floor plan' + (s.plans > 1 ? 's' : ''));
    if (s.images) bits.push(s.images + ' image' + (s.images > 1 ? 's' : ''));
    if (s.other) bits.push(s.other + ' other');
    tip = `Holds ${s.srcCount} source file${s.srcCount > 1 ? 's' : ''} not on Ekahau Cloud (${bits.join(', ')}, ${s.srcSizeH}) · ${s.esx} .esx — click to view all`;
    cls += ' hasrc';
  } else {
    tip = `${s.esx} Ekahau .esx file${s.esx > 1 ? 's' : ''} — click to view contents`;
  }
  return `<button class="${cls}" title="${a(tip)}" data-action="call" data-fn="openPeek" data-arg="${p(l.path)}" data-stop="1">&#128065;<span class="ib-label">Peek</span></button>`;
}
function peekFileRow(f, typeClass) {
  const when = f.mtime ? new Date(f.mtime * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const ext = (f.name.split('.').pop() || '').toLowerCase();
  const rel = f.rel || f.name;

  const parts = String(rel).replace(/\\/g, '/').split('/');
  const nm = parts.pop();
  const sub = parts.join('/');
  return `<div class="peek-row">
    <span class="peek-type ${typeClass}">${e(ext).slice(0, 4)}</span>
    <div class="peek-info">
      <div class="peek-file">${e(nm)}</div>
      ${sub ? `<div class="peek-sub">${e(sub)}/</div>` : ''}
    </div>
    <div class="peek-meta">
      <div class="peek-date">${e(when)}</div>
      <div class="peek-size">${e(f.sizeH)}</div>
    </div>
  </div>`;
}
function peekSection(label, typeClass, files) {
  if (!files.length) return '';
  const rows = files.map(f => peekFileRow(f, typeClass)).join('');
  return `<div class="peek-section ${typeClass}">
    <div class="peek-sec-head">
      <span class="peek-sec-name">${e(label)}</span>
      <span class="peek-sec-count">${files.length}</span>
    </div>
    <div class="peek-list">${rows}</div>
  </div>`;
}
function openPeek(path) {
  const l = localByPath(path);
  if (!l || !l.src) { toast('No file details available', 'info'); return; }
  const s = l.src, files = s.files || [];
  const byType = {
    esx: files.filter(f => f.type === 'esx'),
    plan: files.filter(f => f.type === 'plan'),
    image: files.filter(f => f.type === 'image'),
    other: files.filter(f => f.type === 'other'),
  };
  const stats = `<div class="peek-stats">
    <span class="peek-stat esx"><span class="dot"></span><b>${byType.esx.length}</b> .esx</span>
    <span class="peek-stat plan"><span class="dot"></span><b>${byType.plan.length}</b> plans</span>
    <span class="peek-stat image"><span class="dot"></span><b>${byType.image.length}</b> images</span>
    <span class="peek-stat other"><span class="dot"></span><b>${byType.other.length}</b> other</span>
  </div>`;
  const note = s.srcCount
    ? `<div class="peek-note"><b>${s.srcCount}</b> source file${s.srcCount > 1 ? 's' : ''} (${e(s.srcSizeH)}) here are <b>not on Ekahau Cloud</b> — this folder is their only home.</div>`
    : `<div class="peek-note">This folder holds only Ekahau <b>.esx</b> files (also backed up to the cloud).</div>`;
  let body = `<div class="peek-hero">${stats}${note}</div>`;
  body += peekSection('Ekahau Projects', 'esx', byType.esx);
  body += peekSection('Floor Plans', 'plan', byType.plan);
  body += peekSection('Images', 'image', byType.image);
  body += peekSection('Other Files', 'other', byType.other);
  if (s.total > files.length) body += `<div class="peek-more">…and ${s.total - files.length} more</div>`;
  document.getElementById('peekTitle').innerHTML = `<span class="peek-title-icon">&#128193;</span>${e(l.name)}<span class="peek-title-sub">Local folder</span>`;
  document.getElementById('peekBody').innerHTML = body;
  showModal('peekModal');
}
function openCloudPeek(siteId, siteName) {
  let datasets = [];
  (data.matched || []).forEach(pr => { if (pr.cloud && pr.cloud.id === siteId) datasets = pr.cloud.datasets || []; });
  (data.cloudOnly || []).forEach(c => { if (c.id === siteId) datasets = c.datasets || []; });
  const stats = `<div class="peek-stats">
    <span class="peek-stat esx"><span class="dot"></span><b>${datasets.length}</b> project${datasets.length !== 1 ? 's' : ''}</span>
  </div>`;
  let body = `<div class="peek-hero">${stats}`;
  if (datasets.length) {
    body += `<div class="peek-note">Hosted on <b>Ekahau Cloud</b> — file sizes and timestamps aren't provided by the cloud API.</div>`;
    body += `</div>`;
    const fmtSize = b => !b ? '' : b < 1024 ? b + ' B' : b < 1048576 ? (b/1024).toFixed(1) + ' KB' : (b/1048576).toFixed(1) + ' MB';
    const rows = datasets.map(d => `<div class="peek-row">
      <span class="peek-type esx">esx</span>
      <div class="peek-info"><div class="peek-file">${e(d.name)}.esx</div></div>
      <div class="peek-meta">
        <div class="peek-date">cloud</div>
        <div class="peek-size">${e(fmtSize(d.size))}</div>
      </div>
    </div>`).join('');
    body += `<div class="peek-section esx">
      <div class="peek-sec-head">
        <span class="peek-sec-name">Cloud Projects</span>
        <span class="peek-sec-count">${datasets.length}</span>
      </div>
      <div class="peek-list">${rows}</div>
    </div>`;
  } else {
    body += `<div class="peek-note">This site exists on <b>Ekahau Cloud</b> but has no projects uploaded to it yet.</div>`;
    body += `</div>`;
    body += `<div class="peek-empty">
      <div class="peek-empty-icon">&#128230;</div>
      <div class="peek-empty-title">No projects yet</div>
      <div class="peek-empty-sub">Upload a matching local <code>.esx</code> from the right side to populate this site.</div>
    </div>`;
  }
  document.getElementById('peekTitle').innerHTML = `<span class="peek-title-icon">&#9729;</span>${e(siteName)}<span class="peek-title-sub">Ekahau Cloud site</span>`;
  document.getElementById('peekBody').innerHTML = body;
  showModal('peekModal');
}
async function revealInExplorer(path) {
  const r = await pyApi('reveal_in_explorer', path);
  if (r.error) toast(r.error, 'error');
}

function selectedLocalFolders() {
  const seen = new Set(), out = [];
  selected.forEach(k => {
    const d = rowData[k]; if (!d) return;
    const p = d.kind === 'pair' ? d.localPath : d.kind === 'local' ? d.path : null;
    if (p && !seen.has(p)) { seen.add(p); const it = localByPath(p); if (it) out.push(it); }
  });
  return out;
}
function openCompare() {
  const folders = selectedLocalFolders();
  if (folders.length < 2) { toast('Select 2 or more local folders to compare', 'info'); return; }
  const freq = {};
  folders.forEach(f => {
    new Set(((f.src && f.src.files) || []).map(x => x.name.toLowerCase()))
      .forEach(n => { freq[n] = (freq[n] || 0) + 1; });
  });
  let cols = '';
  folders.forEach(f => {
    const s = f.src || {};
    const files = ((s.files) || []).slice().sort((x, y) => x.name.localeCompare(y.name));
    let rows = '';
    files.forEach(x => {
      const common = (freq[x.name.toLowerCase()] || 0) > 1;
      const when = x.mtime ? new Date(x.mtime * 1000).toLocaleString() : '';
      rows += `<div class="cmp-file${common ? ' common' : ''}" title="${a(x.rel || x.name)}"><span class="cmp-n">${e(x.name)}</span><span class="cmp-meta">${e(when)}${when ? ' · ' : ''}${e(x.sizeH)}</span></div>`;
    });
    if (!files.length) rows = `<div class="cmp-empty">empty</div>`;
    const sub = `${s.total || 0} file${(s.total || 0) !== 1 ? 's' : ''} · ${s.esx || 0} .esx${s.srcCount ? ` · ${s.srcCount} source` : ''}`;
    cols += `<div class="cmp-col">
      <div class="cmp-head"><div class="cmp-title" title="${a(f.name)}">${e(f.name)}</div><div class="cmp-sub">${sub}</div></div>
      <div class="cmp-list">${rows}</div></div>`;
  });
  document.getElementById('compareTitle').textContent = `Compare ${folders.length} folders`;
  document.getElementById('compareBody').innerHTML = cols;
  showModal('compareModal');
}
async function flagReview(path, name) {
  const flagged = name.charAt(0) === '!';
  const newName = flagged ? name.replace(/^!+\s*/, '') : '!' + name;
  try {
    const r = await pyApi('rename_local', path, newName);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(flagged ? 'Un-flagged' : 'Flagged for review (!)', 'success');
    refreshData();
  } catch (e) { toast('Flag failed: ' + e.message, 'error'); }
}

async function markNotMatch(cloudId, localPath, cloudName, localName, opts) {
  /* `opts.silent` is for "None of these", which is this call five times over.
     It suppresses the asking and the reporting - never the work - so the batch
     can ask once and report once instead of raising five dialogs and five full
     reloads. The request, the error handling and the result are the same. */
  const quiet = !!(opts && opts.silent);
  if (!quiet && !confirm(`Mark as NOT a match?\n\nCloud:  ${cloudName}\nLocal:  ${localName}\n\nThey'll be split into orphans and never auto-paired again. You can undo this from the menu → Manage Not-a-Match.`)) return;
  //: After the question, never before it.
  if (!quiet) _setRowBusy(cloudId, localPath, 'Splitting these two apart…');
  try {
    const r = await pyApi('mark_not_match', cloudId, localPath, cloudName, localName);
    if (r && r.error) { toast(r.error, 'error'); return; }
    if (quiet) return;
    toast('Marked as not a match', 'success');
    refreshData();
  } catch (e) {
    toast('Failed: ' + e.message, 'error');
  } finally {
    if (!quiet) _setRowBusy(cloudId, localPath, null);
  }
}

async function openNotMatchManager() {
  const r = await pyApi('list_not_matches');
  if (r && r.error) { toast(r.error, 'error'); return; }
  const pairs = (r && r.pairs) || [];
  const body = document.getElementById('nmBody');
  if (!pairs.length) {
    body.innerHTML = `<div class="peek-empty cloud-peek-empty-tight">
      <div class="peek-empty-icon">&#8800;</div>
      <div class="peek-empty-title">No not-a-match pairs</div>
      <div class="peek-empty-sub">Click the &ne; button on a mismatched row to add one.</div>
    </div>`;
  } else {
    const rows = pairs.map(pr => {
      const when = pr.addedAt ? new Date(pr.addedAt * 1000).toLocaleDateString() : '';
      return `<div class="nm-row">
        <div class="nm-cells">
          <div class="nm-cell cloud"><span class="nm-tag">CLOUD</span>${e(pr.cloudName || pr.cloudId)}</div>
          <div class="nm-sep">&#8800;</div>
          <div class="nm-cell local"><span class="nm-tag">LOCAL</span>${e(pr.localName || pr.localPath)}</div>
        </div>
        <div class="nm-meta">${e(when)}</div>
        <button class="btn btn-secondary nm-undo" title="Un-mark — let matching consider this pair again"
                data-action="call" data-fn="undoNotMatch" data-arg="${a(pr.cloudId)}" data-arg2="${p(pr.localPath)}">Un-mark</button>
      </div>`;
    }).join('');
    body.innerHTML = `<div class="nm-list">${rows}</div>
      <div class="nm-foot">Stored in <code>${e(r.file || '')}</code></div>`;
  }
  showModal('notMatchModal');
}

/* Reachable from the row as well as from the manager now.

   A stored decision that shapes what he sees has to be reversible from where
   he meets it. This was only offered inside Manage Not-a-Match, which he has
   to know exists - and the confirm that mentioned it was days earlier, on a
   different project. */
async function undoNotMatch(cloudId, localPath) {
  _setRowBusy(cloudId, localPath, 'Pairing these two again…');
  try {
    const r = await pyApi('unmark_not_match', cloudId, localPath);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Un-marked', 'success');
    /* Only when he is standing in it. Re-opening the manager over a row he
       clicked in the list would be the page taking him somewhere he did not
       ask to go. */
    const mgr = document.getElementById('notMatchModal');
    if (mgr && mgr.classList.contains('active')) openNotMatchManager();
    refreshData();
  } catch (e) {
    toast('Failed: ' + e.message, 'error');
  } finally {
    _setRowBusy(cloudId, localPath, null);
  }
}

async function markManualMatch(cloudId, localPath, cloudName, localName) {
  _setRowBusy(cloudId, localPath, 'Linking these two…');
  try {
    const r = await pyApi('mark_manual_match', cloudId, localPath, cloudName || '', localName || '');
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Linked', 'success');
    refreshData();
  } catch (e) {
    toast('Link failed: ' + e.message, 'error');
  } finally {
    /* `finally`, not the success path: a mark an action can forget to clear
       is the stuck spinner this mechanism exists to prevent. */
    _setRowBusy(cloudId, localPath, null);
  }
}

const SHARE_ROLE_LABEL = {
  OWNER:           'Owner',
  WRITE_SHARE_USER: 'Full access',
  WRITE_USER:      'Edit rights',
  READ_USER:       'View only',
};

const SHARE_ROLE_DESC = {
  OWNER:           'Owns the project — can transfer ownership to any current member',
  WRITE_SHARE_USER: 'Complete control over project and settings',
  WRITE_USER:      'Collaborative access without sharing privileges',
  READ_USER:       'Read-only access with option to create a copy',
};

function _roleOption(value, currentValue) {
  const label = SHARE_ROLE_LABEL[value] || value;
  const desc = SHARE_ROLE_DESC[value] || '';
  const sel = value === currentValue ? ' selected' : '';
  return `<option value="${value}"${sel} title="${a(desc)}">${e(label)}</option>`;
}
let _shareCtx = null;

function _sharingGroupGet() {
  try {
    const raw = localStorage.getItem('wd-sharing-group');
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}
function _sharingGroupSet(id, name) {
  if (!id) return;
  try {
    localStorage.setItem('wd-sharing-group', JSON.stringify({ id, name: name || 'My Sharing Group' }));
  } catch (e) {}
}

function _sharingGroupLearnFromUsers(users) {
  for (const u of (users || [])) {
    if (u.groupId) {
      _sharingGroupSet(u.groupId, u.groupName || 'My Sharing Group');
      return;
    }
  }
}

async function _fetchGroupIntoCtx() {
  if (!_shareCtx) return;
  try {
    const r = await pyApi('get_my_group', 'My Sharing Group');
    if (r && r.ok && r.group) {
      _shareCtx.group = r.group;
      _sharingGroupSet(r.group.groupId, r.group.groupName);
    } else {
      _shareCtx.group = null;
    }
  } catch (e) {

    _shareCtx.group = null;
  }
}

async function openManageShares(projectId, projectName, bulkProjectIds,
                                bulkProjects, notMine, unproven) {
  const isBulk = Array.isArray(bulkProjectIds) && bulkProjectIds.length > 0;
  _shareCtx = {
    projectId: isBulk ? null : projectId,
    projectName: isBulk ? null : projectName,
    bulkProjectIds: isBulk ? bulkProjectIds.slice() : null,
    //: Names, so the dialog can say what it will act on, and the ones left
    //: out of the selection because they are not his to share.
    bulkProjects: isBulk ? (bulkProjects || []).slice() : null,
    notMine: isBulk ? (notMine || []).slice() : null,
    //: Included in the action and named separately - offered, not confirmed.
    unproven: isBulk ? (unproven || []).slice() : null,
    users: [],
    group: null,
    groupPanelOpen: false,
  };
  const titleEl = document.getElementById('shareModalTitle');
  if (titleEl) {
    if (isBulk) {
      const n = bulkProjectIds.length;
      titleEl.textContent = `Sharing ${n} project${n === 1 ? '' : 's'}`;
    } else {
      titleEl.textContent = projectName
        ? `Manage Sharing — ${projectName}`
        : 'Manage Sharing';
    }
  }
  document.getElementById('shareSub').textContent = isBulk
    ? 'Add people, enable your Sharing Group, or both — applies to every selected project.'
    : 'Loading current shares…';
  document.getElementById('shareList').innerHTML = '';
  document.getElementById('shareRole').value = 'READ_USER';
  _shareChipsReset();
  _shareLoadRecent();
  showModal('shareModal');
  if (isBulk) {

    await _fetchGroupIntoCtx();
  } else {

    await Promise.all([_shareRefresh(), _fetchGroupIntoCtx()]);
  }
  _shareRender();
  setTimeout(() => document.getElementById('shareEmail').focus(), 60);
}

async function _shareRefresh() {
  if (!_shareCtx) return;
  try {
    const r = await pyApi('list_shares', _shareCtx.projectId);
    if (r && r.error) { toast(r.error, 'error'); return; }
    _shareCtx.users = (r && r.users) || [];

    _sharingGroupLearnFromUsers(_shareCtx.users);

    const cachedGroup = _sharingGroupGet();
    const groupMember = cachedGroup
      ? _shareCtx.users.find(u => u.groupId === cachedGroup.id)
      : null;
    _shareCtx.groupEnabled = !!groupMember;
    _shareCtx.groupRole = groupMember ? groupMember.role : 'READ_USER';

    const myEmail = (document.getElementById('userEmail')?.textContent || '').trim().toLowerCase();
    const owner = _shareCtx.users.find(u => (u.role || '').toUpperCase() === 'OWNER');
    _shareCtx.iAmOwner = !!(myEmail && owner && (owner.username || '').toLowerCase() === myEmail);
    _shareRender();
  } catch (err) {
    toast('Could not load shares: ' + err.message, 'error');
  }
}

function _shareRender() {
  const ctx = _shareCtx;
  if (!ctx) return;
  const listEl = document.getElementById('shareList');
  const isBulk = !!(ctx.bulkProjectIds && ctx.bulkProjectIds.length);
  const targetsEl = document.getElementById('shareTargets');
  if (targetsEl) targetsEl.innerHTML = isBulk ? _shareSelectionHtml() : '';
  _shareApplyRender();
  if (isBulk) {

    listEl.innerHTML = '';
    listEl.style.display = 'none';
  } else {
    listEl.style.display = '';
  }
  const others = ctx.users.filter(u => u.role !== 'OWNER');
  const owner  = ctx.users.find(u => u.role === 'OWNER');
  if (!isBulk) {
    document.getElementById('shareSub').innerHTML =
      `Currently shared with <b>${others.length}</b> user${others.length === 1 ? '' : 's'}`
      + (owner ? ` (plus you, the owner)` : '');
    if (!ctx.users.length) {
      listEl.innerHTML = `<div class="share-empty">No one has access yet.</div>`;

    }
  }

  if (!isBulk) {
  const rowHtml = (u) => {
    const isOwner = u.role === 'OWNER';
    const name = ((u.firstName || '') + ' ' + (u.lastName || '')).trim();
    const roleLabel = SHARE_ROLE_LABEL[u.role] || u.role;

    const roleControl = isOwner
      ? `<span class="share-role-pill owner" title="${a(SHARE_ROLE_DESC.OWNER)}">${e(roleLabel)}</span>`
      : `<select class="share-role-sel" data-email="${a(u.username)}"
                 title="${a(SHARE_ROLE_DESC[u.role] || '')}"
                 data-action-change="call" data-fn="_shareChangeRoleFromSelect" data-arg-this="1">
           ${_roleOption('READ_USER', u.role)}
           ${_roleOption('WRITE_USER', u.role)}
           ${_roleOption('WRITE_SHARE_USER', u.role)}
         </select>`;
    const removeBtn = isOwner
      ? ''
      : `<button class="share-remove" title="Remove access" data-action="call" data-fn="_shareRemove" data-arg="${a(u.username)}">&times;</button>`;
    return `<div class="share-row${isOwner ? ' is-owner' : ''}">
      <div class="share-who">
        <div class="share-name">${e(name || u.username)}</div>
        <div class="share-email">${e(u.username)}</div>
      </div>
      <div class="share-role">${roleControl}</div>
      <div class="share-actions">${removeBtn}</div>
    </div>`;
  };

  const sorted = [owner, ...others.sort((a, b) =>
    (a.username || '').localeCompare(b.username || ''))].filter(Boolean);

  const q = (ctx.shareFilter || '').trim().toLowerCase();
  const visible = q
    ? sorted.filter(u => {
        if (u.role === 'OWNER') return true;
        const hay = ((u.firstName || '') + ' ' + (u.lastName || '') + ' ' + (u.username || '')).toLowerCase();
        return hay.includes(q);
      })
    : sorted;

  const filterHtml = others.length > 6
    ? `<input type="text" class="share-list-filter" id="shareListFilter"
              placeholder="Filter by name or email…" value="${a(ctx.shareFilter || '')}"
              data-action-input="call" data-fn="_shareFilterChange" data-arg-value="1">`
    : '';
  const listBody = visible.length
    ? visible.map(rowHtml).join('')
    : `<div class="share-empty">No shares match "${e(q)}".</div>`;
  listEl.innerHTML = `${filterHtml}<div class="share-list-body">${listBody}</div>`;

  if (q) {
    const f = document.getElementById('shareListFilter');
    if (f) {
      f.focus();

      const len = f.value.length;
      f.setSelectionRange(len, len);
    }
  }
  }

  const groupSlot = document.getElementById('shareGroupSlot');

  const fetchedGroup = ctx.group;
  const cachedGroup = fetchedGroup
    ? { id: fetchedGroup.groupId, name: fetchedGroup.groupName }
    : _sharingGroupGet();
  if (cachedGroup && cachedGroup.id) {
    const enabled = !!ctx.groupEnabled;
    const currentRole = enabled ? (ctx.groupRole || 'READ_USER') : 'READ_USER';
    const memberCount = fetchedGroup ? (fetchedGroup.members || []).length : null;

    const manageChip = fetchedGroup
      ? `<button class="btn btn-sm btn-secondary" data-action="call" data-fn="_toggleGroupMembersPanel"
                 title="Add or remove people from this group">
           Manage members${memberCount !== null ? ` (${memberCount})` : ''}
           <span class="share-group-manage-caret">${ctx.groupPanelOpen ? '▾' : '▸'}</span>
         </button>
         <button class="btn btn-sm btn-secondary" id="syncGroupSharesBtn" data-action="call" data-fn="_refreshGroupShares"
                 title="Ekahau doesn't push new members to projects you've already shared with the group. This finds every project you own that currently shares this group and re-syncs the membership on all of them in one action.">
           &#x21bb; Sync group shares
         </button>`
      : '';
    groupSlot.style.display = '';
    groupSlot.innerHTML =
      `<label class="share-group-toggle-label">Share with your Sharing Group</label>
       <div class="share-group-row">
         <div class="share-group-name">${e(cachedGroup.name || 'My Sharing Group')}</div>
         <select class="share-role-sel" id="shareGroupRole" ${enabled ? '' : 'disabled'}
                 title="${a(SHARE_ROLE_DESC[currentRole] || '')}"
                 data-action-change="call" data-fn="_shareGroupRoleChange" data-arg-this="1">
           ${_roleOption('READ_USER', currentRole)}
           ${_roleOption('WRITE_USER', currentRole)}
           ${_roleOption('WRITE_SHARE_USER', currentRole)}
         </select>
         <label class="share-group-switch" title="${enabled ? 'Group is currently shared — click to remove' : 'Click to share this project with the whole group'}">
           <input type="checkbox" ${enabled ? 'checked' : ''} data-action-change="call" data-fn="_shareGroupToggle" data-arg-this="1">
           <span class="share-group-slider"></span>
         </label>
       </div>
       ${manageChip ? `<div class="share-group-manage-row">${manageChip}</div>` : ''}
       ${ctx.groupPanelOpen && fetchedGroup ? _renderGroupMembersPanel(fetchedGroup) : ''}`;
  } else {
    groupSlot.style.display = 'none';
    groupSlot.innerHTML = '';
  }

  const dangerSlot = document.getElementById('shareDangerSlot');
  if (dangerSlot) {

    if (isBulk) {
      dangerSlot.hidden = true;
      dangerSlot.innerHTML = '';
    } else if (ctx.iAmOwner) {
      const state = ctx.transferState || {};
      const stage = state.stage || 'idle';

      const seen = new Set();
      const candidates = ctx.users
        .filter(u => (u.role || '').toUpperCase() !== 'OWNER')
        .filter(u => u.username && !seen.has(u.username.toLowerCase()) && seen.add(u.username.toLowerCase()))
        .sort((a, b) => (a.username || '').localeCompare(b.username || ''));
      dangerSlot.hidden = false;

      dangerSlot.classList.toggle('is-armed', stage === 'confirm');
      if (stage === 'confirm') {
        dangerSlot.innerHTML =
          `<label class="share-danger-label">Confirm ownership transfer</label>
           <div class="share-danger-warning">
             <b>${e(state.newOwner)}</b> will become the new owner.
             You'll be demoted to <b>View only</b>. Any group-shared members
             will remain as individual shares (their group link breaks). This
             action cannot be undone unless the new owner transfers it back.
           </div>
           <div class="share-danger-confirm-row">
             <button class="btn btn-red" data-action="call" data-fn="_transferOwnershipCommit">
               Transfer to ${e(state.newOwner)}
             </button>
             <button class="btn btn-secondary" data-action="call" data-fn="_transferOwnershipCancel">Cancel</button>
           </div>`;
      } else if (!candidates.length) {

        dangerSlot.innerHTML =
          `<label class="share-danger-label-quiet">Transfer ownership</label>
           <div class="share-danger-hint-quiet">
             Ekahau only lets you transfer to someone who already has access.
             Share this project with them first, then come back here.
           </div>`;
      } else {
        const options = candidates.map(u => {
          const name = ((u.firstName || '') + ' ' + (u.lastName || '')).trim();
          const label = name ? `${name} (${u.username})` : u.username;
          return `<option value="${a(u.username)}">${e(label)}</option>`;
        }).join('');

        dangerSlot.innerHTML =
          `<div class="share-danger-form">
             <label class="share-danger-label-quiet" for="transferOwnerSelect">
               Transfer ownership to
             </label>
             <select id="transferOwnerSelect" class="share-role-sel">
               <option value="">Choose recipient…</option>
               ${options}
             </select>
             <button class="btn btn-danger" data-action="call" data-fn="_transferOwnershipStart">Transfer&hellip;</button>
           </div>`;
      }
    } else {
      dangerSlot.hidden = true;
      dangerSlot.innerHTML = '';
    }
  }
}

function _renderGroupMembersPanel(group) {
  const members = (group.members || []).slice().sort((a, b) =>
    (a.email || '').localeCompare(b.email || ''));
  const rows = members.length
    ? members.map(m => {
        const name = ((m.firstName || '') + ' ' + (m.lastName || '')).trim();
        return `<div class="share-group-member-row">
          <div class="share-who">
            <div class="share-name">${e(name || m.email)}</div>
            <div class="share-email">${e(m.email)}</div>
          </div>
          <button class="share-remove" title="Remove from group"
                  data-action="call" data-fn="_groupRemoveMember" data-arg="${a(m.email)}">&times;</button>
        </div>`;
      }).join('')
    : `<div class="share-group-member-empty">No members yet.</div>`;
  return `<div class="share-group-members-panel">
    <div class="share-group-members-hint">
      Anyone in this group can be added to any project in one click via the toggle above.
      Changes here affect the group globally, across all your projects.
    </div>
    <div class="share-group-members-list">${rows}</div>
    <div class="share-add-row share-group-add-row">
      <input type="email" id="groupMemberEmail" placeholder="add-someone@company.com"
             data-action-keydown="enter-call" data-fn="_groupAddMember">
      <span></span>
      <button class="btn btn-primary" data-action="call" data-fn="_groupAddMember">Add to group</button>
    </div>
  </div>`;
}

let _syncGroupCtx = null;

async function _refreshGroupShares() {

  const btn = document.getElementById('syncGroupSharesBtn');
  const restoreBtn = () => {
    if (btn) { btn.disabled = false; btn.innerHTML = '&#x21bb; Sync group shares'; }
  };
  if (btn) { btn.disabled = true; btn.innerHTML = '&#x21bb; Checking…'; }
  toast('Checking which projects share the group…', 'info');
  try {
    const dry = await pyApi('refresh_group_shares', 'My Sharing Group', true);
    restoreBtn();
    if (dry && dry.error) { toast(dry.error, 'error'); return; }
    const count = dry.count || 0;
    if (count === 0) {
      toast('No projects currently share this group — nothing to refresh', 'info');
      return;
    }

    _syncGroupOpenPicker(dry);
  } catch (err) {
    restoreBtn();
    toast('Refresh failed: ' + err.message, 'error');
  }
}

function _syncGroupOpenPicker(dry) {
  const ids = dry.projectIds || [];
  const groupName = dry.groupName || 'My Sharing Group';

  const nameByCloudId = {};
  const collect = (n) => {
    if (!n) return;

    if (n.id && n.name) nameByCloudId[n.id] = n.name;

    if (n.cloud) {
      if (n.cloud.id && n.cloud.name) nameByCloudId[n.cloud.id] = n.cloud.name;

      if (n.cloud.children) {
        ['matched', 'cloudOnly'].forEach(k => (n.cloud.children[k] || []).forEach(collect));
      }
    }

    if (n.children) {
      ['matched', 'cloudOnly'].forEach(k => (n.children[k] || []).forEach(collect));
    }
  };

  if (typeof data !== 'undefined' && data) {
    (data.matched || []).forEach(collect);
    (data.cloudOnly || []).forEach(collect);
    (data.localOnly || []).forEach(collect);
    (data.orphans && data.orphans.matched || []).forEach(collect);
    (data.orphans && data.orphans.cloudOnly || []).forEach(collect);
  }
  const memberCount = ((_shareCtx && _shareCtx.group && _shareCtx.group.members) || []).length;
  _syncGroupCtx = {
    groupName,
    projectIds: ids,
    selected: new Set(ids),
    nameByCloudId,
    memberCount,
  };
  document.getElementById('syncGroupTitle').textContent =
    `Sync "${groupName}" — ${ids.length} project${ids.length === 1 ? '' : 's'}`;
  const memberLine = memberCount
    ? `Your group has <b>${memberCount}</b> member${memberCount === 1 ? '' : 's'}. `
    : '';
  document.getElementById('syncGroupSub').innerHTML =
    `${memberLine}These are all the projects you own that currently share the group. Uncheck any you want to skip.`;
  _syncGroupRender();
  showModal('syncGroupModal');
}

function _syncGroupRender() {
  const ctx = _syncGroupCtx;
  if (!ctx) return;
  const listEl = document.getElementById('syncGroupList');
  const rows = ctx.projectIds.map(pid => {
    const name = ctx.nameByCloudId[pid] || `(${pid.slice(0, 8)}…)`;
    const isChecked = ctx.selected.has(pid);
    return `<label class="sync-group-row">
      <input type="checkbox" ${isChecked ? 'checked' : ''}
             data-action-change="call" data-fn="_syncGroupTogglePid" data-arg="${a(pid)}" data-arg-checked="1">
      <span class="sync-group-name">${e(name)}</span>
    </label>`;
  }).join('');
  listEl.innerHTML = `<div class="share-list-body">${rows}</div>`;
  _syncGroupUpdateCount();
}

function _syncGroupTogglePid(pid, on) {
  const ctx = _syncGroupCtx;
  if (!ctx) return;
  if (on) ctx.selected.add(pid);
  else ctx.selected.delete(pid);
  _syncGroupUpdateCount();
}

function _syncGroupToggleAll(on) {
  const ctx = _syncGroupCtx;
  if (!ctx) return;
  ctx.selected = new Set(on ? ctx.projectIds : []);
  _syncGroupRender();
}

function _syncGroupUpdateCount() {
  const ctx = _syncGroupCtx;
  if (!ctx) return;
  const n = ctx.selected.size, total = ctx.projectIds.length;
  document.getElementById('syncGroupCount').textContent = `${n} of ${total} selected`;
  const applyBtn = document.getElementById('syncGroupApplyBtn');
  applyBtn.disabled = n === 0;
  applyBtn.textContent = n === total ? `Sync all ${total}` : `Sync ${n} selected`;
}

async function _syncGroupApply() {
  const ctx = _syncGroupCtx;
  if (!ctx || !ctx.selected.size) return;
  const ids = Array.from(ctx.selected);
  const applyBtn = document.getElementById('syncGroupApplyBtn');
  applyBtn.disabled = true;
  const originalText = applyBtn.textContent;
  applyBtn.textContent = 'Syncing…';
  toast(`Syncing ${ids.length} projects — this takes a few seconds…`, 'info');
  try {
    const r = await pyApi('refresh_group_shares', ctx.groupName, false, ids);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(r.message || `Refreshed ${r.count} projects`, 'success');
    closeModal('syncGroupModal');
    _scheduleOpRefresh();
  } catch (err) {
    toast('Sync failed: ' + err.message, 'error');
  } finally {
    applyBtn.disabled = false;
    applyBtn.textContent = originalText;
  }
}

function _shareFilterChange(v) {
  if (!_shareCtx) return;
  _shareCtx.shareFilter = v || '';
  _shareRender();
}

function _toggleGroupMembersPanel() {
  if (!_shareCtx) return;
  _shareCtx.groupPanelOpen = !_shareCtx.groupPanelOpen;
  _shareRender();
  if (_shareCtx.groupPanelOpen) {
    setTimeout(() => {
      const el = document.getElementById('groupMemberEmail');
      if (el) el.focus();
    }, 60);
  }
}

async function _groupAddMember() {
  const ctx = _shareCtx;
  if (!ctx) return;
  const input = document.getElementById('groupMemberEmail');
  if (!input) return;
  const email = (input.value || '').trim();
  if (!email || !email.includes('@')) {
    toast('Enter a valid email address', 'error');
    input.focus();
    return;
  }
  input.disabled = true;
  try {
    const r = await pyApi('add_group_member', email, 'My Sharing Group');
    if (r && r.error) { toast(r.error, 'error'); return; }
    if (r && r.already) {
      toast(`${email} is already in the group`, 'info');
    } else {
      toast(`Added ${email} to the group`, 'success');
    }
    input.value = '';

    await _fetchGroupIntoCtx();
    await _shareRefresh();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Add failed: ' + err.message, 'error');
  } finally {
    input.disabled = false;
    const el = document.getElementById('groupMemberEmail');
    if (el) el.focus();
  }
}

async function _groupRemoveMember(email) {
  const ctx = _shareCtx;
  if (!ctx) return;
  if (!confirm(`Remove ${email} from your Sharing Group?\n\nThey'll lose access to every project the group is shared with.`)) return;
  try {
    const r = await pyApi('remove_group_member', email, 'My Sharing Group');
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(`Removed ${email} from the group`, 'success');
    await _fetchGroupIntoCtx();
    await _shareRefresh();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Remove failed: ' + err.message, 'error');
  }
}

let _bulkShareCtx = null;

async function openBulkShare() {
  const ids = (window._bulkShareOwnedIds || []).slice();
  if (!ids.length) {
    toast('Select cloud projects you own first', 'info');
    return;
  }
  await openManageShares(null, null, ids,
                         (window._bulkShareOwned || []).slice(),
                         (window._bulkShareNotMine || []).slice(),
                         (window._bulkShareUnproven || []).slice());
}

function _transferOwnershipStart() {
  const ctx = _shareCtx;
  if (!ctx) return;
  const sel = document.getElementById('transferOwnerSelect');
  const email = (sel?.value || '').trim().toLowerCase();
  if (!email) {
    toast('Choose a new owner from the dropdown', 'error');
    sel?.focus();
    return;
  }

  const myEmail = (document.getElementById('userEmail')?.textContent || '').trim().toLowerCase();
  if (email === myEmail) {
    toast('You are already the owner', 'info');
    return;
  }
  ctx.transferState = { stage: 'confirm', newOwner: email };
  _shareRender();
}

function _transferOwnershipCancel() {
  const ctx = _shareCtx;
  if (!ctx) return;
  ctx.transferState = null;
  _shareRender();
}

async function _transferOwnershipCommit() {
  const ctx = _shareCtx;
  if (!ctx || !ctx.transferState) return;
  const recipient = ctx.transferState.newOwner;
  try {
    const r = await pyApi('transfer_ownership', ctx.projectId, recipient);
    if (r && r.error) {
      toast(r.error, 'error');
      return;
    }
    toast(r.message || `Ownership transferred to ${recipient}`, 'success');

    ctx.transferState = null;
    closeModal('shareModal');
    _scheduleOpRefresh();
    refreshData();
  } catch (err) {
    toast('Transfer failed: ' + err.message, 'error');
  }
}

/* ---- Recipients: chips, and the people he has shared with before --------

   Two things he asked for, and they are the same problem twice. He was
   retyping colleagues' addresses from memory every time, and he could only
   enter one at a time - so sharing a project with three people meant typing
   three addresses he had to remember, one after another.

   The API always took an array. The limit was this form.

   Addresses become chips rather than staying as text, so removing the one he
   mistyped does not mean editing a string and re-checking the other four. */

let _shareChips = [];
let _shareKnown = [];        // remembered recipients, most recent first
let _shareSuggestIndex = -1;

/* Comma, semicolon, whitespace, newline - and `Name <a@example.com>`, because
   pasting from a mail client is a normal thing to do. Mirrors
   tools/share_recipients.py; the server splits again and is the authority. */
function _shareSplit(text) {
  if (!text) return [];
  const cleaned = String(text).replace(/[^<>]*<([^>]+)>/g, '$1 ');
  const out = [];
  cleaned.split(/[,;\s]+/).forEach(function (chunk) {
    const one = chunk.trim().replace(/^[<>,;]+|[<>,;]+$/g, '').toLowerCase();
    if (one && out.indexOf(one) === -1) out.push(one);
  });
  return out;
}

function _shareLooksLikeEmail(value) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(value || '').trim());
}

function _shareChipsAdd(text) {
  let added = false;
  _shareSplit(text).forEach(function (one) {
    if (_shareChips.some(function (c) { return c.email === one; })) return;
    _shareChips.push({ email: one, valid: _shareLooksLikeEmail(one) });
    added = true;
  });
  //: Naming somebody new means he is composing the next share, so the last
  //: result stops standing where the list of targets goes.
  if (added && _shareCtx && _shareCtx.lastResult) {
    _shareCtx.lastResult = null;
    _shareRender();
  }
  if (added) _shareChipsRender();
  return added;
}

function _shareChipRemove(email) {
  _shareChips = _shareChips.filter(function (c) { return c.email !== email; });
  _shareChipsRender();
  const el = document.getElementById('shareEmail');
  if (el) el.focus();
}

function _shareChipsReset() {
  _shareChips = [];
  _shareSuggestIndex = -1;
  _shareChipsRender();
  const el = document.getElementById('shareEmail');
  if (el) el.value = '';
  _shareSuggestHide();
}

/* The control that actually does it, named for what it will do.

   The dialog shipped with two buttons - "Add" and "Close" - and "Add" was
   the commit: in bulk it called `bulk_share`. But everything in here is
   about assembling a list of recipients, and clicking a remembered name
   already adds one without sharing, so "Add" reads as "add this to the
   list". "I add both the recent names and the only option is Add or Close."
   He read it correctly: no control was named after the operation.

   Every other dialog in the same menu already does this - Move, Merge,
   Create, Sync selected. This one is the exception being removed.

   The label carries the real counts because it is a write to live cloud
   projects, and it is disabled until there is somebody to share with, so
   the reason it cannot run is the thing the button is missing. */
/* Who got access to what, one line per recipient.

   A bulk share is one request covering N projects and M people, and it used
   to report one aggregate "Shared with A and B on 8 projects" built from the
   list he typed rather than from Ekahau's answer. One refused address in
   five was invisible.

   Ekahau answers per address, so the recipients are reported individually
   and the projects are named as a set - which is the granularity the API
   actually gives. Claiming per-project certainty it never reported would be
   the same invention in a new place. */
function _shareReportBulk(r, ctx) {
  const names = (r._projectNames || []).slice();
  const n = r.ownedCount || (ctx.bulkProjectIds || []).length || 0;
  const where = `${n} project${n === 1 ? '' : 's'}`;
  const recipients = r.recipients || [];

  const ok = recipients.filter(x => x.ok).map(x => x.email);
  const bad = recipients.filter(x => !x.ok);

  if (ok.length) {
    toast(`${_shareNameList(ok)} now ${ok.length === 1 ? 'has' : 'have'} `
          + `access to ${where}`, 'success');
  }
  //: Each refusal separately, with Ekahau's own words. Rolling them into
  //: "2 failed" is how he ends up asking a colleague why they cannot open
  //: something a week later.
  bad.forEach(x => toast(
    `${x.email} was not added: ${x.message || 'Ekahau did not say why'}`,
    'error'));

  if (r.emailError && !bad.length) toast('Not shared: ' + r.emailError, 'error');
  if (r.groupShared) toast(`Group added to ${where}`, 'success');
  if (r.groupError) toast('Group share failed: ' + r.groupError, 'error');

  const skipped = (r.skipped || []).length;
  if (skipped) {
    toast(`${skipped} project${skipped === 1 ? '' : 's'} skipped — `
          + 'only the owner can add shares', 'info');
  }
  //: And in the dialog, which stays open. A toast times out; the question
  //: "who did that actually reach" does not, and "8 projects" a minute later
  //: is not something he can check.
  if (recipients.length) {
    ctx.lastResult = { recipients: recipients, projects: names,
                       skipped: r.skipped || [] };
    _shareRender();
  }
}

/* "Add to list" - what the button beside the box now does, and only that.

   It used to be the commit, which is the whole defect. Splitting them means
   the two things the dialog does have one control each: put a name on the
   list, and share with the list. */
function _shareStage() {
  const el = document.getElementById('shareEmail');
  if (!el) return;
  const text = el.value.trim();
  if (!text) { el.focus(); return; }
  _shareChipsAdd(text);
  el.value = '';
  _shareSuggestHide();
  _shareApplyRender();
  el.focus();
}

function _shareApplyLabel() {
  const ctx = _shareCtx;
  if (!ctx) return { text: 'Share', enabled: false, why: '' };
  const box = document.getElementById('shareEmail');
  const typed = _shareSplit((box && box.value) || '');
  const people = new Set(_shareChips.map(c => c.email).concat(typed));
  const n = people.size;
  const groupOn = !!(ctx.groupPanelOpen && ctx.group);

  if (!n) {
    return { text: ctx.bulkProjectIds
               ? `Share ${ctx.bulkProjectIds.length} project${ctx.bulkProjectIds.length === 1 ? '' : 's'}`
               : 'Share',
             enabled: false,
             why: 'Add at least one person first' };
  }
  const who = `${n} ${n === 1 ? 'person' : 'people'}`;
  if (ctx.bulkProjectIds) {
    const p = ctx.bulkProjectIds.length;
    return { text: `Share ${p} project${p === 1 ? '' : 's'} with ${who}`,
             enabled: true, why: '' };
  }
  return { text: `Share with ${who}`, enabled: true, why: '' };
}

function _shareApplyRender() {
  const btn = document.getElementById('shareApplyBtn');
  if (!btn) return;
  const state = _shareApplyLabel();
  btn.textContent = state.text;
  btn.disabled = !state.enabled;
  btn.setAttribute('aria-disabled', state.enabled ? 'false' : 'true');
  btn.classList.toggle('is-disabled', !state.enabled);
  btn.title = state.enabled
    ? 'Adds these people to every project listed above.'
    : state.why;
}

/* What the share is about to be applied to.

   He reaches this from a selection made several steps back, behind a filter,
   so the dialog states it rather than assuming he remembers. Full names, and
   never "and 12 more" - the count is the thing he is checking. */
function _shareSelectionHtml() {
  const ctx = _shareCtx;
  if (!ctx || !ctx.bulkProjectIds) return '';
  if (ctx.lastResult) return _shareResultHtml(ctx.lastResult);
  const names = (ctx.bulkProjects || []).map(p => p.name);
  const n = ctx.bulkProjectIds.length;
  const notMine = ctx.notMine || [];
  const unproven = ctx.unproven || [];

  /* The whole arithmetic in the heading, because the question he arrives
     with is "did it take all of them" and counting a list of thirty by eye
     is not an answer. */
  const total = n + notMine.length;
  const head = notMine.length
    ? `${n} of the ${total} selected will be shared`
    : `These ${n} project${n === 1 ? '' : 's'} will be shared`;
  let h = `<div class="share-targets"><div class="share-targets-head">`
    + `${head}</div>`;
  if (names.length) {
    h += '<ul class="share-targets-list">'
      + names.map(nm => `<li>${e(nm)}</li>`).join('')
      + '</ul>';
  }
  if (unproven.length) {
    /* Named before he runs anything, because the alternative is finding out
       from the result. These are attempted: Ekahau decides, and says so. */
    h += `<div class="share-targets-unproven"><b>${unproven.length} of `
      + `these ${n}</b> could not be confirmed as yours — Ekahau lists no `
      + `owner for them, which is ordinary for a project nobody has shared. `
      + `They are included; if any turns out not to be yours, Ekahau refuses `
      + `that one and it is reported here.<ul>`
      + unproven.map(u => `<li>${e(u.name)}</li>`).join('')
      + '</ul></div>';
  }
  if (notMine.length) {
    /* Named, because "3 skipped" invites him to wonder which three - and
       because being unable to share someone else's project is Ekahau's rule
       rather than a fault here, so it is explained rather than reported. */
    h += `<div class="share-targets-skipped"><b>${notMine.length} `
      + `other${notMine.length === 1 ? ' project was' : ' projects were'} left out`
      + `</b> — Ekahau only lets a project's owner add shares.<ul>`
      + notMine.map(p => `<li>${e(p.name)}`
          + (p.owner ? ` <span class="dim">— ${e(p.owner)}</span>` : '')
          + '</li>').join('')
      + '</ul></div>';
  }
  return h + '</div>';
}

/* What happened, per recipient and over which projects, left on screen.

   Ekahau answers per address for one request covering every project, so the
   recipients are individual and the projects are the named set they were
   applied to. A recipient it refused says so in Ekahau's own words. */
function _shareResultHtml(res) {
  const ok = res.recipients.filter(x => x.ok);
  const bad = res.recipients.filter(x => !x.ok);
  const p = res.projects.length;
  let h = '<div class="share-targets"><div class="share-targets-head">'
    + 'Result</div><ul class="share-targets-list">';
  ok.forEach(x => {
    h += `<li><b>${e(x.email)}</b> — added to `
       + `${p} project${p === 1 ? '' : 's'}</li>`;
  });
  bad.forEach(x => {
    h += `<li class="is-bad"><b>${e(x.email)}</b> — not added`
       + (x.message ? `: ${e(x.message)}` : '') + '</li>';
  });
  h += '</ul>';
  if (ok.length && p) {
    h += '<div class="share-targets-head">Projects</div>'
      + '<ul class="share-targets-list">'
      + res.projects.map(nm => `<li>${e(nm)}</li>`).join('')
      + '</ul>';
  }
  if ((res.skipped || []).length) {
    h += `<div class="share-targets-skipped"><b>${res.skipped.length} `
      + `skipped</b> — only a project's owner can add shares.</div>`;
  }
  return h + '</div>';
}

function _shareChipsRender() {
  _shareApplyRender();
  const host = document.getElementById('shareChips');
  if (!host) return;
  host.innerHTML = _shareChips.map(function (c) {
    // A malformed entry is marked rather than refused. Rejecting the whole
    // field because one address is wrong throws away the four that were right.
    return '<span class="share-chip' + (c.valid ? '' : ' is-bad') + '"'
      + (c.valid ? '' : ' title="That does not look like an email address"')
      + '>' + WD.esc(c.email)
      + '<button type="button" class="share-chip-x" aria-label="Remove '
      + WD.escAttr(c.email) + '" data-action="call" data-stop="1"'
      + ' data-fn="_shareChipRemove" data-arg="' + WD.escAttr(c.email) + '">&times;</button>'
      + '</span>';
  }).join('');
}

/* ---- typing ------------------------------------------------------------ */

function _shareEmailInput(e) {
  const el = e.target;
  // A separator means "that one is finished" - the same gesture as Enter.
  if (/[,;\s]/.test(el.value)) {
    const trailing = /[,;\s]$/.test(el.value);
    const parts = _shareSplit(el.value);
    const keep = trailing ? '' : (parts.pop() || '');
    if (parts.length) _shareChipsAdd(parts.join(','));
    el.value = keep;
  }
  _shareSuggestShow(el.value);
  //: An address still being typed counts towards the button, because
  //: `_shareAdd` takes it too - the button must not read "add someone
  //: first" over a box with an address in it.
  _shareApplyRender();
}

function _shareEmailPaste(e) {
  // Belt and braces. This handler is an optimisation, not the mechanism: a
  // paste also fires `input`, and _shareEmailInput splits on the same
  // separators - so if the clipboard is unreadable here for any reason, the
  // default paste lands in the field and the splitter picks it up anyway.
  let text = '';
  try {
    const data = e.clipboardData || window.clipboardData;
    text = (data && data.getData('text')) || '';
  } catch (err) {
    text = '';
  }
  if (!text || !/[,;\s]/.test(text)) return;     // a single address: let it through
  e.preventDefault();
  _shareChipsAdd(text);
  e.target.value = '';
  _shareSuggestHide();
}

function _shareEmailKey(e) {
  const el = e.target;
  const open = !document.getElementById('shareSuggest').hidden;

  if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    e.preventDefault();
    _shareSuggestMove(e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (e.key === 'Escape' && open) { e.preventDefault(); _shareSuggestHide(); return; }

  if (e.key === 'Enter') {
    e.preventDefault();
    const picked = _shareSuggestCurrent();
    if (picked) { _sharePick(picked); return; }
    if (el.value.trim()) { _shareChipsAdd(el.value); el.value = ''; _shareSuggestHide(); return; }
    _shareAdd();
    return;
  }
  // Backspace on an empty field takes back the last chip, which is what every
  // other chip field does and therefore what the fingers expect.
  if (e.key === 'Backspace' && !el.value && _shareChips.length) {
    e.preventDefault();
    _shareChipRemove(_shareChips[_shareChips.length - 1].email);
  }
}

function _shareEmailBlur() {
  // Delayed, or clicking a suggestion would blur the field and close the list
  // before the click ever lands.
  setTimeout(function () {
    const el = document.getElementById('shareEmail');
    if (el && el.value.trim()) { _shareChipsAdd(el.value); el.value = ''; }
    _shareSuggestHide();
  }, 160);
}

/* ---- suggestions ------------------------------------------------------- */

function _shareSuggestMatches(query) {
  const q = String(query || '').trim().toLowerCase();
  const chosen = _shareChips.map(function (c) { return c.email; });
  return _shareKnown
    .filter(function (r) { return chosen.indexOf(r.email) === -1; })
    .filter(function (r) { return !q || r.email.indexOf(q) !== -1; })
    .slice(0, 6);
}

function _shareSuggestShow(query) {
  const box = document.getElementById('shareSuggest');
  if (!box) return;
  const matches = _shareSuggestMatches(query);
  // With nothing typed the list is only offered once he has a history worth
  // offering; suggesting an empty box on every focus is just noise.
  if (!matches.length) { _shareSuggestHide(); return; }
  _shareSuggestIndex = -1;
  box.innerHTML = matches.map(function (r, i) {
    // An email address is an attribute value here, so it takes the attribute
    // escaper. It was a JS string in an `onclick` until v2.170.0, which is why
    // it had a JS-string escaper and a note about `JSON.stringify` not being
    // one; CLAUDE.md's escaping section keeps that finding.
    return '<button type="button" class="share-suggest-item" data-i="' + i + '"'
      + ' data-action-mousedown="prevent"'
      + ' data-action="call" data-fn="_sharePick" data-arg="' + WD.escAttr(r.email) + '">'
      + WD.esc(r.email) + '</button>';
  }).join('');
  box.hidden = false;
}

function _shareSuggestHide() {
  const box = document.getElementById('shareSuggest');
  if (box) { box.hidden = true; _shareSuggestIndex = -1; }
}

function _shareSuggestMove(step) {
  const box = document.getElementById('shareSuggest');
  const items = box ? [].slice.call(box.querySelectorAll('.share-suggest-item')) : [];
  if (!items.length) return;
  _shareSuggestIndex = (_shareSuggestIndex + step + items.length) % items.length;
  items.forEach(function (el, i) {
    el.classList.toggle('is-active', i === _shareSuggestIndex);
  });
}

function _shareSuggestCurrent() {
  const box = document.getElementById('shareSuggest');
  if (!box || box.hidden || _shareSuggestIndex < 0) return null;
  const items = [].slice.call(box.querySelectorAll('.share-suggest-item'));
  const el = items[_shareSuggestIndex];
  return el ? el.textContent.trim() : null;
}

function _sharePick(email) {
  _shareChipsAdd(email);
  const el = document.getElementById('shareEmail');
  if (el) { el.value = ''; el.focus(); }
  _shareSuggestHide();
  _shareRecentRender();
}

/* ---- the remembered list ----------------------------------------------- */

async function _shareLoadRecent() {
  try {
    const r = await pyApi('recent_recipients');
    _shareKnown = (r && r.recipients) || [];
  } catch (err) {
    _shareKnown = [];       // a convenience feature never breaks the panel
  }
  _shareRecentRender();
}

function _shareRecentRender() {
  const host = document.getElementById('shareRecent');
  if (!host) return;
  const chosen = _shareChips.map(function (c) { return c.email; });
  const offer = _shareKnown
    .filter(function (r) { return chosen.indexOf(r.email) === -1; })
    .slice(0, 8);
  if (!offer.length) { host.hidden = true; host.innerHTML = ''; return; }
  host.hidden = false;
  host.innerHTML =
    '<div class="share-recent-label">Recent</div>'
    + offer.map(function (r) {
      // And the two labels are attributes, so they take the attribute
      // escaper rather than the text one - the v2.146.1 finding, in a shape
      // its guard could not see because the quote and the call have literal
      // words between them.
      const label = WD.escAttr(r.email);
      return '<span class="share-recent-item">'
        + '<button type="button" class="share-recent-pick" data-action="call" data-fn="_sharePick" data-arg="' + label + '">'
        + WD.esc(r.email) + '</button>'
        + '<button type="button" class="share-recent-x" title="Forget '
        + label + '" aria-label="Forget ' + label
        + '" data-action="call" data-fn="_shareForget" data-arg="' + label + '">&times;</button>'
        + '</span>';
    }).join('')
    + '<button type="button" class="share-recent-forget" '
    + 'title="Remove every remembered address from this computer" '
    + 'data-action="call" data-fn="_shareForgetAll">Forget all</button>';
}

async function _shareForgetAll() {
  if (!confirm('Forget every address remembered for sharing on this computer?\n\n'
      + 'Projects already shared stay shared; only this list is cleared.')) return;
  try {
    const r = await pyApi('forget_all_recipients');
    if (r && (r.error || r.ok === false)) { toast(r.error || 'Could not clear the list', 'error'); return; }
    _shareKnown = [];
    _shareRecentRender();
    _shareSuggestHide();
  } catch (err) {
    toast('Could not clear the list', 'error');
  }
}

async function _shareForget(email) {
  try {
    const r = await pyApi('forget_recipient', email);
    if (r && r.error) { toast(r.error, 'error'); return; }
    _shareKnown = _shareKnown.filter(function (x) { return x.email !== email; });
    _shareRecentRender();
    _shareSuggestHide();
  } catch (err) {
    toast('Could not forget that address', 'error');
  }
}

async function _shareAdd() {
  const ctx = _shareCtx;
  if (!ctx) return;
  const emailEl = document.getElementById('shareEmail');
  const roleEl = document.getElementById('shareRole');
  const role = roleEl.value || 'READ_USER';
  const isBulk = !!(ctx.bulkProjectIds && ctx.bulkProjectIds.length);

  // Anything still half-typed counts. Pressing Add with text in the box and
  // meaning "not that one" is not a thing anybody does.
  if (emailEl.value.trim()) { _shareChipsAdd(emailEl.value); emailEl.value = ''; }
  _shareSuggestHide();

  const bad = _shareChips.filter(function (c) { return !c.valid; });
  if (bad.length) {
    toast(bad.length === 1
      ? bad[0].email + ' is not a valid email address'
      : bad.length + ' entries are not valid email addresses', 'error');
    emailEl.focus();
    return;
  }

  let emails = _shareChips.map(function (c) { return c.email; });
  if (!emails.length) {
    toast('Enter a valid email address', 'error');
    emailEl.focus();
    return;
  }

  // Someone already on the project is dropped rather than sent, and said so -
  // but only the ones that are, so four new people still go through.
  if (!isBulk) {
    const have = (ctx.users || []).map(function (u) {
      return (u.username || '').toLowerCase();
    });
    const already = emails.filter(function (e) { return have.indexOf(e) !== -1; });
    emails = emails.filter(function (e) { return have.indexOf(e) === -1; });
    if (already.length) {
      toast(already.join(', ') + (already.length === 1 ? ' already has' : ' already have')
        + ' access', 'info');
    }
    if (!emails.length) { _shareChipsReset(); return; }
  }

  emailEl.disabled = true; roleEl.disabled = true;
  try {
    let r;
    if (isBulk) {
      /* Through the queue, like every other write. A bulk share is N
         projects on a work network and it belongs where he can see it
         running, next to everything else that is running. */
      const projectNames = (ctx.bulkProjects || []).map(p => p.name);
      const ids = ctx.bulkProjectIds.slice();
      const nP = ids.length;
      r = await opEnqueue({
        title: `Sharing ${nP} project${nP === 1 ? '' : 's'} with `
               + `${emails.length} ${emails.length === 1 ? 'person' : 'people'}`,
        sub: 'Adding people in Ekahau Cloud. Nothing on disk changes.',
        type: 'share', undoable: false, pollBackend: false,
        run: async () => {
          const res = await pyApi('bulk_share', ids, emails, role,
                                  false, null, '', 'READ_USER');
          if (res && res.error) throw new Error(res.error);
          return res;
        },
      }).promise;
      if (!r) return;
      r._projectNames = projectNames;
    } else {
      r = await pyApi('add_shares', ctx.projectId, emails, role);
    }
    if (r && r.error) { toast(r.error, 'error'); return; }

    if (isBulk) {
      _shareReportBulk(r, ctx);
      _shareChipsReset();
      _shareApplyRender();
    } else {
      // Per recipient, because the request is one call but the outcome is not
      // one answer. Saying "shared" over a list where one address bounced is
      // the kind of false report that gets found out a week later.
      const results = r.results || [];
      const ok = results.filter(function (x) { return x.ok; }).map(function (x) { return x.email; });
      const failed = results.filter(function (x) { return !x.ok; });
      if (ok.length) toast('Shared with ' + _shareNameList(ok), 'success');
      failed.forEach(function (x) {
        /* `unknown` is Ekahau saying something we do not recognise. Reporting
           it as "could not be added" would be guessing in the other
           direction; what he needs is its words and somewhere to look. */
        const why = x.verdict === 'unknown'
          ? 'Ekahau did not confirm this one — it said "' + (x.message || '')
            + '". Check the sharing list before assuming either way.'
          : (x.message || 'could not be added');
        toast(x.email + ' — ' + why, 'error');
      });
      if (!ok.length && !failed.length) toast('Shared', 'success');

      // Keep the ones that did not work so he can fix a typo in place.
      _shareChips = failed.map(function (x) { return { email: x.email, valid: true }; });
      _shareChipsRender();
      emailEl.value = '';
      await _shareRefresh();
    }

    await _shareLoadRecent();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Add failed: ' + err.message, 'error');
  } finally {
    emailEl.disabled = false; roleEl.disabled = false;
    emailEl.focus();
  }
}

function _shareNameList(list) {
  const items = (list || []).slice();
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return items[0] + ' and ' + items[1];
  return items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
}

async function _shareRemove(email) {
  const ctx = _shareCtx;
  if (!ctx) return;
  if (!confirm(`Remove ${email} from this project's shares?`)) return;
  try {
    const r = await pyApi('remove_share', ctx.projectId, email);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Removed ' + email, 'success');
    await _shareRefresh();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Remove failed: ' + err.message, 'error');
  }
}

async function _shareGroupToggle(chk) {
  const ctx = _shareCtx;
  const cachedGroup = _sharingGroupGet();
  if (!ctx || !cachedGroup) return;
  const enable = !!chk.checked;
  const isBulk = !!(ctx.bulkProjectIds && ctx.bulkProjectIds.length);
  const roleSel = document.getElementById('shareGroupRole');
  const role = (roleSel && roleSel.value) || 'READ_USER';
  chk.disabled = true;
  try {
    let r;
    if (isBulk) {

      r = await pyApi('bulk_share', ctx.bulkProjectIds, [], role,
                       enable, cachedGroup.id, cachedGroup.name, role);
    } else {
      r = await pyApi('toggle_group_share', ctx.projectId,
                       cachedGroup.id, cachedGroup.name, role, enable);
    }
    if (r && r.error) { toast(r.error, 'error'); chk.checked = !enable; return; }
    if (isBulk) {
      const n = r.ownedCount || 0;
      toast(enable
        ? `Shared ${cachedGroup.name} with ${n} project${n === 1 ? '' : 's'}`
        : `Removed ${cachedGroup.name} from ${n} project${n === 1 ? '' : 's'}`, 'success');
    } else {
      toast(enable ? `Shared with ${cachedGroup.name}` : `Removed ${cachedGroup.name} from shares`, 'success');
      await _shareRefresh();
    }
    _scheduleOpRefresh();
  } catch (err) {
    toast('Group toggle failed: ' + err.message, 'error');
    chk.checked = !enable;
  } finally {
    chk.disabled = false;
  }
}

async function _shareGroupRoleChange(sel) {
  const ctx = _shareCtx;
  const cachedGroup = _sharingGroupGet();
  if (!ctx || !cachedGroup || !ctx.groupEnabled) return;
  const newRole = sel.value;
  sel.disabled = true;
  try {

    const r = await pyApi('toggle_group_share', ctx.projectId,
                          cachedGroup.id, cachedGroup.name, newRole, true);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(`Group is now ${SHARE_ROLE_LABEL[newRole] || newRole}`, 'success');
    await _shareRefresh();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Role change failed: ' + err.message, 'error');
  } finally {
    sel.disabled = false;
  }
}

async function _shareChangeRoleFromSelect(sel) {
  const ctx = _shareCtx;
  if (!ctx) return;
  const email = sel.dataset.email;
  const newRole = sel.value;
  sel.disabled = true;
  try {
    const r = await pyApi('change_share_role', ctx.projectId, email, newRole);
    if (r && r.error) { toast(r.error, 'error'); await _shareRefresh(); return; }
    toast(`${email} is now ${SHARE_ROLE_LABEL[newRole] || newRole}`, 'success');
    await _shareRefresh();
    _scheduleOpRefresh();
  } catch (err) {
    toast('Role change failed: ' + err.message, 'error');
    await _shareRefresh();
  } finally {
    sel.disabled = false;
  }
}

function staleWhen(ts) {
  if (!ts) return 'date unknown';
  return new Date(ts * 1000).toLocaleString(undefined,
    { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/* Download the cloud copy over the local file.

   The confirm names the file and both edit times, because "are you sure" on
   its own does not tell anyone whether they are about to lose something. Those
   times are Ekahau's own, read from project.json inside each .esx - not the
   file dates - so a copy, a restore or an antivirus touch cannot make the
   local file look newer than it is. */
/* The question the download asks when it would overwrite work made here.

   `r` is the server's refusal. Its dates are read at the moment of the refusal,
   so they are preferred to the ones the row was drawn with. The wording says
   which kind of refusal it was, because "both changed" and "your file is the
   later one" are different things to be about to lose. */
function _confirmPullOverLocal(r, fileName, cloudName, cloudMtime, localMtime) {
  const lm = Number(r.localMtime) || localMtime;
  const cm = Number(r.cloudMtime) || cloudMtime;
  const why = r.error === 'diverged'
    ? 'Both the local file and the cloud copy have been changed since they were last the same.'
    : 'The local file has changes the cloud copy does not hold.';
  return showConfirmModal(
    'Download the cloud copy and discard local changes?',
    '<p>' + e(why) + '</p>'
    + '<p><b>' + e(fileName) + '</b><br>local file last edited <b>' + e(staleWhen(lm)) + '</b><br>'
    + 'cloud <b>' + e(cloudName || '') + '</b> last edited <b>' + e(staleWhen(cm)) + '</b></p>'
    + '<p>Downloading replaces the local file with the cloud copy. '
    + '<b>Every change made in the local file since they were last the same is lost</b>, '
    + 'and no copy of it is kept. Use <b>Check</b> on the row first if you are not sure what differs.</p>',
    'Download and discard local changes');
}

async function verifyReplaceLocal(cloudId, localPath, cloudName, cloudMtime, localMtime, sameDate) {
  const fileName = String(localPath).split(/[\\/]/).pop() || localPath;
  const lines = [
    `Download the cloud copy of "${cloudName}" over your local file?`,
    '',
    `Local   ${fileName}`,
    `        last edited ${staleWhen(localMtime)}`,
    `Cloud   last edited ${staleWhen(cloudMtime)}`,
    '',
    'Your local file is replaced by the copy Ekahau is holding. No second copy is kept - the cloud one is it.',
    sameDate === true
      ? 'The two copies have different contents and the same saved date. Anything changed only in your local file is lost.'
      : 'If your local copy turns out to be the newer one, nothing is changed.',
  ];
  if (!confirm(lines.join('\n'))) return;

  /* After the question, never before it: marking the row busy above the
     confirm left it saying "Working" over an action he had just declined. */
  _setRowBusy(cloudId, localPath, 'Taking the cloud copy over your local file…');

  const { promise } = opEnqueue({
    title: `Downloading "${cloudName}" over local`,
    type: 'verify', pollBackend: false, undoable: false,
    busyRow: { cloudId, localPath,
               label: 'Taking the cloud copy over your local file…' },
    run: async () => {
      let r = await pyApi('verify_replace_local', cloudId, localPath);

      /* The server declined to overwrite local work, having changed nothing.
         That is a question, not a wall: the ordinary state of a file that was
         edited here and then saved in the cloud is exactly "both changed", and
         a refusal with no way past it left deleting the local file by hand as
         the only route - the same download with every check and every
         confirmation removed. So the one way past is a confirm that names the
         file and both dates and says what is lost, asked from the server's own
         answer rather than from the page's picture of the pair. */
      if (r && (r.error === 'diverged' || r.error === 'local_newer')) {
        const ok = await _confirmPullOverLocal(r, fileName, cloudName, cloudMtime, localMtime);
        if (!ok) {
          _markVerifyFailed(cloudId, localPath);
          throw new Error('Not downloaded — you chose to keep the local file. Nothing was changed.');
        }
        r = await pyApi('verify_replace_local', cloudId, localPath, true);
      }

      if (r && r.error) {
        _markVerifyFailed(cloudId, localPath);
        if (r.error === 'local_newer') {
          throw new Error('Not downloaded — your local copy is the newer one (' + (r.message || 'it would have been overwritten') + ')');
        }
        if (r.error === 'diverged') {
          throw new Error('Not downloaded — ' + (r.message || 'both copies have changed since they were last the same'));
        }
        throw new Error(r.error);
      }
      // The badge goes when the refresh re-reads both sides; clearing the
      // stored row first means the answer to "did that work" is not waiting on
      // a round trip to Ekahau.
      _clearStaleness(cloudId);
      _scheduleOpRefresh();
      return r;
    },
  });

  /* Taking the cloud copy changes what a comparison would say about this pair,
     so the pair is re-evaluated and the row drawn from that - the same
     contract the internal-name fix has. "I shouldn't have to recheck twice." */
  promise.then(() => settlePair(cloudId, localPath))
         .catch(() => _setRowBusy(cloudId, localPath, null));
}
window.verifyReplaceLocal = verifyReplaceLocal;

function _clearStaleness(cloudId) {
  Object.keys(rowData).forEach(k => {
    const d = rowData[k];
    if (d && d.cloudId === cloudId && d.staleness) d.staleness = null;
  });
}

function _markVerifyFailed(cloudId, localPath) {
  _verifyFailedPairs.add(_verifyFailedKey(cloudId, localPath));
  if (typeof renderRows === 'function') renderRows();
}

async function bulkVerifyNameMatches() {
  const targets = [];
  const seen = new Set();
  const pushIfPair = (pair) => {
    //: Every pairing that may be pulled from its own row. This took name
    //: matches only, so a pair sharing Ekahau's id - the proven kind - was
    //: the one he could not overwrite from here.
    if (!pair || pair.kind !== 'pair' || !PULLABLE_MATCH_TYPES.has(pair.matchType)) return;
    if (seen.has(pair.cloudId)) return;
    seen.add(pair.cloudId);
    targets.push(pair);
  };
  //: The same resolution the bulk bar counts with - either side's checkbox,
  //: on either tab, stands for its pair.
  selectedSyncItems().filter(isFilePairItem).forEach(pushIfPair);
  if (!targets.length) {
    toast('Select some matched rows first', 'info');
    return;
  }
  const fileOf = (d) => String(d.localPath).split(/[\\/]/).pop() || d.localPath;
  if (!confirm([
    `Download the cloud copy over ${targets.length === 1 ? 'this local file' : 'these ' + targets.length + ' local files'}?`,
    '',
    ...targets.map(fileOf),
    '',
    'Each file is replaced by the copy Ekahau is holding, and no second copy is kept. Anything changed only in the local file is lost.',
    'Where the local file is the newer one, you are asked again before it is touched.',
  ].join('\n'))) return;
  clearSelection();
  for (const d of targets) {
    opEnqueue({
      title: `Downloading "${d.cloudName}" over local`,
      type: 'verify', pollBackend: false, undoable: false,
      run: async () => {
        let r = await pyApi('verify_replace_local', d.cloudId, d.localPath);
        if (r && (r.error === 'diverged' || r.error === 'local_newer')) {
          const ok = await _confirmPullOverLocal(r, fileOf(d), d.cloudName,
                                                 d.cloudMtime, d.localMtime);
          if (!ok) {
            _markVerifyFailed(d.cloudId, d.localPath);
            throw new Error('Not downloaded — you chose to keep the local file. Nothing was changed.');
          }
          r = await pyApi('verify_replace_local', d.cloudId, d.localPath, true);
        }
        if (r && r.error) {
          _markVerifyFailed(d.cloudId, d.localPath);
          throw new Error(r.message || r.error);
        }
        _scheduleOpRefresh();
        return r;
      },
    });
  }
}

async function unmarkManualMatch(cloudId, localPath, cloudName, localName) {
  if (!confirm(`Unlink these?\n\nCloud:  ${cloudName || cloudId}\nLocal:  ${localName || localPath}\n\nWD will go back to auto-matching them.`)) return;
  try {
    const r = await pyApi('unmark_manual_match', cloudId, localPath);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Unlinked', 'success');
    refreshData();
  } catch (e) { toast('Unlink failed: ' + e.message, 'error'); }
}

/* ── Marking a project External, or marking it as his ─────────────────────

   The override for when the owner on the file is not the answer to "is this
   somebody else's work" - a project with no owner, an account that comes back
   without a current user, or a project in his own account that a contractor is
   actually responsible for.

   Nothing here touches either copy. It is an annotation on this installation's
   view, filed beside the manual matches, which is why it needs no ownership
   check: refusing to let him annotate his own view of somebody else's project
   would be a guard firing on the case the feature exists for. */

/* The selected rows as {cloudId, localPath, label}, one per project.

   A pair contributes one entry keyed on its cloud id, because that is what the
   override is keyed on and what survives a rename. A local-only row has no
   cloud id and is keyed on its path. */
function _selectedOverrideItems() {
  const out = [];
  const seen = new Set();
  [...selected].forEach(k => {
    const d = rowData[k];
    if (!d) return;
    const c = d.cloud || (d.kind === 'cloud' ? d : null);
    const l = d.local || (d.kind === 'local' ? d : null);
    const cloudId = (c && c.id) || '';
    const localPath = (l && l.path) || '';
    if (!cloudId && !localPath) return;
    const key = cloudId ? 'c:' + cloudId : 'l:' + localPath.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      cloudId: cloudId, localPath: localPath,
      label: (c && c.name) || (l && l.name) || '',
    });
  });
  return out;
}

async function bulkMarkExternal(value) {
  const items = _selectedOverrideItems();
  if (!items.length) {
    toast('Tick the projects to mark first', 'info');
    return;
  }
  const word = value === 'external' ? 'External' : 'yours';
  const names = items.slice(0, 8).map(i => '  • ' + (i.label || i.localPath)).join('\n');
  // Named, never abbreviated to "and N more" for a short list - the whole
  // point of a confirm is that he can check what it is about to act on.
  const more = items.length > 8 ? `\n  … and ${items.length - 8} more` : '';
  const ok = confirm(
    `Mark ${items.length} project${items.length === 1 ? '' : 's'} as ${word}?\n\n`
    + names + more
    + '\n\nThis changes how they are counted, filtered and striped here. '
    + 'Nothing is written to Ekahau Cloud or to any file on disk, and you can '
    + 'take the mark off from the badge on the row.');
  if (!ok) return;
  try {
    const r = await pyApi('set_external_override', items, value);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(`Marked ${items.length} as ${word}`, 'success');
    clearSelection();
    refreshData();
  } catch (e) { toast('Could not save the mark: ' + e.message, 'error'); }
}

async function clearExternalMark(cloudId, localPath) {
  try {
    const r = await pyApi('clear_external_override',
                          [{ cloudId: cloudId || '', localPath: localPath || '' }]);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Mark removed', 'success');
    refreshData();
  } catch (e) { toast('Could not remove the mark: ' + e.message, 'error'); }
}

let _linkPickerCtx = null;
function _collectOrphansOfKind(kind, side) {

  const out = [];
  const seen = new Set();
  const push = (item, extra) => {
    const k = side === 'cloud' ? item.id : item.path;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ ...item, ...(extra || {}) });
  };
  /* On the Tree tab the top-level lists hold *sites and folders*, and the
     projects are one level down. Reading the top level as projects put whole
     sites into a project's link picker, and picking one filed a manual match
     between a project and a site that nothing could ever honour. */
  const tree = currentTab === 'sites';
  if (kind === 'sites') {
    //: The top level is the sites and folders themselves - on the Tree tab only.
    if (!tree) return out;
    ((side === 'cloud' ? data.cloudOnly : data.localOnly) || []).forEach(x => push(x));
    return out;
  }
  if (kind === 'projects') {
    if (side === 'cloud') {
      if (!tree) (data.cloudOnly || []).forEach(x => push(x));
      (data.orphans && data.orphans.cloudOnly || []).forEach(x => push(x));
      (data.matched || []).forEach(p => {
        ((p.cloud && p.cloud.children && p.cloud.children.cloudOnly) || []).forEach(x => push(x, { _parentSite: p.cloud.name }));
      });
      if (tree) (data.cloudOnly || []).forEach(s => {
        ((s.children && s.children.cloudOnly) || []).forEach(x => push(x, { _parentSite: s.name }));
      });
    } else {
      if (!tree) (data.localOnly || []).forEach(x => push(x));
      (data.matched || []).forEach(p => {
        ((p.cloud && p.cloud.children && p.cloud.children.localOnly) || []).forEach(x => push(x, { _parentSite: p.cloud.name }));
      });
      if (tree) (data.localOnly || []).forEach(f => {
        ((f.children && f.children.localOnly) || []).forEach(x => push(x, { _parentSite: f.name }));
      });
    }
  }
  return out;
}

function openLinkPicker(sourceSide, sourceId, sourceName, kind) {
  const oppositeSide = sourceSide === 'cloud' ? 'local' : 'cloud';
  const code = (sourceName.match(/^([A-Z]{2,}[0-9]+)/) || [])[1] || '';
  const sites = kind === 'sites';
  _linkPickerCtx = { sourceSide, sourceId, sourceName, code, oppositeSide, kind: sites ? 'sites' : 'projects' };

  const candidates = _collectOrphansOfKind(sites ? 'sites' : 'projects', oppositeSide);

  candidates.sort((a, b) => {
    const ac = a.code === code ? 0 : 1;
    const bc = b.code === code ? 0 : 1;
    if (ac !== bc) return ac - bc;
    return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
  });
  _linkPickerCtx.allCandidates = candidates;

  const sourceLabel = sourceSide === 'cloud' ? 'CLOUD' : 'LOCAL';
  const oppositeLabel = oppositeSide === 'cloud' ? 'CLOUD' : 'LOCAL';
  const thing = (side) => sites ? (side === 'cloud' ? 'cloud site' : 'local folder')
                                : (side === 'cloud' ? 'cloud project' : 'local file');
  document.getElementById('linkPickerTitle').textContent = `Link to a ${thing(oppositeSide)}`;
  document.getElementById('linkPickerSub').textContent = sites
    ? `Pick the ${thing(oppositeSide)} this ${thing(sourceSide)} is. Only unpaired ones are listed. `
      + `Once linked, the row offers to rename either side to match.`
    : `Pick the ${oppositeSide} file to link with this ${sourceSide} orphan. Overrides all auto-matching.`;
  document.getElementById('linkPickerSource').innerHTML =
    `<div class="lp-source-inner">
       <span class="hb-tag ${sourceSide}">${sourceLabel}</span>
       <span class="lp-source-name">${e(sourceName)}</span>
     </div>
     <div class="lp-arrow">&#10233;</div>
     <div class="lp-target-hint">
       <span class="hb-tag ${oppositeSide}">${oppositeLabel}</span>
       <span class="lp-target-hint-txt">Pick one below</span>
     </div>`;
  document.getElementById('linkPickerSearch').value = '';
  _lpFilter('');
  showModal('linkPickerModal');
  setTimeout(() => document.getElementById('linkPickerSearch').focus(), 50);
}

function _lpFilter(q) {
  const ctx = _linkPickerCtx;
  if (!ctx) return;
  const query = (q || '').trim().toLowerCase();
  const filtered = query
    ? ctx.allCandidates.filter(c => (c.name || '').toLowerCase().includes(query))
    : ctx.allCandidates;
  const list = document.getElementById('linkPickerList');
  const emptyEl = document.getElementById('linkPickerEmpty');
  if (!filtered.length) {
    list.innerHTML = '';
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;
  list.innerHTML = filtered.map(c => {
    const isSameCode = ctx.code && c.code === ctx.code;
    const idOrPath = ctx.oppositeSide === 'cloud' ? c.id : c.path;
    const subtitle = ctx.kind === 'sites'
      ? (c.meta || '')
      : ctx.oppositeSide === 'cloud'
        ? (c.siteName || c._parentSite || '')
        : (c.folder || c._parentSite || '');
    return `<div class="lp-item${isSameCode ? ' same-site' : ''}"
                 data-action="call" data-fn="_lpPick" data-arg="${a(idOrPath)}" data-arg2="${a(c.name || '')}">
      <div class="lp-item-main">
        <span class="lp-item-name">${e(c.name || '')}</span>
        ${isSameCode ? '<span class="lp-item-tag">same site</span>' : ''}
      </div>
      ${subtitle ? `<div class="lp-item-sub">${e(subtitle)}</div>` : ''}
    </div>`;
  }).join('');
}

/* The ⓘ beside the list, explaining how two files come to be called the same
   project.

   This also wrote `wd-match-help-seen` and hid `#matchHelpHint`. Nothing ever
   read that key and no element has that id - both were left over from a
   first-visit hint that is not in the page. The chip is permanent, which is
   the right shape for an explanation he may want again, so there is nothing
   to remember and nothing to hide. */
function openMatchHelp() {
  showModal('matchHelpModal');
}
function _lpPick(oppIdOrPath, oppName) {
  const ctx = _linkPickerCtx;
  if (!ctx) return;
  const cloudId = ctx.sourceSide === 'cloud' ? ctx.sourceId : oppIdOrPath;
  const localPath = ctx.sourceSide === 'local' ? ctx.sourceId : oppIdOrPath;
  const cloudName = ctx.sourceSide === 'cloud' ? ctx.sourceName : oppName;
  const localName = ctx.sourceSide === 'local' ? ctx.sourceName : oppName;
  closeModal('linkPickerModal');
  markManualMatch(cloudId, localPath, cloudName, localName);
}

/* Merge rule and live-refresh interval: one store, not two.

   These used to live in localStorage while Suite Settings read and wrote the
   same two keys in settings.json. Nothing connected the pair, so the Settings
   page showed a value that was not in force and saving there changed nothing —
   the control looked like it worked and did not. They are server-side now, and
   this file is the only thing that reads them.

   The old browser copy is the value actually in effect on this machine, so on
   first run it wins and is written through to the server; the local key is only
   deleted once that write has succeeded. Letting the server default win instead
   would quietly undo a deliberate choice — someone who set "skip" would find
   "ask" back. */
const MERGE_RULES = ['ask', 'newer', 'both', 'skip'];
const LEGACY_MERGE_KEY = 'wd-merge-rule';
const LEGACY_LIVE_MS_KEY = 'wd-live-ms';

let _mergeRule = 'ask';
let _liveMs = 30000;

function mergeRule() { return _mergeRule; }

function setMergeRule(v) {
  if (MERGE_RULES.indexOf(v) === -1) return;
  _mergeRule = v;
  _persistCloudPref({ merge_rule: v });
}

function setLiveMs(ms) {
  const n = parseInt(ms, 10);
  if (!(n > 0)) return;
  _liveMs = n;
  _persistCloudPref({ live_interval_ms: n });
}

function _persistCloudPref(patch) {
  if (!window.WD || !WD.api) return Promise.resolve(false);
  return WD.api('settings/update', { patch: { cloud: patch } })
    .then(r => !!(r && r.ok))
    .catch(() => false);
}

function _readLegacy(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}

/* The merge rule and the refresh interval are set in a panel over this page,
   so re-read them when it reports a save. The default view is deliberately not
   re-applied here: it decides what the list *opens* on, and changing what is on
   screen underneath him because he edited a preference would be the toolbar
   toggle behaving like a setting, which is the confusion v2.148.1 fixed. */
if (window.WD && WD.onSettingsChanged) {
  WD.onSettingsChanged(function () {
    return loadCloudPrefs().catch(() => {});
  });
}

/* Read both prefs before the first refresh runs, migrating anything still in
   this browser. Runs at login, alongside loadDefaultOwnerFilter. */
async function loadCloudPrefs() {
  const legacyRule = _readLegacy(LEGACY_MERGE_KEY);
  const legacyMs = _readLegacy(LEGACY_LIVE_MS_KEY);

  let cloud = {};
  if (window.WD && WD.api) {
    try {
      const r = await WD.api('settings/get');
      if (r && r.ok && r.settings && r.settings.cloud) cloud = r.settings.cloud;
    } catch (e) { /* no server, or unreadable — fall through to defaults */ }
  }

  const savedRule = MERGE_RULES.indexOf(cloud.merge_rule) > -1 ? cloud.merge_rule : 'ask';
  const savedMs = parseInt(cloud.live_interval_ms, 10) > 0
    ? parseInt(cloud.live_interval_ms, 10) : 30000;

  // The browser copy wins where it exists — it is what this machine was doing.
  _mergeRule = MERGE_RULES.indexOf(legacyRule) > -1 ? legacyRule : savedRule;
  const legacyMsNum = parseInt(legacyMs, 10);
  _liveMs = legacyMsNum > 0 ? legacyMsNum : savedMs;

  const patch = {};
  if (_mergeRule !== savedRule) patch.merge_rule = _mergeRule;
  if (_liveMs !== savedMs) patch.live_interval_ms = _liveMs;

  const nothingToWrite = !Object.keys(patch).length;
  const written = nothingToWrite ? true : await _persistCloudPref(patch);

  // Only drop the browser copy once the server definitely has the value,
  // otherwise a failed write would lose the setting outright.
  if (written) {
    if (legacyRule !== null) { try { localStorage.removeItem(LEGACY_MERGE_KEY); } catch (e) {} }
    if (legacyMs !== null) { try { localStorage.removeItem(LEGACY_LIVE_MS_KEY); } catch (e) {} }
  }
  return { mergeRule: _mergeRule, liveMs: _liveMs, migrated: !nothingToWrite && written };
}
function localFolders() {
  const out = [];
  (data.matched || []).forEach(p => { if (p.local) out.push(p.local); });
  (data.localOnly || []).forEach(f => out.push(f));
  return out;
}
/* One folder or several, through one code path.

   The single-folder merge is the many-folder merge with one source in it.
   Keeping two implementations of the preview, the conflict rules and the
   cleanup would mean fixing everything twice - and the half he uses less
   would be the half that drifted. */
function startMerge(path, name) {
  startMergeMany([{ path: path, name: name }]);
}

function startMergeMany(srcs) {
  const list = (srcs || []).filter(s => s && s.path);
  if (!list.length) { toast('Nothing to merge', 'info'); return; }
  const first = localByPath(list[0].path);
  mergeState = {
    srcs: list.map(s => ({ path: s.path, name: s.name || s.path })),
    // The single-source fields the destination matcher reads. With several
    // sources there is no one name to score against, so the first is used -
    // the list is ordered and the first is the one he picked first.
    srcPath: list[0].path,
    srcName: list[0].name || list[0].path,
    srcCode: first && first.code,
  };
  document.getElementById('mergeDestTitle').innerHTML = list.length === 1
    ? `Merge "${e(mergeState.srcName)}" into…`
    : `Merge ${list.length} folders into…`;
  document.getElementById('mergeDestSearch').value = '';
  renderMergeDests();
  showModal('mergeDestModal');
}

/* Merge every selected local folder into one. Reached from the selection bar,
   which is the only place a set of folders exists to act on. */
function bulkMergeFolders() {
  const seen = new Set();
  const srcs = [];
  [...selected].forEach(k => {
    const d = rowData[k];
    if (!d) return;
    const l = d.local || (d.kind === 'local' ? d : null);
    if (!l || !l.path || !l.isDir) return;
    if (seen.has(l.path)) return;
    seen.add(l.path);
    srcs.push({ path: l.path, name: l.name || l.path });
  });
  if (!srcs.length) {
    toast('Tick the local folders to merge first', 'info');
    return;
  }
  startMergeMany(srcs);
}

function _mergeMatchScore(dst) {
  if (!dst) return 0;
  let score = _fuzzySim(mergeState.srcName, dst.name);
  const srcCode = mergeState.srcCode || _extractSiteCode(mergeState.srcName);
  const dstCode = dst.code || _extractSiteCode(dst.name);
  if (srcCode && dstCode && srcCode === dstCode) score += 1.0;
  return score;
}
function renderMergeDests() {
  const q = (document.getElementById('mergeDestSearch').value || '').toLowerCase();
  const list = localFolders()
    // Every source is excluded, not just the first. Offering one of them as
    // the destination produces a merge that is refused server-side, which is
    // a control that cannot work being offered anyway.
    .filter(f => !(mergeState.srcs || []).some(s => s.path === f.path)
                 && (!q || f.name.toLowerCase().includes(q)))
    .map(f => ({ f, score: _mergeMatchScore(f) }))
    .sort((a, b) => (b.score - a.score) || a.f.name.localeCompare(b.f.name));
  let h = list.length ? '' : `<div class="peek-more">No other folders to merge into.</div>`;
  list.forEach(({ f, score }) => {
    const isMatch = score >= 0.5;
    h += `<div class="peek-row pick" data-action="call" data-fn="chooseMergeDest" data-arg="${p(f.path)}">
      <span class="pk-name">${isMatch ? '<b class="amber">★</b> ' : ''}${e(f.name)}</span>
      <span class="pk-size">${e(f.meta || '')}</span></div>`;
  });
  document.getElementById('mergeDestList').innerHTML = h;
}
function chooseMergeDest(dstPath) {
  const dst = localByPath(dstPath);
  mergeState.dstPath = dstPath;
  mergeState.dstName = dst ? dst.name : dstPath;
  closeModal('mergeDestModal');
  runMergePreview();
}
async function runMergePreview() {
  let prev;
  const paths = (mergeState.srcs || []).map(s => s.path);
  try { prev = await pyApi('merge_preview_many', paths, mergeState.dstPath); }
  catch (e) { toast('Preview failed: ' + e.message, 'error'); return; }
  if (prev.error) { toast(prev.error, 'error'); return; }
  mergeState.preview = prev;
  showMergeModal(prev);
}
function mtimeCmp(f) {
  const s = new Date(f.srcMtime * 1000).toLocaleString();
  const d = new Date(f.dstMtime * 1000).toLocaleString();
  const badge = f.newer === 'src' ? '<span class="amber">incoming is newer</span>'
              : f.newer === 'dst' ? '<span>existing is newer</span>' : '<span>same time</span>';
  return `incoming ${s} (${e(f.srcSizeH)}) · existing ${d} (${e(f.dstSizeH)}) — ${badge}`;
}
function showMergeModal(prev) {
  const sources = prev.sources || [];
  const many = sources.length > 1;
  const nFiles = sources.reduce((n, s) => n + s.files.length, 0);
  document.getElementById('mergeTitle').innerHTML = many
    ? `Merge ${sources.length} folders → "${e(mergeState.dstName)}"`
    : `Merge "${e(sources[0] ? sources[0].srcName : mergeState.srcName)}" → "${e(mergeState.dstName)}"`;
  const wrap = document.getElementById('mergeConflictWrap');
  const btn = document.getElementById('mergeBtn');
  const listEl = document.getElementById('mergeFileList');

  /* A folder that cannot be merged is named here rather than dropped.
     Selecting eight and merging seven, silently, is how a folder gets left
     behind and nobody notices until somebody goes looking for it. */
  const refusedHtml = (prev.refused || []).length
    ? `<div class="merge-refused"><b>${prev.refused.length}</b> of the folders you `
      + `picked cannot be merged and ${prev.refused.length === 1 ? 'is' : 'are'} `
      + `left out:<ul>`
      + prev.refused.map(r => `<li>${e(r.name)} — ${e(r.reason)}</li>`).join('')
      + `</ul></div>`
    : '';

  if (!nFiles) {
    document.getElementById('mergeSummary').innerHTML = refusedHtml
      + (many ? 'Nothing to move — none of those folders has any files in it.'
              : 'Nothing to move — the source folder has no files.');
    wrap.hidden = true; listEl.innerHTML = ''; btn.disabled = true;
    showModal('mergeModal'); return;
  }
  btn.disabled = false;
  /* Cross-source collisions are called out separately from ordinary ones.
     They are the case he cannot see coming: neither file is in the
     destination yet, so previewing the folders one at a time would report
     both as clean and the second would land on the first. */
  const crossHtml = prev.nCrossSource
    ? ` <b>${prev.nCrossSource}</b> of those are two of the folders you picked `
      + `carrying the same file — nothing is in the destination yet, so the `
      + `rule below decides which copy survives.`
    : '';
  document.getElementById('mergeSummary').innerHTML = refusedHtml
    + `Moving into <b>${e(mergeState.dstName)}</b>`
    + (many ? ` from <b>${sources.length}</b> folders` : '')
    + `: <b>${prev.nClean}</b> new`
    + (prev.nConflicts ? `, <b>${prev.nConflicts}</b> already exist.` : `.`)
    + crossHtml
    + ` Untick any file you don't want to move — it stays put in its source folder.`;
  /* `hidden`, not style.display: the wrap ships with the attribute, and
     `[hidden]{display:none !important}` in wd-tools.css beats any inline
     style - the choice stayed invisible and the preset rule overwrote. */
  wrap.hidden = !prev.nConflicts;
  if (prev.nConflicts) {
    const saved = mergeRule();
    const preset = saved === 'ask' ? 'newer' : saved;
    document.querySelectorAll('input[name="mrule"]').forEach(r => { r.checked = (r.value === preset); });
    document.getElementById('mergeRemember').checked = false;
  }
  let h = '';
  sources.forEach((s, si) => {
    if (many) {
      h += `<div class="merge-src-head">${e(s.srcName)}`
        + `<span class="merge-src-n">${s.files.length} file`
        + `${s.files.length === 1 ? '' : 's'}`
        + (s.nConflicts ? ` · ${s.nConflicts} conflict${s.nConflicts === 1 ? '' : 's'}` : '')
        + `</span></div>`;
    }
    s.files.forEach((f, i) => {
      const status = f.conflict
        ? `<span class="mfile-badge conflict">conflict</span>`
          + `<span class="mfile-cmp">${f.fromSource
              ? 'also in <b>' + e(f.fromSource) + '</b>, which moves first'
              : mtimeCmp(f)}</span>`
        : `<span class="mfile-badge new">new</span><span class="mfile-cmp">${e(f.srcSizeH || '')}</span>`;
      h += `<label class="mfile"><input type="checkbox" class="mfile-chk" `
        + `data-s="${si}" data-i="${i}" checked>`
        + `<span class="mfile-name">${e(f.rel)}</span>${status}</label>`;
    });
  });
  listEl.innerHTML = h;
  showModal('mergeModal');
}
async function confirmMerge() {
  const prev = mergeState.preview;
  if (!prev) { closeModal('mergeModal'); return; }
  let rule = 'newer';
  if (prev.nConflicts) {
    rule = (document.querySelector('input[name="mrule"]:checked') || {}).value || 'newer';
    if (document.getElementById('mergeRemember').checked) setMergeRule(rule);
  }
  // Ticked state is per source and per file, so the key is both. One flat
  // index across several sources would untick the wrong file the moment a
  // second folder was in the list.
  const included = new Set();
  document.querySelectorAll('#mergeFileList .mfile-chk').forEach(chk => {
    if (chk.checked) included.add(chk.dataset.s + ':' + chk.dataset.i);
  });
  const sources = prev.sources || [];
  const merges = sources.map((s, si) => ({
    srcPath: s.srcPath,
    ops: s.files.map((f, i) => {
      if (!included.has(si + ':' + i)) return { rel: f.rel, action: 'skip' };
      if (!f.conflict) return { rel: f.rel, action: 'move' };
      if (rule === 'both') return { rel: f.rel, action: 'keepboth' };
      if (rule === 'skip') return { rel: f.rel, action: 'skip' };
      /* "Keep newer" against a file that has not moved yet cannot compare
         anything, so a cross-source clash under that rule keeps both rather
         than guessing. Losing a copy is the one outcome this must not
         produce on a comparison it could not make. */
      if (f.fromSource) return { rel: f.rel, action: 'keepboth' };
      /* The server compares on what is there when this file's turn comes.
         Sending "overwrite" from the preview's comparison let a second
         source that also beat the original replace the first, newer one. */
      return { rel: f.rel, action: 'newer' };
    }),
  }));
  const btn = document.getElementById('mergeBtn'); btn.disabled = true;
  let res;
  try { res = await pyApi('merge_execute_many', merges, mergeState.dstPath); }
  catch (e) { toast('Merge failed: ' + e.message, 'error'); btn.disabled = false; return; }
  if (res.error) { toast(res.error, 'error'); btn.disabled = false; return; }
  closeModal('mergeModal');
  const parts = [];
  if (res.moved) parts.push(res.moved + ' moved');
  if (res.overwritten) parts.push(res.overwritten + ' overwritten');
  if (res.keptboth) parts.push(res.keptboth + ' kept both');
  if (res.skipped) parts.push(res.skipped + ' skipped');
  const rows = res.results || [];
  const failed = rows.filter(r => r.error);
  const nerr = failed.length
    + rows.reduce((n, r) => n + ((r.errors || []).length), 0);
  /* A folder that failed is named. "3 error(s)" on a run over eight folders
     leaves him to work out which three, and the answer is not on screen
     anywhere else. */
  const who = failed.length
    ? ' · failed: ' + failed.map(r => r.srcName).join(', ')
    : '';
  toast('Merged: ' + (parts.join(', ') || 'nothing')
        + (nerr ? ` · ${nerr} error${nerr === 1 ? '' : 's'}${who}` : ''),
        nerr ? 'error' : 'success');
  refreshData();

  const autoDelete = (document.getElementById('mergeDeleteSrc') || {}).checked;
  const emptied = rows.filter(r => r.srcEmpty && !r.error);
  emptied.forEach(r => {
    const path = r.srcPath, name = r.srcName;
    if (autoDelete) {
      opEnqueue({
        title: `Cleaning up empty "${name}"`,
        type: 'delete', pollBackend: false, undoable: false,
        run: async () => {
          const rr = await pyApi('delete_local', path);
          if (rr && rr.error) throw new Error(rr.error);
          _scheduleOpRefresh();
          return rr;
        },
      });
    } else {
      setTimeout(() => startDelete('local', path, name, true), 450);
    }
  });
}

function closeMainMenu() {
  var m = document.getElementById('mainMenu');
  if (m) m.classList.remove('open');
}
/* The gear goes to the suite's Settings page rather than opening a second
   copy of it.

   Cloud Manager carried its own Settings modal holding the merge rule, the
   default view and the live interval - all three of which are settings the
   Settings page already owned, and two of which it rendered with a different
   set of values. The merge rule offered ask / newer / both / skip here and
   ask / skip / overwrite there, so his choice of "Keep newer" could not be
   shown on the Settings page, and saving that page for any reason wrote back
   "ask" over it. One control per setting is the rule that exists to stop
   exactly that, and two surfaces is how they drift.

   `#cloud` opens the Cloud Manager section of that page directly. */
function openSettings() {
  /* Over this page, not instead of it. Navigating away threw the session and
     the listing away for the sake of changing one preference. */
  if (window.WD && WD.openSettings) { WD.openSettings('cloud'); return; }
  window.location.href = '/settings#cloud';
}

/* Which owner filter the Files list opens on, and which one is on screen.
   They are two different things and this is the one place that keeps them
   apart.

   The list opens on whatever Settings says. Clicking the toolbar toggle
   changes what is on screen and nothing else — reload and you are back on
   the default. That asymmetry is deliberate, and it is what closed an old
   bug: this filter used to persist whatever was last clicked, so a stray
   click on "Mine" stuck one machine there permanently while another machine
   still opened on everything. The symptom was a fully-populated Sites tab
   that looked like it held three sites, and it read as missing data rather
   than as a filter, because nothing on screen said a filter was on.

   So the second half of the rule is that anything narrower than All says so,
   on screen, for as long as it is on — see renderOwnerFilterNotice below.
   Persisting this without that notice would rebuild the same trap. */
const OWNER_FILTERS = ['all', 'mine', 'others'];
const OWNER_FILTER_LABEL = { all: 'All', mine: 'Mine', others: 'Others' };

/* Mine, matching the shipped default in `tools/settings.py`. These two
   disagreeing would mean the page opened on All for the moment before the
   settings call came back, which is a flash of other people's projects and,
   on a slow read, a list he might act on. */
let _ownerFilterDefault = 'mine';     // what Settings says to open on
let _ownerFilterState = 'mine';       // what is on screen right now
let _ownerFilterOverridden = false;   // moved off the default by hand
let _ownerFilterForcedReason = '';    // why we put it back to All ourselves

function _validOwnerFilter(v) {
  return OWNER_FILTERS.indexOf(v) > -1 ? v : null;
}

function ownerFilter() {
  return _ownerFilterState;
}
function setOwnerFilter(v) {
  _ownerFilterState = _validOwnerFilter(v) || 'all';
}
function defaultOwnerFilter() {
  return _ownerFilterDefault;
}

/* Read the saved default once, before the first listing is drawn.

   No server, or a settings file we cannot read, means All — showing
   everything is the safe way to be wrong, and it is what this page did
   before the setting existed. */
/* How the Sites tree opens, from his settings.

   "I want them expanded - all of them - and I want it to stick."

   `attention` is what the site-first redesign shipped and stays the default
   so nobody else's install changes: a site with something needing a decision
   opens, the rest stay shut, because opening ninety sites at once was the
   wall that change was for. That reasoning was about what the first screen
   should be, which is a judgement about his list rather than a fact about
   it - so it is a setting now and he can say.

   `all` is his. Expand all and Collapse all still override whichever is
   chosen, for this visit. */
const TREE_OPEN_MODES = ['attention', 'all', 'none'];
let _treeOpenMode = 'attention';

function loadTreeOpenMode() {
  const apply = (v) => {
    _treeOpenMode = TREE_OPEN_MODES.indexOf(v) >= 0 ? v : 'attention';
  };
  if (!window.WD || !WD.api) { apply('attention'); return Promise.resolve(); }
  return WD.api('settings/get').then(r => {
    apply(r && r.ok && r.settings && r.settings.cloud
      && r.settings.cloud.tree_default_open);
  }).catch(() => { apply('attention'); });
}

function loadDefaultOwnerFilter() {
  const apply = (v) => {
    _ownerFilterDefault = _validOwnerFilter(v) || 'all';
    _ownerFilterState = _ownerFilterDefault;
    _ownerFilterOverridden = false;
    _ownerFilterForcedReason = '';
  };
  if (!window.WD || !WD.api) { apply('all'); return Promise.resolve(); }
  return WD.api('settings/get').then(r => {
    apply(r && r.ok && r.settings && r.settings.cloud
      && r.settings.cloud.default_owner_filter);
  }).catch(() => { apply('all'); });
}

function setOwnerFilterUI(v) {
  const want = _validOwnerFilter(v) || 'all';
  setOwnerFilter(want);
  _ownerFilterForcedReason = '';

  /* It sticks now.

     "every time I load a new version on my work computer ... it does not save
     my choice of the owner being on Mine, which is really frustrating."

     It was in-memory on purpose: a per-browser copy had once got stuck on
     "Mine" and looked like missing data. What made that dangerous was that
     nothing said the filter was on - and since v2.51.0 something does.
     `#ownerFilterNotice` names any filter narrower than All, in words, above
     the list. A saved filter cannot be silently stuck while a banner is
     naming it, so the reason for not saving it has gone and the papercut he
     has been re-fixing after every update goes with it. */
  _ownerFilterDefault = want;
  _ownerFilterOverridden = false;
  syncOwnerToggle();
  updateDashboard();
  renderRows();

  /* Through the helper that already writes cloud preferences, not a second
     route of its own. Losing the preference is survivable and losing the page
     is not, so a failure only stops it being remembered - the filter is on
     screen and in force either way, and the notice then says it is just for
     this visit rather than claiming to be saved. */
  _persistCloudPref({ default_owner_filter: want }).then(ok => {
    if (ok) return;
    _ownerFilterOverridden = true;
    syncOwnerToggle();
  });
}

/* Ekahau Cloud tells us who owns a project only when the listing comes back
   with an account attached. Without one, "Mine" and "Others" cannot be
   answered — every row would pass, or every row would fail, depending which
   way the test happened to fall. Showing a filter that is not really
   filtering is the worse of the two, so go back to All and say why.

   This is the case that makes a saved default of "Mine" safe to ship: on a
   listing with no owner information it turns itself off in the open, instead
   of rendering an empty page that looks like an empty cloud account. */
function reconcileOwnerFilterWithData() {
  const cur = ownerFilter();
  if (cur === 'all') { _ownerFilterForcedReason = ''; return; }
  if (((data && data.currentUser) || '').trim()) { _ownerFilterForcedReason = ''; return; }
  _ownerFilterForcedReason = 'Ekahau Cloud did not say which account these '
    + 'projects belong to, so “' + OWNER_FILTER_LABEL[cur] + '” could not '
    + 'be applied and everything is shown.';
  setOwnerFilter('all');
  _ownerFilterOverridden = false;
  syncOwnerToggle();
}

function syncOwnerToggle() {
  const cur = ownerFilter();
  document.querySelectorAll('#ownerToggle .owner-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.owner === cur);
  });
  renderOwnerFilterNotice();
}

/* The visible half of the bargain: a filter that hides rows has to be
   readable without hunting for a highlighted button in the toolbar, and it
   has to say whether it will still be on tomorrow. */
function renderOwnerFilterNotice() {
  const el = document.getElementById('ownerFilterNotice');
  if (!el) return;
  // Duplicates is a different list that this filter does not touch, so a
  // banner about hidden sites would be describing something else entirely.
  if (currentTab === 'duplicates') { el.hidden = true; return; }
  const cur = ownerFilter();

  /* How long the current choice lasts, in one place.

     The toolbar toggle is in-memory by design: it changes what is on screen
     until the page is reloaded, and only Settings decides what the list
     opens on. That is a real subtlety and every state has to say it, because
     a reload is also what an upgrade looks like.

     **All did not say it.** The branch below returned early with the
     ownership warning and nothing about impermanence, so switching to All,
     restarting and landing back on Mine looked exactly like a setting that
     would not save. Nothing on screen had ever said it was temporary. */
  const where = _ownerFilterOverridden
    ? 'Just for this visit — reopening Cloud Manager goes back to “'
      + OWNER_FILTER_LABEL[_ownerFilterDefault] + '”.'
    : 'This is your saved default, so it will be on again next time. '
      + 'Change it in Settings.';

  /* **All** is the state worth explaining, not Mine.

     Mine is the shipped default, so a banner explaining it would fire on
     every load of the ordinary case - which is how a notice stops being
     read. All is the unusual one, and it is the one with a consequence: the
     list carries other people's projects, and Ekahau will not let him change
     those, so the actions on those rows are unavailable. Saying that once
     above the list beats discovering it per row. */
  if (cur === 'all') {
    el.hidden = false;
    el.className = 'owner-notice is-info';
    el.innerHTML = '<span class="own-note-icon">&#9432;</span>'
      + '<span class="own-note-text">'
      + (_ownerFilterForcedReason
          ? e(_ownerFilterForcedReason) + ' '
          : '<b>Showing every owner.</b> ')
      + 'Projects owned by other people are listed; renaming, deleting, '
      + 'assigning, sharing and replacing are unavailable on those, because '
      + 'Ekahau only lets the owner change a project. '
      /* Not when the page forced All on itself - there it will be forced
         again on the next load, so promising a return to the default would
         be false, and `_ownerFilterForcedReason` has already explained. */
      + (_ownerFilterForcedReason ? '' : e(where))
      + '</span>'
      + '<button class="btn btn-secondary own-note-btn" data-action="call" data-fn="setOwnerFilterUI" data-arg="mine">'
      + 'Show only mine</button>';
    return;
  }

  /* Mine is the default, so it only needs saying when he has moved off the
     default himself - and Others always does, being genuinely unusual. */
  if (cur === 'mine' && !_ownerFilterOverridden) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }

  el.hidden = false;
  el.className = 'owner-notice' + (cur === 'others' ? ' is-others' : '');
  el.innerHTML = '<span class="own-note-icon">&#128065;</span>'
    + '<span class="own-note-text"><b>Owner filter: '
    + e(OWNER_FILTER_LABEL[cur]) + '</b> — sites and projects owned by '
    + (cur === 'mine' ? 'other people are hidden. ' : 'you are hidden. ')
    + e(where) + '</span>'
    + '<button class="btn btn-secondary own-note-btn" data-action="call" data-fn="setOwnerFilterUI" data-arg="all">'
    + 'Show all owners</button>';
}

let lastChkIndex = null;
function onRowChkClick(ev) {
  const el = ev.target;
  if (!el || !el.classList || !el.classList.contains('rowchk')) return;
  const boxes = Array.from(document.querySelectorAll('#rowsContainer .rowchk'));
  const idx = boxes.indexOf(el);
  if (idx === -1) return;
  if (ev.shiftKey && lastChkIndex !== null && lastChkIndex < boxes.length && lastChkIndex !== idx) {
    const state = el.checked;
    const lo = Math.min(lastChkIndex, idx), hi = Math.max(lastChkIndex, idx);
    for (let i = lo; i <= hi; i++) {
      const k = boxes[i].dataset.k;
      if (state) selected.add(k); else selected.delete(k);
    }
  } else {
    const k = el.dataset.k;
    if (el.checked) selected.add(k); else selected.delete(k);
  }
  boxes.forEach(b => { b.checked = selected.has(b.dataset.k); });
  lastChkIndex = idx;
  updateBulkBar(); refreshSelAll();
}
function toggleSelectAll() {
  const on = document.getElementById('selAll').checked;
  /* Unticking has to undo the whole selection, not just the rows drawn right
     now: a row inside a site that has since been collapsed is still selected
     and still acted on by the bulk bar, and the old loop only walked the
     checkboxes that exist on screen. */
  if (!on) { clearSelection(); return; }
  // Every rendered .rowchk carries a key rowData actually understands
  // (site-level and nested-file rows alike, each side independently since
  // the s-c:/s-l:/ct-c:/ct-l: split) — "All" means all of them, full stop.
  document.querySelectorAll('.rowchk').forEach(b => {
    const k = b.dataset.k || '';
    b.checked = on;
    if (on) selected.add(k); else selected.delete(k);
  });
  updateBulkBar();
}
// Replaces the current selection with just one side — every cloud site AND
// cloud project, or every local folder AND local file, across the whole
// tree — so pushing a renamed-everything-locally naming convention up to
// the cloud (or vice versa) is a two-click "select side, then Sync" instead
// of hand-picking rows one at a time.
function selectAllSide(side) {
  /* Pressing the side that is already the whole selection takes it off again.
     The menu marks that side as on, so the second press means "off" - without
     it the only way back from "Select cloud side" was a different control. */
  const sh = selectionShape();
  if (sh.active === side) { clearSelection(); return; }
  //: The menu marks a side with no rows as unavailable; say why if it is
  //: pressed anyway, rather than emptying the selection and selecting nothing.
  if (!sh[side]) {
    toast('There are no ' + side + ' rows in this list to select', 'info');
    return;
  }
  //: Replace, not add to: a row that is ticked but not drawn (inside a site
  //: that is collapsed) would otherwise ride along in a "cloud side" selection
  //: that now also held local rows, and the count would be wrong.
  selected.clear();
  lastChkIndex = null;
  document.querySelectorAll('.rowchk').forEach(b => {
    const k = b.dataset.k || '';
    const d = rowData[k];
    const on = !!(d && d.kind === side);
    b.checked = on;
    if (on) selected.add(k);
  });
  updateBulkBar();
}
/* What is ticked, as the Select menu describes it. `active` names the
   selection when it is exactly one thing the menu offers - everything drawn,
   or the whole of one side - and is '' for any other selection (some rows, a
   hand-picked few, or ticks that are not on screen). The menu reads this so
   that what it shows cannot disagree with what the bulk bar will act on. */
function selectionShape() {
  const boxes = Array.from(document.querySelectorAll('.rowchk'));
  const s = { total: boxes.length, ticked: 0, cloud: 0, cloudTicked: 0,
              local: 0, localTicked: 0, held: selected.size, active: '' };
  boxes.forEach(b => {
    const d = rowData[b.dataset.k || ''];
    const on = selected.has(b.dataset.k || '');
    if (on) s.ticked++;
    if (d && d.kind === 'cloud') { s.cloud++; if (on) s.cloudTicked++; }
    if (d && d.kind === 'local') { s.local++; if (on) s.localTicked++; }
  });
  //: `held` counts every selected key, drawn or not. A selection that holds
  //: more than the drawn rows is not "everything" or "one side".
  const exact = s.held === s.ticked;
  if (exact && s.total > 0 && s.ticked === s.total) s.active = 'all';
  else if (exact && s.cloud > 0 && s.cloudTicked === s.cloud && s.ticked === s.cloudTicked) s.active = 'cloud';
  else if (exact && s.local > 0 && s.localTicked === s.local && s.ticked === s.localTicked) s.active = 'local';
  return s;
}
function refreshSelAll() {
  const sa = document.getElementById('selAll');
  const sh = selectionShape();
  if (sa) {
    sa.checked = sh.active === 'all';
    //: A selection of part of the list shows the dash, so the box never reads
    //: as "nothing selected" over a list with ticks in it.
    sa.indeterminate = sh.held > 0 && sh.active !== 'all';
  }
  [['cloud', 'selSideCloud'], ['local', 'selSideLocal']].forEach(([side, id]) => {
    const btn = document.getElementById(id); if (!btn) return;
    const has = sh[side] > 0;
    btn.classList.toggle('is-active', sh.active === side);
    btn.classList.toggle('is-disabled', !has);
    btn.setAttribute('aria-pressed', sh.active === side ? 'true' : 'false');
    btn.setAttribute('aria-disabled', has ? 'false' : 'true');
  });
  const none = document.getElementById('selNone');
  if (none) {
    none.classList.toggle('is-disabled', sh.held === 0);
    none.setAttribute('aria-disabled', sh.held === 0 ? 'true' : 'false');
  }
}
/* A <details> menu stays open after a click, leaving it covering the row the
   action just ran on. Close it on any activation inside, and on a click
   anywhere else. Escape closes them all. That is the main menu (`.wd-menu`)
   and every row's action menu (`details.row-menu`); the row menus were left
   out and stayed open until the same summary was clicked again. */
const OPEN_MENUS = '.wd-menu[open], details.row-menu[open]';
document.addEventListener('click', (ev) => {
  const inside = ev.target.closest ? ev.target.closest('.wd-menu, details.row-menu') : null;
  document.querySelectorAll(OPEN_MENUS).forEach(m => {
    if (m !== inside) m.open = false;
  });
  if (inside && ev.target.closest('.wd-menu-item, .row-menu-item')) {
    setTimeout(() => { inside.open = false; }, 0);
  }
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    document.querySelectorAll(OPEN_MENUS).forEach(m => { m.open = false; });
  }
});

function clearSelection() {
  selected.clear();
  lastChkIndex = null;
  document.querySelectorAll('.rowchk').forEach(b => { b.checked = false; });
  const sa = document.getElementById('selAll'); if (sa) sa.checked = false;
  updateBulkBar();
}
/* Why a selected file has nothing to move, in words about that file. The
   standing text asked for "matched rows" over a matched row he had just
   ticked. Empty when the selection holds no file pair. `typeof` for the probes
   that slice the bulk bar out on its own. */
function _whyNothingToCopy(items, dir) {
  if (typeof compareResultFor !== 'function') return '';
  const files = items.filter(d => d.kind === 'pair'
    && /\.esx$/i.test(String(d.localPath || '')));
  if (!files.length) return '';
  //: A rename is the usual reason these are ticked, and every sentence here is
  //: about contents - so say where the names are dealt with.
  const named = files.some(d =>
    String(d.localName || '').trim() !== String(d.cloudName || '').trim());
  const say = (why) => named
    ? why + ' To change only the names, use Copy local names to cloud… or '
      + 'Copy cloud names to local….'
    : why;
  const button = dir === 'to-cloud' ? 'Local → Cloud' : 'Cloud → Local';
  const found = files.map(d => ({ d, cmp: compareResultFor({
    cloud: { id: d.cloudId, mtime: d.cloudMtime },
    local: { path: d.localPath, mtime: d.localMtime },
    comparison: d.comparison || null }) }));
  if (dir === 'to-cloud') {
    const theirs = found.find(f => !iOwn({ owner: f.d.cloudOwner }));
    if (theirs) return ownershipBlock({ owner: theirs.d.cloudOwner });
  }
  if (found.some(f => !f.d.staleness && !f.cmp)) {
    return say('The saved dates match, so neither copy is marked newer. Press Check '
      + 'differences first: if the contents differ, ' + button + ' becomes available.');
  }
  if (found.every(f => f.cmp && !f.cmp.designDiffers)) {
    return say('Checked: the contents match, so there is nothing to copy.');
  }
  if (found.some(f => !PUSHABLE_MATCH_TYPES.has(f.d.matchType))) {
    return say('This pair was matched by guesswork. Use Confirm this pair on the row first.');
  }
  return '';
}

function updateBulkBar() {
  const n = selected.size;
  document.getElementById('selCount').textContent = n ? n + ' selected' : '';
  //: Whatever changed the selection, the Select menu follows it. `typeof` for
  //: the probes that slice this function out on its own.
  if (typeof refreshSelAll === 'function') refreshSelAll();

  /* The selection bar is not there until there is a selection. Half the old
     toolbar only meant anything with something ticked, and it was the half
     whose width pushed everything else off a laptop screen. */
  const selBar = document.getElementById('selectionBar');
  if (selBar) selBar.hidden = n === 0;

  let deletableCount = 0, movableCount = 0, localFolderCount = 0;
  let verifyableCount = 0;
  const verifyablePairIds = new Set();
  //: Matched rows in the selection - what `bulkReconcile` can offer
  //: to examine. Whether a pair is actually reconcilable is decided
  //: by comparing contents, which the preview does.
  let pairCount = 0;

  const ownedCloudIds = new Set();
  const ownedCloudNames = new Map();
  const notMineToShare = new Map();
  //: Offered, but not confirmed as his - see the split below.
  const unprovenToShare = new Map();
  const myEmail = ((data && data.currentUser) || '').toLowerCase();
  /* Pairs are counted from what the actions will act on. Every matched row
     now gives each side its own checkbox (`s-c:`/`s-l:`, `ct-c:`/`ct-l:`),
     whose rows are kind cloud or local, so counting `kind === 'pair'` over
     the raw keys found none: "Make matching pairs agree…" was always off,
     and Verify was off on the Flat tab. `selectedSyncItems` resolves either
     side to its pair, and `bulkReconcile` and `bulkVerifyNameMatches` read
     the same list, so the count and the action cannot disagree. */
  const syncItems = selectedSyncItems();
  syncItems.forEach(d => {
    if (!isFilePairItem(d)) return;
    pairCount++;
    if (PULLABLE_MATCH_TYPES.has(d.matchType) && !verifyablePairIds.has(d.cloudId)) {
      verifyablePairIds.add(d.cloudId);
      verifyableCount++;
    }
  });
  //: Cloud projects in the selection that a colleague owns, left out of
  //: Delete and Move the way the row menu refuses them - by name, not quietly.
  const notMineToChange = _selectedNotMine();
  selected.forEach(k => {
    const d = rowData[k]; if (!d) return;

    const isTreeChild = k.startsWith('ct:');
    if (d.kind === 'pair') {
      localFolderCount++;
      if (currentTab === 'projects' || isTreeChild) deletableCount++;
    }

    const cloudIdOfRow = d.cloudId || (d.kind === 'cloud' ? d.id : null);
    //: Only a project is shared; a site row is kind cloud too, and its id
    //: handed to the share call is a project id that does not exist.
    if ((d.kind === 'pair' || d.kind === 'cloud') && cloudIdOfRow && isProjectSyncItem(d)) {
      const state = ownershipOf({ owner: d.cloudOwner });
      //: A pair row carries `cloudName`; a cloud side carries `name`.
      const rowName = d.cloudName || d.name || d.localName || cloudIdOfRow;
      if (state !== 'theirs') {
        ownedCloudIds.add(cloudIdOfRow);
        //: The name as well as the id, so the share dialog can list what it
        //: is about to act on. He reaches it from a filtered selection made
        //: several steps earlier and should not have to remember.
        ownedCloudNames.set(cloudIdOfRow, rowName);
        /* Kept apart from the proven ones so the dialog can be honest about
           which is which. It is still offered: an empty owner field is the
           ordinary state of a project nobody has shared, and reading it as
           somebody else's is what withheld thirty of his own projects. */
        if (state === 'unknown') unprovenToShare.set(cloudIdOfRow, rowName);
      } else {
        /* Someone else's, and it is dropped from the selection here rather
           than refused by Ekahau later. Dropping it silently is the half
           that was wrong: fifteen selected became "Sharing 12 projects" with
           nothing to account for the other three. */
        notMineToShare.set(cloudIdOfRow,
          { name: rowName, owner: d.cloudOwner || '' });
      }
    }
    if (d.kind === 'local' || (d.kind === 'cloud' && !_projectNotMine(d))) deletableCount++;
    if (d.kind === 'local') localFolderCount++;
    /* A project, on whichever tab it was selected from. This used to require
       the Projects tab, which hid "Move to site…" entirely on the Sites tab -
       where the nested .esx rows live and where you would naturally select a
       handful of files to move. The tab was standing in for "is this a
       project", because a site row and a project row are both kind 'cloud';
       isProjectSyncItem is that question asked directly, so a site can never
       be handed to assign_to_site as though it were a project. */
    if (movableSidesOf(d).length) movableCount++;

  });
  const planToLocal = syncPlan(syncItems, 'to-local');
  const planToCloud = syncPlan(syncItems, 'to-cloud');
  /* Why a bulk button is off has to reach him, and until now none of it did.

     The old version set `el.disabled = true` and stashed the reason in
     `el.dataset.disabledTitle` - which nothing in this file, in the CSS or in
     the tooltip delegation ever read. Six carefully written explanations, none
     of them rendered anywhere. A disabled button emits no pointer events
     either, so even `title` would not have shown; the greyed button was the
     entire message.

     So the button stays enabled to the DOM and is disabled by class and
     aria-disabled instead. It greys the same way, screen readers still
     announce it as unavailable, and it can be hovered and clicked - which is
     what makes the reason reachable. _wireDisabledBulkReasons catches the
     click and says what to select. */
  const setBtn = (id, tabVisible, enabled, disabledTitle, tooltip) => {
    const el = document.getElementById(id); if (!el) return;
    if (el.dataset.baseTitle === undefined) el.dataset.baseTitle = el.title || '';
    el.style.display = tabVisible ? '' : 'none';
    el.disabled = false;
    el.setAttribute('aria-disabled', enabled ? 'false' : 'true');
    el.classList.toggle('is-disabled', !enabled);
    el.title = enabled
      ? (tooltip || el.dataset.baseTitle)
      : (disabledTitle || el.dataset.baseTitle);
  };
  const syncFromTip = currentTab === 'projects'
    ? 'Local → Cloud: renames matched cloud projects to the local name, and uploads local-only .esx files to Ekahau Cloud'
    : 'Local → Cloud: renames matched cloud sites, and creates a cloud site for any local-only site, moving the .esx files inside it up with it';
  const syncToTip = currentTab === 'projects'
    ? 'Cloud → Local: renames matched local files to the cloud name, and downloads cloud-only projects as .esx files'
    : 'Cloud → Local: renames matched local folders, and creates a local folder for any cloud-only site, downloading the projects inside it';
  const whyDown = planToLocal.total ? '' : _whyNothingToCopy(syncItems, 'to-local');
  const whyUp = planToCloud.total ? '' : _whyNothingToCopy(syncItems, 'to-cloud');
  setBtn('bulkSyncTo', true, planToLocal.total > 0,
    whyDown ? whyDown : currentTab === 'sites'
      ? 'Sync → needs matched sites, or cloud-only sites to create locally'
      : 'Sync → needs matched rows, cloud-only projects, or a cloud-only site',
    syncToTip);
  setBtn('bulkSyncFrom', true, planToCloud.total > 0,
    whyUp ? whyUp : currentTab === 'sites'
      ? 'Sync ← needs matched sites, or local-only sites to create in the cloud'
      : 'Sync ← needs matched rows, local-only .esx files, or a local-only site',
    syncFromTip);
  /* Any matched pair can be offered - whether it is reconcilable is settled
     by comparing the contents, which is the preview's job and cannot be
     known from the row. Gating this on the *rows* would mean gating it on
     what has already been compared in this page session, and the whole
     point is that the answer no longer has to live in the page. */
  setBtn('bulkReconcileBtn', true, pairCount > 0,
    'Select one or more matched rows first',
    pairCount > 0
      ? `Check ${pairCount} selected pair${pairCount === 1 ? '' : 's'} and, where the contents are identical, write the cloud's name and date into your local file so they agree`
      : undefined);
  //: Cloud projects with no local copy, whoever owns them - reading is not
  //: gated on ownership. A matched pair is Sync's, not this button's.
  const downloadableCount = syncItems.filter(
    d => d.kind === 'cloud' && isProjectSyncItem(d)).length;
  setBtn('bulkDownloadBtn', true, downloadableCount > 0,
    syncItems.some(isFilePairItem)
      ? 'These already have a local copy - use Sync to refresh them. Select cloud projects with no local copy to download.'
      : 'Select one or more cloud projects to download',
    downloadableCount > 0
      ? `Download ${downloadableCount} selected cloud project${downloadableCount === 1 ? '' : 's'} as .esx files into a local folder you choose. Works on projects somebody else owns.`
      : undefined);
  setBtn('bulkVerifyBtn', true, verifyableCount > 0, pairCount > 0
    ? 'These were paired by guesswork - confirm a pair on its row before overwriting a file with it'
    : 'Select one or more matched rows to download the cloud copy over your local file');
  setBtn('bulkShareBtn', true, ownedCloudIds.size > 0,
    'Select one or more cloud projects you own — Ekahau only lets the owner add shares',
    ownedCloudIds.size > 0
      ? `Share ${ownedCloudIds.size} project${ownedCloudIds.size === 1 ? '' : 's'} with people or your Sharing Group in one action`
      : undefined);

  window._bulkShareOwnedIds = Array.from(ownedCloudIds);
  window._bulkShareOwned = Array.from(ownedCloudIds).map(
    id => ({ id: id, name: ownedCloudNames.get(id) || id }));
  window._bulkShareNotMine = Array.from(notMineToShare.entries()).map(
    ([id, v]) => ({ id: id, name: v.name, owner: v.owner }));
  window._bulkShareUnproven = Array.from(unprovenToShare.entries()).map(
    ([id, name]) => ({ id: id, name: name }));
  const notMineWhy = notMineToChange.length
    ? `${notMineToChange.length === 1 ? 'The selected project is' : 'The selected projects are'}`
      + ` owned by someone else. Ekahau only lets the owner change a project.`
    : '';
  setBtn('bulkDeleteBtn', true, deletableCount > 0,
    notMineWhy || 'Bulk delete only works on cloud-only or local-only rows');
  //: Offered only where a selected pair's two names differ. `typeof` for the
  //: probes that slice the bulk bar out on its own.
  if (typeof nameCopyPlan === 'function') {
    const up = nameCopyPlan(syncItems, 'to-cloud');
    const down = nameCopyPlan(syncItems, 'to-local');
    const files = (k) => k + (k === 1 ? ' selected name' : ' selected names');
    setBtn('bulkNamesToCloudBtn', down.ready.length > 0, up.ready.length > 0,
      up.ready.length ? '' : _nameCopyRefusals(up, true),
      'Rename in Ekahau Cloud to match your local names - ' + files(up.ready.length)
      + '. You see both names before anything changes.');
    setBtn('bulkNamesToLocalBtn', down.ready.length > 0, down.ready.length > 0, '',
      'Rename your local files and folders to match the cloud - '
      + files(down.ready.length) + '. You see both names before anything changes.');
  }
  setBtn('compareBtn', currentTab === 'sites', localFolderCount >= 2, 'Select 2+ local folders to compare');
  setBtn('bulkMoveBtn', true, movableCount > 0,
    notMineWhy || 'Select cloud projects or local .esx files first');
}

function isProjectSyncItem(d) {
  return !!d && (currentTab === 'projects' || d.entityKind === 'projects');
}

/* A matched project: its local side is an .esx. A matched site is kind
   'pair' as well, and its local side is a folder. */
function isFilePairItem(d) {
  return !!d && d.kind === 'pair' && !!d.cloudId
    && /\.esx$/i.test(String(d.localPath || ''));
}

/* A cloud project in the selection that somebody else owns. The row menu
   refuses Move and Delete on one (`ownershipBlock`); the bulk actions ask the
   same fact, not the owner filter. A site is not gated, as on the row. */
function _projectNotMine(d) {
  return !!d && (d.kind === 'cloud' || d.kind === 'pair') && isProjectSyncItem(d)
    && ownershipOf({ owner: d.cloudOwner }) === 'theirs';
}

/* Those projects, once each, with who owns them - for saying what was left
   out. */
function _selectedNotMine() {
  const seen = new Map();
  selected.forEach(k => {
    const d = rowData[k];
    if (!_projectNotMine(d)) return;
    const id = d.cloudId || d.id;
    if (!seen.has(id)) {
      seen.set(id, { id, name: d.cloudName || d.name || id, owner: d.cloudOwner || '' });
    }
  });
  return [...seen.values()];
}

function _notMineSentence(list, verb) {
  return `${list.length} project${list.length === 1 ? ' was' : 's were'} left out`
    + ` — Ekahau only lets a project's owner ${verb} it: `
    + list.map(x => `${x.name}${x.owner ? ' (' + x.owner + ')' : ''}`).join(', ') + '.';
}

/* Which sides of a selected row can be moved into a site.

   The count and the action both used to ask
   `d.kind === 'cloud' || (d.kind === 'local' && !d.isDir)` - which covers
   every row shape except a matched pair. On the **Projects** tab a matched
   project is a single `pair` row, so "Move to site..." was dead for exactly
   the files the everyday workflow produces: design locally, push up, and the
   two sides match from then on. It worked on the Sites tab only because the
   tree gives each side of a nested pair its own checkbox key (`ct-c:` /
   `ct-l:`) and those rows are plain cloud/local, which is why the feature
   tested fine and still could not be used where it was reached for.

   A pair yields both of its sides, because moving one and not the other would
   file the cloud project under one site and leave the .esx in another folder -
   the pair survives the move only if both ends go. The `.esx` test is what
   keeps a matched *site* out: a site pair's local side is a folder, and
   `assign_to_site` must never be handed one. Same idiom as `isFilePair`. */
function movableSidesOf(d) {
  if (!d || !isProjectSyncItem(d)) return [];
  //: A colleague's project cannot be moved; a pair is left whole rather than
  //: moving its local end alone, which would split it across two sites.
  if (_projectNotMine(d)) return [];
  if (d.kind === 'cloud') {
    return [{ kind: 'cloud', id: d.id, name: d.name, size: d.size, owner: d.owner }];
  }
  if (d.kind === 'local') {
    return d.isDir ? []
      : [{ kind: 'local', path: d.path, name: d.name, size: d.size, owner: d.owner }];
  }
  if (d.kind === 'pair' && /\.esx$/i.test(String(d.localPath || ''))) {
    return [
      { kind: 'cloud', id: d.cloudId, name: d.cloudName, owner: d.cloudOwner },
      { kind: 'local', path: d.localPath, name: d.localName },
    ];
  }
  return [];
}

/* What a Sync in this direction would actually do, given a selection.

   The bulk bar and the Sync action both ask this, because the last two faults
   in this file were a control disagreeing with the thing behind it: the "Cloud
   newer" badge that had no handler, and this one - selecting local sites left
   both Sync buttons dead while bulkSync was perfectly willing to create them.
   Two readings of one question is the bug, so there is one reading now. */
/* What "sync" means here.

   It used to mean reconciling *presence*: matched pairs got their names made
   to agree, and orphans got copied to the side that lacked them. Nothing moved
   *content*. So selecting three files that the badge said were newer on cloud
   and pressing Sync renamed three things and left three stale files on disk -
   the word promised something the feature did not do.

   A matched pair whose two sides differ in age is now a content transfer, in
   the direction of the newer side, and it is planned per file so the confirm
   can show which way each one goes.

   Only cloud-to-local is implemented. Sending a local file up to an existing
   cloud project is not something the API client can do yet: the upload flow
   creates a new project rather than replacing one in place. Rather than
   quietly leave those out of the count, they are collected separately and
   named in the confirm as skipped, with the reason. */
function syncPlan(items, dir) {
  const allPairs = items.filter(d => d.kind === 'pair');

  /* A matched *site* is also kind 'pair', and its local side is a folder.
     verify_replace_local would be handed a directory path. Content transfer
     applies to a file, so that is what is tested for rather than the tab or
     the entity kind - a site row can never satisfy it. */
  const isFilePair = (d) => d.kind === 'pair'
    && /\.esx$/i.test(String(d.localPath || ''));

  /* The same two questions the row asks, asked here.

     They were not, and the two halves of the tool disagreed in both
     directions:

     * **A push the row offers, the planner called blocked.** `syncPlan` tested
       only `staleness === 'local_newer'` and never looked at `matchType`, so a
       pair carrying Ekahau's own id - the pair whose row draws a working
       "Local newer · replace cloud" button - came back as `total: 0,
       blockedPushes: 1`. That is the second half of his report: "I hit the
       checkbox and I can't sync it either."

     * **A pull the row refuses, the planner performed.** `canPullFromCloud`
       requires `PULLABLE_MATCH_TYPES`, so the row will not bring a cloud copy
       down over a local file on a pairing WD merely guessed at. The planner
       had no such test, so ticking that row and pressing Sync overwrote it.
       Nothing is copied aside, so the local file was simply gone - and even
       where the cloud still holds it, the permissive side of a disagreement
       about overwriting his work is the wrong side to be on.

     One predicate each, shared with the row, so there is one answer to "may
     this pair move in this direction" rather than two. */
  const mayPull = (d) => isFilePair(d) && PULLABLE_MATCH_TYPES.has(d.matchType);
  /* Ownership too, because `canPushToCloud` asks it and this is supposed to be
     the same question. A push replaces the cloud project by uploading a new
     one and deleting the old, and Ekahau will not let anyone delete a project
     they do not own - so without this the planner queued a colleague's project,
     uploaded a duplicate into the shared account and then took a 403 on the
     delete. The row has always drawn that as unavailable. */
  const mayPush = (d) => isFilePair(d) && PUSHABLE_MATCH_TYPES.has(d.matchType)
                         && iOwn({ owner: d.cloudOwner });

  const stale = (d, which) => isFilePair(d) && d.staleness === which;

  /* The dates agree and a comparison found the contents do not. Neither side is
     newer, so the direction he pressed says which copy to keep. `typeof` for
     the probes that slice this function out on its own. */
  const differs = (d) => {
    if (!isFilePair(d) || d.staleness || typeof compareResultFor !== 'function') return false;
    const cmp = compareResultFor({
      cloud: { id: d.cloudId, mtime: d.cloudMtime },
      local: { path: d.localPath, mtime: d.localMtime },
      comparison: d.comparison || null });
    return !!(cmp && cmp.designDiffers);
  };

  // Content first: a pair that is stale is not merely misnamed.
  const contentPulls = dir === 'to-local'
    ? allPairs.filter(d => (stale(d, 'cloud_newer') || differs(d)) && mayPull(d))
    : [];
  const contentPushes = dir === 'to-cloud'
    ? allPairs.filter(d => (stale(d, 'local_newer') || differs(d)) && mayPush(d))
    : [];

  /* Refused, and reported as refused. Only a guessed pairing reaches these -
     a shared site code or similar wording, where the two names are not even
     the same - and the refusal is the same one the row makes. */
  const blockedPulls = dir === 'to-local'
    ? allPairs.filter(d => stale(d, 'cloud_newer') && !mayPull(d))
    : [];
  const blockedPushes = dir === 'to-cloud'
    ? allPairs.filter(d => stale(d, 'local_newer') && !mayPush(d))
    : [];

  /* Newer on the side this run is not writing to. Not refused - Sync never
     replaces a newer file with an older one - and now genuinely a matter of
     running the other direction, which is something he can do. */
  const wrongWay = dir === 'to-local'
    ? allPairs.filter(d => stale(d, 'local_newer'))
    : allPairs.filter(d => stale(d, 'cloud_newer'));

  const moving = new Set([...contentPulls, ...contentPushes,
                          ...blockedPulls, ...blockedPushes, ...wrongWay]);

  /* What is left of the matched rows is the old behaviour: names only.

     Going up, a name is a write to his cloud project, and it had none of the
     guards the content push has. A pairing WD guessed - a shared site code,
     similar wording - renamed the cloud project after whichever local file it
     was guessed against, which is exactly the case where the two are most
     likely not the same project, and in a bulk run nobody reads the row. A
     colleague's project was queued and answered 403. And a pair whose names
     already agree was sent anyway: a no-op to the name, but Ekahau stamps a
     new modified date on every rename, so the row came back "cloud newer".

     Coming down is untouched: a local rename is recoverable and takes nothing
     from anyone else. */
  const named = allPairs.filter(d => !moving.has(d));
  const namesAgree = (d) =>
    (d.localName || '').trim() === (d.cloudName || '').trim();
  const renameRefusal = (d) => {
    if (dir !== 'to-cloud') return '';
    if (!PUSHABLE_MATCH_TYPES.has(d.matchType)) return 'guessed';
    if (d.entityKind !== 'sites' && !iOwn({ owner: d.cloudOwner })) return 'not-mine';
    return '';
  };
  //: Both directions. Coming down, a pair whose names agreed lit `Cloud → Local`
  //: for a rename to the name it already had.
  const unchanged = named.filter(namesAgree);
  const pairs = named.filter(d => !unchanged.includes(d) && !renameRefusal(d));
  const blockedRenames = named
    .filter(d => !unchanged.includes(d) && renameRefusal(d))
    .map(d => Object.assign({}, d, { refusal: renameRefusal(d) }));

  const uploads = dir === 'to-cloud'
    ? items.filter(d => isProjectSyncItem(d) && d.kind === 'local' && !d.isDir)
    : [];
  const downloads = dir === 'to-local'
    ? items.filter(d => isProjectSyncItem(d) && d.kind === 'cloud')
    : [];
  const handled = new Set([...allPairs, ...uploads, ...downloads]);
  // A whole site with no counterpart: create it on the other side and carry
  // the files already inside it across in the same action. Selecting the site
  // is enough - its children come with it.
  const wantKind = dir === 'to-cloud' ? 'local' : 'cloud';
  const siteCreates = items.filter(d => !handled.has(d) && d.kind === wantKind && d.children);
  const creating = new Set(siteCreates);
  const skipped = items.filter(d => !handled.has(d) && !creating.has(d))
    .concat(unchanged);
  return {
    pairs: pairs, uploads: uploads, downloads: downloads,
    contentPulls: contentPulls, contentPushes: contentPushes,
    blockedPushes: blockedPushes, blockedPulls: blockedPulls,
    blockedRenames: blockedRenames,
    wrongWay: wrongWay,
    siteCreates: siteCreates, skipped: skipped,
    total: pairs.length + uploads.length + downloads.length
         + contentPulls.length + contentPushes.length + siteCreates.length,
  };
}

/* The cloud renames a Local → Cloud run leaves out, named, with the remedy
   for each reason - they differ, so they are not one sentence. `plain` drops
   the markup for a toast. */
function _blockedRenamesSentence(list, plain) {
  const b = (t) => plain ? t : '<b>' + t + '</b>';
  const nameOf = (d) => plain ? (d.localName || d.cloudName || '')
                              : e(d.localName || d.cloudName || '');
  const guessed = list.filter(d => d.refusal === 'guessed');
  const notMine = list.filter(d => d.refusal === 'not-mine');
  const parts = [];
  if (guessed.length) {
    parts.push(b(guessed.length + ' cloud name' + (guessed.length === 1 ? ' is' : 's are')
      + ' not changed') + ' because the pairing was guessed from a site code or'
      + ' similar wording: ' + guessed.map(nameOf).join(', ') + '. Use '
      + b('Copy local names to cloud…') + ' to see both names and rename the ones'
      + ' that are the same project.');
  }
  if (notMine.length) {
    parts.push(b(notMine.length + ' cloud project' + (notMine.length === 1 ? ' belongs' : 's belong')
      + ' to somebody else') + ' and Ekahau lets only the owner rename '
      + (notMine.length === 1 ? 'it' : 'them') + ': '
      + notMine.map(nameOf).join(', ') + '.');
  }
  return parts.join(' ');
}

function selectedSyncItems() {
  const byIdentity = new Map();
  [...selected].forEach(k => {
    let d = rowData[k];
    if (!d) return;
    if (k.startsWith('ct-c:')) {
      d = rowData['ct:' + k.slice('ct-c:'.length)] || d;
    } else if (k.startsWith('ct-l:')) {
      const localPath = d.path;
      d = Object.entries(rowData)
        .filter(([rk]) => rk.startsWith('ct:'))
        .map(([, rd]) => rd)
        .find(rd => rd.kind === 'pair' && rd.localPath === localPath) || d;
    } else if (k.startsWith('s-c:')) {
      d = rowData['p:' + k.slice('s-c:'.length)] || d;
    } else if (k.startsWith('s-l:')) {
      const localPath = d.path;
      d = Object.entries(rowData)
        .filter(([rk]) => rk.startsWith('p:'))
        .map(([, rd]) => rd)
        .find(rd => rd.kind === 'pair' && rd.localPath === localPath) || d;
    }
    const identity = d.kind === 'pair' ? `pair:${d.cloudId}`
      : d.kind === 'cloud' ? `cloud:${d.id}` : `local:${d.path}`;
    byIdentity.set(identity, d);
  });
  return [...byIdentity.values()];
}

async function bulkSync(dir) {
  const items = selectedSyncItems();
  const plan = syncPlan(items, dir);
  const pairs = plan.pairs;
  const uploads = plan.uploads;
  const downloads = plan.downloads;
  const siteCreates = plan.siteCreates;
  const contentPulls = plan.contentPulls;
  const contentPushes = plan.contentPushes || [];
  const blockedPushes = plan.blockedPushes || [];
  const blockedPulls = plan.blockedPulls || [];
  const blockedRenames = plan.blockedRenames || [];
  const wrongWay = plan.wrongWay || [];
  const stillSkipped = plan.skipped;

  if (!plan.total && blockedRenames.length) {
    toast(_blockedRenamesSentence(blockedRenames, true), 'info');
    return;
  }
  if (!plan.total) {
    toast(dir === 'to-cloud'
      ? 'Select matched rows or local-only .esx files first'
      : 'Select matched rows or cloud-only projects first', 'info');
    return;
  }

  const createdFileCount = siteCreates.reduce((n, d) => {
    const kids = dir === 'to-cloud' ? (d.children.localOnly || []) : (d.children.cloudOnly || []);
    return n + kids.length;
  }, 0);
  const parts = [];
  //: A content move with no date difference is one a comparison found.
  const newerPulls = contentPulls.filter(d => d.staleness);
  const newerPushes = contentPushes.filter(d => d.staleness);
  const samePulls = contentPulls.length - newerPulls.length;
  const samePushes = contentPushes.length - newerPushes.length;
  if (newerPulls.length) parts.push(`Sync <b>${newerPulls.length}</b> file${newerPulls.length === 1 ? '' : 's'} — the newer cloud copy replaces the older local one`);
  if (samePulls) parts.push(`Replace <b>${samePulls}</b> local file${samePulls === 1 ? '' : 's'} with the cloud copy — the contents differ and the saved dates match`);
  if (newerPushes.length) parts.push(`Send <b>${newerPushes.length}</b> newer local file${newerPushes.length === 1 ? '' : 's'} up — each replaces its cloud project`);
  if (samePushes) parts.push(`Send <b>${samePushes}</b> local file${samePushes === 1 ? '' : 's'} up — the contents differ and the saved dates match; each replaces its cloud project`);
  const pullRenames = contentPulls.filter(d => (d.cloudName || '').trim()
    && (d.localName || '').trim() !== (d.cloudName || '').trim());
  if (pullRenames.length) parts.push(`Rename <b>${pullRenames.length}</b> of those local files to match ${pullRenames.length === 1 ? 'its' : 'their'} cloud name${pullRenames.length === 1 ? '' : 's'}`);
  if (pairs.length) parts.push(`Rename <b>${pairs.length}</b> matched item${pairs.length === 1 ? '' : 's'}`);
  if (uploads.length) parts.push(`Upload <b>${uploads.length}</b> local .esx file${uploads.length === 1 ? '' : 's'} to Ekahau Cloud`);
  if (downloads.length) {
    //: A project in no site has no folder to follow; where it goes is asked
    //: after this, with the paths shown, rather than a folder per project
    //: being invented for it.
    const unsited = downloads.filter(d => !d.siteName).length;
    parts.push(`Download <b>${downloads.length}</b> cloud project${downloads.length === 1 ? '' : 's'}`
      + (unsited
          ? ` — ${unsited === downloads.length ? 'you choose' : 'for the ' + unsited + ' with no site, you choose'} the local folder next`
          : ''));
  }
  if (siteCreates.length) {
    const noun = dir === 'to-cloud' ? 'cloud site' : 'local folder';
    const fileNote = createdFileCount
      ? ` and move <b>${createdFileCount}</b> file${createdFileCount === 1 ? '' : 's'} into ${siteCreates.length === 1 ? 'it' : 'them'}`
      : '';
    parts.push(`Create <b>${siteCreates.length}</b> new ${noun}${siteCreates.length === 1 ? '' : 's'}${fileNote}`);
  }
  let body = `<ul>${parts.map(t => `<li>${t}</li>`).join('')}</ul>`;

  /* Overwriting a file is not a line item in a summary. Whatever is about to
     be replaced gets named here with both dates, so "3 files" is something you
     can actually check before it happens rather than after. */
  if (contentPulls.length) {
    const rows = contentPulls.map(d => `
      <tr>
        <td class="sync-plan-name">${e(d.cloudName || d.localName || '')}</td>
        <td class="sync-plan-dir">&#11015; cloud &rarr; local</td>
        <td class="sync-plan-when">cloud ${e(fmtRelDate(d.cloudMtime))}<br>
          <span class="sub">local ${e(fmtRelDate(d.localMtime))}</span>
          ${d.staleness ? '' : '<br><span class="sub">same date, contents differ</span>'}</td>
      </tr>`).join('');
    body += `
      <p class="sync-plan-lead">${samePulls
        ? 'Each local file below is replaced by its cloud copy:'
        : 'Sync — each of these takes the newer side:'}</p>
      ${samePulls ? '<p class="sub warn">Anything changed only in a local file marked <b>same date</b> is lost.</p>' : ''}
      <div class="sync-plan-wrap"><table class="sync-plan">
        <thead><tr><th>File</th><th>Direction</th><th>Last saved</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
      <p class="sub">Each local file is replaced by the copy Ekahau is
        holding, which stays on the cloud afterwards. No separate copy is kept
        on disk.</p>
      <p class="sub">${contentPulls.filter(d => d.differenceKind === 'renamed').length} of these differ only by a <b>rename</b> — the name inside your local file is the old one and no design change was detected. Those are the low-risk ones.</p>
      <p class="sub warn"><b>Two dates cannot tell you whether both sides
        changed.</b> If you edited one of these locally since it last matched
        the cloud, "cloud is newer" and "we both changed it" look identical
        from here, and your local edit is replaced rather than merged.
        <b>Compare first</b> if you are not sure.</p>`;
  }

  /* Going up, named one by one.

     This section used to be an apology: "sending local files up is not part of
     a bulk run ... it is one row at a time and deliberate." The row has done
     it since v2.104.6 and only the planner had not caught up, so the sentence
     was describing a limitation in the code rather than a decision about the
     operation - with six of his files waiting behind it.

     Every cloud project that will be deleted is named here, before he presses
     anything. That is the question the row asks per file, asked once for the
     batch, which is the right place for it: he is looking at the whole list. */
  if (contentPushes.length) {
    const rows = contentPushes.map(d => `
      <tr>
        <td class="sync-plan-name">${e(d.localName || d.cloudName || '')}</td>
        <td class="sync-plan-dir">&#11014; up</td>
        <td class="sync-plan-name">${e(d.cloudName || '')}</td>
        <td class="sync-plan-when">local ${e(fmtRelDate(d.localMtime))}<br>
          <span class="sub">cloud ${e(fmtRelDate(d.cloudMtime))}</span>
          ${d.staleness ? '' : '<br><span class="sub">same date, contents differ</span>'}</td>
      </tr>`).join('');
    body += `
      <p class="sync-plan-lead">Send <b>${contentPushes.length}</b> ${samePushes ? '' : 'newer '}local
        file${contentPushes.length === 1 ? '' : 's'} up:</p>
      <div class="sync-plan-wrap"><table class="sync-plan">
        <thead><tr><th>Your file</th><th>Direction</th><th>Replaces this cloud project</th><th>Last saved</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <p class="sub warn">Each one is uploaded and checked first; the cloud
        project named above is deleted only after that succeeds. <b>A cloud
        delete cannot be undone</b> — read that column before you press Sync.</p>`;
    const unproven = contentPushes.filter(d => !PROVEN_MATCH_TYPES.has(d.matchType));
    if (unproven.length) {
      body += `
      <p class="sub warn"><b>${unproven.length} of these ${unproven.length === 1 ? 'is' : 'are'} paired on ${unproven.length === 1 ? 'its name' : 'their names'}</b> rather than on Ekahau's own id, so the tool cannot prove ${unproven.length === 1 ? 'it is' : 'they are'} the same project:
        ${unproven.map(d => e(d.cloudName || d.localName || '')).join(', ')}.
        Check ${unproven.length === 1 ? 'that name is the one' : 'those names are the ones'} you mean.</p>`;
    }
  }

  /* Refused, and it is the same refusal the row makes. Two reasons reach
     here with two remedies: a project somebody else owns, which nothing on
     this page lifts, and a guessed pairing, which confirming does. */
  if (blockedPushes.length) {
    const namesOf = list => list.map(d => e(d.localName || d.cloudName || '')).join(', ');
    const theirs = blockedPushes.filter(d => !iOwn({ owner: d.cloudOwner }));
    const guessed = blockedPushes.filter(d => !theirs.includes(d));
    if (guessed.length) body += `
      <p class="sub warn"><b>${guessed.length} local file${guessed.length === 1 ? ' is' : 's are'} not sent up:</b>
        ${namesOf(guessed)}. These were paired by guesswork — a shared site code or
        similar wording — so replacing the cloud copy would risk deleting a
        project that was never the counterpart, and that cannot be undone.
        Use <b>Confirm this pair</b> on the row, and ${guessed.length === 1 ? 'it joins' : 'they join'} the run.</p>`;
    if (theirs.length) body += `
      <p class="sub warn"><b>${theirs.length} local file${theirs.length === 1 ? ' is' : 's are'} not sent up:</b>
        ${namesOf(theirs)}. The cloud project belongs to somebody else, and
        Ekahau lets only the owner replace it.</p>`;
  }

  if (blockedPulls.length) {
    const names = blockedPulls
      .map(d => e(d.localName || d.cloudName || '')).join(', ');
    body += `
      <p class="sub warn"><b>${blockedPulls.length} newer cloud cop${blockedPulls.length === 1 ? 'y is' : 'ies are'} not brought down:</b>
        ${names}. Same reason in the other direction — these were paired by
        guesswork, so downloading over your local file could overwrite a
        different project. Use <b>Confirm this pair</b> on the row.</p>`;
  }

  if (blockedRenames.length) {
    body += `<p class="sub warn">${_blockedRenamesSentence(blockedRenames, false)}</p>`;
  }

  /* Newer on the other side. Not refused, and no longer a dead end: the other
     direction is a button away and does the whole batch. */
  if (wrongWay.length) {
    const other = dir === 'to-local' ? 'Local → Cloud' : 'Cloud → Local';
    const which = dir === 'to-local' ? 'newer locally' : 'newer in the cloud';
    body += `
      <p class="sub"><b>${wrongWay.length} file${wrongWay.length === 1 ? ' is' : 's are'} ${which}</b>
        and ${wrongWay.length === 1 ? 'is' : 'are'} left exactly as ${wrongWay.length === 1 ? 'it is' : 'they are'} — Sync never overwrites the newer side.
        Run <b>${other}</b> on the same selection to move
        ${wrongWay.length === 1 ? 'it' : 'them'}.</p>`;
  }

  if (stillSkipped.length) {
    body += `<p class="sub">${stillSkipped.length} selected item${stillSkipped.length === 1 ? '' : 's'} will be skipped (already in sync, or nothing to do in this direction).</p>`;
  }
  const ok = await showConfirmModal('Sync selected items?', body, 'Sync');
  if (!ok) return;
  clearSelection();

  // Every step below fires through opEnqueue so it lands as a card in the
  // bottom-right ops deck immediately -- a silent `await` loop here means
  // the user has zero indication anything is happening until the whole
  // batch finishes and the screen suddenly changes underneath them, which
  // for a bulk cloud operation is a real data-loss risk, not just a UX
  // nitpick.
  /* Content before names. verify_replace_local is the same call the per-row
     arrow makes - it backs the local file up, downloads, and replaces
     atomically, and it refuses on its own if the server says local is newer
     than the listing claimed. Writing a second download path here is how this
     repo grows two implementations of one operation. */
  for (const d of contentPulls) {
    opEnqueue({
      title: `Replacing "${d.localName || d.cloudName}" with the cloud copy`,
      type: 'verify', pollBackend: false, undoable: false,
      run: async () => {
        const r = await pyApi('verify_replace_local', d.cloudId, d.localPath);
        if (r && r.error) {
          _markVerifyFailed(d.cloudId, d.localPath);
          if (r.error === 'local_newer') {
            // The listing said cloud was newer and the server disagrees. It
            // wins - it just re-read both - and nothing was written.
            throw new Error('Skipped — the server says local is newer');
          }
          if (r.error === 'diverged') {
            throw new Error('Skipped — both copies have changed since they were last the same');
          }
          throw new Error(r.error);
        }
        _scheduleOpRefresh();
        return r;
      },
    });
    /* The pull replaces the bytes and keeps the filename - `verify_replace_local`
       ends in os.replace - so a sync that only pulled left every name still
       mismatched and needed a second run to tidy up. Renaming here is the rest
       of the same intention, in the same pass. It is queued separately so a
       rename that cannot land (a name already taken) reports itself without
       calling the download a failure. */
    if ((d.cloudName || '').trim()
        && (d.localName || '').trim() !== (d.cloudName || '').trim()) {
      opEnqueue({
        title: `Renaming local to "${d.cloudName}"`,
        type: 'rename', pollBackend: false, undoable: false,
        run: async () => {
          const r = await pyApi('rename_local', d.localPath, d.cloudName);
          if (r && r.error) throw new Error(r.error);
          _scheduleOpRefresh();
          return r;
        },
      });
    }
  }

  /* Same call the row's button makes, through the same helper, so the two
     paths cannot drift apart again. The confirm has already happened once, in
     the dialog above, where every project it will delete was named. */
  for (const d of contentPushes) {
    _enqueuePushLocalOverCloud(d.cloudId, d.localPath, d.localName, d.cloudName);
  }

  for (const d of pairs) {
    const label = dir === 'to-local'
      ? `Renaming local to "${d.cloudName}"`
      : `Renaming cloud to "${d.localName}"`;
    opEnqueue({
      title: label,
      type: 'rename', undoable: false,
      pollBackend: dir === 'to-cloud' && /\.esx$/i.test(String(d.localPath)),
      run: async (opId) => {
        const r = (dir === 'to-local')
          ? await _copyNameToLocal(d.localPath, d.cloudName)
          : await _copyNameToCloud(d.cloudId, d.localPath, d.localName, opId);
        _scheduleOpRefresh();
        return r;
      },
    });
  }

  // Create the missing sites/folders first (sequential -- each is a real
  // Ekahau Cloud write, and later creates' file-move targets depend on the
  // id/path the previous create returned), then feed whatever was inside
  // them into the same uploads/downloads arrays everything else already
  // selected goes through.
  for (const d of siteCreates) {
    const label = dir === 'to-cloud' ? `Creating cloud site "${d.name}"` : `Creating local folder "${d.name}"`;
    const { promise } = opEnqueue({
      title: label,
      type: 'create', pollBackend: false, undoable: false,
      run: async () => {
        const r = dir === 'to-cloud'
          ? await pyApi('create_site', d.name)
          : await pyApi('create_local_folder', d.name);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
    });
    try {
      const r = await promise;
      if (dir === 'to-cloud') {
        const newSiteId = r.id || r.siteId;
        const alreadyQueued = new Set(uploads.map(x => x.path));
        (d.children.localOnly || []).forEach(f => {
          if (!alreadyQueued.has(f.path)) {
            uploads.push({ path: f.path, name: f.name, siteId: newSiteId });
          }
        });
      } else {
        const folderName = String(r.path || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || d.name;
        const alreadyQueued = new Set(downloads.map(x => x.id));
        (d.children.cloudOnly || []).forEach(c => {
          if (!alreadyQueued.has(c.id)) {
            downloads.push({ id: c.id, name: c.name, siteName: folderName });
          }
        });
      }
    } catch (err) {  }
  }

  for (const d of uploads) {
    opEnqueue({
      title: `Uploading "${d.name}.esx"`,
      type: 'upload', pollBackend: true,

      undoable: false,
      retryFn: async (newId) => pyApi('upload_project', d.path, d.siteId || d.parentSiteId || undefined, newId),
      run: async (opId) => pyApi('upload_project', d.path, d.siteId || d.parentSiteId || undefined, opId),
    });
  }
  const unsitedDownloads = [];
  for (const d of downloads) {
    if (!d.siteName) { unsitedDownloads.push({ id: d.id, name: d.name, siteName: '' }); continue; }
    const destFolder = d.siteName;
    const title = `Downloading "${d.name}.esx" → ${d.siteName}`;
    opEnqueue({
      title,
      type: 'download', pollBackend: true,
      undoable: false,
      retryFn: async (newId) => pyApi('download_project', d.id, destFolder, newId),
      run: async (opId) => pyApi('download_project', d.id, destFolder, opId),
    });
  }
  if (unsitedDownloads.length) await downloadProjects(unsitedDownloads, 0);
}
/* Sync, as the round trip the tool exists for.

   Cloud Manager is not a file browser. A site starts as DWGs, becomes a local
   .esx, goes through PlanTrim and Quick Walls and Ekahau, and ends up in the
   cloud. Local is where the work happens and is also the backup of what the
   cloud holds; the cloud is where the finished thing belongs.

   So this does not ask which direction to move. It looks at each file, works
   out which side is newer, and does that - or nothing at all, when the two
   already agree. There is deliberately no "overwrite everything downward"
   control here, because its safety would depend on the person pressing it
   having reasoned correctly about state the tool already knows.

   What it cannot do, it says. A newer local file is not an anomaly - it is
   the normal result of a day's work, and the tool's job is getting it home.
   Until the upload direction exists those are listed as still needing to go
   up, never quietly counted as done: believing you are in sync when you are
   not is worse than the friction of being told you are not. */
function syncEverythingPlan() {
  const down = [], up = [], upBlocked = [], inSync = [], fresh = [];
  const downBlocked = [], diverged = [], siteRenames = [], othersFresh = [];
  const shortLocal = [], sameDate = [], misnamed = [];
  const seenPair = new Set(), seenCloud = new Set();

  const isFile = (l) => /\.esx$/i.test(String((l && l.path) || ''));

  const takePair = (pr) => {
    if (!pr || !pr.cloud || !pr.local) return;
    const id = pr.cloud.id;
    if (!id || seenPair.has(id)) return;
    seenPair.add(id);
    if (!isFile(pr.local)) return;          // a site is a folder, not a file
    const row = {
      cloudId: id,
      cloudName: pr.cloud.name || '',
      localName: pr.local.name || '',
      localPath: pr.local.path,
      cloudMtime: Number(pr.cloud.mtime) || 0,
      localMtime: Number(pr.local.mtime) || 0,
      /* Without this the whole-account planner could not ask the question the
         row asks, which is how a pair the row happily pushes ended up in a
         list headed "not part of this run". */
      matchType: pr.matchType,
      surveyGaps: Number(pr.local.surveyGaps) || 0,
      //: `typeof` for the probes that slice the planner out on its own.
      unread: typeof pairDataState === 'function'
              && /^(pending|failed)$/.test(pairDataState(pr)),
    };
    //: Why a push is refused, which decides what the dialog can offer.
    const markTheirs = () => { if (!iOwn(pr.cloud)) row.theirs = true; };
    /* Both sides moved since this machine last had them the same, which
       two dates cannot say and a recorded sync point can. It is taken out of
       the run entirely rather than sorted into a direction: copying either
       way discards the other side's work, and the tool has no way to merge
       two `.esx` files. Nothing here picks a winner. */
    if (pr.divergence === 'both_changed') {
      diverged.push(row);
    } else if (pr.staleness === 'cloud_newer') {
      (PULLABLE_MATCH_TYPES.has(pr.matchType) ? down : downBlocked).push(row);
    } else if (pr.staleness === 'local_newer' && row.surveyGaps > 0) {
      /* Newer, and short. Sending it up replaces the cloud project - the copy
         that may still hold the signal and noise samples this file has lost -
         with one that cannot. Not part of the run; named in the dialog. */
      shortLocal.push(row);
    } else if (pr.staleness === 'local_newer') {
      //: Ownership as well as match type - see the note on `mayPush`. A push
      //: ends in a cloud delete, and Ekahau refuses that to anyone but the
      //: owner, so an unowned pair belongs in the blocked list the dialog
      //: shows rather than in the run.
      markTheirs();
      (PUSHABLE_MATCH_TYPES.has(pr.matchType) && iOwn(pr.cloud) ? up : upBlocked).push(row);
    } else if (row.surveyGaps > 0 && PULLABLE_MATCH_TYPES.has(pr.matchType)) {
      /* In step by date, short by content. The dates cannot see it, so this
         is the pair a date-only plan reported as already matching. */
      down.push(row);
    } else if (typeof compareResultFor === 'function'
               && (compareResultFor(pr) || {}).designDiffers) {
      /* Checked and different, with the same saved date. Sync picks the newer
         side and there is none, so it is named rather than counted as done. */
      sameDate.push(row);
    } else {
      inSync.push(row);
      //: In step by date and still named differently. A run moves contents, so
      //: it is not settled by one and must not be reported as matching.
      if (row.localName.trim() !== row.cloudName.trim()) misnamed.push(row);
    }
  };

  const takeCloud = (c, siteName) => {
    if (!c || !c.id || seenCloud.has(c.id)) return;
    seenCloud.add(c.id);
    const row = { id: c.id, name: c.name || '', owner: c.owner || '',
                  siteName: siteName || c.siteFolder || c.siteName || '' };
    /* A sync is of your own work. A cloud project that is provably someone
       else's is counted and named as left out, never put in the run -
       `iOwn` is false only for that, so an unrecorded owner stays in, as
       `ownershipOf` explains. */
    (iOwn(c) ? fresh : othersFresh).push(row);
  };

  const walkKids = (kids, siteName) => {
    if (!kids) return;
    (kids.matched || []).forEach(takePair);
    (kids.cloudOnly || []).forEach(c => takeCloud(c, siteName));
  };

  /* A folder renamed in Explorer or Finder. `takePair` skips folders, and
     until this nothing else looked at them - so after a rename, Sync
     everything said "Local and cloud already match" with the site still
     wearing its old name. "it spots the differences but you can't upload to
     the cloud." Local is where the work happens, so the folder's name is the
     one that goes up; the dialog shows both names before anything is sent. */
  const takeSiteName = (pr) => {
    if (!pr || !pr.cloud || !pr.local || !pr.cloud.id) return;
    if (isFile(pr.local) || !pr.namesDiffer) return;
    const localName = String(pr.local.name || '').trim();
    if (!localName || localName === String(pr.cloud.name || '').trim()) return;
    siteRenames.push({ cloudId: pr.cloud.id, cloudName: pr.cloud.name || '',
                       localName, localPath: pr.local.path,
                       matchType: pr.matchType });
  };

  (data.matched || []).forEach(pr => {
    takePair(pr);
    takeSiteName(pr);
    //: The folder a fresh download lands in: the paired local folder where
    //: there is one, as `indexRowData` does for the row's own Download.
    const site = (pr.local && !isFile(pr.local) && pr.local.name)
      || (pr.cloud && pr.cloud.name) || (pr.local && pr.local.name) || '';
    walkKids((pr.cloud && pr.cloud.children) || (pr.local && pr.local.children), site);
  });
  /* On the Sites tab `data.cloudOnly` is sites, and a site id handed to
     `download_project` is not a project. Only its children are downloads.
     `typeof` for the probes that slice this function out on its own, as in
     `ownershipOf`. */
  const onSites = typeof currentTab !== 'undefined' && currentTab === 'sites';
  (data.cloudOnly || []).forEach(c => {
    if (!onSites) takeCloud(c);
    walkKids(c.children, c.name);
  });
  (data.localOnly || []).forEach(l => walkKids(l.children, l.name));
  if (data.orphans) (data.orphans.cloudOnly || []).forEach(c => takeCloud(c));

  const unread = inSync.filter(r => r.unread).length;
  return { unread, down, up, upBlocked, downBlocked, fresh, othersFresh, inSync, diverged, siteRenames, shortLocal, sameDate, misnamed };
}

function _syncSiteRowsHtml(rows) {
  return rows.map((d, i) => '<tr>'
    + '<td class="sync-plan-pick"><input type="checkbox" class="sync-pick"'
    + (d.matchType === 'fuzzy' ? '' : ' checked')
    + ' data-kind="site" data-idx="' + i + '" data-action-change="call" data-fn="_syncPickUpdate"></td>'
    + '<td class="sync-plan-name">' + e(d.cloudName) + '</td>'
    + '<td class="sync-plan-dir">&#11014; rename</td>'
    + '<td class="sync-plan-name">' + e(d.localName) + '</td>'
    + '</tr>').join('');
}

function _syncRowsHtml(rows, dir) {
  return rows.map(d => '<tr>'
    + '<td class="sync-plan-name">' + e(d.localName || d.cloudName) + '</td>'
    + '<td class="sync-plan-dir">' + dir + '</td>'
    + '<td class="sync-plan-when">cloud ' + e(fmtRelDate(d.cloudMtime)) + '<br>'
    + '<span class="sub">local ' + e(fmtRelDate(d.localMtime)) + '</span></td>'
    + '</tr>').join('');
}

/* What the content comparison found for this pair, if it has been run.

   The row used to carry two dates and a paragraph explaining that two dates
   cannot tell you whether both sides changed. They cannot - but the comparison
   can, so where an answer exists it goes in the row and replaces the apology.
   A row reading "name only" is one he can tick without thinking; one reading
   "both changed" is one to leave alone. */
function _syncVerdictCell(d) {
  const cmp = _compareResults.get(_compareKey(d.cloudId, d.localPath));
  if (!cmp && d.surveyGaps > 0) {
    return '<td class="sync-plan-verdict"><span class="cmp-differs">'
      + 'survey data missing</span></td>';
  }
  if (!cmp) return '<td class="sync-plan-verdict sub">not checked</td>';
  const cls = cmp.designDiffers ? 'cmp-differs' : 'cmp-same';
  const text = cmp.designDiffers ? cmp.summary : (cmp.renamedOnly ? 'name only' : 'identical');
  return '<td class="sync-plan-verdict"><span class="' + cls + '">'
    + e(text) + '</span></td>';
}

/* Pickable rows. The checkbox carries the index into the plan array, so the
   confirm reads the DOM rather than keeping a parallel copy of the selection
   that could drift from what is on screen. */
function _syncPickRowsHtml(rows, kind, dir, withVerdict) {
  return rows.map((d, i) => '<tr>'
    + '<td class="sync-plan-pick"><input type="checkbox" class="sync-pick" checked'
    + ' data-kind="' + kind + '" data-idx="' + i + '" data-action-change="call" data-fn="_syncPickUpdate"></td>'
    + '<td class="sync-plan-name">' + e(d.localName || d.cloudName || d.name) + '</td>'
    + '<td class="sync-plan-dir">' + dir + '</td>'
    + (withVerdict ? _syncVerdictCell(d) : '')
    + '<td class="sync-plan-when">'
    + (d.cloudMtime === undefined ? e(d.siteName || '')
       : 'cloud ' + e(fmtRelDate(d.cloudMtime)) + '<br><span class="sub">local '
         + e(fmtRelDate(d.localMtime)) + '</span>')
    + '</td>'
    + '</tr>').join('');
}

/* The push rows, which need one column the others do not: the name of the
   cloud project that gets deleted. A pull replaces a local file the cloud
   still holds a copy of; this deletes the only copy, so the thing being
   replaced is on screen rather than implied. */
function _syncPushRowsHtml(rows) {
  return rows.map((d, i) => '<tr>'
    + '<td class="sync-plan-pick"><input type="checkbox" class="sync-pick"'
    + (PROVEN_MATCH_TYPES.has(d.matchType) ? ' checked' : '')
    + ' data-kind="up" data-idx="' + i + '" data-action-change="call" data-fn="_syncPickUpdate"></td>'
    + '<td class="sync-plan-name">' + e(d.localName || d.cloudName || '') + '</td>'
    + '<td class="sync-plan-dir">&#11014; up</td>'
    + '<td class="sync-plan-name">' + e(d.cloudName || '')
    + (PROVEN_MATCH_TYPES.has(d.matchType) ? ''
       : ' <span class="sub">(matched by name only)</span>') + '</td>'
    + '<td class="sync-plan-when">local ' + e(fmtRelDate(d.localMtime)) + '<br>'
    + '<span class="sub">cloud ' + e(fmtRelDate(d.cloudMtime)) + '</span></td>'
    + '</tr>').join('');
}

function _syncPickBoxes(kind) {
  const sel = '#confirmActionBody .sync-pick'
    + (kind ? '[data-kind="' + kind + '"]' : '');
  return Array.from(document.querySelectorAll(sel));
}

/* The button says what will happen to how many, and stops offering to do
   nothing. "Sync 51" when he has unticked fifty of them would be the same
   class of lie the rest of this dialog is being fixed for. */
function _syncPickUpdate() {
  const n = _syncPickBoxes().filter(b => b.checked).length;
  const btn = document.getElementById('confirmActionOkBtn');
  if (btn) {
    btn.textContent = n ? ('Sync ' + n) : 'Nothing selected';
    btn.disabled = !n;
  }
  ['down', 'fresh', 'up', 'site'].forEach(kind => {
    const boxes = _syncPickBoxes(kind);
    const head = document.getElementById('syncAll-' + kind);
    if (head && boxes.length) {
      const on = boxes.filter(b => b.checked).length;
      head.checked = on === boxes.length;
      head.indeterminate = on > 0 && on < boxes.length;
    }
  });
}

function _syncPickAll(kind, on) {
  _syncPickBoxes(kind).forEach(b => { b.checked = !!on; });
  _syncPickUpdate();
}

function _syncPicked(kind) {
  return _syncPickBoxes(kind).filter(b => b.checked)
    .map(b => Number(b.getAttribute('data-idx')));
}

/* Compare before committing to anything. Closes the dialog because the ops
   deck lives outside it; the answers land on the rows next time it is opened,
   and on the ledger rows in the meantime. */
function _syncCheckFirst() {
  const plan = syncEverythingPlan();
  _resolveConfirmAction(false);
  plan.down.forEach(d => checkRealDifference(
    d.cloudId, d.localPath, d.cloudName || d.localName || ''));
  toast('Comparing ' + plan.down.length + ' file'
    + (plan.down.length === 1 ? '' : 's')
    + ' — nothing is changed. Re-open Sync all when they finish.', 'info');
}

async function syncEverything() {
  if (!data || !data.summary) { toast('Nothing loaded yet', 'info'); return; }
  const plan = syncEverythingPlan();
  const willDo = plan.down.length + plan.fresh.length + plan.up.length
    + plan.siteRenames.length;
  const nOthers = (plan.othersFresh || []).length;
  const othersNote = nOthers
    ? nOthers + ' cloud project' + (nOthers === 1 ? ' belongs' : 's belong')
      + ' to other people and ' + (nOthers === 1 ? 'is' : 'are')
      + ' not part of a sync. Download one from its own row if you want it.'
    : '';

  const nSame = (plan.sameDate || []).length;
  const sameNote = nSame
    ? nSame + ' file' + (nSame === 1 ? ' differs' : 's differ') + ' from the cloud with the same saved date, so '
      + 'Sync cannot pick a side. Use Replace cloud with local… or Replace local with cloud… on the row.'
    : '';
  const nNamed = (plan.misnamed || []).length;
  const namesNote = nNamed
    ? nNamed + (nNamed === 1 ? ' file is' : ' files are') + ' named differently '
      + 'from the cloud project, and Sync everything does not rename files. '
      + 'Select them and use Copy local names to cloud… or Copy cloud names to local….'
    : '';

  if (!willDo) {
    // Still say what is waiting to go up - that is the half of the loop this
    // cannot finish yet, and silence would read as "all done".
    const theirs = plan.upBlocked.filter(d => d.theirs).length;
    const stuck = plan.upBlocked.length - theirs + plan.downBlocked.length;
    const shorts = (plan.shortLocal || []).length;
    if (sameNote) {
      toast(sameNote, 'info');
      return;
    }
    if (shorts && !stuck) {
      toast(shorts + ' newer local file' + (shorts === 1 ? ' is' : 's are')
        + ' missing survey data, so ' + (shorts === 1 ? 'it was' : 'they were')
        + ' not sent up. Nothing else to do.', 'info');
      return;
    }
    if (theirs && !stuck) {
      toast(theirs + ' newer local file' + (theirs === 1 ? ' belongs' : 's belong')
        + ' to a project somebody else owns, so ' + (theirs === 1 ? 'it was' : 'they were')
        + ' not sent up. Nothing else to do.', 'info');
      return;
    }
    toast(stuck
      ? stuck + ' file' + (stuck === 1 ? '' : 's') + ' need' + (stuck === 1 ? 's' : '')
        + ' the pair confirmed before they can move — use Confirm this pair on '
        + 'the row. Nothing else to do.'
      : namesNote ? 'Nothing to copy. ' + namesNote + (othersNote ? ' ' + othersNote : '')
      : 'Local and cloud already match' + (othersNote ? '. ' + othersNote : ''),
      stuck || namesNote ? 'info' : 'success');
    return;
  }

  /* Two operations, listed separately and picked separately.

     Downloading a project he has no local copy of cannot lose anything.
     Replacing a local file can. Fusing them into one "Sync 51" button forced
     him to accept the second to get the first, which is most of why this
     screen was frightening. */
  let body = '<p class="sub">Tick what you want. Nothing happens to anything '
    + 'you untick, and nothing happens at all until you press the button.</p>';
  if (sameNote) body += '<p class="sub warn">' + e(sameNote) + '</p>';
  if (namesNote) body += '<p class="sub warn">' + e(namesNote) + '</p>';

  if (plan.siteRenames.length) {
    const n = plan.siteRenames.length;
    const guessed = plan.siteRenames.filter(d => d.matchType === 'fuzzy').length;
    body += '<p class="sync-plan-lead">'
      + '<label class="sync-plan-all"><input type="checkbox" id="syncAll-site" '
      + (guessed === n ? '' : 'checked ')
      + 'data-action-change="call" data-fn="_syncPickAll" data-arg="site" data-arg-checked="1"> '
      + 'Rename <b>' + n + '</b> cloud site' + (n === 1 ? '' : 's')
      + ' to match your folder' + (n === 1 ? '' : 's') + '</label></p>'
      + '<div class="sync-plan-wrap"><table class="sync-plan">'
      + '<thead><tr><th></th><th>Cloud site now</th><th>Direction</th>'
      + '<th>Renamed to your folder</th></tr></thead>'
      + '<tbody>' + _syncSiteRowsHtml(plan.siteRenames) + '</tbody>'
      + '</table></div>'
      + '<p class="sub">The projects in each site stay where they are. '
      + 'A rename can be put back the same way.</p>';
    if (guessed) {
      body += '<p class="sub warn"><b>' + guessed + ' of these '
        + (guessed === 1 ? 'was' : 'were') + ' paired on similar wording '
        + 'only</b>, so ' + (guessed === 1 ? 'it arrives' : 'they arrive')
        + ' unticked. Check both names are the same site, then tick.</p>';
    }
  }

  if (plan.down.length) {
    body += '<p class="sync-plan-lead">'
      + '<label class="sync-plan-all"><input type="checkbox" id="syncAll-down" checked '
      + 'data-action-change="call" data-fn="_syncPickAll" data-arg="down" data-arg-checked="1"> '
      + 'Replace <b>' + plan.down.length + '</b> local file'
      + (plan.down.length === 1 ? '' : 's') + ' with the cloud copy</label></p>'
      + '<div class="sync-plan-wrap"><table class="sync-plan">'
      + '<thead><tr><th></th><th>File</th><th>Direction</th><th>What differs</th>'
      + '<th>Last saved</th></tr></thead>'
      + '<tbody>' + _syncPickRowsHtml(plan.down, 'down', '&#11015; cloud &rarr; local', true) + '</tbody>'
      + '</table></div>'
      + '<p class="sub">' + (plan.down.length > 6
          ? 'All ' + plan.down.length + ' are listed - scroll the box to see them. ' : '')
      + 'Each local file is replaced by the copy Ekahau is '
      + 'holding, and that cloud copy stays there afterwards.</p>';

    const unchecked = plan.down.filter(
      d => !(d.surveyGaps > 0)
        && !_compareResults.get(_compareKey(d.cloudId, d.localPath))).length;
    if (unchecked) {
      /* Replaces the paragraph that used to apologise for not knowing. The
         dates cannot tell him whether both sides changed; the comparison can,
         and it is one button away. */
      body += '<p class="sub warn"><b>' + unchecked + ' of these have not been '
        + 'compared.</b> A later cloud date can mean real work, or just a '
        + 'rename — the dates cannot tell them apart. '
        + '<button type="button" class="btn btn-secondary btn-inline" '
        + 'data-action="call" data-fn="_syncCheckFirst">Compare them first</button> '
        + 'Nothing is changed by comparing.</p>';
    }
  }

  if (plan.fresh.length) {
    body += '<p class="sync-plan-lead">'
      + '<label class="sync-plan-all"><input type="checkbox" id="syncAll-fresh" checked '
      + 'data-action-change="call" data-fn="_syncPickAll" data-arg="fresh" data-arg-checked="1"> '
      + 'Download <b>' + plan.fresh.length + '</b> cloud project'
      + (plan.fresh.length === 1 ? '' : 's') + ' you have no local copy of</label></p>'
      + '<div class="sync-plan-wrap"><table class="sync-plan">'
      + '<thead><tr><th></th><th>Project</th><th>Direction</th><th>Into</th></tr></thead>'
      + '<tbody>' + _syncPickRowsHtml(plan.fresh, 'fresh', '&#11015; new', false) + '</tbody>'
      + '</table></div>'
      + '<p class="sub">All ' + plan.fresh.length + ' listed. These replace '
      + 'nothing — there is no local copy to overwrite.</p>';
  }
  if (othersNote) body += '<p class="sub">' + e(othersNote) + '</p>';

  /* The half of the loop this could not finish. It can now.

     This section used to be a table of files under the heading "not part of
     this run", followed by a sentence sending him off to press a button on
     each row - with six of them waiting. The operation was built; only the
     planner had not caught up. */
  if (plan.up.length) {
    const unproven = plan.up.filter(d => !PROVEN_MATCH_TYPES.has(d.matchType));
    body += '<p class="sync-plan-lead">'
      + '<label class="sync-plan-all"><input type="checkbox" id="syncAll-up" '
      + (unproven.length === plan.up.length ? '' : 'checked ')
      + 'data-action-change="call" data-fn="_syncPickAll" data-arg="up" data-arg-checked="1"> '
      + 'Send <b>' + plan.up.length + '</b> newer local file'
      + (plan.up.length === 1 ? '' : 's') + ' up</label></p>'
      + '<div class="sync-plan-wrap"><table class="sync-plan">'
      + '<thead><tr><th></th><th>Your file</th><th>Direction</th>'
      + '<th>Replaces this cloud project</th><th>Last saved</th></tr></thead>'
      + '<tbody>' + _syncPushRowsHtml(plan.up) + '</tbody>'
      + '</table></div>'
      + '<p class="sub warn">Each is uploaded and checked first; the cloud '
      + 'project named above is deleted only after that succeeds. '
      + '<b>A cloud delete cannot be undone.</b></p>';
    if (unproven.length) {
      const one = unproven.length === 1;
      body += '<p class="sub warn"><b>' + unproven.length
        + (one ? ' of these is paired on its name' : ' of these are paired on their names')
        + '</b> rather than on Ekahau\'s own id, so the tool cannot prove '
        + (one ? 'it is' : 'they are') + ' the same project. '
        + (one ? 'It arrives' : 'Those arrive') + ' unticked — check the cloud '
        + 'name beside ' + (one ? 'it' : 'each') + ' is the one you mean, then '
        + 'tick it.</p>';
    }
  }

  if ((plan.shortLocal || []).length) {
    const n = plan.shortLocal.length;
    const names = plan.shortLocal
      .map(d => e(d.localName || d.cloudName || '')).join(', ');
    body += '<p class="sub warn"><b>' + n + ' newer local file'
      + (n === 1 ? ' is' : 's are') + ' missing survey data and '
      + (n === 1 ? 'is' : 'are') + ' not part of this run:</b> ' + names
      + '. Their surveys refer to signal and noise samples that are not in '
      + (n === 1 ? 'the file' : 'the files') + ', and the cloud copy may '
      + 'still hold them. Sending ' + (n === 1 ? 'it' : 'them') + ' up would '
      + 'replace the cloud project with a copy that cannot. Open the row to '
      + 'see what is missing.</p>';
  }

  if (plan.upBlocked.length || plan.downBlocked.length) {
    const theirs = plan.upBlocked.filter(d => d.theirs);
    const guessed = [...plan.upBlocked.filter(d => !d.theirs), ...plan.downBlocked];
    const namesOf = list => list.map(d => e(d.localName || d.cloudName || '')).join(', ');
    const n = guessed.length;
    if (n) body += '<p class="sub warn"><b>' + n + ' file' + (n === 1 ? '' : 's')
      + ' cannot move either way yet:</b> ' + namesOf(guessed) + '. These were paired by '
      + 'guesswork — a shared site code or similar wording — so neither side '
      + 'can safely replace the other. Use <b>Confirm this pair</b> on the '
      + 'row and they join the next run.</p>';
    const t = theirs.length;
    if (t) body += '<p class="sub warn"><b>' + t + ' newer local file' + (t === 1 ? '' : 's')
      + ' not sent up:</b> ' + namesOf(theirs) + '. The cloud project belongs to '
      + 'somebody else, and Ekahau lets only the owner replace it.</p>';
  }

  /* Named on its own rather than folded into the blocked group, because the
     reason and the remedy are both different. A guessed pair needs
     confirming; this one needs him to look at two files that have both moved
     and decide which work to keep - and the tool must not imply it can do
     that for him. */
  if ((plan.diverged || []).length) {
    const n = plan.diverged.length;
    const names = plan.diverged
      .map(d => e(d.localName || d.cloudName || '')).join(', ');
    body += '<p class="sub warn"><b>' + n + ' file' + (n === 1 ? '' : 's')
      + ' changed on <em>both</em> sides since the last sync:</b> ' + names
      + '. Copying either way would discard the other side’s work, so '
      + (n === 1 ? 'it is' : 'they are') + ' left out of this run. Use '
      + '<b>Check what differs</b> on the row to see what each side changed.</p>';
  }

  if (plan.inSync.length) {
    body += '<p class="sub"><b>' + plan.inSync.length
      + '</b> already match and are not touched.</p>';
  }
  if (plan.unread) {
    body += '<p class="sub"><b>' + plan.unread + '</b> of those have not had their data '
      + 'compared yet, so a difference in them is not ruled out.</p>';
  }

  /* `showConfirmModal` empties the body when it closes, so the selection has
     to be read on the way out rather than after the await. */
  let _pickedDown = [], _pickedFresh = [], _pickedUp = [], _pickedSite = [];
  const _grab = () => {
    _pickedSite = _syncPicked('site');
    _pickedDown = _syncPicked('down');
    _pickedFresh = _syncPicked('fresh');
    _pickedUp = _syncPicked('up');
  };
  const _okBtn = document.getElementById('confirmActionOkBtn');
  if (_okBtn) _okBtn.addEventListener('click', _grab, { once: true });
  const _shown = showConfirmModal('Sync local and cloud?', body, 'Sync ' + willDo);
  // The body is in the DOM by now, so the header checkboxes and the button can
  // be put into agreement with it before he looks at them.
  _syncPickUpdate();
  const ok = await _shown;
  if (_okBtn) _okBtn.removeEventListener('click', _grab);
  if (!ok) return;
  /* Read the ticks back off the dialog before it goes. Anything unticked is
     simply not in the run - it is not skipped, retried or reported, because he
     did not ask for it. */
  const pickedDown = _pickedDown.length ? _pickedDown : [];
  const pickedFresh = _pickedFresh.length ? _pickedFresh : [];
  const pickedUp = _pickedUp.length ? _pickedUp : [];
  const downRows = pickedDown.map(i => plan.down[i]).filter(Boolean);
  const freshRows = pickedFresh.map(i => plan.fresh[i]).filter(Boolean);
  const upRows = pickedUp.map(i => plan.up[i]).filter(Boolean);
  const siteRows = _pickedSite.map(i => plan.siteRenames[i]).filter(Boolean);
  if (!downRows.length && !freshRows.length && !upRows.length
      && !siteRows.length) return;
  clearSelection();

  /* verify_replace_local is the same call the per-row arrow makes: it
     downloads, replaces atomically, and refuses on its own if the server
     disagrees about which side is newer. No copy of the local file is kept -
     the cloud project it is being replaced by is the copy. */
  const results = { done: 0, failed: 0, skipped: 0 };
  const waits = [];
  for (const d of siteRows) {
    const { promise } = opEnqueue({
      title: 'Renaming cloud site "' + d.cloudName + '" to "' + d.localName + '"',
      type: 'rename', pollBackend: false, undoable: false,
      run: async () => {
        const r = await pyApi('rename_cloud', 'sites', d.cloudId, d.localName);
        if (r && r.error) throw new Error(r.error);
        _scheduleOpRefresh();
        return r;
      },
    });
    waits.push(promise.then(() => { results.done++; })
                      .catch(() => { results.failed++; }));
  }
  for (const d of downRows) {
    const { promise } = opEnqueue({
      title: 'Updating "' + (d.localName || d.cloudName) + '" from the cloud',
      type: 'verify', pollBackend: false, undoable: false,
      run: async () => {
        const r = await pyApi('verify_replace_local', d.cloudId, d.localPath);
        if (r && r.error) {
          _markVerifyFailed(d.cloudId, d.localPath);
          if (r.error === 'local_newer') {
            throw new Error('Skipped — the server says local is newer');
          }
          if (r.error === 'diverged') {
            throw new Error('Skipped — both copies have changed since they were last the same');
          }
          throw new Error(r.error);
        }
        _scheduleOpRefresh();
        return r;
      },
    });
    waits.push(promise.then(() => {
      results.done++;
    }).catch(err => {
      if (/local is newer|since they were last the same/i.test((err && err.message) || '')) results.skipped++;
      else results.failed++;
    }));
  }
  for (const d of freshRows) {
    const destFolder = d.siteName || d.name;
    const { promise } = opEnqueue({
      title: d.siteName ? 'Downloading "' + d.name + '.esx" → ' + d.siteName
                        : 'Downloading "' + d.name + '.esx"',
      type: 'download', pollBackend: true, undoable: false,
      /* Thrown, as the pulls above do: the queue counts a returned
         `{error}` as done, and the run reported "updated - local and cloud
         now match" over downloads that were all refused. */
      retryFn: async (newId) => {
        const r = await pyApi('download_project', d.id, destFolder, newId);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
      run: async (opId) => {
        const r = await pyApi('download_project', d.id, destFolder, opId);
        if (r && r.error) throw new Error(r.error);
        return r;
      },
    });
    waits.push(promise.then(() => { results.done++; })
                      .catch(() => { results.failed++; }));
  }

  /* Same helper the row's button uses. The question it would ask per file was
     asked once, in the dialog, where every project it will delete was named
     and the unproven ones arrived unticked. */
  for (const d of upRows) {
    const { promise } = _enqueuePushLocalOverCloud(
      d.cloudId, d.localPath, d.localName, d.cloudName);
    waits.push(promise.then(() => { results.done++; })
                      .catch(() => { results.failed++; }));
  }

  await Promise.all(waits);
  _scheduleOpRefresh();
  _reportSyncOutcome(results, plan, { pushed: upRows.length });
}

/* What actually happened, not what was planned. "Make sure the two versions
   are in sync" is a step he performs by hand at the end of every site, so a
   run ends by saying where the two sides now stand - not by reporting that
   some downloads succeeded. */
function _reportSyncOutcome(results, plan, ran) {
  const bits = [];
  if (results.done) bits.push(results.done + ' updated');
  if (results.skipped) bits.push(results.skipped + ' skipped');
  if (results.failed) bits.push(results.failed + ' failed');
  if (plan.inSync.length) bits.push(plan.inSync.length + ' already matched');

  let tone = results.failed ? 'error' : 'success';
  let msg = bits.join(', ') || 'Nothing to do';
  /* What is left, and whether anything is left. The old line said "N still to
     go up (one row at a time)" whether or not he had just sent them up, because
     nothing here could. */
  const left = (plan.upBlocked || []).filter(d => !d.theirs).length
    + (plan.downBlocked || []).length;
  const notPicked = plan.up.length - ((ran && ran.pushed) || 0);
  if (left) {
    if (!results.failed) tone = 'info';
    msg += ' — ' + left + ' still need the pair confirmed';
  } else if (notPicked > 0) {
    if (!results.failed) tone = 'info';
    msg += ' — ' + notPicked + ' left unticked and not sent up';
  } else if (!results.failed && !results.skipped) {
    msg += ' — local and cloud now match';
  }
  toast(msg, tone);
}
// Guarded: the sync helpers above are sliced out and evaluated in Node by
// tests/test_server_and_assets.py, where there is no window to hang it on.
if (typeof window !== 'undefined') window.syncEverything = syncEverything;

function bulkDelete() {

  const contextForKey = (k) => (k.startsWith('ct') || k.startsWith('op:') ? 'projects' : currentTab);
  const entries = [...selected].map(k => ({ k, d: rowData[k] })).filter(x => x.d);
  const items = [];
  let nPair = 0;
  //: Someone else's cloud project is left out and named, as the row menu
  //: refuses it; Ekahau would answer the delete with 403.
  const notMine = _selectedNotMine();
  for (const { k, d } of entries) {
    const ctx = contextForKey(k);
    if (d.kind === 'cloud' || d.kind === 'local') {
      if (_projectNotMine(d)) continue;
      items.push({ ...d, context: ctx });
    } else if (d.kind === 'pair') {

      const isTreeChild = k.startsWith('ct:');
      if (currentTab === 'sites' && !isTreeChild) continue;
      if (!_projectNotMine(d)) {
        nPair++;
        items.push({ kind: 'cloud', id: d.cloudId, name: d.cloudName, context: ctx });
      }
      items.push({ kind: 'local', path: d.localPath, name: d.localName, isDir: false, context: ctx });
    }
  }
  if (!items.length) {
    toast(notMine.length ? _notMineSentence(notMine, 'delete')
      : 'Nothing to delete. Select a cloud or local checkbox on one or more rows first.', 'info');
    return;
  }
  const nCloud = items.filter(d => d.kind === 'cloud').length;
  const nLocal = items.filter(d => d.kind === 'local').length;

  const isSiteish = (d) => (d.context || currentTab) === 'sites';
  const cloudItems = items.filter(d => d.kind === 'cloud');
  const localItems = items.filter(d => d.kind === 'local');
  const nCloudSite = cloudItems.filter(isSiteish).length;
  const nCloudProject = cloudItems.length - nCloudSite;
  const nLocalFolder = localItems.filter(isSiteish).length;
  const nLocalFile = localItems.length - nLocalFolder;
  const parts = [];
  if (nPair) parts.push(`<b>${nPair}</b> matched pair${nPair === 1 ? '' : 's'} (both cloud and local sides)`);
  const cloudUnpaired = nCloud - nPair;
  const localUnpaired = nLocal - nPair;
  if (cloudUnpaired) {

    const noun = nCloudSite && !nCloudProject ? 'site(s)'
               : nCloudProject && !nCloudSite ? 'project(s)'
               : 'cloud item(s)';
    parts.push(`<b>${cloudUnpaired}</b> cloud ${noun}`.replace('cloud cloud', 'cloud'));
  }
  if (localUnpaired) {
    const noun = nLocalFolder && !nLocalFile ? 'folder(s) and all their contents'
               : nLocalFile && !nLocalFolder ? '.esx file(s)'
               : 'local item(s)';
    parts.push(`<b>${localUnpaired}</b> local ${noun}`.replace('local local', 'local'));
  }
  deleteTarget = { bulk: items };
  const anyCloud = items.some(d => d.kind === 'cloud');
  const anyLocal = items.some(d => d.kind === 'local');
  /* "Local copies are not touched" belongs to a cloud-only selection, and it
     is worth keeping there - it is the reason he can delete a cloud project
     without worrying about his own file. Attached to "any cloud item is
     selected", it appeared over a selection that included local files too, so
     the dialog said the local copy was safe and the run deleted it, in
     adjacent sentences. A mixed selection is not a cloud delete, so it is not
     titled or labelled as one either. */
  const cloudOnly = anyCloud && !anyLocal;
  document.getElementById('deleteTitle').textContent =
    cloudOnly ? 'Delete selected from Ekahau Cloud?' : 'Delete selected?';
  // The permanence sentence used to live on the second gate. There is one
  // dialog now, so it says it here.
  const cloudSentence = ` Once this runs, none of the cloud side will exist`
    + ` anymore, for anyone. There is no trash to recover it from.`;
  document.getElementById('deleteSub').innerHTML =
    `Permanently delete ${parts.join(' and ')}.`
    + (cloudOnly
        ? cloudSentence + ` Local copies (if any) are not touched.`
        : anyCloud
          ? cloudSentence + ` The local files listed below are deleted from`
            + ` this computer as well, and no copy of them is kept.`
          : ` This cannot be undone.`)
    + (notMine.length ? ' ' + e(_notMineSentence(notMine, 'delete')) : '');
  _setDeleteBtn(cloudOnly ? 'Delete from cloud' : 'Delete');
  // A count is not something anyone can check. Name them, since the list they
  // would otherwise be read from is greyed out behind this dialog.
  _setDeleteWhat('deleteWhat', _deleteWhatHtml(items.map(d =>
    d.kind === 'cloud'
      ? _cloudDeleteEntry(d.id, d.name, (d.context || currentTab) === 'sites')
      : { name: d.name, siteName: '',
          modified: 'on this computer' + (d.isDir || isSiteish(d)
            ? (localFolderContentsText(d.path) ? ' · folder holding ' + localFolderContentsText(d.path) : '')
            : ''),
          sharedLine: null, isSite: false })));
  showModal('deleteModal');
}

document.getElementById('searchBox').addEventListener('input', renderRows);

document.getElementById('rowsContainer').addEventListener('click', onRowChkClick);
/* The x clears the search and the A-Z letter together. A letter left selected
   after the search was cleared kept narrowing a list that then looked as if it
   had lost rows; All is the state the page opens in. */
function clearSearch() {
  const sb = document.getElementById('searchBox');
  const hadLetter = activeLetter !== null;
  activeLetter = null;
  if (sb.value || hadLetter) {
    sb.value = '';
    renderRows();
    const rc = document.getElementById('rowsContainer');
    if (rc) rc.scrollTop = 0;
  }
  sb.focus();
}

async function syncRow(dir, cloudId, name, localPath, kind) {
  kind = kind || currentTab;

  const label = dir === 'to-local'
    ? `Renaming local to "${name}"`
    : `Renaming cloud to "${name}"`;
  //: A file going up may be checked against the cloud copy first, which takes
  //: long enough that the row has to say it is working.
  const checked = dir === 'to-cloud' && /\.esx$/i.test(String(localPath || ''));
  const busy = 'Renaming the cloud project to match your file…';
  if (checked) _setRowBusy(cloudId, localPath, busy);
  const op = opEnqueue({
    title: label,
    type: 'rename', pollBackend: checked, undoable: false,
    busyRow: checked ? { cloudId, localPath, label: busy } : undefined,
    run: async (opId) => {
      const r = (dir === 'to-local')
        ? await _copyNameToLocal(localPath, name)
        : await _copyNameToCloud(cloudId, localPath, name, opId);
      _scheduleOpRefresh();
      return r;
    },
  });
  if (checked) {
    const done = () => _setRowBusy(cloudId, localPath, null);
    op.promise.then(done, done);
  }
}

function startRename(side, idOrPath, name, kind) {
  kind = kind || currentTab;

  const noun = side === 'cloud'
    ? (kind === 'sites' ? 'Cloud Site' : 'Cloud Project')
    : (kind === 'sites' ? 'Local Folder' : 'Local .esx File');

  /* Where it lives, because that is what he was trying to read off the
     greyed-out list: "I go to rename something and it's in the correct folder
     so I want to use the folder name as part of the name, and I can't
     remember the exact thing. I click on the pencil to rename it and of
     course it blurs out the background and I can't see what I'm doing."

     Asked which name he meant: "folder / site name". So it is a labelled fact
     of its own here, beside the current name, and one click puts it in the
     field. Part of the name - his .esx names carry the site name and then
     what kind of file it is - which is why the field opens with the caret at
     the end rather than with everything selected. */
  /* The other half of the pair, if this thing has one. "If we're going to
     rename one side or the other then we should ask to rename both at the
     same time ... if they're matching to begin with, then renaming one side
     shouldn't matter to the other side."

     He has just renamed every cloud project to his site convention and is
     working through a hundred local files by hand to match. This is the
     offer that stops that happening a second time. */
  const partner = _renamePartner(side, idOrPath);

  const where = _renameContainerName(side, idOrPath, kind);
  const whereKey = side === 'cloud' ? 'Cloud site' : 'Folder / site name';
  // Name the row after the thing on the other end of it. A cloud project is
  // not a file, and calling it one is the kind of small wrongness that makes
  // a reader stop and wonder which of the two lists they are looking at.
  const currentKey = kind === 'sites'
    ? (side === 'cloud' ? 'Current site name' : 'Current folder name')
    : (side === 'cloud' ? 'Current project name' : 'Current file name');
  const suffix = _renameSuffix(side, kind);
  const fullPath = side === 'local' ? String(idOrPath || '').replace(/\\/g, '/') : '';

  renameTarget = { side, idOrPath, kind, original: name, suffix, partner };

  const row = (key, val, cls) =>
    '<div class="rename-what-row">'
    + '<div class="rename-what-key">' + e(key) + '</div>'
    + '<div class="rename-what-val ' + cls + '">' + e(val) + '</div>'
    + '</div>';

  document.getElementById('renameTitle').textContent = 'Rename ' + noun;
  document.getElementById('renameWhat').innerHTML =
    '<div class="rename-what-label">You are renaming</div>'
    + (where ? row(whereKey, where, 'rename-what-folder') : '')
    + row(currentKey, name + suffix, 'rename-what-name')
    /* The other side is behind the overlay too, so its current name is a row
       here rather than something he is asked to take on trust. */
    + (partner ? row(_renamePartnerKey(partner, kind),
                     partner.name + _renameSuffix(partner.side, kind),
                     'rename-what-partner') : '')
    + (fullPath ? row('Full path', fullPath, 'rename-what-path') : '');
  /* The third name, said out loud. It is written too, and it is the one he
     cannot see anywhere on the row - leaving it unmentioned would make the
     dialog understate what the button does. */
  document.getElementById('renameSub').textContent =
    _renameLocalEsx(renameTarget)
      ? 'The project name stored inside the .esx is set to match as well, so '
        + 'the pair does not go on reporting a difference afterwards.'
      : '';

  /* Showing him the folder name is half the job; he wanted it *in* the new
     name - "I want to use the folder name as part of the name". One click
     puts it where the cursor is, so the part he cannot remember is the part
     he does not have to type. */
  const insert = document.getElementById('renameInsert');
  if (where) {
    insert.hidden = false;
    insert.innerHTML =
      '<span class="rename-insert-label">' + e(whereKey) + '</span>'
      + '<button type="button" class="rename-insert-btn"'
      + ' title="Add it to the name at the cursor, keeping what is already there"'
      + ' data-action="call" data-fn="_renameInsert" data-arg="' + a(where) + '">Insert &ldquo;' + e(where) + '&rdquo;</button>';
  } else {
    insert.hidden = true;
    insert.innerHTML = '';
  }

  /* Default on. Keeping the pair aligned is the entire point of his naming
     convention, so the common case should not need a decision - he can still
     say no. */
  const pair = document.getElementById('renamePair');
  const both = document.getElementById('renamePairBoth');
  if (partner) {
    pair.hidden = false;
    both.checked = true;
    document.getElementById('renamePairLabel').textContent =
      'Also rename the ' + _renamePartnerNoun(partner, kind);
  } else {
    pair.hidden = true;
    both.checked = false;
  }

  const input = document.getElementById('renameInput');
  input.value = name;
  showModal('renameModal');
  /* Caret at the end rather than the whole value selected. What he is doing
     here is adding to a name that is already right as far as it goes - the
     prefix - so the first keystroke has to extend it, not wipe it. Selecting
     everything is the correct opening for "retype this"; this is not that. */
  input.setSelectionRange(input.value.length, input.value.length);
  input.focus();
  _renamePreview();
}

/* The site or folder this thing sits in, from whichever tab is open. */
function _renameContainerName(side, idOrPath, kind) {
  if (kind === 'sites') return '';          // a site is not inside anything
  if (side === 'cloud') {
    const hit = _cloudDetailsById(idOrPath);
    return (hit && hit.siteName) || '';
  }
  const parts = String(idOrPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2] : '';
}

/* He renames the file on disk, so the extension is part of both the fact and
   the outcome. One definition, read by the fact block and by the preview. */
function _renameSuffix(side, kind) {
  return (side === 'local' && kind !== 'sites') ? '.esx' : '';
}

/* The matching thing on the other side, or null.

   Only a *matched pair* has one. A local file with no cloud project has
   nothing to keep in sync, and offering to rename a partner that does not
   exist is worse than not offering at all. Read off `data` rather than off
   `rowData`, because `rowData` labels every top-level pair `entityKind:
   'sites'` whichever tab built it, and a wrong kind here would send a project
   rename to the site endpoint.

   A pair is always the same kind on both sides - a cloud project pairs with a
   local .esx, a cloud site with a local folder - so the caller's `kind` is the
   partner's kind too, and nothing has to be guessed. */
function _renamePartner(side, idOrPath) {
  if (!data) return null;
  const norm = s => String(s || '').replace(/\\/g, '/');
  const target = norm(idOrPath);
  let hit = null;
  const consider = (pr) => {
    if (hit || !pr || !pr.cloud || !pr.local) return;
    if (side === 'cloud' && pr.cloud.id === idOrPath) {
      hit = { side: 'local', idOrPath: pr.local.path, name: pr.local.name };
    } else if (side === 'local' && norm(pr.local.path) === target) {
      hit = { side: 'cloud', idOrPath: pr.cloud.id, name: pr.cloud.name };
    }
  };
  (data.matched || []).forEach(pr => {
    consider(pr);
    const kids = (pr.cloud && pr.cloud.children) || (pr.local && pr.local.children);
    if (kids) (kids.matched || []).forEach(consider);
  });
  return hit;
}

function _renamePartnerNoun(partner, kind) {
  if (partner.side === 'cloud') {
    return kind === 'sites' ? 'cloud site' : 'cloud project';
  }
  return kind === 'sites' ? 'local folder' : 'local .esx file';
}

function _renamePartnerKey(partner, kind) {
  return 'Matching ' + _renamePartnerNoun(partner, kind);
}

/* Is the other side already called this? Renaming a mismatched pair to the
   name one half already has is a real case - it is half of what he is doing
   by hand - and asking the cloud to rename something to its own name is a
   round trip that can only fail. */
function _renamePartnerAlreadyNamed(next) {
  const partner = renameTarget && renameTarget.partner;
  return !!partner && partner.name === next;
}

function _renameBothWanted() {
  const both = document.getElementById('renamePairBoth');
  return !!(renameTarget && renameTarget.partner && both && both.checked);
}

function _renameInsert(text) {
  const input = document.getElementById('renameInput');
  if (!input) return;
  const value = input.value;
  let start = input.selectionStart == null ? value.length : input.selectionStart;
  let end = input.selectionEnd == null ? start : input.selectionEnd;

  /* The field opens with everything selected, so he can retype from scratch.
     That made the first version of this button *replace* the name with the
     folder name, which is the opposite of the request - he wants the folder
     name as **part of** the name. A whole-value selection means "I have not
     put the cursor anywhere yet", so append rather than overwrite. */
  const wholeThing = start === 0 && end === value.length && value.length > 0;
  if (wholeThing) { start = end = value.length; }

  // Only when appending onto existing text, and only a single space: enough
  // to keep two words apart, without inventing a separator he did not ask for.
  const needsGap = start === value.length && value.length > 0
    && !/[\s\-_.]$/.test(value);
  const insert = (needsGap ? ' ' : '') + text;

  input.value = value.slice(0, start) + insert + value.slice(end);
  const at = start + insert.length;
  input.focus();
  input.setSelectionRange(at, at);
  _renamePreview();
}

/* "X -> Y", so the outcome is visible before committing rather than after -
   and once there are two sides, both outcomes, each labelled. He should not
   have to work out what will happen to the half he cannot see. */
function _renamePreview() {
  const el = document.getElementById('renamePreview');
  if (!el || !renameTarget) return;
  const input = document.getElementById('renameInput');
  const next = (input.value || '').trim();
  const from = renameTarget.original || '';
  const suffix = renameTarget.suffix || '';
  const partner = renameTarget.partner;
  const kind = renameTarget.kind;

  if (!next) {
    el.innerHTML = '<span class="rename-preview-none">Enter a name</span>';
    return;
  }

  /* Two grid children per line and no more - the label, and one box holding
     the whole "old -> new". Caught by looking at it: as four loose children
     the arrow and the new name fell into the next row of the grid, so a line
     read as a label, a name, and then an arrow hanging under the label. */
  const line = (label, oldName, newName) =>
    '<div class="rename-preview-line">'
    + '<span class="rename-preview-side">' + e(label) + '</span>'
    + '<span class="rename-preview-move">'
    + (oldName === newName
        ? '<span class="rename-preview-none">' + e(newName) + ' &mdash; unchanged</span>'
        : '<span class="rename-preview-from">' + e(oldName) + '</span>'
          + ' <span class="rename-preview-arrow">&#8594;</span> '
          + '<span class="rename-preview-to">' + e(newName) + '</span>')
    + '</span></div>';

  if (!partner) {
    el.innerHTML = next === from
      ? '<span class="rename-preview-none">Unchanged</span>'
      : line('', from + suffix, next + suffix);
    return;
  }

  const mine = _renamePartnerNoun({ side: renameTarget.side }, kind);
  const theirs = _renamePartnerNoun(partner, kind);
  const pSuffix = _renameSuffix(partner.side, kind);

  let html = line(_renameSentenceCase(mine), from + suffix, next + suffix);
  if (_renameBothWanted()) {
    html += line(_renameSentenceCase(theirs), partner.name + pSuffix, next + pSuffix);
  } else {
    /* Declining has a consequence, so the consequence is on screen rather
       than being something he finds out later from a mismatch badge. */
    html += '<div class="rename-preview-line rename-preview-kept">'
      + '<span class="rename-preview-side">' + e(_renameSentenceCase(theirs)) + '</span>'
      + '<span class="rename-preview-move"><span class="rename-preview-none">stays &ldquo;'
      + e(partner.name + pSuffix) + '&rdquo;</span></span></div>';
  }
  el.innerHTML = html;
}

function _renameSentenceCase(s) {
  return String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
}
/* One side, one call. The kind only matters to the cloud, which has separate
   endpoints for a project and a site. */
async function _renameOneSide(side, idOrPath, kind, name) {
  return side === 'cloud'
    ? pyApi('rename_cloud', kind || currentTab, idOrPath, name)
    : pyApi('rename_local', idOrPath, name);
}

/* The local .esx on this row, if there is one. A project row has three names -
   the file on disk, the project in Ekahau, and `project.name` inside the
   archive. A site row has two. */
function _renameLocalEsx(rt) {
  if (!rt || rt.kind === 'sites') return '';
  const here = rt.side === 'local' ? rt.idOrPath : '';
  const there = (rt.partner && rt.partner.side === 'local') ? rt.partner.idOrPath : '';
  const p = String(here || there || '');
  return /\.esx$/i.test(p) ? p : '';
}

/* Bring the third name with the other two.

   The rename moved the file and the cloud project and left `project.name`
   inside the archive as it was, so the comparison reported "renamed" the
   moment it finished - and because Ekahau stamps `modifiedAt` on its own
   rename while the local file's internal date does not move, the row read
   "cloud newer" as well. A hundred pairs renamed to a new convention left a
   hundred rows complaining about a field he cannot see, which is the
   condition `tools/cloud_realign.py` exists to clear up afterwards.

   Runs only once the renames have landed: a failed rename leaves the pair
   alone, and the third name must not go on ahead of them. A failure here is
   reported and changes nothing else - the two visible names are already
   correct, and the row still offers "Set the name inside the file to match". */
async function _alignInternalName(localPath, newName) {
  if (!localPath) return;
  try {
    const r = await pyApi('set_internal_project_name', localPath, newName);
    if (r && r.error) {
      toast('Renamed, but the name inside the file could not be updated: '
            + r.error + ' Use "Set the name inside the file to match" on the row.',
            'warn');
    }
  } catch (err) {
    toast('Renamed, but the name inside the file could not be updated: '
          + err.message, 'warn');
  }
}

async function confirmRename() {
  const n = document.getElementById('renameInput').value.trim();
  if (!n || !renameTarget) { closeModal('renameModal'); return; }
  const rt = renameTarget;
  const localEsx = _renameLocalEsx(rt);
  const both = _renameBothWanted();
  const partnerDone = both && _renamePartnerAlreadyNamed(n);
  closeModal('renameModal');
  /* Where the .esx is once the renames have landed. `rename_local` moves the
     file, so the path captured above is gone by the time the inside name is
     written - every local rename reported "Local file not found". */
  let esxNow = localEsx;
  const followLocal = (side, r) => {
    if (localEsx && side === 'local' && r && r.newPath) esxNow = r.newPath;
  };

  if (!both || partnerDone) {
    opEnqueue({
      title: `Renaming to "${n}"`,
      sub: partnerDone
        ? `The ${_renamePartnerNoun(rt.partner, rt.kind)} is already called this`
        : '',
      type: 'rename', pollBackend: false, undoable: false,
      run: async () => {
        const r = await _renameOneSide(rt.side, rt.idOrPath, rt.kind, n);
        if (r && r.error) throw new Error(r.error);
        followLocal(rt.side, r);
        await _alignInternalName(esxNow, n);
        _scheduleOpRefresh();
        return r;
      },
    });
    return;
  }

  /* Both sides, in one queued item rather than two.

     Two reasons it is one. The side he clicked goes first, because that is
     the one he actually asked for; and if it fails, the partner is left
     alone - two independent items would have gone ahead and renamed the
     other half, turning a failure into a pair that disagrees.

     And a half-done pair has to *say so*. "A pair that half-renamed is worse
     than one that didn't, because he'd believe they match." So the failure
     message names which side is which and what each is now called, rather
     than reporting the second error on its own. */
  const mine = _renamePartnerNoun({ side: rt.side }, rt.kind);
  const theirs = _renamePartnerNoun(rt.partner, rt.kind);
  const partner = rt.partner;
  let firstDone = false;

  const renamePartner = async () => {
    const r = await _renameOneSide(partner.side, partner.idOrPath, rt.kind, n);
    _scheduleOpRefresh();
    if (r && r.error) {
      throw new Error(
        `The ${mine} is now "${n}". The ${theirs} is still "${partner.name}" `
        + `— renaming it failed: ${r.error}`);
    }
    followLocal(partner.side, r);
    //: Both visible names have landed, so the third one follows them.
    await _alignInternalName(esxNow, n);
    return r;
  };

  opEnqueue({
    title: `Renaming both sides to "${n}"`,
    sub: `${_renameSentenceCase(mine)} and ${theirs}`,
    type: 'rename', pollBackend: false, undoable: false,
    run: async () => {
      const first = await _renameOneSide(rt.side, rt.idOrPath, rt.kind, n);
      if (first && first.error) {
        // Nothing has moved. Say that, so a failure here does not read as
        // the dangerous one below.
        throw new Error(`Nothing was renamed — the ${mine} rename failed: ${first.error}`);
      }
      followLocal(rt.side, first);
      firstDone = true;
      return renamePartner();
    },
    // Retry picks up where it stopped rather than repeating a rename that
    // already landed.
    retryFn: async () => (firstDone
      ? renamePartner()
      : _renameOneSide(rt.side, rt.idOrPath, rt.kind, n).then(r => {
          if (r && r.error) throw new Error(r.error);
          followLocal(rt.side, r);
          firstDone = true;
          return renamePartner();
        })),
  });
}

/* What a local folder holds, in words, for the dialogs that delete it.

   The single-folder dialog counted floor plans, images and other files and
   never the .esx projects, and the bulk dialog listed a folder by name and
   "on this computer" and nothing else - so the files that are most often the
   only copy were the ones neither dialog mentioned. `folder_inventory`
   already counted them. Empty when the page has no inventory for the path,
   which is not the same as an empty folder, so it claims nothing. */
function localFolderContentsText(path) {
  const l = localByPath(path), s = l && l.src;
  if (!s || !s.total) return '';
  const bits = [];
  if (s.esx) bits.push(`${s.esx} .esx project${s.esx > 1 ? 's' : ''}`);
  const other = (s.total || 0) - (s.esx || 0);
  if (other > 0) bits.push(`${other} other file${other > 1 ? 's' : ''}`);
  if (s.tuckedCount) bits.push(`${s.tuckedCount} in archive/output/backup subfolders`);
  return bits.join(', ');
}

function startDelete(side, idOrPath, name, isDir, kind) {
  kind = kind || currentTab;
  deleteTarget = { side, idOrPath, kind, name };
  let warn;
  if (side === 'cloud') {
    // The details go in the dialog, because the list they would otherwise be
    // read from is greyed out behind it.
    _setDeleteWhat('deleteWhat',
      _deleteWhatHtml([_cloudDeleteEntry(idOrPath, name, kind === 'sites')]));
    warn = kind === 'sites'
      ? `This is a <b>whole site</b>. Projects inside it are not deleted. Once this runs it will not exist on Ekahau Cloud anymore, for anyone. There is no trash to recover it from.`
      : `Once this runs it will not exist on Ekahau Cloud anymore, for anyone. There is no trash to recover it from. Your local copy, if you have one, is not touched.`;
  } else {
    _setDeleteWhat('deleteWhat', '');
    warn = isDir
      ? `Delete the local folder <b>"${e(name)}"</b> and <b>everything inside it</b> from disk. This cannot be undone.`
      : `Delete the local file <b>"${e(name)}.esx"</b> from disk. This cannot be undone.`;
    if (isDir) {
      const l = localByPath(idOrPath), s = l && l.src;
      if (s && s.esx) {
        warn += `<div class="del-warn">&#9888; This folder holds <b>${s.esx} .esx project${s.esx > 1 ? 's' : ''}</b>. Any that are not also in Ekahau Cloud are deleted for good.</div>`;
      }
      if (s && s.srcCount) {
        const bits = [];
        if (s.plans) bits.push(`${s.plans} floor plan${s.plans > 1 ? 's' : ''}`);
        if (s.images) bits.push(`${s.images} image${s.images > 1 ? 's' : ''}`);
        if (s.other) bits.push(`${s.other} other file${s.other > 1 ? 's' : ''}`);
        warn += `<div class="del-warn">&#9888; This folder holds <b>${s.srcCount} source file${s.srcCount > 1 ? 's' : ''}</b> (${bits.join(', ')} · ${e(s.srcSizeH)}) that are <b>not on Ekahau Cloud</b>. Deleting removes the only copy.</div>`;
      }
      /* The listing above deliberately skips archive, output and backup
         subfolders, so a folder whose remaining content is a year of archived
         surveys counted zero source files and this dialog said nothing about
         them at all. They go with the folder like everything else. */
      if (s && s.tuckedCount) {
        warn += `<div class="del-warn">&#9888; It also holds <b>${s.tuckedCount} file${s.tuckedCount > 1 ? 's' : ''}</b> (${e(s.tuckedSizeH)}) in archive, output or backup subfolders, not listed above. Those are deleted too.</div>`;
      }
    }
  }
  document.getElementById('deleteTitle').textContent =
    side === 'cloud' ? 'Delete from Ekahau Cloud?' : 'Delete?';
  document.getElementById('deleteSub').innerHTML = warn;
  _setDeleteBtn(side === 'cloud' ? 'Delete from cloud' : 'Delete');
  showModal('deleteModal');
}

/* The red button is the safeguard, and the only one.

   Typing the word DELETE used to be required for every cloud deletion. It
   added no information - it could not tell him *which* project he had
   selected, which is the thing that actually protects him - and he deletes
   routinely: "even Ekahau doesn't do that, they just put up a nice modal that
   has a red delete button." Friction that conveys nothing trains people to
   click through the dialogs that do convey something.

   So: name the thing, say what happens to it, and offer a red button. */
function _setDeleteBtn(label) {
  const btn = document.getElementById('deleteBtn');
  if (btn) btn.textContent = label;
}
/* ---- Saying what is about to be destroyed -------------------------------

   The confirm dialog greys out the list behind it, so the row he was looking
   at is no longer readable - and he was relying on reading it to check he had
   the right one. His report: "it greys the background out so you can't
   remember what it is you're deleting to double check."

   Naming it in the dialog is the fix rather than lightening the backdrop,
   because a backdrop only works when the row happens to be on screen, not
   scrolled away, and not behind the dialog itself. A confirmation for an
   irreversible action should state what it will destroy without the reader
   having to look anywhere else.

   **Size is deliberately not shown**, for the reason `_row_meta` in
   `tools/cloud_manager.py` already gives: cloud projects are stored
   uncompressed and local `.esx` are ZIP-deflated, so the same project reads
   5-10x different. In a dialog whose whole job is "is this the one I mean?",
   a number that disagrees with the local file by a factor of eight is worse
   than no number. The site and the modified date are the discriminators that
   actually answer it, and they cannot mislead. */

function _cloudDetailsById(id) {
  if (!id || !data) return null;
  let found = null;
  const consider = (obj, siteName) => {
    if (found || !obj || obj.id !== id) return;
    found = { obj: obj, siteName: siteName || obj.siteName || '' };
  };
  // On the Projects tab a top-level entry is the project; on the Sites tab it
  // is a site carrying children. One walk covers both.
  const walk = (node) => {
    if (!node) return;
    consider(node, '');
    const kids = node.children;
    if (!kids) return;
    (kids.matched || []).forEach(p => consider(p.cloud, node.name));
    (kids.cloudOnly || []).forEach(c => consider(c, node.name));
  };
  (data.matched || []).forEach(p => walk(p.cloud));
  (data.cloudOnly || []).forEach(walk);
  return found;
}

function _sharedWithLine(cloudObj) {
  const me = ((data && data.currentUser) || '').toLowerCase();
  const others = ((cloudObj && cloudObj.sharedWith) || [])
    .map(x => String(x || '').toLowerCase())
    .filter(x => x && x !== me);
  if (!others.length) return null;
  // Deleting something other people are using is a different decision from
  // deleting something only you can see, so it is called out rather than
  // listed as one detail among several.
  // Every address, not three and a count. Who loses access is the decision,
  // and a decision cannot be made from "and 2 more".
  return 'Shared with ' + e(others.join(', ')) + ' — they will lose access';
}

function _deleteWhatRow(entry) {
  const bits = [];
  if (entry.siteName) bits.push('in ' + e(entry.siteName));
  if (entry.modified) bits.push(e(entry.modified));
  const shared = entry.sharedLine;
  return '<div class="delete-what-item">'
    + '<div class="delete-what-name">' + e(entry.name || 'Untitled') + '</div>'
    + (bits.length ? '<div class="delete-what-meta">' + bits.join(' · ') + '</div>' : '')
    + (shared ? '<div class="delete-what-shared">' + shared + '</div>' : '')
    + '</div>';
}

function _cloudDeleteEntry(id, fallbackName, isSite) {
  const hit = _cloudDetailsById(id);
  const obj = hit && hit.obj;
  return {
    name: (obj && obj.name) || fallbackName || id,
    siteName: isSite ? '' : (hit && hit.siteName) || '',
    // The row's own meta line is already "when it changed", formatted the way
    // the rest of the page formats it - so the dialog and the list agree.
    modified: (obj && obj.meta) || '',
    sharedLine: _sharedWithLine(obj),
    isSite: !!isSite,
  };
}

/* Every item, however many there are.

   This used to show eight and "and 12 more", which hid twelve of the things
   about to be destroyed to save vertical space. His rule: "it would be better
   if it was easily readable and lengthy than if it's brief in order to save
   screen real estate." The block scrolls; nothing is withheld. */
function _deleteWhatHtml(entries) {
  if (!entries || !entries.length) return '';
  return '<div class="delete-what-label">'
    + (entries.length === 1 ? 'You are deleting' : 'You are deleting ' + entries.length + ' items')
    + '</div>'
    + entries.map(_deleteWhatRow).join('');
}

/* Filling the "what you are deleting" block in whichever dialog needs it. */
function _setDeleteWhat(id, whatHtml) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = whatHtml || '';
  el.hidden = !whatHtml;
}

// ── Styled stand-in for window.confirm() ──
// The native dialog can't be styled, doesn't wrap a multi-part bulk-action
// summary cleanly, and vanishes with no trace once dismissed. Bulk actions
// (Sync) that need the user to actually read a breakdown before committing
// use this instead: showConfirmModal(title, bodyHtml, confirmLabel) -> Promise<boolean>.
let _pendingConfirmAction = null;
/* Which file is in the way, and the three things he can do about it.

   Built on the ordinary confirm rather than a fourth modal, so it looks like
   every other question the tool asks. **Keep both is the default button**,
   because it is the only one of the three that cannot lose anything -
   overwrite is a deliberate second click, which is the same friction every
   other unrecoverable action here carries.

   Resolves to 'keepboth', 'overwrite', or a falsy value for cancel. */
function _askAboutExistingFile(r) {
  const body =
      '<p>A file of that name is already in <b>' + e(r.folder || '') + '</b>:</p>'
    + '<p class="sub mono-path">' + e(r.existingPath || r.existingName || '') + '</p>'
    + '<p class="sub"><b>Keep both</b> saves the download beside it with a '
    + 'timestamp, and changes nothing that is already there.</p>'
    + '<p class="sub warn"><b>Replace it</b> overwrites that file with the '
    + 'cloud copy. No copy is kept, so whatever is in it now is gone.</p>'
    + '<p class="sub"><button class="btn btn-secondary" '
    + 'data-action="call" data-fn="_resolveConfirmAction" data-arg="overwrite">Replace it</button></p>';
  return new Promise(resolve => {
    _pendingConfirmAction = (v) => resolve(v === true ? 'keepboth' : v);
    document.getElementById('confirmActionTitle').textContent =
      'That file is already there';
    document.getElementById('confirmActionBody').innerHTML = body;
    document.getElementById('confirmActionOkBtn').textContent = 'Keep both';
    showModal('confirmActionModal');
  });
}

function showConfirmModal(title, bodyHtml, confirmLabel) {
  return new Promise(resolve => {
    _pendingConfirmAction = resolve;
    document.getElementById('confirmActionTitle').textContent = title;
    document.getElementById('confirmActionBody').innerHTML = bodyHtml;
    const ok = document.getElementById('confirmActionOkBtn');
    ok.textContent = confirmLabel || 'Continue';
    //: A pick list with nothing ticked disables it, and a cancel left it so for
    //: whichever question came next.
    ok.disabled = false;
    showModal('confirmActionModal');
  });
}
function _resolveConfirmAction(result) {
  const resolve = _pendingConfirmAction;
  _pendingConfirmAction = null;
  closeModal('confirmActionModal');
  if (resolve) resolve(result);
}

async function confirmDelete() {
  if (!deleteTarget) { closeModal('deleteModal'); return; }
  closeModal('deleteModal');

  if (deleteTarget.bulk) {
    const items = deleteTarget.bulk;
    const runBulk = () => {
      clearSelection();
      for (const d of items) {
        const label = d.kind === 'cloud'
          ? `Deleting cloud "${d.name || d.id}"`
          : `Deleting local "${d.name || d.path}"`;
        opEnqueue({
          title: label,
          type: 'delete', pollBackend: false, undoable: false,
          run: async () => {
            const kind = d.context || currentTab;
            const r = d.kind === 'cloud'
              ? await pyApi('delete_cloud', kind, d.id)
              : await pyApi('delete_local', d.path);
            if (r && r.error) throw new Error(r.error);
            _scheduleOpRefresh();
            return r;
          },
        });
      }
    };
    const cloudItems = items.filter(d => d.kind === 'cloud');
    if (cloudItems.length) {
      const nCloudSite = cloudItems.filter(d => (d.context || currentTab) === 'sites').length;
      const nCloudProject = cloudItems.length - nCloudSite;
      const bits = [];
      if (nCloudSite) bits.push(`<b>${nCloudSite}</b> whole site${nCloudSite === 1 ? '' : 's'} — every project inside ${nCloudSite === 1 ? 'it' : 'them'} goes too`);
      if (nCloudProject) bits.push(`<b>${nCloudProject}</b> project${nCloudProject === 1 ? '' : 's'}`);
      runBulk();
    } else {
      runBulk();
    }
    return;
  }
  const single = deleteTarget;
  const runSingle = () => {
    const label = single.side === 'cloud'
      ? `Deleting cloud ${(single.kind || currentTab) === 'sites' ? 'site' : 'project'}`
      : 'Deleting local file';
    opEnqueue({
      title: label,
      type: 'delete', pollBackend: false, undoable: false,
      run: async () => {
        const r = single.side === 'cloud'
          ? await pyApi('delete_cloud', single.kind || currentTab, single.idOrPath)
          : await pyApi('delete_local', single.idOrPath);
        if (r && r.error) throw new Error(r.error);
        _scheduleOpRefresh();
        return r;
      },
    });
  };
  runSingle();
}

async function createSite() {
  const n = document.getElementById('newSiteName').value.trim();
  if (!n) return;
  const doCloud = document.getElementById('createCloud').checked;
  const doLocal = document.getElementById('createLocal').checked;
  if (!doCloud && !doLocal) { toast('Select at least one destination', 'error'); return; }
  try {
    const results = [];
    let localSubfolders = [];
    if (doCloud) {
      const r = await pyApi('create_site', n);
      if (r && r.error) { toast('Cloud: ' + r.error, 'error'); return; }
      results.push('cloud');
    }
    if (doLocal) {
      const r = await pyApi('create_local_folder', n);
      if (r && r.error) { toast('Local: ' + r.error, 'error'); return; }
      localSubfolders = (r && r.subfolders) || [];
      results.push('local');
    }
    const where = results.join(' + ');
    const suffix = localSubfolders.length ? ' — local side got ' + localSubfolders.join('/') + ' subfolders' : '';
    toast('Created "' + n + '" (' + where + ')' + suffix, 'success'); closeModal('createModal');
    document.getElementById('newSiteName').value = '';
    document.getElementById('createCloud').checked = true;
    document.getElementById('createLocal').checked = true;
    refreshData();
  } catch (err) { toast(err.message, 'error'); }
}
async function createFromLocal(name) {
  try {
    const r = await pyApi('create_site', name);
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast('Created cloud site', 'success'); refreshData();
  } catch (err) { toast(err.message, 'error'); }
}
async function uploadFromLocal(path, name, siteId) {
  const msg = siteId
    ? `Upload "${name}.esx" to Ekahau Cloud and assign to site?`
    : `Upload "${name}.esx" to Ekahau Cloud?`;
  if (!confirm(msg)) return;
  try {
    const r = await runWithProgress(
      { title: `Uploading "${name}.esx"`,
        subtitle: 'Sending to Ekahau Cloud — larger projects take longer.' },
      (opId) => pyApi('upload_project', path, siteId || undefined, opId)
    );
    if (r && r.error) { toast(r.error, 'error'); return; }
    if (r && r.warning) toast(r.warning, 'warn');
    else if (r && r.syncedBack) toast('Uploaded and synced "' + name + '.esx"', 'success');
    else toast('Uploaded "' + name + '.esx"', 'success');

    refreshData();
  } catch (err) { toast(err.message, 'error'); }
}

async function downloadThenMove(projectId, projectName) {

  const rd = rowData['ct:' + projectId] || rowData['c:' + projectId]
    || rowData['op:' + projectId] || rowData['p:' + projectId];
  const siteName = rd && (rd.siteName || (rd.cloud && rd.cloud.siteName)) || '';
  /* No site means no folder to follow - a colleague's project never has one.
     He is asked where it goes before it is fetched, not after. */
  if (!siteName) {
    return downloadProjects([{ id: projectId, name: projectName, siteName: '' }], 0);
  }
  const destFolder = siteName;
  const promptMsg = `Download "${projectName}" into ${_dlPath(siteName, projectName)}?`;
  if (!confirm(promptMsg)) return;
  /* An unpaired cloud project: the row has no local side, which is why this
     could not be marked at all until `_rowKey` stopped requiring both. */
  _setRowBusy(projectId, '', 'Downloading from Ekahau Cloud…');
  try {
    const r = await runWithProgress(
      { title: `Downloading "${projectName}"`,
        subtitle: `Landing in ${siteName} — the project's site folder.` },
      (opId) => pyApi('download_project', projectId, destFolder, opId, 'refuse')
    );
    /* A file already at the destination is a question, not a failure.

       This used to toast `'<name>' already exists in <folder>` and stop -
       no path, no options - and it is the error he hit on a row the list
       had just called cloud-only. Whatever put the file there, the way
       forward is the same three choices, and the path is what tells him
       which file he is deciding about. */
    if (r && r.code === 'exists') {
      const choice = await _askAboutExistingFile(r);
      if (!choice) return;
      const again = await runWithProgress(
        { title: `Downloading "${projectName}"`,
          subtitle: choice === 'overwrite'
            ? 'Replacing the file already there.'
            : 'Saving alongside the file already there.' },
        (opId) => pyApi('download_project', projectId, destFolder, opId, choice)
      );
      if (again && again.error) { toast(again.error, 'error'); return; }
      toast(again.replaced
              ? `Replaced "${again.name || projectName}" in ${destFolder}`
              : `Saved "${again.name || projectName}" alongside the existing file`,
            'success');
      _scheduleOpRefresh();
      return;
    }
    if (r && r.error) { toast(r.error, 'error'); return; }
    toast(`Downloaded "${r.name || projectName}" into ${siteName}`, 'success');
    _scheduleOpRefresh();
  } catch (err) {
    toast(err.message || 'Download failed', 'error');
  } finally {
    _setRowBusy(projectId, '', null);
  }
}

/* Download, with where it lands decided up front and shown in full.

   Two things were wrong, both from one afternoon of pulling a colleague's
   designs down. A project in no site - which is every project a colleague
   shares, since only the owner can assign one - was saved into a new folder
   named after it, one at a time, and the site picker opened *after* each
   download to ask where it should have gone. And the bulk route queued the
   same downloads with no question at all and no path anywhere on screen.

   A colleague's work has no site to follow, so the destination is simply a
   local folder he chooses - any folder under the project folder, including
   one that has no cloud site and never will. The dialog shows every resulting
   path before anything is fetched. */
let _dlCtx = null;

//: The clean-up `download_project` applies to a folder or file name, so the
//: path shown here is the path written.
function _dlSafeName(name) {
  return String(name || '').replace(/[<>:"/\\|?*]/g, '-').trim().replace(/\.+$/, '');
}

function _dlPath(folder, name) {
  const prefix = _outputDirPrefix();
  const sep = prefix.includes('\\') ? '\\' : '/';
  return prefix + sep + folder + sep + (_dlSafeName(name) || '?') + '.esx';
}

//: One folder per item for the current choice, or null while it is unset.
function _dlFolders() {
  if (!_dlCtx) return null;
  const sel = document.getElementById('dlDest');
  const v = sel ? sel.value : '';
  if (v === '__site__') {
    const f = _dlCtx.items.map(d => _dlSafeName(d.siteName));
    return f.every(Boolean) ? f : null;
  }
  if (v === '__new__') {
    const inp = document.getElementById('dlNew');
    const f = _dlSafeName(inp ? inp.value : '');
    return f ? _dlCtx.items.map(() => f) : null;
  }
  const f = _dlSafeName(v);
  return f ? _dlCtx.items.map(() => f) : null;
}

function _dlUpdate() {
  if (!_dlCtx) return;
  const sel = document.getElementById('dlDest');
  const inp = document.getElementById('dlNew');
  if (inp) inp.hidden = !(sel && sel.value === '__new__');
  const folders = _dlFolders();
  const prev = document.getElementById('dlPreview');
  if (prev) {
    prev.innerHTML = '<table class="sync-plan"><thead><tr><th>Project</th>'
      + '<th>Saved as</th></tr></thead><tbody>'
      + _dlCtx.items.map((d, i) => '<tr><td class="sync-plan-name">' + e(d.name) + '</td>'
        + '<td class="sync-plan-name"><span class="mono-path">'
        + (folders ? e(_dlPath(folders[i], d.name)) : '<i>choose a folder above</i>')
        + '</span></td></tr>').join('')
      + '</tbody></table>';
  }
  //: Kept as it changes, because the dialog's body is gone by the time the
  //: answer arrives.
  const ex = document.getElementById('dlExists');
  _dlCtx.picked = folders ? { folders, exists: ex ? ex.value : 'keepboth' } : null;
  const ok = document.getElementById('confirmActionOkBtn');
  if (ok) ok.disabled = !folders;
}

/* Resolves to { folders, exists } once he confirms, or null. `folders[i]` is
   where `items[i]` goes. */
async function _askDownloadPlan(items, leftOut) {
  if (!_outputDir) {
    toast('No local project folder is set yet - pick one first (Local folder in the menu).', 'error');
    return null;
  }
  const folders = [];
  try {
    const d = await pyApi('get_data', 'sites');
    const seen = new Set();
    ((d.matched || []).map(p => p.local).concat(d.localOnly || [])).forEach(l => {
      if (l && l.isDir !== false && l.name && !seen.has(l.name)) {
        seen.add(l.name);
        folders.push(l.name);
      }
    });
    folders.sort((x, y) => x.localeCompare(y));
  } catch (err) { /* the list is a convenience; "New folder" still works */ }
  const allSited = items.every(d => _dlSafeName(d.siteName));
  _dlCtx = { items };
  const n = items.length;
  let body = '<p class="sub">' + n + ' project' + (n === 1 ? '' : 's')
    + ' will be saved as .esx file' + (n === 1 ? '' : 's') + '. Nothing on '
    + 'Ekahau Cloud is changed.</p>'
    + '<p class="sub">Project folder: <span class="mono-path">' + e(_outputDir) + '</span></p>'
    + '<p><label>Save into <select id="dlDest" data-action-change="call" data-fn="_dlUpdate">'
    + (allSited
        ? '<option value="__site__" selected>Each project\'s own site folder</option>'
        : '<option value="" selected>Choose a folder&hellip;</option>')
    + folders.map(f => '<option value="' + a(f) + '">' + e(f) + '</option>').join('')
    + '<option value="__new__">A new folder&hellip;</option></select></label> '
    + '<input type="text" id="dlNew" placeholder="New folder name" hidden '
    + 'data-action-input="call" data-fn="_dlUpdate"></p>'
    + '<p class="sub">Someone else\'s projects cannot be put in a site, so keep '
    + 'them in any folder you like - one that has no cloud site is fine.</p>'
    + '<p><label>If a file of that name is already there <select id="dlExists" data-action-change="call" data-fn="_dlUpdate">'
    + '<option value="keepboth" selected>Keep both (the new one gets a timestamp)</option>'
    + '<option value="refuse">Skip it</option>'
    + '<option value="overwrite">Replace it (no copy is kept)</option></select></label></p>'
    + '<div class="sync-plan-wrap" id="dlPreview"></div>';
  if (leftOut) {
    body += '<p class="sub">' + leftOut + ' selected project'
      + (leftOut === 1 ? ' already has' : 's already have') + ' a local copy and '
      + (leftOut === 1 ? 'is' : 'are') + ' not in this list. Use Sync to refresh '
      + (leftOut === 1 ? 'it' : 'them') + '.</p>';
  }
  const ctx = _dlCtx;
  const shown = showConfirmModal('Download ' + n + ' project' + (n === 1 ? '' : 's'),
    body, 'Download ' + n);
  _dlUpdate();
  const ok = await shown;
  const okBtn = document.getElementById('confirmActionOkBtn');
  if (okBtn) okBtn.disabled = false;
  _dlCtx = null;
  return ok ? ctx.picked : null;
}

async function downloadProjects(items, leftOut) {
  const plan = await _askDownloadPlan(items, leftOut);
  if (!plan) return;
  clearSelection();
  const out = { done: 0, skipped: 0, failed: 0 };
  const call = async (d, folder, opId) => {
    const r = await pyApi('download_project', d.id, folder, opId, plan.exists);
    if (r && r.code === 'exists' && plan.exists === 'refuse') {
      throw new Error('Skipped - a file of that name is already in ' + folder);
    }
    if (r && r.error) throw new Error(r.error);
    return r;
  };
  const waits = items.map((d, i) => {
    const folder = plan.folders[i];
    const { promise } = opEnqueue({
      title: 'Downloading "' + d.name + '.esx" → ' + folder,
      type: 'download', pollBackend: true, undoable: false,
      retryFn: (newId) => call(d, folder, newId),
      run: (opId) => call(d, folder, opId),
    });
    return promise.then(() => { out.done++; }).catch(err => {
      if (/^Skipped/.test((err && err.message) || '')) out.skipped++; else out.failed++;
    });
  });
  await Promise.all(waits);
  _scheduleOpRefresh();
  const where = new Set(plan.folders);
  const bits = [];
  if (out.done) bits.push('Downloaded ' + out.done + (where.size === 1
    ? ' into ' + _outputDirPrefix() + (_outputDirPrefix().includes('\\') ? '\\' : '/') + plan.folders[0]
    : ' into ' + where.size + ' folders'));
  if (out.skipped) bits.push(out.skipped + ' skipped (already there)');
  if (out.failed) bits.push(out.failed + ' failed');
  toast(bits.join(', ') || 'Nothing downloaded', out.failed ? 'error' : 'success');
}

/* The selection bar's Download. Any cloud project can be fetched - reading is
   not gated on owning it - so a colleague's are included; a project the
   selection already has a local copy of is left out and counted, because
   replacing a local file is Sync's job and asks a different question. */
function bulkDownload() {
  const items = selectedSyncItems();
  const cloud = items.filter(d => d.kind === 'cloud' && isProjectSyncItem(d));
  const leftOut = items.filter(isFilePairItem).length;
  if (!cloud.length) {
    toast(leftOut
      ? 'Every selected project already has a local copy. Use Sync to refresh them.'
      : 'Select one or more cloud projects first.', 'info');
    return;
  }
  return downloadProjects(
    cloud.map(d => ({ id: d.id, name: d.name, siteName: d.siteName || '' })),
    leftOut);
}

async function pickFolder() {
  const r = await pyApi('pick_folder');
  if (!r || r.error) { if (r && r.error !== 'No folder selected') toast(r.error, 'error'); return; }
  if (r.path) {
    _outputDir = r.path;
    rememberProjectDirectory(r.path);
  }
  refreshData();
}

async function createLocalFolder(name) {
  try {
    const r = await pyApi('create_local_folder', name);
    if (r && r.error) { toast(r.error, 'error'); return; }
    const sf = (r && r.subfolders) || [];
    const suffix = sf.length ? ' with ' + sf.join('/') + ' subfolders' : '';
    toast('Created local folder "' + name + '"' + suffix, 'success');
    refreshData();
  } catch (err) { toast(err.message, 'error'); }
}

let _moveToSiteTargets = [];
let _moveToSiteSites = [];

function _fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function _extractSiteCode(name) {
  const m = ((name || '').trim()).match(/^([A-Z]{2,}\d+)/);
  return m ? m[1] : null;
}

function _fuzzySim(a, b) {
  const words = s => new Set(((s || '').toLowerCase().match(/[a-z0-9]+/g)) || []);
  const aw = words(a), bw = words(b);
  if (!aw.size || !bw.size) return 0;

  let inter = 0;
  aw.forEach(w => { if (bw.has(w)) inter++; });
  const uni = aw.size + bw.size - inter;
  const jaccard = uni > 0 ? inter / uni : 0;

  const meanA = new Set([...aw].filter(w => w.length > 2));
  const meanB = new Set([...bw].filter(w => w.length > 2));
  let meanInter = 0;
  meanA.forEach(w => { if (meanB.has(w)) meanInter++; });
  const minMean = Math.min(meanA.size, meanB.size);
  const containment = (meanInter >= 2 && minMean > 0) ? meanInter / minMean : 0;

  return Math.max(jaccard, containment);
}

/* The discriminators below are a port of `discriminators_reason` in
   tools/cloud_manager.py, and have to agree with it name for name -
   `tests/test_cloud_site_suggestion.py` runs both over the same pairs. They
   exist because the suggester had none: a shared site code added a flat +1.0,
   so a new project for one building of a site was filed under another building
   of it, and "SITE1 Bldg 7" took the first of "Bldg 5" / "Bldg 6" it reached. */
const _BUILDING_RE = /\b(?:building|bldg|bld)\b\.?\s*(\d+|[A-Za-z])(?![A-Za-z0-9])/i;
const _YEARISH_RE = /^(?:19|20)\d{2}$/;
const _SURVEY_PHASE_TOKENS = [
  ['baseline', 'baseline'], ['remediation', 'remediation'],
  ['cleanroom', 'cleanroom'], ['predictive', 'predictive'],
  ['post-install', 'postinstall'], ['postinstall', 'postinstall'],
  ['post_install', 'postinstall'], ['pre-install', 'preinstall'],
  ['preinstall', 'preinstall'], ['as-built', 'asbuilt'], ['asbuilt', 'asbuilt'],
  ['as-ran', 'asran'], ['asran', 'asran'],
  ['validation', 'validation'], ['tvr', 'validation'],
];

function _buildingToken(name) {
  const m = _BUILDING_RE.exec(name || '');
  return m ? m[1].toUpperCase() : null;
}
function _streetNumber(name) {
  const stripped = (name || '').trim().replace(/^\s*[A-Za-z]{2,}\d+/, '');
  const re = /\b(\d{3,6})\b/g;
  let m;
  while ((m = re.exec(stripped))) {
    if (!_YEARISH_RE.test(m[1])) return m[1];
  }
  return null;
}
function _surveyPhase(name) {
  const n = (name || '').toLowerCase();
  for (const [token, phase] of _SURVEY_PHASE_TOKENS) {
    const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?<![A-Za-z0-9])' + esc + '(?![A-Za-z0-9])').test(n)) return phase;
  }
  return null;
}
function _discriminatorsConflict(a, b) {
  const ba = _buildingToken(a), bb = _buildingToken(b);
  if (ba && bb && ba !== bb) return true;
  const sa = _streetNumber(a), sb = _streetNumber(b);
  if (sa && sb && sa !== sb) return true;
  const pa = _surveyPhase(a), pb = _surveyPhase(b);
  return !!(pa && pb && pa !== pb);
}

/* A version or revision tag says which copy of the work this is, not where it
   is. "v3" on a project and not on its site is noise that dilutes the
   similarity, and it is what every upload in a fresh round of surveys carries. */
function _withoutVersionTags(name) {
  return (name || '').replace(/(?<![A-Za-z0-9])(?:v|rev)\s?\d+(?:\.\d+)*(?![A-Za-z0-9])/gi, ' ');
}

/* The floor under a shared site code mirrors `_CODE_SIM_FLOOR` in the server's
   pairing: a code says same place, not same project, so names with nothing
   else in common are not a match. A tie is not a pick either - two sites the
   name fits equally well is a question for him, and the first one in the
   sorted list is not an answer. */
const _SITE_CODE_SIM_FLOOR = 0.3;
const _SITE_NAME_SIM_FLOOR = 0.5;
const _SITE_TIE_MARGIN = 0.05;

function _suggestSiteFor(itemName, sites, t) {
  if (!itemName || !sites || !sites.length) return null;

  if (t && t.kind === 'local' && t.path) {
    const parts = (t.path || '').split(/[\\/]/);
    const parentFolder = parts.length >= 2 ? parts[parts.length - 2] : '';
    const looksLikeAutoFolder = parentFolder && (parentFolder === itemName || parentFolder === (t.name || ''));
    if (parentFolder && !looksLikeAutoFolder) {
      const idx = sites.findIndex(s =>
        (s.localFolder || s.name || '') === parentFolder);
      if (idx >= 0) return { idx, score: 2.0 };
    }
  }

  const itemCode = _extractSiteCode(itemName);
  const itemWords = _withoutVersionTags(itemName);
  const scored = [];
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (!s || !s.name) continue;
    if (_discriminatorsConflict(itemName, s.name)) continue;
    const sim = _fuzzySim(itemWords, _withoutVersionTags(s.name));
    const siteCode = _extractSiteCode(s.name);
    const sameCode = !!(itemCode && siteCode && itemCode === siteCode);
    if (sameCode ? sim < _SITE_CODE_SIM_FLOOR : sim < _SITE_NAME_SIM_FLOOR) continue;
    scored.push({ idx: i, score: sim + (sameCode ? 1.0 : 0) });
  }
  if (!scored.length) return null;
  scored.sort((x, y) => y.score - x.score);
  if (scored.length > 1 && scored[0].score - scored[1].score < _SITE_TIE_MARGIN) return null;
  return scored[0];
}

async function assignOrphanToSite(projectId, siteId, projectName, siteName) {
  if (!projectId || !siteId) return;
  try {
    const r = await pyApi('assign_to_site', siteId, projectId);
    if (r && r.error) { toast('Assign failed: ' + r.error, 'error'); return; }
    toast(`Assigned "${projectName}" to ${siteName}`, 'success');
    refreshData();
  } catch (err) {
    toast('Assign failed: ' + (err.message || 'unknown'), 'error');
  }
}

async function startMoveToSite(projectId, projectName) {
  const key = 'c:' + projectId;
  const d = rowData[key];
  _moveToSiteTargets = [{
    kind: 'cloud', id: projectId, name: projectName,
    size: d && d.size, owner: d && d.owner,
    destValue: '', destNewName: '', destAuto: false,
  }];
  await _openMoveToSitePicker();
}

async function startMoveLocalToSite(path, name) {
  const key = 'l:' + path;
  const ct = 'ct-l:' + path;
  const d = rowData[key] || rowData[ct];
  _moveToSiteTargets = [{
    kind: 'local', path, name,
    size: d && d.size, owner: d && d.owner,
    destValue: '', destNewName: '', destAuto: false,
  }];
  await _openMoveToSitePicker();
}
async function bulkMoveToSite() {
  const seenSide = new Set();
  const targets = [...selected].flatMap(k => movableSidesOf(rowData[k]))
    .filter(sd => {
      const idk = sd.kind + ':' + (sd.id || sd.path);
      if (seenSide.has(idk)) return false;
      seenSide.add(idk);
      return true;
    })
    .map(sd => ({
      kind: sd.kind, id: sd.id, path: sd.path, name: sd.name,
      size: sd.size, owner: sd.owner,
      destValue: '', destNewName: '', destAuto: false,
    }));
  const notMine = _selectedNotMine();
  if (notMine.length) toast(_notMineSentence(notMine, 'move'), 'info');
  if (!targets.length) {
    if (!notMine.length) toast('Select cloud projects or local .esx files first', 'info');
    return;
  }
  _moveToSiteTargets = targets;
  await _openMoveToSitePicker();
}

async function _openMoveToSitePicker() {
  const n = _moveToSiteTargets.length;
  const isBulk = n > 1;

  document.getElementById('moveToSiteTitle').textContent =
    isBulk ? `Move ${n} items to Site`
           : `Move "${_moveToSiteTargets[0].name}${_moveToSiteTargets[0].isDir ? '' : '.esx'}" to Site`;
  document.getElementById('moveToSiteLabel').textContent =
    isBulk ? `Confirm each destination — auto-picked when we recognize the site, otherwise pick manually.`
           : `Confirm the file and destination — then click Move.`;

  document.getElementById('moveToSiteSource').innerHTML = '';
  const globalInput = _taGetInput('global');
  const globalList = _taGetList('global');
  if (globalInput) globalInput.value = '';
  if (globalList) { globalList.innerHTML = ''; globalList.hidden = true; }
  _setDestPreview(null);

  const intoLabel = document.querySelector('.mv-into-label');
  if (intoLabel) {
    intoLabel.textContent = isBulk ? 'Apply one site to all (optional)' : 'Into site';
  }
  if (globalInput) {
    globalInput.placeholder = isBulk
      ? 'Optional — type a site to stamp on every row above'
      : 'Type to search sites, or pick from the list…';
  }

  showModal('moveToSiteModal');
  try {
    const d = await pyApi('get_data', 'sites');
    const rows = [];
    (d.matched || []).forEach(p => rows.push({
      id: p.cloud.id, name: p.cloud.name, localFolder: p.local && p.local.name || '',
    }));
    (d.cloudOnly || []).forEach(s => rows.push({ id: s.id, name: s.name, localFolder: '' }));
    (d.localOnly || []).forEach(f => rows.push({ id: '', name: f.name, localFolder: f.name }));
    rows.sort((x,y) => (x.name||'').localeCompare(y.name||''));
    _moveToSiteSites = rows;

    _moveToSiteTargets.forEach(t => {
      const guess = _suggestSiteFor(t.name, rows, t);
      if (guess) { t.destValue = 'i:' + guess.idx; t.destAuto = true; }
    });

    _renderMoveSource();

    if (globalInput && !isBulk) {
      globalInput.value = _taDisplayText(_moveToSiteTargets[0]);
    }
    _refreshPathPreview();
  } catch (err) { toast('Could not load sites', 'error'); }
}

function _renderMoveSource() {
  const container = document.getElementById('moveToSiteSource');
  const isBulk = _moveToSiteTargets.length > 1;
  if (!isBulk) {
    const t = _moveToSiteTargets[0];
    container.innerHTML = _sourceItemHtml(t, 0, false);
    return;
  }
  container.innerHTML = _moveToSiteTargets.map((t, i) => _sourceItemHtml(t, i, true)).join('');
}
function _sourceItemHtml(t, i, includePicker) {
  const isCloud = t.kind === 'cloud';
  const icon = isCloud ? '☁' : '📁';
  const badge = isCloud ? 'Cloud' : 'Local';
  const badgeClass = isCloud ? 'cloud' : 'local';
  const meta = [t.size ? _fmtSize(t.size) : '', t.owner || ''].filter(Boolean).join(' · ');
  const picker = includePicker ? `
    <div class="mv-item-dest-row">
      <label>Into:</label>
      <div class="mv-ta mv-item-ta" data-idx="${i}">
        <input type="text" class="mv-ta-input" data-idx="${i}"
               value="${a(_taDisplayText(t))}"
               placeholder="Type to search sites…"
               autocomplete="off"
               data-action-focus="call" data-fn-focus="_taShow" data-action-input="call" data-fn-input="_taFilter" data-action-blur="call" data-fn-blur="_taBlur" data-action-keydown="call" data-fn-keydown="_taKey" data-arg-event="1" data-arg-this="1">
        <button type="button" class="mv-ta-clear" data-idx="${i}" data-action="call" data-fn="_taClear" data-arg-json="${i}" title="Clear" tabindex="-1">&times;</button>
        <div class="mv-ta-list" hidden></div>
      </div>
      ${t.destAuto && t.destValue.startsWith('i:') ? '<span class="mv-item-auto" title="Auto-matched by site code or filename similarity">auto</span>' : ''}
    </div>` : '';
  return `
    <div class="mv-source-item${includePicker ? ' bulk' : ''}" data-idx="${i}">
      <span class="mv-source-icon">${icon}</span>
      <span class="mv-source-mid">
        <div class="mv-source-name">${e(t.name)}${t.isDir ? '' : '.esx'}</div>
        ${meta ? `<div class="mv-source-meta">${e(meta)}</div>` : ''}
        ${picker}
      </span>
      <span class="mv-source-badge ${badgeClass}">${badge}</span>
    </div>`;
}

const _TA_MAX_RESULTS = 100;
let _taHighlight = -1;

function _taDisplayText(t) {
  if (!t || !t.destValue) return '';
  if (t.destValue === '__new__') return '+ new: ' + (t.destNewName || '');
  const i = parseInt(t.destValue.slice(2), 10);
  return _moveToSiteSites[i] ? _moveToSiteSites[i].name : '';
}
function _taGetContainer(idx) {
  return document.querySelector(`.mv-ta[data-idx="${idx}"]`);
}
function _taGetList(idx) {
  const c = _taGetContainer(idx);
  return c ? c.querySelector('.mv-ta-list') : null;
}
function _taGetInput(idx) {
  const c = _taGetContainer(idx);
  return c ? c.querySelector('.mv-ta-input') : null;
}
function _taTargetFor(idx) {

  if (idx === 'global') return _moveToSiteTargets.length === 1 ? _moveToSiteTargets[0] : null;
  return _moveToSiteTargets[parseInt(idx, 10)] || null;
}

function _taRenderList(idx, query) {
  const q = (query || '').toLowerCase().trim();
  const scored = _moveToSiteSites.map((s, i) => {
    const nameLower = (s.name || '').toLowerCase();
    let score = 0;
    if (!q) score = 1;
    else if (nameLower.includes(q)) score = 2;
    else score = _fuzzySim(q, s.name);
    return { s, i, score };
  }).filter(m => m.score >= (q ? 0.3 : 0.5))
    .sort((a, b) => (b.score - a.score) || a.s.name.localeCompare(b.s.name))
    .slice(0, _TA_MAX_RESULTS);

  if (!q) {
    scored.length = 0;
    _moveToSiteSites.forEach((s, i) => scored.push({ s, i, score: 1 }));
    scored.sort((a, b) => a.s.name.localeCompare(b.s.name));
  }

  const target = _taTargetFor(idx);
  const currentValue = target ? target.destValue : '';

  const rows = [];
  scored.forEach(({ s, i }) => {
    const val = 'i:' + i;
    const tag = !s.id ? ' <span class="mv-ta-tag">local only</span>'
              : (!s.localFolder ? ' <span class="mv-ta-tag">cloud only</span>' : '');
    const active = val === currentValue ? ' active' : '';
    rows.push(`<div class="mv-ta-item${active}" data-val="${val}"
                    data-action-mousedown="call" data-fn="_taPick" data-arg="${a(idx)}" data-arg2="${a(val)}" data-prevent="1">${e(s.name)}${tag}</div>`);
  });

  const exact = scored.some(m => (m.s.name || '').toLowerCase() === q);
  if (q && !exact) {
    const active = currentValue === '__new__' ? ' active' : '';
    rows.push(`<div class="mv-ta-item mv-ta-newop${active}" data-val="__new__" data-query="${a(query)}"
                    data-action-mousedown="call" data-fn="_taPickNew" data-arg="${a(String(idx))}" data-arg-this="1" data-prevent="1">+ Create new site: "${e(query)}"</div>`);
  }
  if (!rows.length) {
    return '<div class="mv-ta-empty">No matching sites. Keep typing to create a new one.</div>';
  }
  return rows.join('');
}

function _taShow(ev, input) {
  const idx = input.dataset.idx;
  const list = _taGetList(idx);
  if (!list) return;
  list.innerHTML = _taRenderList(idx, input.value);
  list.hidden = false;
  _taHighlight = -1;
  input.select();
}
/* Take what he typed as the answer, when he typed one and never clicked a row.

   The destination was read from `destValue`, which only `_taPick` and
   `_taPickNew` ever wrote - so typing a site name in full and pressing Move
   used whatever the picker had guessed instead, while the field on screen
   still showed the typed name. `_taBlur` then rewrote the text back, so
   nothing on screen ever admitted it.

   An exact name is that site; anything else is a new one, which is what the
   list itself offers while he is typing. Called on blur, and again at confirm
   time - the blur is on a 150ms timer and a click on Move lands well inside
   it, which is the case that actually bit. */
function _taCommitTyped(idx, text) {
  const target = _taTargetFor(idx);
  if (!target) return;
  const typed = String(text == null ? '' : text).trim();
  //: An empty box is not an instruction to forget the destination.
  if (!typed || typed === String(_taDisplayText(target) || '').trim()) return;
  const i = _moveToSiteSites.findIndex(s =>
    String(s.name || '').trim().toLowerCase() === typed.toLowerCase());
  if (i >= 0) _taPick(idx, 'i:' + i);
  else _taPickNew(idx, typed);
}

function _taBlur(ev, input) {

  const idx = input.dataset.idx;
  setTimeout(() => {
    const list = _taGetList(idx);
    if (list) list.hidden = true;
    _taCommitTyped(idx, input.value);
    const target = _taTargetFor(idx);
    if (target) input.value = _taDisplayText(target);
  }, 150);
}
function _taFilter(ev, input) {
  const idx = input.dataset.idx;
  const list = _taGetList(idx);
  if (!list) return;
  list.innerHTML = _taRenderList(idx, input.value);
  list.hidden = false;
  _taHighlight = -1;
}
function _taKey(ev, input) {
  const idx = input.dataset.idx;
  const list = _taGetList(idx);
  if (!list) return;
  const items = list.querySelectorAll('.mv-ta-item');
  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    _taHighlight = Math.min(items.length - 1, _taHighlight + 1);
    _taApplyHighlight(items);
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    _taHighlight = Math.max(0, _taHighlight - 1);
    _taApplyHighlight(items);
  } else if (ev.key === 'Enter') {
    ev.preventDefault();
    const cur = items[_taHighlight] || items[0];
    if (!cur) return;
    const val = cur.dataset.val;
    if (val === '__new__') _taPickNew(idx, input.value);
    else _taPick(idx, val);
  } else if (ev.key === 'Escape') {
    input.blur();
  }
}
function _taApplyHighlight(items) {
  items.forEach((it, i) => it.classList.toggle('hl', i === _taHighlight));
  const hl = items[_taHighlight];
  if (hl) hl.scrollIntoView({ block: 'nearest' });
}

function _taPick(idx, val) {
  if (idx === 'global') {
    _moveToSiteTargets.forEach(t => { t.destValue = val; t.destAuto = false; });
    if (_moveToSiteTargets.length > 1) _renderMoveSource();
  } else {
    const t = _moveToSiteTargets[parseInt(idx, 10)];
    if (!t) return;
    t.destValue = val;
    t.destAuto = false;
  }
  const list = _taGetList(idx);
  if (list) list.hidden = true;
  const input = _taGetInput(idx);
  const target = _taTargetFor(idx) || _moveToSiteTargets[0];
  if (input && target) input.value = _taDisplayText(target);

  if (idx !== 'global') {
    const row = document.querySelector(`.mv-source-item[data-idx="${idx}"] .mv-item-auto`);
    if (row) row.remove();
  }
  _refreshPathPreview();
}
function _taPickNew(idxOrEl, maybeIdx) {
  let idx, query;
  if (idxOrEl && typeof idxOrEl === 'object' && idxOrEl.dataset) {
    idx = maybeIdx;
    query = idxOrEl.dataset.query || '';
  } else {
    idx = idxOrEl;
    query = maybeIdx;
  }
  const name = (query || '').trim();
  if (!name) return;
  if (idx === 'global') {
    _moveToSiteTargets.forEach(t => { t.destValue = '__new__'; t.destNewName = name; t.destAuto = false; });
    if (_moveToSiteTargets.length > 1) _renderMoveSource();
  } else {
    const t = _moveToSiteTargets[parseInt(idx, 10)];
    if (!t) return;
    t.destValue = '__new__';
    t.destNewName = name;
    t.destAuto = false;
  }
  const list = _taGetList(idx);
  if (list) list.hidden = true;
  const input = _taGetInput(idx);
  if (input) input.value = '+ new: ' + name;
  if (idx !== 'global') {
    const row = document.querySelector(`.mv-source-item[data-idx="${idx}"] .mv-item-auto`);
    if (row) row.remove();
  }
  _refreshPathPreview();
}
function _taClear(idx) {
  if (idx === 'global') {

    if (_moveToSiteTargets.length === 1) {
      _moveToSiteTargets[0].destValue = '';
      _moveToSiteTargets[0].destNewName = '';
      _moveToSiteTargets[0].destAuto = false;
    }
  } else {
    const t = _moveToSiteTargets[parseInt(idx, 10)];
    if (!t) return;
    t.destValue = '';
    t.destNewName = '';
    t.destAuto = false;
  }
  const input = _taGetInput(idx);
  if (input) input.value = '';
  _refreshPathPreview();
}

function _outputDirPrefix() { return _outputDir || '<local folder>'; }
function _setDestPreview(html, isEmpty) {
  const el = document.getElementById('moveToSitePreview');
  el.className = 'mv-dest-preview' + (isEmpty ? ' empty' : '');
  if (isEmpty) el.textContent = html;
  else el.innerHTML = html;
}

function _resolveDest(t) {
  if (t.destValue === '__new__') {
    const nn = (t.destNewName || '').trim();
    if (!nn) return { ready: false };
    return { ready: true, folder: nn, siteName: nn + ' (new)', siteId: null };
  }
  if (t.destValue && t.destValue.startsWith('i:')) {
    const s = _moveToSiteSites[parseInt(t.destValue.slice(2), 10)];
    if (!s) return { ready: false };
    return {
      ready: true,
      folder: s.localFolder || s.name,
      siteName: s.name,
      siteId: s.id || null,
    };
  }
  return { ready: false };
}

function _refreshPathPreview() {
  const n = _moveToSiteTargets.length;
  const sep = _outputDirPrefix().includes('\\') ? '\\' : '/';
  const prefix = _outputDirPrefix();
  const resolved = _moveToSiteTargets.map(_resolveDest);
  const readyCount = resolved.filter(r => r.ready).length;
  const btn = document.querySelector('#moveToSiteModal .btn-blue');
  if (btn) btn.disabled = readyCount === 0;

  if (n === 1) {
    const r = resolved[0];
    if (!r.ready) {
      _setDestPreview('Pick a destination site to see the final path.', true);
      return;
    }
    const t = _moveToSiteTargets[0];
    const fname = t.name + (t.isDir ? '' : '.esx');
    _setDestPreview(`<span class="arrow">&#10145;</span>${e(prefix + sep + r.folder + sep + fname)}`);
    return;
  }

  const uniqueFolders = new Set(resolved.filter(r => r.ready).map(r => r.folder));
  const missing = n - readyCount;
  if (readyCount === 0) {
    _setDestPreview(`Pick a destination for each of the ${n} items to see the final paths.`, true);
    return;
  }
  const missTag = missing ? ` <span class="mv-miss">· ${missing} still unassigned</span>` : '';
  if (uniqueFolders.size === 1) {
    const folder = [...uniqueFolders][0];
    _setDestPreview(`<span class="arrow">&#10145;</span>${e(prefix + sep + folder + sep)} <span class="mv-dest-count">— ${readyCount} file${readyCount === 1 ? '' : 's'}</span>${missTag}`);
  } else {
    _setDestPreview(`<span class="arrow">&#10145;</span>${readyCount} file${readyCount === 1 ? '' : 's'} to <b>${uniqueFolders.size}</b> different sites${missTag}`);
  }
}

async function confirmMoveToSite() {
  const n = _moveToSiteTargets.length;
  /* Anything still sitting in a box counts. Blur commits it too, but on a
     150ms timer, and a click on Move lands well inside that - so a typed
     destination was read as whatever the picker had guessed. */
  _taCommitTyped('global', (_taGetInput('global') || {}).value);
  _moveToSiteTargets.forEach((t, i) => {
    _taCommitTyped(String(i), (_taGetInput(String(i)) || {}).value);
  });
  const plans = _moveToSiteTargets.map(t => ({ t, dest: _resolveDest(t) }));
  const notReady = plans.filter(p => !p.dest.ready);
  if (notReady.length) {
    toast(notReady.length === n
      ? 'Pick a destination site first'
      : `Still ${notReady.length} unassigned — pick a destination for every row`,
      'error');
    return;
  }
  closeModal('moveToSiteModal');
  clearSelection();

  /* Through the ops deck, the same way auto-assign already queues its moves.

     This used to be a blocking for-await loop with its own tally, which meant
     a bulk move was the one operation in this tool with no card, no stage, no
     retry on a single failure and no cancel - and a second implementation of
     "assign a project to a site" sitting next to the queued one. The deck does
     all of that already.

     Creating a destination site is resolved first and awaited, because the
     moves that land in it need its id. Two rows aimed at the same new site
     create it once. */
  const newSiteByName = new Map();
  const needNew = new Set();
  plans.forEach(({ t, dest }) => {
    if (t.kind === 'cloud' && !dest.siteId && t.destValue === '__new__') {
      const key = (t.destNewName || '').trim();
      if (key) needNew.add(key);
    }
  });

  const createFailed = new Map();
  for (const key of needNew) {
    const { promise } = opEnqueue({
      title: `Creating cloud site "${key}"`,
      type: 'create', pollBackend: false, undoable: false,
      retryFn: async () => pyApi('create_site', key),
      run: async () => pyApi('create_site', key),
    });
    try {
      const r = await promise;
      if (r && r.error) { createFailed.set(key, r.error); continue; }
      newSiteByName.set(key, { id: r.id || r.siteId, folder: key });
    } catch (err) {
      createFailed.set(key, (err && err.message) || 'failed');
    }
  }

  const results = { ok: 0, failed: 0, skipped: 0, firstErr: '' };
  const dests = new Set();
  const waits = [];

  for (const { t, dest } of plans) {
    let siteId = dest.siteId;
    let folder = dest.folder;

    if (t.kind === 'cloud' && !siteId && t.destValue === '__new__') {
      const key = (t.destNewName || '').trim();
      const made = newSiteByName.get(key);
      if (!made) {
        // Its site could not be created, so this move has nowhere to go.
        results.skipped++;
        results.firstErr = results.firstErr
          || `couldn't create "${key}": ${createFailed.get(key) || 'failed'}`;
        continue;
      }
      siteId = made.id;
      folder = made.folder;
    }

    if (t.kind === 'cloud' && !siteId) {
      results.skipped++;
      results.firstErr = results.firstErr || 'destination site has no cloud counterpart';
      continue;
    }

    const label = t.name + (t.isDir ? '' : '.esx');
    const where = folder || dest.folder || 'site';
    const { promise } = opEnqueue({
      title: `Moving "${label}" to ${where}`,
      type: 'op', pollBackend: false, undoable: false,
      retryFn: async () => (t.kind === 'cloud'
        ? pyApi('assign_to_site', siteId, t.id)
        : pyApi('move_local_to_site', t.path, folder, !!t.tidySource)),
      run: async () => (t.kind === 'cloud'
        ? pyApi('assign_to_site', siteId, t.id)
        : pyApi('move_local_to_site', t.path, folder, !!t.tidySource)),
    });
    waits.push(promise.then(r => {
      if (r && r.error) {
        results.failed++;
        results.firstErr = results.firstErr || r.error;
        return;
      }
      results.ok++;
      dests.add(where);
    }).catch(err => {
      results.failed++;
      results.firstErr = results.firstErr || (err && err.message) || 'failed';
    }));
  }

  await Promise.all(waits);
  _reportMoveOutcome(results, dests);
  _scheduleOpRefresh();
}

/* Each move has its own card in the deck; this is the one line that says how
   the batch as a whole went. Three of five moving and the fourth failing must
   not leave him counting cards to work out which. */
function _reportMoveOutcome(results, dests) {
  const bits = [];
  if (results.ok) {
    bits.push(dests.size === 1
      ? `Moved ${results.ok} to ${[...dests][0]}`
      : `Moved ${results.ok} to ${dests.size} sites`);
  }
  if (results.failed) bits.push(`${results.failed} failed`);
  if (results.skipped) bits.push(`${results.skipped} skipped`);

  if (!results.failed && !results.skipped && results.ok) {
    toast(bits.join(' · '), 'success');
    return;
  }
  if (!results.ok) {
    toast(`Move failed: ${results.firstErr || 'nothing could be moved'}`, 'error');
    return;
  }
  toast(`${bits.join(' · ')} (${results.firstErr})`, 'error');
}


/* Clicking a bulk button that is off says what would switch it on.

   The gestures people actually make at a greyed control are hover and click,
   so both have to answer. The click is caught in the capture phase on the
   document, which is what stops the inline onclick underneath from running -
   a capture listener on an ancestor fires before the target's own handlers,
   and stopPropagation there keeps it from reaching them. */
/* The filter cards are divs with an onclick, so nothing but a mouse could
   reach them - and a `title` that only appears on hover is not reachable
   either. They are buttons to the accessibility tree now, and Enter or Space
   activates the one that has focus. */
function _wireFilterCardKeys() {
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
    /* `.dash-card` again: this has matched nothing since v2.113.0, so the
       keyboard route these were given has been dead for as long as the
       filters have been buttons. A filter is found by what it filters. */
    const card = ev.target && ev.target.closest
      ? ev.target.closest('[data-filter]') : null;
    if (!card || typeof card.click !== 'function') return;
    ev.preventDefault();
    card.click();
  });
}
_wireFilterCardKeys();

/* Opening a site, from anywhere on its row.

   Delegated rather than per-row: the list is rebuilt constantly and
   ninety-eight inline handlers would be ninety-eight things to keep in step.

   What it must not swallow: the checkbox, the row menu, and every button or
   link inside the row. Those already mean something, and a control that
   sometimes does its own job and sometimes opens a site is worse than no
   control. */
function _wireRowToggle() {
  const owns = (target) => {
    if (!target || !target.closest) return null;
    if (target.closest('input, button, a, label, summary, details, .row-menu')) return null;
    const row = target.closest('.ledger-row.is-openable');
    return (row && row.dataset.toggle) ? row : null;
  };

  /* Dragging across text to select it ends in a click, and that click used
     to fold the site away under the selection. A row with text selected in
     it is being read, not opened. */
  const selecting = (row) => {
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !String(sel).trim()) return false;
    return !!(sel.anchorNode && row.contains(sel.anchorNode));
  };

  document.addEventListener('click', (ev) => {
    const row = owns(ev.target);
    if (!row || selecting(row)) return;
    ev.preventDefault();
    toggleFolder(row.dataset.toggle);
  });

  /* A single click toggles, so a double click would toggle twice and land
     back where it started - which reads as the row being broken. */
  document.addEventListener('dblclick', (ev) => {
    if (owns(ev.target)) { ev.preventDefault(); ev.stopPropagation(); }
  });

  //: It is the primary control on the page, so it answers the keyboard.
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ' && ev.key !== 'Spacebar') return;
    const row = owns(ev.target);
    if (!row) return;
    ev.preventDefault();
    toggleFolder(row.dataset.toggle);
  });
}
_wireRowToggle();

function _wireDisabledBulkReasons() {
  document.addEventListener('click', (ev) => {
    const btn = ev.target && ev.target.closest
      /* `.rd-btn.is-disabled` joined this when the refused actions moved out
         of the middle lane and into the band under the row. A disabled
         attribute would swallow the click, and the click is how he asks why. */
      ? ev.target.closest('.bulk-btn.is-disabled, .gut-arrow.is-disabled, .rd-btn.is-disabled') : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    toast(btn.title || 'Select some rows first', 'info');
  }, true);
}
_wireDisabledBulkReasons();

function _wireIconTipDelegation() {
  const migrate = (target) => {
    const btn = target.closest ? target.closest('.lr-cell .cell-actions [title], .lr-gut [title]') : null;
    if (!btn || btn.hasAttribute('data-tip')) return;
    const tip = btn.getAttribute('title');
    if (!tip) return;
    btn.setAttribute('data-tip', tip);
    if (!btn.hasAttribute('aria-label')) btn.setAttribute('aria-label', tip);
    btn.removeAttribute('title');
  };
  document.addEventListener('mouseover', (ev) => migrate(ev.target), true);
  document.addEventListener('focusin', (ev) => migrate(ev.target), true);
}
_wireIconTipDelegation();

startAuth();
