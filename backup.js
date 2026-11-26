// backup.js: automatic cloud backup for small PWAs. Same file in every app.
//
// Usage in an app:
//   <script src="backup.js"></script>
//   CloudBackup.init({
//     app: 'aware',                       // folder name in the backup repo
//     getData: () => ({...}),             // returns everything to save (JSON-able)
//     applyData: obj => {...},            // restores a saved object
//     button: document.getElementById('cloud')  // optional: opens the settings sheet
//   });
//   CloudBackup.changed();                // call after every local save
//
// Settings (provider, token, repo) stay in this device's localStorage only.
// Providers share one tiny interface, so adding Google Drive later = one more object.
(function () {
  const CFG_KEY = 'cloudbackup:cfg';
  const DELAY = 8000; // wait this long after the last change before uploading
  let opts = null, timer = null, busy = false, again = false, ui = null;

  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  };
  const cfg = () => store.get(CFG_KEY) || {};
  const stateKey = () => 'cloudbackup:state:' + opts.app;
  const state = () => store.get(stateKey()) || {};
  const setState = patch => store.set(stateKey(), Object.assign(state(), patch));

  // Cheap content hash, so unchanged data never makes a new commit.
  function hash(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0; return h.toString(36) + ':' + s.length; }
  function b64(s) {
    const bytes = new TextEncoder().encode(s); let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // ---------- providers ----------
  const github = {
    label: 'GitHub (private repo)',
    ready: c => !!(c.token && c.repo),
    api(c, path, init) {
      return fetch('https://api.github.com/repos/' + c.repo + path, Object.assign({cache: 'no-store'}, init, {
        headers: Object.assign({Authorization: 'Bearer ' + c.token, 'X-GitHub-Api-Version': '2022-11-28'}, (init && init.headers) || {})
      }));
    },
    async test(c) {
      const r = await this.api(c, '');
      if (r.status === 401) throw new Error('Token not valid or expired.');
      if (r.status === 404) throw new Error('Repo not found, or the token has no access to it.');
      if (!r.ok) throw new Error('GitHub answered ' + r.status + '.');
      const j = await r.json();
      if (j.permissions && !j.permissions.push) throw new Error('The token can read but not write. Give it Contents: Read and write.');
      return j.private ? 'Connected ✓' : 'Connected ✓ (warning: this repo is PUBLIC)';
    },
    async sha(c, file) {
      const r = await this.api(c, '/contents/' + file);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('GitHub answered ' + r.status + '.');
      return (await r.json()).sha;
    },
    async save(c, file, text) {
      const body = {message: 'backup ' + file + ' ' + new Date().toISOString(), content: b64(text)};
      const sha = await this.sha(c, file); if (sha) body.sha = sha;
      const r = await this.api(c, '/contents/' + file, {method: 'PUT', body: JSON.stringify(body)});
      if (!r.ok) throw new Error('Upload failed (' + r.status + ').');
    },
    async load(c, file) {
      const r = await this.api(c, '/contents/' + file, {headers: {Accept: 'application/vnd.github.raw+json'}});
      if (r.status === 404) throw new Error('No backup of this app in the repo yet.');
      if (!r.ok) throw new Error('Download failed (' + r.status + ').');
      return r.text();
    }
  };
  const PROVIDERS = {github};
  const provider = () => PROVIDERS[cfg().provider || 'github'];
  const file = () => opts.app + '/backup.json';

  // ---------- sync ----------
  async function upload(force) {
    const c = cfg(), p = provider();
    if (!c.enabled || !p.ready(c)) return;
    if (busy) { again = true; return; }
    const text = JSON.stringify({app: opts.app, savedAt: new Date().toISOString(), data: opts.getData()}, null, 1);
    const h = hash(JSON.stringify(opts.getData()));
    if (!force && h === state().hash) { setState({pending: false}); return; }
    if (!navigator.onLine) { setState({pending: true}); paint(); return; }
    busy = true; paint('Backing up…');
    try {
      await p.save(c, file(), text);
      setState({hash: h, last: Date.now(), pending: false, error: null});
    } catch (e) {
      setState({pending: true, error: e.message});
    }
    busy = false; paint();
    if (again) { again = false; upload(); }
  }

  function changed() {
    if (!opts || !cfg().enabled) return;
    setState({pending: true}); paint();
    clearTimeout(timer); timer = setTimeout(upload, DELAY);
  }
  function flush() { if (state().pending) { clearTimeout(timer); upload(); } }

  async function restore() {
    const c = cfg(), p = provider();
    const text = await p.load(c, file());
    const o = JSON.parse(text);
    if (!o || o.app !== opts.app || !('data' in o)) throw new Error('That backup doesn’t belong to this app.');
    return o;
  }

  // ---------- settings sheet ----------
  const ago = t => {
    if (!t) return 'never';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    return new Date(t).toLocaleDateString();
  };
  function statusText(extra) {
    const c = cfg(), st = state();
    if (extra) return extra;
    if (!c.enabled) return 'Automatic backup is off.';
    if (!provider().ready(c)) return 'Add a token and a repo to start.';
    if (st.error) return '⚠️ ' + st.error + (st.pending ? ' · will retry' : '');
    if (st.pending && !navigator.onLine) return 'Offline · will back up when you’re online.';
    if (st.pending) return 'Changes waiting to back up…';
    return 'Backed up ✓ · ' + ago(st.last);
  }
  function paint(extra) {
    if (opts && opts.button) opts.button.dataset.backup = state().error ? 'error' : state().pending ? 'pending' : 'ok';
    if (ui && !ui.root.hidden) ui.status.textContent = statusText(extra);
  }

  function buildUI() {
    const css = document.createElement('style');
    css.textContent = `
.cb-sheet{position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:flex-end;justify-content:center;z-index:50}
.cb-sheet[hidden]{display:none}
.cb-panel{background:var(--card,#fff);color:var(--text,#111);width:100%;max-width:480px;max-height:92%;overflow:auto;border-radius:22px 22px 0 0;padding:18px 16px calc(18px + env(safe-area-inset-bottom,0px));font:16px/1.4 system-ui,-apple-system,sans-serif}
.cb-panel h3{margin:0 0 4px}
.cb-panel .cb-st{font-size:14px;color:var(--muted,#777);margin:0 0 12px}
.cb-panel label{display:block;font-size:12px;color:var(--muted,#777);margin:12px 0 4px;text-transform:uppercase;letter-spacing:.04em}
.cb-panel input[type=text],.cb-panel input[type=password],.cb-panel select{width:100%;box-sizing:border-box;font:inherit;font-size:17px;padding:12px;border-radius:12px;border:1px solid var(--line,#ddd);background:var(--bg,#f6f6f6);color:inherit}
.cb-row{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:6px}
.cb-panel .cb-help{font-size:13px;color:var(--muted,#777);margin-top:6px}
.cb-panel .cb-help a{color:inherit}
.cb-acts{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}
.cb-acts button{flex:1;min-width:30%;height:44px;border-radius:12px;border:1px solid var(--line,#ddd);background:none;color:inherit;font:inherit;cursor:pointer}
.cb-acts .cb-primary{background:var(--accent,#111);color:var(--bg,#fff);border-color:var(--accent,#111)}
.cb-switch{width:52px;height:32px;accent-color:var(--accent,#111)}`;
    document.head.appendChild(css);
    const root = document.createElement('div');
    root.className = 'cb-sheet'; root.hidden = true;
    root.innerHTML = `
<div class="cb-panel" role="dialog" aria-label="Cloud backup">
  <h3>Cloud backup</h3>
  <p class="cb-st" id="cb-status"></p>
  <div class="cb-row"><b>Back up automatically</b><input type="checkbox" class="cb-switch" id="cb-on"></div>
  <label for="cb-prov">Where</label>
  <select id="cb-prov"></select>
  <label for="cb-repo">Repo (owner/name)</label>
  <input type="text" id="cb-repo" placeholder="victorreyesgit/app-backups" autocomplete="off" autocapitalize="off" spellcheck="false">
  <label for="cb-token">Access token</label>
  <input type="password" id="cb-token" placeholder="github_pat_…" autocomplete="off" autocapitalize="off" spellcheck="false">
  <div class="cb-help">Fine-grained token, only this repo, <i>Contents: Read and write</i>. It stays on this device. <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Create one</a></div>
  <div class="cb-acts">
    <button id="cb-test">Test</button><button id="cb-now">Back up now</button><button id="cb-restore">Restore</button>
  </div>
  <div class="cb-acts"><button id="cb-close" class="cb-primary">Done</button></div>
</div>`;
    document.body.appendChild(root);
    const q = id => root.querySelector('#' + id);
    ui = {root, status: q('cb-status')};
    q('cb-prov').innerHTML = Object.keys(PROVIDERS).map(k => `<option value="${k}">${PROVIDERS[k].label}</option>`).join('');

    const readForm = () => {
      const c = Object.assign(cfg(), {
        enabled: q('cb-on').checked, provider: q('cb-prov').value,
        repo: q('cb-repo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, ''),
        token: q('cb-token').value.trim()
      });
      store.set(CFG_KEY, c); return c;
    };
    ['cb-on', 'cb-prov', 'cb-repo', 'cb-token'].forEach(id => q(id).addEventListener('change', () => {
      const c = readForm(); paint(); if (c.enabled) upload();
    }));
    const run = async (label, fn) => {
      paint(label);
      try { paint(await fn()); } catch (e) { paint('⚠️ ' + e.message); }
    };
    q('cb-test').onclick = () => run('Testing…', () => provider().test(readForm()));
    q('cb-now').onclick = () => run('Backing up…', async () => {
      const c = readForm();
      if (!provider().ready(c)) throw new Error('Add a token and a repo first.');
      if (!c.enabled) { c.enabled = true; store.set(CFG_KEY, c); q('cb-on').checked = true; }
      await upload(true); const st = state();
      if (st.error) throw new Error(st.error);
      return 'Backed up ✓ · just now';
    });
    // Two-step restore (no confirm(): it's blocked in some viewers and ugly on iOS).
    let pendingRestore = null, armTimer = null;
    const disarm = () => { pendingRestore = null; q('cb-restore').textContent = 'Restore'; q('cb-restore').classList.remove('cb-primary'); };
    q('cb-restore').onclick = () => run('Downloading…', async () => {
      readForm();
      if (!pendingRestore) {
        pendingRestore = await restore();
        q('cb-restore').textContent = 'Tap to replace'; q('cb-restore').classList.add('cb-primary');
        clearTimeout(armTimer); armTimer = setTimeout(() => { disarm(); paint(); }, 8000);
        return 'Backup from ' + new Date(pendingRestore.savedAt).toLocaleString() + '. Tap again to replace the data on this device.';
      }
      const o = pendingRestore; clearTimeout(armTimer); disarm();
      opts.applyData(o.data);
      setState({hash: hash(JSON.stringify(opts.getData())), pending: false, error: null});
      return 'Restored ✓ from ' + new Date(o.savedAt).toLocaleString();
    });
    q('cb-close').onclick = () => { root.hidden = true; };
    root.addEventListener('click', e => { if (e.target === root) root.hidden = true; });
  }

  function open() {
    if (!ui) buildUI();
    const c = cfg(), q = id => ui.root.querySelector('#' + id);
    q('cb-on').checked = !!c.enabled; q('cb-prov').value = c.provider || 'github';
    q('cb-repo').value = c.repo || ''; q('cb-token').value = c.token || '';
    ui.root.hidden = false; paint();
  }

  function init(o) {
    opts = o;
    if (o.button) o.button.addEventListener('click', open);
    window.addEventListener('online', flush);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
    setTimeout(() => { if (cfg().enabled) upload(); }, 1500); // catch up on anything missed
    paint();
  }

  window.CloudBackup = {init, changed, open, flush, providers: PROVIDERS};
})();
