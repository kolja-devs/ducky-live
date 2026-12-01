/* Ducky Live – App-Logik */
(function () {
  'use strict';

  const { FlipperRpc, BleTransport, DemoTransport, KEY, STATUS } = window.FlipperBle;
  const BASE_DIR = '/ext/badusb';

  const $ = (s) => document.querySelector(s);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const joinPath = (dir, name) => dir.replace(/\/$/, '') + '/' + name;
  const parentDir = (p) => p.slice(0, p.lastIndexOf('/')) || '/';

  const ed = $('#ed');
  const hl = $('#ed-hl');

  // ------------------------------------------------------------ Vorlagen
  const TEMPLATES = [
    { name: 'Leer', content: 'REM Mein Script\nDELAY 1000\n' },
    {
      name: 'Hallo Welt – Windows (Editor)',
      content:
        'REM Öffnet den Windows-Editor und schreibt einen Text\nDELAY 1000\nGUI r\nDELAY 500\nSTRING notepad\nENTER\nDELAY 1000\nSTRINGLN Hallo vom Flipper Zero!\n',
    },
    {
      name: 'Hallo Welt – Mac (TextEdit)',
      content:
        'REM Öffnet TextEdit und schreibt einen Text\nDELAY 1000\nGUI SPACE\nDELAY 500\nSTRING TextEdit\nENTER\nDELAY 1500\nGUI n\nDELAY 700\nSTRINGLN Hallo vom Flipper Zero!\n',
    },
  ];

  // Schnelltasten über der Tastatur. kind: c = eigene Zeile, m = Modifier, k = Taste, t = Text einfügen
  const QUICK_KEYS = [
    { l: 'STRING', t: 'STRING ', kind: 'c' },
    { l: 'STRINGLN', t: 'STRINGLN ', kind: 'c' },
    { l: 'ENTER', t: 'ENTER', kind: 'k' },
    { l: 'DELAY', t: 'DELAY 500', kind: 'c' },
    { l: 'GUI r', t: 'GUI r', kind: 'c' },
    { l: 'GUI', t: 'GUI ', kind: 'm' },
    { l: 'CTRL', t: 'CTRL ', kind: 'm' },
    { l: 'ALT', t: 'ALT ', kind: 'm' },
    { l: 'SHIFT', t: 'SHIFT ', kind: 'm' },
    { l: 'TAB', t: 'TAB', kind: 'k' },
    { l: 'ESC', t: 'ESC', kind: 'k' },
    { l: 'SPACE', t: 'SPACE', kind: 'k' },
    { l: '↑', t: 'UP', kind: 'k' },
    { l: '↓', t: 'DOWN', kind: 'k' },
    { l: '←', t: 'LEFT', kind: 'k' },
    { l: '→', t: 'RIGHT', kind: 'k' },
    { l: 'BACKSPACE', t: 'BACKSPACE', kind: 'k' },
    { l: 'DELETE', t: 'DELETE', kind: 'k' },
    { l: 'REPEAT', t: 'REPEAT 1', kind: 'c' },
    { l: 'REM', t: 'REM ', kind: 'c' },
    { l: '"', t: '"', kind: 't' },
    { l: "'", t: "'", kind: 't' },
    { l: '\\', t: '\\', kind: 't' },
    { l: '|', t: '|', kind: 't' },
    { l: '{', t: '{', kind: 't' },
    { l: '}', t: '}', kind: 't' },
    { l: '<', t: '<', kind: 't' },
    { l: '>', t: '>', kind: 't' },
    { l: '~', t: '~', kind: 't' },
    { l: '`', t: '`', kind: 't' },
  ];

  // iOS macht aus " gerne „ “ und aus -- einen Gedankenstrich. Das kann Bad USB nicht tippen.
  const SMART = {
    '“': '"', '”': '"', '„': '"', '‟': '"', '″': '"',
    '‘': "'", '’': "'", '‚': "'", '′': "'",
    '—': '--', '–': '-', '…': '...', ' ': ' ',
  };
  const SMART_RE = /[“”„‟″‘’‚′—–… ]/g;

  // ------------------------------------------------------------- Zustand
  const state = {
    transport: null,
    rpc: null,
    connected: false,
    connecting: false,
    demo: false,
    manualDisconnect: false,
    dir: BASE_DIR,
    files: [],
    loadingFiles: false,
    doc: null, // { kind: 'flipper'|'local', path?, name, saved?, blocked?, error? }
    saving: false,
    saveTimer: null,
    launchedBadUsb: false,
    issues: [],
    issuesOpen: false,
  };

  // ------------------------------------------------------- Lokaler Speicher
  const LS_LOCAL = 'duckylive.local.v1';
  const LS_BACKUP = 'duckylive.backup.';

  function localAll() {
    try {
      return JSON.parse(localStorage.getItem(LS_LOCAL)) || {};
    } catch (e) {
      return {};
    }
  }
  function localSet(name, content) {
    const all = localAll();
    all[name] = { content, updated: Date.now() };
    localStorage.setItem(LS_LOCAL, JSON.stringify(all));
  }
  function localDel(name) {
    const all = localAll();
    delete all[name];
    localStorage.setItem(LS_LOCAL, JSON.stringify(all));
  }
  const backupGet = (path) => localStorage.getItem(LS_BACKUP + path);
  const backupSet = (path, c) => localStorage.setItem(LS_BACKUP + path, c);
  const backupClear = (path) => localStorage.removeItem(LS_BACKUP + path);

  // ---------------------------------------------------------------- UI-Hilfen
  let toastTimer;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), ms || 2600);
  }

  let dialogChain = Promise.resolve();
  /** Einfache Dialoge (eigene, weil prompt()/confirm() in manchen iOS-Browsern fehlen) */
  function dialog(opts) {
    const p = dialogChain.then(() => showDialog(opts));
    dialogChain = p.catch(() => {});
    return p;
  }
  function showDialog({ title, message, html, input, select, buttons, vertical }) {
    return new Promise((resolve) => {
      const m = $('#modal');
      m.innerHTML =
        `<div class="sheet${vertical ? ' vertical' : ''}" role="dialog">` +
        (title ? `<h3>${esc(title)}</h3>` : '') +
        (message ? `<p>${esc(message).replace(/\n/g, '<br>')}</p>` : '') +
        (html || '') +
        (input
          ? `<input id="dlg-input" type="text" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="${esc(input.placeholder || '')}" value="${esc(input.value || '')}">`
          : '') +
        (select
          ? `<label>${esc(select.label)}<select id="dlg-select">${select.options
              .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
              .join('')}</select></label>`
          : '') +
        `<div class="btns">${buttons
          .map(
            (b, i) =>
              `<button data-i="${i}" class="${b.primary ? 'primary' : ''} ${b.danger ? 'danger' : ''}">${esc(b.label)}</button>`
          )
          .join('')}</div></div>`;
      m.hidden = false;
      const inp = $('#dlg-input');
      const sel = $('#dlg-select');
      if (inp) setTimeout(() => inp.focus(), 60);
      const close = (value) => {
        const res = { value, input: inp ? inp.value : '', select: sel ? sel.value : null };
        m.hidden = true;
        m.innerHTML = '';
        m.onclick = null;
        resolve(res);
      };
      m.onclick = (ev) => {
        const b = ev.target.closest('button[data-i]');
        if (b) close(buttons[+b.dataset.i].value);
        else if (ev.target === m) close(undefined);
      };
      if (inp) {
        inp.onkeydown = (e) => {
          if (e.key !== 'Enter') return;
          const prim = buttons.find((b) => b.primary);
          close(prim ? prim.value : undefined);
        };
      }
    });
  }

  function showError(title, e) {
    console.error(e);
    let msg = (e && e.message) || String(e);
    if (/gatt|bluetooth|connect|network/i.test(msg) && !(e && e.code)) {
      msg +=
        '\n\nTipps: Bluetooth am Flipper an? Offizielle Flipper-App ganz geschlossen? Flipper nah am Handy?';
    }
    return dialog({ title, message: msg, buttons: [{ label: 'OK', primary: true }] });
  }

  function showView(name) {
    $('#view-files').hidden = name !== 'files';
    $('#view-editor').hidden = name !== 'editor';
  }

  // iOS: App-Höhe an den sichtbaren Bereich anpassen, damit die Tastenleiste über der Tastatur liegt
  function fitViewport() {
    const vv = window.visualViewport;
    const app = $('#app');
    if (!vv) return;
    app.style.height = vv.height + 'px';
    app.style.top = vv.offsetTop + 'px';
    $('#keys').classList.toggle('kb-open', window.innerHeight - vv.height > 120);
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', fitViewport);
    window.visualViewport.addEventListener('scroll', fitViewport);
  }

  // ------------------------------------------------------------- Verbindung
  function renderConn() {
    const b = $('#btn-connect');
    if (state.connecting) {
      b.textContent = 'Verbinde…';
      b.className = 'pill busy';
    } else if (state.connected) {
      b.textContent = '● ' + state.transport.name;
      b.className = 'pill on';
    } else if (state.transport) {
      b.textContent = 'Neu verbinden';
      b.className = 'pill warn';
    } else {
      b.textContent = 'Verbinden';
      b.className = 'pill';
    }
    $('#demo-banner').hidden = !(state.demo && state.connected);
    $('#no-ble').hidden = BleTransport.supported() || (state.demo && state.connected);
  }

  async function connect(showAll) {
    if (state.connecting) return;
    if (!BleTransport.supported()) {
      return dialog({
        title: 'Kein Bluetooth in diesem Browser',
        message:
          'Safari kann leider nicht mit Bluetooth-Geräten sprechen.\n\nLade im App Store die kostenlose App „Bluefy – Web BLE Browser“ und öffne diese Seite darin.',
        buttons: [{ label: 'OK', primary: true }],
      });
    }
    const t = new BleTransport();
    state.connecting = true;
    renderConn();
    try {
      await t.pick(showAll);
      await t.connect();
      await attach(t, false);
    } catch (e) {
      try {
        t.disconnect();
      } catch (e2) {
        /* egal */
      }
      if (e && e.name === 'NotFoundError') {
        toast('Abgebrochen. Flipper nicht in der Liste? → „Hilfe & Tipps“', 4000);
      } else {
        showError('Verbindung fehlgeschlagen', e);
      }
    } finally {
      state.connecting = false;
      renderConn();
    }
  }

  async function attach(t, demo) {
    if (state.transport && state.transport !== t) {
      state.manualDisconnect = true;
      try {
        state.transport.disconnect();
      } catch (e) {
        /* egal */
      }
    }
    const rpc = new FlipperRpc(t);
    rpc.onClose = () => onConnectionLost(t);
    await rpc.ping();
    state.transport = t;
    state.rpc = rpc;
    state.connected = true;
    state.demo = demo;
    state.launchedBadUsb = false;
    state.manualDisconnect = false;
    renderConn();
    toast('Verbunden mit ' + t.name);
    if (state.doc && state.doc.kind === 'flipper') saveNow();
    else await loadDir(state.dir);
  }

  async function onConnectionLost(t) {
    if (state.transport !== t) return;
    state.connected = false;
    renderConn();
    updateStatus();
    renderFiles();
    if (state.manualDisconnect) {
      state.manualDisconnect = false;
      return;
    }
    toast('Verbindung verloren – verbinde neu…');
    for (let i = 0; i < 3; i++) {
      await sleep(1500 * (i + 1));
      if (state.transport !== t || state.connected) return;
      if (await reconnect()) return;
    }
    toast('Keine Verbindung. Tippe oben auf „Neu verbinden“.', 4000);
  }

  async function reconnect() {
    const t = state.transport;
    try {
      await t.connect();
      await state.rpc.ping();
      state.connected = true;
      renderConn();
      updateStatus();
      toast('Wieder verbunden');
      if (state.doc && state.doc.kind === 'flipper') saveNow();
      else loadDir(state.dir).catch(() => {});
      return true;
    } catch (e) {
      console.warn('Neu verbinden fehlgeschlagen', e);
      return false;
    }
  }

  async function onConnectButton() {
    if (state.connected) {
      const r = await dialog({
        title: 'Verbunden mit ' + state.transport.name,
        message: state.demo ? 'Das ist der Demo-Flipper.' : 'Alles bereit – Änderungen landen live auf dem Flipper.',
        buttons: [
          { label: 'Trennen', value: 'off', danger: true },
          { label: 'Schließen', primary: true },
        ],
      });
      if (r.value === 'off') {
        state.manualDisconnect = true;
        state.transport.disconnect();
        state.transport = null;
        state.connected = false;
        state.demo = false;
        renderConn();
        renderFiles();
      }
      return;
    }
    if (state.transport && !state.demo) {
      state.connecting = true;
      renderConn();
      const ok = await reconnect();
      state.connecting = false;
      renderConn();
      if (ok) return;
    }
    connect(false);
  }

  // ---------------------------------------------------------------- Dateien
  async function loadDir(dir) {
    if (!state.connected) return renderFiles();
    state.loadingFiles = true;
    renderFiles();
    try {
      let files;
      try {
        files = await state.rpc.list(dir);
      } catch (e) {
        if (e.code === STATUS.STORAGE_NOT_EXIST && dir === BASE_DIR) {
          await state.rpc.mkdir(BASE_DIR);
          files = [];
        } else throw e;
      }
      state.dir = dir;
      state.files = files.sort((a, b) => b.isDir - a.isDir || a.name.localeCompare(b.name));
    } catch (e) {
      showError('Konnte Dateien nicht laden', e);
    } finally {
      state.loadingFiles = false;
      renderFiles();
    }
  }

  function fmtSize(n) {
    return n < 1024 ? n + ' B' : (n / 1024).toFixed(1).replace('.', ',') + ' KB';
  }

  function renderFiles() {
    const ul = $('#flipper-list');
    $('#path-label').textContent = state.connected ? state.dir.replace(/^\/ext/, '') : '';
    if (!state.connected) {
      ul.innerHTML = `<li class="empty">Nicht verbunden. Tippe oben rechts auf <b>Verbinden</b>.</li>`;
    } else if (state.loadingFiles && !state.files.length) {
      ul.innerHTML = `<li class="empty">Lade…</li>`;
    } else {
      let html = '';
      if (state.dir !== BASE_DIR) {
        html += `<li data-act="up"><span class="ico">↩</span><span class="nm">Zurück</span></li>`;
      }
      const shown = state.files.filter((f) => f.isDir || /\.txt$/i.test(f.name));
      for (const f of shown) {
        const path = esc(joinPath(state.dir, f.name));
        html += f.isDir
          ? `<li data-act="dir" data-path="${path}"><span class="ico">📁</span><span class="nm">${esc(f.name)}</span><span class="chev">›</span></li>`
          : `<li data-act="file" data-path="${path}"><span class="ico">🦆</span><span class="nm">${esc(f.name)}</span><span class="meta">${fmtSize(f.size)}</span><span class="chev">›</span></li>`;
      }
      if (!shown.length) html += `<li class="empty">Noch keine Scripts hier. Tippe unten auf <b>＋ Neues Script</b>.</li>`;
      ul.innerHTML = html;
    }

    const local = Object.entries(localAll()).sort((a, b) => b[1].updated - a[1].updated);
    $('#local-list').innerHTML = local.length
      ? local
          .map(
            ([name, v]) =>
              `<li data-act="local" data-name="${esc(name)}"><span class="ico">📱</span><span class="nm">${esc(name)}</span><span class="meta">${fmtSize(new Blob([v.content]).size)}</span><span class="chev">›</span></li>`
          )
          .join('')
      : `<li class="empty">Entwürfe ohne Flipper-Verbindung landen hier.</li>`;
  }

  $('#flipper-list').addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-act]');
    if (!li) return;
    if (li.dataset.act === 'up') loadDir(parentDir(state.dir));
    else if (li.dataset.act === 'dir') loadDir(li.dataset.path);
    else if (li.dataset.act === 'file') openFlipperFile(li.dataset.path);
  });
  $('#local-list').addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-act="local"]');
    if (!li) return;
    const entry = localAll()[li.dataset.name];
    if (entry) openEditor({ kind: 'local', name: li.dataset.name }, entry.content);
  });

  async function openFlipperFile(path) {
    if (!state.connected) return;
    let text;
    try {
      toast('Öffne…', 1200);
      text = await state.rpc.readText(path);
    } catch (e) {
      return showError('Datei konnte nicht geöffnet werden', e);
    }
    let content = text;
    const backup = backupGet(path);
    if (backup !== null && backup !== text) {
      const r = await dialog({
        title: 'Ungespeicherte Änderungen gefunden',
        message:
          'Auf dem Handy liegt eine neuere Version dieser Datei, die noch nicht auf dem Flipper gelandet ist. Welche willst du öffnen?',
        buttons: [
          { label: 'Version vom Flipper', value: 'flipper' },
          { label: 'Version vom Handy', value: 'phone', primary: true },
        ],
      });
      if (r.value === 'phone') content = backup;
      else backupClear(path);
    } else if (backup !== null) {
      backupClear(path);
    }
    openEditor({ kind: 'flipper', path, name: path.slice(path.lastIndexOf('/') + 1), saved: text }, content);
    if (content !== text) saveNow();
  }

  async function newScript() {
    const onFlipper = state.connected;
    const r = await dialog({
      title: 'Neues Script',
      message: onFlipper
        ? `Wird auf dem Flipper in ${state.dir.replace(/^\/ext/, '')} gespeichert.`
        : 'Nicht verbunden – das Script wird erst mal auf dem Handy gespeichert.',
      input: { placeholder: 'Name, z. B. hallo_welt' },
      select: { label: 'Vorlage', options: TEMPLATES.map((t, i) => ({ value: i, label: t.name })) },
      buttons: [{ label: 'Abbrechen' }, { label: 'Erstellen', value: true, primary: true }],
    });
    if (!r.value) return;
    const name = cleanName(r.input);
    if (!name) return toast('Bitte einen Namen eingeben');
    const content = TEMPLATES[+r.select || 0].content;
    if (onFlipper && state.connected) {
      if (state.files.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
        return toast('„' + name + '“ gibt es schon');
      }
      const path = joinPath(state.dir, name);
      try {
        await state.rpc.write(path, content);
      } catch (e) {
        return showError('Konnte Script nicht anlegen', e);
      }
      openEditor({ kind: 'flipper', path, name, saved: content }, content);
    } else {
      if (localAll()[name]) return toast('„' + name + '“ gibt es schon');
      localSet(name, content);
      openEditor({ kind: 'local', name }, content);
    }
  }

  function cleanName(s) {
    s = (s || '')
      .trim()
      .replace(/\.txt$/i, '')
      .replace(/[^A-Za-z0-9 _.-]/g, '_')
      .replace(/^\.+/, '')
      .slice(0, 40)
      .trim();
    return s ? s + '.txt' : '';
  }

  // ----------------------------------------------------------------- Editor
  function openEditor(doc, content) {
    state.doc = doc;
    state.issuesOpen = false;
    ed.value = content;
    $('#ed-name').textContent = doc.name;
    renderHighlight();
    updateStatus();
    showView('editor');
    ed.scrollTop = 0;
    syncScroll();
  }

  async function closeEditor() {
    const doc = state.doc;
    if (doc && doc.kind === 'flipper' && state.connected) await saveNow();
    if (doc && doc.kind === 'local') localSet(doc.name, ed.value);
    state.doc = null;
    ed.blur();
    showView('files');
    renderFiles();
    if (state.connected) loadDir(state.dir);
  }

  function fixSmartPunctuation() {
    const v = ed.value;
    if (!SMART_RE.test(v)) return;
    SMART_RE.lastIndex = 0;
    const pos = ed.selectionStart;
    const fix = (s) => s.replace(SMART_RE, (c) => SMART[c]);
    const before = fix(v.slice(0, pos));
    ed.value = before + fix(v.slice(pos));
    ed.setSelectionRange(before.length, before.length);
  }

  function renderHighlight() {
    const lines = ed.value.split('\n');
    const issues = [];
    let html = '';
    for (let i = 0; i < lines.length; i++) {
      const a = window.Ducky.analyzeLine(lines[i]);
      for (const s of a.segs) html += s.c ? `<span class="${s.c}">${esc(s.t)}</span>` : esc(s.t);
      html += '\n';
      for (const iss of a.issues) issues.push({ level: iss.level, msg: iss.msg, line: i + 1 });
    }
    hl.innerHTML = html + ' ';
    state.issues = issues;
    renderIssues();
    syncScroll();
  }

  function syncScroll() {
    hl.scrollTop = ed.scrollTop;
    hl.scrollLeft = ed.scrollLeft;
  }

  function renderIssues() {
    const box = $('#ed-issues');
    const n = state.issues.length;
    if (!n) {
      box.innerHTML = '<div class="issues-head ok">✓ Keine Fehler gefunden</div>';
      return;
    }
    const errs = state.issues.filter((i) => i.level === 'error').length;
    box.innerHTML =
      `<button class="issues-head ${errs ? 'err' : 'warn'}" data-act="toggle">${errs ? '✗' : '⚠'} ${n} ${
        n === 1 ? 'Hinweis' : 'Hinweise'
      } – ${state.issuesOpen ? 'ausblenden ▾' : 'anzeigen ▸'}</button>` +
      (state.issuesOpen
        ? `<ul>${state.issues
            .slice(0, 100)
            .map((i) => `<li class="${i.level}" data-line="${i.line}">Zeile ${i.line}: ${esc(i.msg)}</li>`)
            .join('')}</ul>`
        : '');
  }

  $('#ed-issues').addEventListener('click', (ev) => {
    if (ev.target.closest('[data-act="toggle"]')) {
      state.issuesOpen = !state.issuesOpen;
      renderIssues();
      return;
    }
    const li = ev.target.closest('li[data-line]');
    if (li) gotoLine(+li.dataset.line);
  });

  function gotoLine(n) {
    const lines = ed.value.split('\n');
    let pos = 0;
    for (let i = 0; i < n - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    ed.focus();
    ed.setSelectionRange(pos, pos + (lines[n - 1] || '').length);
  }

  ed.addEventListener('scroll', syncScroll);
  ed.addEventListener('input', () => {
    fixSmartPunctuation();
    renderHighlight();
    const doc = state.doc;
    if (!doc) return;
    if (doc.kind === 'local') {
      localSet(doc.name, ed.value);
    } else {
      backupSet(doc.path, ed.value);
      doc.error = null;
      clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(saveNow, 800);
    }
    updateStatus();
  });

  // Schnelltasten
  $('#keys').innerHTML = QUICK_KEYS.map(
    (k, i) => `<button data-i="${i}" class="${k.kind}" tabindex="-1">${esc(k.l)}</button>`
  ).join('');
  // verhindern, dass das Textfeld den Fokus verliert (sonst klappt die Tastatur zu)
  ['pointerdown', 'mousedown', 'touchstart'].forEach((evName) =>
    $('#keys').addEventListener(
      evName,
      (ev) => {
        if (ev.target.closest('button') && document.activeElement === ed) ev.preventDefault();
      },
      { passive: false }
    )
  );
  $('#keys').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-i]');
    if (b) insertQuickKey(QUICK_KEYS[+b.dataset.i]);
  });

  function insertQuickKey(item) {
    let s = ed.selectionStart;
    let e = ed.selectionEnd;
    const v = ed.value;
    let text = item.t;
    if (item.kind !== 't') {
      const lineStart = v.lastIndexOf('\n', s - 1) + 1;
      let lineEnd = v.indexOf('\n', s);
      if (lineEnd < 0) lineEnd = v.length;
      const line = v.slice(lineStart, lineEnd);
      const onlyModifiers = /^\s*((CTRL|CONTROL|ALT|SHIFT|GUI|WINDOWS)(-\w+)?\s+)+$/.test(line + ' ');
      if (line.trim() === '') {
        // leere Zeile: genau hier einfügen
        s = lineStart;
        e = lineEnd;
      } else if ((item.kind === 'm' || item.kind === 'k') && onlyModifiers) {
        // z. B. "CTRL " + "ALT" -> "CTRL ALT "
        s = e = lineEnd;
        if (!/\s$/.test(line)) text = ' ' + text;
      } else {
        // sonst neue Zeile darunter
        s = e = lineEnd;
        text = '\n' + text;
      }
    }
    ed.focus();
    ed.setSelectionRange(s, e);
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, text); // erhält "Rückgängig"
    } catch (err) {
      ok = false;
    }
    if (!ok) {
      ed.setRangeText(text, s, e, 'end');
      ed.dispatchEvent(new Event('input'));
    }
  }

  // ------------------------------------------------------------- Speichern
  let saveChain = Promise.resolve(true);
  function saveNow() {
    clearTimeout(state.saveTimer);
    state.saveTimer = null;
    saveChain = saveChain.then(doSave, doSave);
    return saveChain;
  }

  async function doSave() {
    const doc = state.doc;
    if (!doc) return true;
    if (doc.kind === 'local') {
      localSet(doc.name, ed.value);
      return true;
    }
    const content = ed.value;
    if (content === doc.saved) {
      doc.blocked = false;
      updateStatus();
      return true;
    }
    if (!state.connected) {
      updateStatus();
      return false;
    }
    state.saving = true;
    updateStatus();
    try {
      await state.rpc.write(doc.path, content);
      doc.saved = content;
      doc.blocked = false;
      doc.error = null;
      if (state.doc === doc && ed.value === content) backupClear(doc.path);
    } catch (e) {
      if (e.code === STATUS.STORAGE_ALREADY_OPEN) doc.blocked = true;
      else doc.error = (e && e.message) || String(e);
    } finally {
      state.saving = false;
    }
    updateStatus();
    return doc.saved === content;
  }

  function updateStatus() {
    const doc = state.doc;
    const el = $('#ed-status');
    if (!doc) return;
    const dirty = doc.kind === 'flipper' && ed.value !== doc.saved;
    let text;
    let cls = '';
    let act = '';
    if (doc.kind === 'local') {
      text = state.connected ? '📱 Nur auf dem Handy – ▶ kopiert es auf den Flipper' : '📱 Auf dem Handy gespeichert';
    } else if (state.saving) {
      text = 'Speichert auf dem Flipper…';
      cls = 'busy';
    } else if (dirty && doc.blocked) {
      text = '🔒 Bad USB hat die Datei offen – tippen zum Freigeben';
      cls = 'err';
      act = 'unblock';
    } else if (dirty && !state.connected) {
      text = 'Offline – Änderungen sind auf dem Handy gesichert';
      cls = 'warn';
      act = 'connect';
    } else if (dirty && doc.error) {
      text = 'Speichern fehlgeschlagen – tippen für neuen Versuch';
      cls = 'err';
      act = 'retry';
    } else if (dirty) {
      text = 'Änderungen…';
      cls = 'busy';
    } else {
      text = state.connected ? '✓ Live auf dem Flipper gespeichert' : '✓ Auf dem Flipper gespeichert';
      cls = 'ok';
    }
    el.textContent = text;
    el.className = 'status ' + cls;
    el.dataset.act = act;
  }

  $('#ed-status').addEventListener('click', async () => {
    const act = $('#ed-status').dataset.act;
    if (act === 'retry') saveNow();
    else if (act === 'connect') onConnectButton();
    else if (act === 'unblock') {
      if (!(await closeFlipperApp())) {
        return showError('Nicht geklappt', new Error('Bitte am Flipper selbst mit „Zurück“ aus Bad USB rausgehen.'));
      }
      saveNow();
    }
  });

  // ------------------------------------------------------------ Ausführen
  async function closeFlipperApp() {
    try {
      for (let i = 0; i < 5; i++) {
        if (!(await state.rpc.isLocked())) {
          if (state.doc) state.doc.blocked = false;
          return true;
        }
        await state.rpc.pressKey(KEY.BACK);
        await sleep(700);
      }
      return !(await state.rpc.isLocked());
    } catch (e) {
      if (e.code === STATUS.NOT_IMPLEMENTED) return true; // alte Firmware ohne Abfrage
      throw e;
    }
  }

  async function startBadUsb(path) {
    // Name der App je nach Firmware (Original / Momentum / ältere Versionen)
    const names = ['Bad USB', 'Bad KB', '/ext/apps/Tools/bad_usb.fap', '/ext/apps/Tools/bad_kb.fap'];
    let last;
    for (const n of names) {
      try {
        await state.rpc.startApp(n, path);
        return n;
      } catch (e) {
        last = e;
        if (e.code === STATUS.APP_SYSTEM_LOCKED) throw e;
      }
    }
    throw last;
  }

  function setRunBusy(on) {
    const b = $('#btn-run');
    b.disabled = on;
    b.classList.toggle('busy', on);
  }

  async function runScript() {
    const doc = state.doc;
    if (!doc) return;
    if (!state.connected) {
      toast('Erst mit dem Flipper verbinden (auf der Startseite oben rechts).', 3500);
      return;
    }
    const errors = state.issues.filter((i) => i.level === 'error');
    if (errors.length) {
      const r = await dialog({
        title: 'Das Script hat Fehler',
        message: `${errors.length === 1 ? 'Ein Fehler' : errors.length + ' Fehler'} gefunden, z. B. Zeile ${
          errors[0].line
        }: ${errors[0].msg}\n\nBad USB bricht an dieser Stelle ab. Trotzdem starten?`,
        buttons: [{ label: 'Abbrechen' }, { label: 'Trotzdem starten', value: true, primary: true }],
      });
      if (!r.value) return;
    }
    setRunBusy(true);
    try {
      if (doc.kind === 'local') {
        if (!(await copyLocalToFlipper())) return;
      }
      const d = state.doc;
      // 1. offene App am Flipper schließen (sonst ist die Datei gesperrt)
      let locked = false;
      try {
        locked = await state.rpc.isLocked();
      } catch (e) {
        locked = false;
      }
      if (locked) {
        if (!state.launchedBadUsb) {
          const r = await dialog({
            title: 'Am Flipper ist eine App offen',
            message: 'Damit dein Script starten kann, muss sie zu. Soll ich am Flipper „Zurück“ drücken?',
            buttons: [{ label: 'Abbrechen' }, { label: 'Ja, schließen', value: true, primary: true }],
          });
          if (!r.value) return;
        }
        if (!(await closeFlipperApp())) {
          throw new Error('Die App am Flipper ließ sich nicht schließen. Bitte am Flipper zurück zum Hauptmenü gehen.');
        }
      }
      // 2. aktuellen Stand speichern
      if (!(await saveNow())) throw new Error(d.error || 'Das Script konnte nicht gespeichert werden.');
      // 3. Bad USB mit der Datei öffnen
      await startBadUsb(d.path);
      state.launchedBadUsb = true;
      // 4. kurz warten, bis Bad USB bereit ist, dann OK drücken
      await sleep(2000);
      await state.rpc.pressKey(KEY.OK);
      setRunBusy(false);
      await runSheet();
    } catch (e) {
      if (e && e.code === STATUS.APP_SYSTEM_LOCKED) {
        e = new Error('Am Flipper ist noch eine App offen. Bitte dort zurück zum Hauptmenü und nochmal ▶ tippen.');
      }
      showError('Starten hat nicht geklappt', e);
    } finally {
      setRunBusy(false);
    }
  }

  async function runSheet() {
    const r = await dialog({
      title: '▶ Script gestartet',
      message:
        'Bad USB ist am Flipper offen und OK wurde gedrückt. Der Flipper muss per USB-Kabel am Ziel-Computer stecken.\n\nPassiert nichts? Dann war der Computer evtl. noch nicht bereit – tippe „Nochmal OK drücken“.',
      vertical: true,
      buttons: [
        { label: 'Fertig', value: 'done', primary: true },
        { label: 'Nochmal OK drücken', value: 'again' },
        { label: 'Bad USB am Flipper schließen', value: 'close' },
      ],
    });
    try {
      if (r.value === 'again') {
        await state.rpc.pressKey(KEY.OK);
        return runSheet();
      }
      if (r.value === 'close') {
        await closeFlipperApp();
        saveNow();
      }
    } catch (e) {
      showError('Hat nicht geklappt', e);
    }
  }

  async function copyLocalToFlipper() {
    const doc = state.doc;
    const path = joinPath(BASE_DIR, doc.name);
    let exists = false;
    try {
      exists = (await state.rpc.list(BASE_DIR)).some((f) => f.name === doc.name);
    } catch (e) {
      /* Ordner fehlt evtl. – write legt die Datei trotzdem an, falls /ext/badusb existiert */
    }
    if (exists) {
      const r = await dialog({
        title: 'Datei gibt es schon',
        message: `Auf dem Flipper gibt es schon „${doc.name}“. Überschreiben?`,
        buttons: [{ label: 'Abbrechen' }, { label: 'Überschreiben', value: true, primary: true, danger: true }],
      });
      if (!r.value) return false;
    }
    const content = ed.value;
    await state.rpc.write(path, content);
    localDel(doc.name);
    state.doc = { kind: 'flipper', path, name: doc.name, saved: content };
    state.dir = BASE_DIR;
    $('#ed-name').textContent = doc.name;
    updateStatus();
    toast('Auf den Flipper verschoben');
    return true;
  }

  // ------------------------------------------------------------ Mehr-Menü
  async function moreMenu() {
    const doc = state.doc;
    if (!doc) return;
    const buttons = [{ label: '📤 Als Datei teilen / sichern', value: 'share' }];
    if (doc.kind === 'local' && state.connected) buttons.push({ label: '🐬 Auf den Flipper verschieben', value: 'copy' });
    if (doc.kind === 'flipper' && state.connected)
      buttons.push({ label: '⏏ Bad USB am Flipper schließen', value: 'close' });
    buttons.push({ label: '🗑 Löschen', value: 'delete', danger: true });
    buttons.push({ label: 'Abbrechen' });
    const r = await dialog({ title: doc.name, vertical: true, buttons });
    try {
      if (r.value === 'share') await shareDoc();
      else if (r.value === 'copy') await copyLocalToFlipper();
      else if (r.value === 'close') {
        if (await closeFlipperApp()) {
          toast('Bad USB geschlossen');
          saveNow();
        }
      } else if (r.value === 'delete') await deleteDoc();
    } catch (e) {
      showError('Hat nicht geklappt', e);
    }
  }

  async function shareDoc() {
    const doc = state.doc;
    const file = new File([ed.value], doc.name, { type: 'text/plain' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: doc.name });
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
      }
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = doc.name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 1000);
  }

  async function deleteDoc() {
    const doc = state.doc;
    const r = await dialog({
      title: 'Löschen?',
      message: `„${doc.name}“ wird ${doc.kind === 'flipper' ? 'vom Flipper' : 'vom Handy'} gelöscht.`,
      buttons: [{ label: 'Abbrechen' }, { label: 'Löschen', value: true, danger: true, primary: true }],
    });
    if (!r.value) return;
    if (doc.kind === 'flipper') {
      clearTimeout(state.saveTimer);
      await state.rpc.remove(doc.path, false);
      backupClear(doc.path);
    } else {
      localDel(doc.name);
    }
    state.doc = null;
    showView('files');
    renderFiles();
    if (state.connected) loadDir(state.dir);
    toast('Gelöscht');
  }

  // ------------------------------------------------------------------ Hilfe
  async function showHelp() {
    const r = await dialog({
      title: 'Hilfe & Tipps',
      html: `<div class="help">
        <h4>Verbinden (iPhone)</h4>
        <ol>
          <li>Kostenlose App <b>„Bluefy – Web BLE Browser“</b> aus dem App Store laden und diese Seite darin öffnen. (Safari kann kein Bluetooth.)</li>
          <li>Am Flipper: <b>Settings → Bluetooth → ON</b>.</li>
          <li>Die offizielle Flipper-App am iPhone <b>ganz schließen</b> (nach oben wegwischen), sonst stören sich beide.</li>
          <li>Oben auf <b>Verbinden</b> tippen und deinen Flipper auswählen.</li>
          <li>Beim ersten Mal zeigt der Flipper eine <b>PIN</b> – die im iPhone-Fenster eingeben.</li>
        </ol>
        <h4>So funktioniert „live“</h4>
        <p>Jede Änderung wird nach knapp einer Sekunde automatisch auf dem Flipper gespeichert (unter <code>/badusb</code>).
        <b>▶</b> öffnet am Flipper Bad USB mit deinem Script und drückt OK – das Script läuft dann auf dem Computer, an dem der Flipper per USB steckt.
        Willst du danach weiter ändern, tippe einfach wieder ▶ – die App schließt Bad USB vorher selbst.</p>
        <h4>Tipps</h4>
        <ul>
          <li><b>Deutsche Tastatur am PC?</b> In Bad USB am Flipper die Einstellungen öffnen (Pfeil links) → <i>Keyboard layout</i> → <b>de-DE</b>. Sonst werden z. B. y und z vertauscht.</li>
          <li>Umlaute (ä ö ü ß) und € kann Bad USB mit STRING nicht tippen.</li>
          <li>Bad USB nicht auf Verbindung „BLE“ stellen – dann trennt sich der Flipper vom Handy.</li>
          <li>Flipper taucht nicht auf? Weiter unten „Alle Bluetooth-Geräte zeigen“.</li>
          <li>Bad USB nur an eigenen Geräten oder mit Erlaubnis benutzen.</li>
        </ul>
      </div>`,
      vertical: true,
      buttons: [
        { label: 'Alles klar', primary: true },
        { label: 'Alle Bluetooth-Geräte zeigen', value: 'all' },
        { label: 'Demo ohne Flipper starten', value: 'demo' },
      ],
    });
    if (r.value === 'all') connect(true);
    if (r.value === 'demo') startDemo();
  }

  async function startDemo() {
    try {
      await attach(new DemoTransport(), true);
    } catch (e) {
      showError('Demo ging nicht', e);
    }
  }

  // ------------------------------------------------------------- Knöpfe
  $('#btn-connect').addEventListener('click', onConnectButton);
  $('#btn-new').addEventListener('click', newScript);
  $('#btn-help').addEventListener('click', showHelp);
  $('#btn-demo').addEventListener('click', startDemo);
  $('#btn-back').addEventListener('click', closeEditor);
  $('#btn-run').addEventListener('click', runScript);
  $('#btn-more').addEventListener('click', moreMenu);

  // Vor dem Schließen der Seite noch speichern
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.doc) saveNow();
  });

  // Start
  renderConn();
  renderFiles();
  fitViewport();
  if (/[?&]demo\b/.test(location.search)) startDemo();
})();
