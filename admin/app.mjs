// admin.archagentix.com — console glue. Signs in with the same Identity
// Platform as the platform SPA, then calls the admin-service API with the
// Firebase ID token as a bearer. All authorization is server-side (the email
// allowlist in the admin service); this page only renders what the API returns.

import { mountThemeToggle } from './theme.mjs';

var cfg = window.__ADMIN_CONFIG__ || {};
var auth = null;
var currentUser = null;
var adminOk = false;
var usersPageToken = null;
var orgsCache = [];

function $(id) { return document.getElementById(id); }

function fail(message) {
  $('error-message').textContent = message;
  ['panel-organizations', 'panel-users', 'panel-actors', 'panel-keys', 'view-auth'].forEach(function (p) {
    $(p).hidden = true;
  });
  $('view-error').hidden = false;
}

function el(tag, cls, text) {
  var node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function table(target, headers, rows) {
  var root = $(target);
  root.textContent = '';
  var thead = el('thead');
  var hr = el('tr');
  headers.forEach(function (h) { hr.appendChild(el('th', null, h)); });
  thead.appendChild(hr);
  root.appendChild(thead);
  var tbody = el('tbody');
  rows.forEach(function (cells) {
    var tr = el('tr');
    cells.forEach(function (cell) {
      var td = el('td');
      if (cell instanceof Node) td.appendChild(cell); else td.textContent = cell === null || cell === undefined ? '—' : String(cell);
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  root.appendChild(tbody);
  if (!rows.length) {
    var p = el('p', 'muted', 'Nothing to show.');
    root.parentNode.appendChild(p);
  }
}

function fmtDate(value) {
  if (!value) return '—';
  var d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString();
}

// ---------- API ----------

var refreshingToken = null;

function refreshAccessToken() {
  if (!refreshingToken) {
    refreshingToken = accessToken(true).then(
      function (token) { refreshingToken = null; return token; },
      function (err) {
        refreshingToken = null;
        throw new Error('Your sign-in could not be refreshed — sign out and in again. (' + err.message + ')');
      }
    );
  }
  return refreshingToken;
}

// An ID token lives about an hour, so a tab left open returns 401 with a token
// the server has stopped accepting. Refreshing once on that answer is the
// difference between a console that keeps working and one that reports a
// refusal the operator cannot distinguish from a real one.
function accessToken(refresh) {
  if (!currentUser) return Promise.reject(new Error('Your session has ended — sign in again.'));
  return currentUser.getIdToken(!!refresh);
}

async function send(path, opts, token) {
  var headers = { authorization: 'Bearer ' + token };
  var body;
  if (opts && opts.body) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  return fetch(cfg.apiBase + path, {
    method: (opts && opts.method) || 'GET',
    headers: headers,
    body: body,
    cache: 'no-store'
  });
}

async function api(path, opts) {
  var res;
  try {
    res = await send(path, opts, await accessToken());
    if (res.status === 401) {
      res = await send(path, opts, await refreshAccessToken());
    }
  } catch (err) {
    // Only a TypeError means no answer came back at all: the browser refused the
    // cross-origin call (this page's origin is not in the admin service's
    // ADMIN_UI_ORIGIN) or the host is unreachable. Name the pair, because a bare
    // "Failed to fetch" is undiagnosable from the screen. Anything else — an
    // expired session, a refused refresh — is already a readable message.
    if (!(err instanceof TypeError)) throw err;
    throw new Error('Cannot reach the admin API at ' + cfg.apiBase + ' from ' + location.origin
      + ' (' + err.message + '). This page origin must be listed in the admin service ADMIN_UI_ORIGIN.');
  }
  var data = null;
  try { data = await res.json(); } catch (_) { data = null; }
  // 401 and 403 are different operator actions — one is "sign in again", the
  // other is "this account is not an administrator" — and conflating them sent
  // allowlisted users chasing a session that was never the problem.
  if (res.status === 401) {
    fail((data && data.error) || 'Your session expired. Sign out and in again.');
    throw new Error('unauthorized');
  }
  if (res.status === 403) {
    fail((data && data.error) || 'This account is not on the admin allowlist.');
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    throw new Error((data && (data.error + (data.code ? ' [' + data.code + ']' : ''))) || ('admin API returned ' + res.status));
  }
  return data;
}

// ---------- Organizations ----------

async function loadOrgs() {
  var view = await api('/api/admin/organizations');
  orgsCache = view.default.concat(view.normal);
  $('orgs-summary').textContent = 'Total ' + view.counts.total + ' · default ' + view.counts.default + ' · normal ' + view.counts.normal;
  $('orgs-default-count').textContent = '(' + view.default.length + ')';
  $('orgs-normal-count').textContent = '(' + view.normal.length + ')';
  var row = function (org) {
    var recharge = el('button', 'ghost small', 'Recharge view');
    recharge.addEventListener('click', function () { openRecharge(org); });
    return [
      org.name,
      el('code', null, org.id),
      org.slug || '—',
      org.billingStatus,
      org.substrateAtespace || '—',
      fmtDate(org.createdAt),
      recharge
    ];
  };
  table('orgs-default', ['Name', 'Org ID', 'Slug', 'Billing', 'Atespace', 'Created', ''], view.default.map(row));
  table('orgs-normal', ['Name', 'Org ID', 'Slug', 'Billing', 'Atespace', 'Created', ''], view.normal.map(row));
}

async function openRecharge(org) {
  var viewEl = $('recharge-view');
  viewEl.hidden = false;
  $('recharge-title').textContent = 'Recharge (view only) — ' + org.name + ' · ' + org.id;
  $('recharge-body').textContent = 'Loading…';
  var v;
  try {
    v = await api('/api/admin/organizations/' + encodeURIComponent(org.id) + '/recharge');
  } catch (err) {
    $('recharge-body').textContent = 'Could not load billing: ' + err.message;
    return;
  }
  var body = $('recharge-body');
  body.textContent = '';
  var facts = [
    ['Balance (credits)', v.balanceCredits],
    ['Token credits', v.balanceTokenCredits],
    ['Fund state', v.fundState + (v.fundStatus ? ' / ' + v.fundStatus : '')],
    ['Billing status', v.billingStatus],
    ['Spend', v.spend && v.spend.totalCredits !== undefined ? v.spend.totalCredits + ' credits' : null],
    ['Auto-recharge', v.autoRecharge && v.autoRecharge.enabled
      ? 'on · threshold ' + v.autoRecharge.thresholdCredits + ' → +' + v.autoRecharge.amountCredits
      : 'off']
  ];
  var dl = el('dl', 'facts');
  facts.forEach(function (f) { dl.appendChild(el('div', null)); dl.lastChild.appendChild(el('dt', null, f[0])); dl.lastChild.appendChild(el('dd', null, f[1] === null || f[1] === undefined ? '—' : f[1])); });
  body.appendChild(dl);

  if (!v.tier) {
    body.appendChild(el('p', 'muted', 'Wallet/tier data unavailable (FlexPrice not reachable).'));
  } else {
    var tier = el('p', 'muted', 'Tier: ' + JSON.stringify(v.tier.planCredits || {}) +
      ' · add-ons: ' + ((v.tier.addOnCredits || []).length) +
      ' · packs: ' + ((v.tier.creditPacks || []).length) +
      (v.tier.degraded ? ' · degraded: ' + (v.tier.reason || 'unknown') : ''));
    body.appendChild(tier);
  }
  if (v.history.length) {
    table(body.appendChild(el('table')), ['Event', 'Reason', 'Credits', 'Status', 'When'],
      v.history.map(function (h) { return [h.id || '—', h.reason || '—', h.creditAmount, h.status, fmtDate(h.createdAt)]; }));
    if (v.historyNote) body.appendChild(el('p', 'muted', v.historyNote));
  } else {
    body.appendChild(el('p', 'muted', 'No earned-credit events returned.'));
  }
}

$('recharge-close').addEventListener('click', function () { $('recharge-view').hidden = true; });

// ---------- Users ----------

async function loadUsers(append) {
  var qs = append && usersPageToken ? '?pageToken=' + encodeURIComponent(usersPageToken) : '';
  if (!append) usersPageToken = null;
  var view = await api('/api/admin/users' + qs);
  var rows = view.users.map(function (u) {
    var toggle = el('button', 'ghost small ' + (u.disabled ? 'enable' : 'disable'), u.disabled ? 'Enable' : 'Disable');
    toggle.addEventListener('click', function () {
      if (!window.confirm((u.disabled ? 'Enable' : 'Disable') + ' ' + (u.email || u.uid) + '?')) return;
      toggle.disabled = true;
      api('/api/admin/users/' + encodeURIComponent(u.uid) + (u.disabled ? '/enable' : '/disable'), { method: 'POST' })
        .then(function () { toggle.textContent = 'Done — refresh'; })
        .catch(function (err) { toggle.textContent = 'Failed'; toggle.disabled = false; $('user-email').title = err.message; });
    });
    return [
      u.email || '(no email)',
      u.emailVerified ? 'yes' : 'NO',
      (u.providers || []).join(', ') || '—',
      u.displayName || '—',
      fmtDate(u.createdAt),
      fmtDate(u.lastSignIn),
      u.disabled ? 'disabled' : 'active',
      toggle
    ];
  });
  if (append) {
    var tbody = $('users-table').querySelector('tbody');
    rows.forEach(function (cells) {
      var tr = el('tr');
      cells.forEach(function (cell) {
        var td = el('td');
        if (cell instanceof Node) td.appendChild(cell); else td.textContent = cell === null || cell === undefined ? '—' : String(cell);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  } else {
    table('users-table', ['Email', 'Verified', 'Providers', 'Name', 'Created', 'Last sign-in', 'State', ''], rows);
  }
  usersPageToken = view.nextPageToken;
  $('users-more').hidden = !view.nextPageToken;
}

$('users-more').addEventListener('click', function () { loadUsers(true).catch(function (e) { $('users-more').textContent = 'Failed: ' + e.message; }); });

// ---------- Actors ----------

async function loadActors() {
  var view = await api('/api/admin/actors');
  $('actors-summary').textContent = 'Running ' + view.totals.running + ' · orgs seen ' + view.totals.orgsKnown +
    ' · orgs unknown ' + view.totals.orgsUnknown + ' · as of ' + fmtDate(view.generatedAt);
  table('actors-table', ['Organization', 'Atespace', 'Running', 'By state', 'Status'], view.orgs.map(function (o) {
    return [
      o.name || o.orgId,
      o.atespace || '—',
      o.running === null ? '—' : o.running,
      o.byState ? Object.keys(o.byState).map(function (k) { return k + ':' + o.byState[k]; }).join(' ') : '—',
      o.state === 'ok' ? 'ok' : 'unknown' + (o.reason ? ' (' + o.reason + ')' : '')
    ];
  }));
}

// ---------- Keys ----------

async function loadKeys() {
  var view = await api('/api/admin/keys');
  var body = $('keys-body');
  body.textContent = '';

  var h = el('h3', null, 'OpenRouter (platform-managed)');
  body.appendChild(h);
  var o = view.openrouter;
  if (!o) {
    body.appendChild(el('p', 'error', 'Status unavailable: ' + ((view.openrouterError && view.openrouterError.code) || 'upstream error')));
  } else {
    var facts = el('dl', 'facts');
    [['Configured', o.configured ? 'yes' : 'NO'], ['Source', o.source],
     ['Version', o.versionName || '—'], ['Created', fmtDate(o.createdAt)], ['Last 4', o.last4 || '—']]
      .forEach(function (f) {
        var pair = el('div');
        pair.appendChild(el('dt', null, f[0]));
        pair.appendChild(el('dd', null, f[1]));
        facts.appendChild(pair);
      });
    body.appendChild(facts);
  }

  var form = el('form', 'rotate-form');
  form.appendChild(el('label', null, 'New key value'));
  var input = el('input');
  input.type = 'password';
  input.autocomplete = 'off';
  input.required = true;
  form.appendChild(input);
  var expected = el('input');
  expected.type = 'hidden';
  expected.value = (o && o.versionName) || '';
  form.appendChild(expected);
  var submit = el('button', 'primary', 'Rotate OpenRouter key');
  submit.type = 'submit';
  form.appendChild(submit);
  var note = el('p', 'muted', 'The value is forwarded to the settings service (the single secret source) and never echoed back. A stale tab fails with a conflict instead of clobbering a fresher rotation.');
  form.appendChild(note);
  form.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (!window.confirm('Rotate the platform OpenRouter key now?')) return;
    submit.disabled = true;
    try {
      var status = await api('/api/admin/keys/openrouter/rotate', {
        method: 'POST',
        body: { value: input.value, expectedVersionName: expected.value }
      });
      note.textContent = 'Rotated: version ' + (status.versionName || '?') + ' (last 4 ' + (status.last4 || '?') + ').';
      input.value = '';
      loadKeys().catch(function () {});
    } catch (err) {
      note.textContent = 'Rotation refused: ' + err.message;
      submit.disabled = false;
    }
  });
  body.appendChild(form);

  body.appendChild(el('h3', null, 'LiteLLM'));
  body.appendChild(el('p', 'muted', 'Deferred — ' + (view.litellm && view.litellm.note ? view.litellm.note : 'no platform-managed LiteLLM key exists in this deployment.')));
}

// ---------- boot + routing ----------

var PANELS = {
  organizations: loadOrgs,
  users: function () { return loadUsers(false); },
  actors: loadActors,
  keys: loadKeys
};

function showPanel(name) {
  var signed = adminOk;
  $('view-auth').hidden = signed || $('view-error').hidden === false;
  Object.keys(PANELS).forEach(function (p) {
    $('panel-' + p).hidden = !signed || p !== name;
  });
  document.querySelectorAll('#tabs a').forEach(function (a) {
    a.classList.toggle('active', a.dataset.tab === name);
  });
  if (!signed) return;
  if (name === 'organizations' && !orgsCache.length) loadOrgs().catch(function (e) { if (e.message !== 'unauthorized') fail(e.message); });
  else if (name === 'users') loadUsers(false).catch(function (e) { if (e.message !== 'unauthorized') fail(e.message); });
  else if (name === 'actors') loadActors().catch(function (e) { if (e.message !== 'unauthorized') fail(e.message); });
  else if (name === 'keys') loadKeys().catch(function (e) { if (e.message !== 'unauthorized') fail(e.message); });
}

function route() {
  var name = (location.hash || '#organizations').slice(1);
  showPanel(PANELS[name] ? name : 'organizations');
}

function wireSignedIn() {
  $('sign-in').hidden = !!currentUser;
  // The signed-in bar (and its Sign out) stays available to an authenticated
  // account: it is their only way off a refused session.
  $('signed-in').hidden = !currentUser;
  if (currentUser) $('user-email').textContent = (currentUser.email || '(signed in)') + (adminOk ? '' : ' · checking access…');
  // Authentication is not authorization: the tabs are revealed only once an
  // allowlisted read has actually come back, so a Google account outside
  // ADMIN_ALLOWED_EMAILS never gets the console shell.
  $('tabs').hidden = !adminOk;
  if (!currentUser) { route(); return; }
  if (adminOk) { route(); return; }
  loadOrgs().then(function () {
    adminOk = true;
    $('user-email').textContent = currentUser.email || '(signed in)';
    $('tabs').hidden = false;
    route();
  }).catch(function (e) {
    if (e.message !== 'unauthorized') fail(e.message);
  });
}

async function boot() {
  mountThemeToggle($('theme-toggle'));
  if (!cfg.apiBase) {
    fail('This deployment has no admin-service origin configured yet (admin/config.js).');
    return;
  }
  var res = await fetch(cfg.apiBase + '/api/admin/config', { cache: 'no-store' });
  var c = await res.json().catch(function () { return null; });
  if (!c || !c.firebase) {
    fail('Admin service is not configured for Firebase sign-in (mode: ' + (c && c.mode) + ').');
    return;
  }
  if (!c.allowlistConfigured) {
    fail('The admin allowlist is unset server-side: every request will be refused (fail closed).');
    return;
  }
  var f = c.firebase;
  firebase.initializeApp({ apiKey: f.apiKey, authDomain: f.authDomain, projectId: f.projectId });
  auth = firebase.auth();
  auth.onAuthStateChanged(function (user) {
    currentUser = user;
    adminOk = false;
    orgsCache = [];
    usersPageToken = null;
    wireSignedIn();
  });
  $('google-signin').addEventListener('click', function () {
    auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()).catch(function (err) {
      fail('Sign-in failed: ' + err.message);
    });
  });
  $('sign-out').addEventListener('click', function () { auth.signOut(); });
  $('orgs-refresh').addEventListener('click', function () { orgsCache = []; showPanel('organizations'); });
  $('users-refresh').addEventListener('click', route);
  $('actors-refresh').addEventListener('click', route);
  $('keys-refresh').addEventListener('click', route);
  window.addEventListener('hashchange', route);
  wireSignedIn();
}

document.addEventListener('DOMContentLoaded', function () {
  boot().catch(function (err) {
    // A TypeError is the fetch itself failing, not an API response: this page's
    // origin is not in the admin service's ADMIN_UI_ORIGIN allowlist.
    fail(err instanceof TypeError
      ? 'Boot failed: ' + err.message + ' — the admin service at ' + cfg.apiBase + ' does not accept requests from ' + location.origin + ' (add it to ADMIN_UI_ORIGIN).'
      : 'Boot failed: ' + err.message);
  });
});
