// localsend.js (renderer) — вкладка LocalSend: устройства рядом, отправка и приём файлов.
'use strict';

(function initLocalSendUi() {
  let lsBooted = false;
  let lsState = null;
  let lsDevices = [];
  const lsSelected = new Set();
  let lsFiles = [];
  let lsSending = false;
  let lsIncoming = null;
  let lsIncomingTick = null;
  let lsIncomingDeadline = 0;
  let lsHistory = [];

  function $ls(id) { return document.getElementById(id); }
  function lsLog(text) {
    const el = $ls('ls-log');
    if (!el) return;
    const t = new Date();
    const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0') + ':' + String(t.getSeconds()).padStart(2, '0');
    el.textContent += '[' + hh + '] ' + String(text == null ? '' : text) + '\n';
    el.scrollTop = el.scrollHeight;
  }
  function lsFmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace('.', ',') + ' КБ';
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1).replace('.', ',') + ' МБ';
    return (n / 1073741824).toFixed(2).replace('.', ',') + ' ГБ';
  }
  function lsSafeName(s) { return String(s == null ? '' : s); }

  function lsBoot() {
    if (lsBooted) return;
    lsBooted = true;

    const input = $ls('ls-file-input');
    const pick = $ls('ls-pick-btn');
    const clear = $ls('ls-clear-files');
    const sendBtn = $ls('ls-send-btn');
    const refresh = $ls('ls-refresh-btn');
    const visible = $ls('ls-visible');
    const accept = $ls('ls-accept-btn');
    const decline = $ls('ls-decline-btn');
    const openFolder = $ls('ls-open-folder-btn');
    const pickFolder = $ls('ls-pick-folder-btn');
    const addTextBtn = $ls('ls-add-text-btn');
    const clipboardBtn = $ls('ls-clipboard-btn');
    const textAdd = $ls('ls-text-add');
    const textInput = $ls('ls-text-input');
    const historyBtn = $ls('ls-history-btn');
    const pickDirBtn = $ls('ls-pick-dir-btn');
    const autoAccept = $ls('ls-auto-accept');

    if (pick && input) pick.addEventListener('click', () => input.click());
    if (input) input.addEventListener('change', () => {
      lsAddFiles(input.files);
      input.value = '';
    });
    if (clear) clear.addEventListener('click', () => { lsFiles = []; lsRenderFiles(); lsUpdateTargets(); });
    if (sendBtn) sendBtn.addEventListener('click', () => lsSend());
    if (refresh) refresh.addEventListener('click', async () => {
      try {
        lsLog('Обновляю список устройств…');
        await window.api.lsRefresh();
      } catch (e) { lsLog('Ошибка поиска: ' + e.message); }
    });
    if (visible) visible.addEventListener('change', async () => {
      try { const st = await window.api.lsSetVisible(!!visible.checked); if (st) lsApplyState(st); } catch (e) {}
    });
    if (accept) accept.addEventListener('click', () => lsRespondIncoming(true));
    if (decline) decline.addEventListener('click', () => lsRespondIncoming(false));
    if (openFolder) openFolder.addEventListener('click', async () => {
      try { await window.api.lsOpenFolder(); } catch (e) {}
    });
    if (pickFolder) pickFolder.addEventListener('click', () => lsPickFolder());
    if (addTextBtn) addTextBtn.addEventListener('click', () => {
      if (!$ls('dlg-ls-text')) return;
      openDlg('dlg-ls-text');
      if (textInput) { textInput.value = ''; setTimeout(() => { try { textInput.focus(); } catch (e) {} }, 50); }
    });
    if (textAdd) textAdd.addEventListener('click', () => {
      const t = (textInput && textInput.value) || '';
      if (!t.trim()) { if (window.snack) snack('Введите текст для отправки'); return; }
      lsAddText(t);
      if (textInput) textInput.value = '';
      closeDlg('dlg-ls-text');
    });
    if (textInput) textInput.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { const b = $ls('ls-text-add'); if (b) b.click(); }
    });
    if (clipboardBtn) clipboardBtn.addEventListener('click', () => lsAddClipboard());
    if (historyBtn) historyBtn.addEventListener('click', () => lsOpenHistory());
    if (pickDirBtn) pickDirBtn.addEventListener('click', () => lsPickDownloadDir());
    if (autoAccept) autoAccept.addEventListener('change', async () => {
      try { const st = await window.api.lsSetAutoAccept(!!autoAccept.checked); if (st) lsApplyState(st); } catch (e) {}
    });

    const page = $ls('page-localsend');
    const drop = $ls('ls-drop');
    if (page && drop) {
      page.addEventListener('dragover', (e) => {
        if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        drop.classList.add('over');
      });
      page.addEventListener('dragleave', (e) => {
        if (!page.contains(e.relatedTarget)) drop.classList.remove('over');
      });
      page.addEventListener('drop', (e) => {
        if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        drop.classList.remove('over');
        lsAddFiles(e.dataTransfer.files);
      });
    }

    try {
      window.api.onTask((ev) => {
        if (ev && ev.kind === 'localsend') lsOnEvent(ev);
      });
    } catch (e) {}
  }

  function lsApplyState(st) {
    if (!st) return;
    lsState = st;
    const dot = $ls('ls-dot'), status = $ls('ls-status');
    if (dot) {
      dot.classList.remove('ok', 'err', 'wait');
      dot.classList.add(st.started ? 'ok' : (st.error ? 'err' : 'wait'));
    }
    if (status) {
      if (st.started) status.textContent = 'Работает · порт ' + st.port;
      else if (st.error) status.textContent = 'Ошибка: ' + st.error;
      else status.textContent = 'Запуск…';
    }
    const alias = $ls('ls-self-alias');
    if (alias) alias.textContent = st.alias || 'ADB Wi-Fi Коннектор';
    const addr = $ls('ls-self-addr');
    if (addr) {
      const list = (st.addresses || []).map(a => a.address + ':' + st.port);
      addr.textContent = list.length ? ('Адрес: ' + list.join(', ')) : 'Нет подключения к локальной сети';
      addr.title = list.join('\n');
    }
    const dir = $ls('ls-dir');
    if (dir) { dir.textContent = st.downloadDir || '…'; dir.title = st.downloadDir || ''; }
    const vis = $ls('ls-visible');
    if (vis && document.activeElement !== vis) vis.checked = !!st.visible;
    const aa = $ls('ls-auto-accept');
    if (aa && document.activeElement !== aa) aa.checked = st.autoAccept !== false;
    const histBtn = $ls('ls-history-btn');
    if (histBtn) histBtn.title = 'История LocalSend' + (st.historyCount ? ' (' + st.historyCount + ')' : '');
    if (Array.isArray(st.devices)) lsSetDevices(st.devices);
  }

  function lsSetDevices(list) {
    lsDevices = Array.isArray(list) ? list.slice() : [];
    const present = new Set(lsDevices.map(d => d.fingerprint));
    for (const fp of Array.from(lsSelected)) if (!present.has(fp)) lsSelected.delete(fp);
    lsRenderDevices();
    lsUpdateTargets();
  }

  function lsDeviceIcon(type) {
    if (type === 'mobile') return '📱';
    if (type === 'desktop') return '💻';
    if (type === 'web') return '🌐';
    if (type === 'server') return '🗄️';
    if (type === 'headless') return '🖥️';
    return '📱';
  }

  function lsPreviewText(s) {
    return lsSafeName(s).replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function lsRenderDevices() {
    const box = $ls('ls-devices');
    const count = $ls('ls-device-count');
    if (count) count.textContent = String(lsDevices.length);
    if (!box) return;
    box.innerHTML = '';
    if (!lsDevices.length) {
      const empty = document.createElement('div');
      empty.className = 'ls-empty';
      empty.innerHTML = 'Устройства не найдены.<br>Включите LocalSend на телефоне или компьютере и нажмите «Обновить».<br><span class="muted small">Если не находит — разрешите программе доступ в локальной сети в брандмауэре Windows.</span>';
      box.appendChild(empty);
      return;
    }
    for (const d of lsDevices) {
      const fp = d.fingerprint;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ls-device' + (lsSelected.has(fp) ? ' selected' : '');
      btn.title = 'Нажмите, чтобы выбрать или снять выбор';
      const ic = document.createElement('span');
      ic.className = 'ls-device-ic';
      ic.textContent = lsDeviceIcon(d.deviceType);
      const info = document.createElement('span');
      info.className = 'ls-device-info';
      const nm = document.createElement('span');
      nm.className = 'ls-device-name';
      nm.textContent = lsSafeName(d.alias);
      const sub = document.createElement('span');
      sub.className = 'ls-device-sub';
      const model = d.deviceModel ? d.deviceModel + ' · ' : '';
      sub.textContent = model + d.ip + ':' + d.port;
      info.appendChild(nm); info.appendChild(sub);
      const check = document.createElement('span');
      check.className = 'ls-device-check';
      check.textContent = lsSelected.has(fp) ? '✓' : '+';
      btn.appendChild(ic); btn.appendChild(info); btn.appendChild(check);
      btn.addEventListener('click', () => {
        if (lsSending) return;
        if (lsSelected.has(fp)) lsSelected.delete(fp); else lsSelected.add(fp);
        btn.classList.toggle('selected', lsSelected.has(fp));
        check.textContent = lsSelected.has(fp) ? '✓' : '+';
        lsUpdateTargets();
      });
      box.appendChild(btn);
    }
  }

  function lsUpdateTargets() {
    const info = $ls('ls-target-info');
    const sendBtn = $ls('ls-send-btn');
    const clear = $ls('ls-clear-files');
    if (clear) clear.style.display = lsFiles.length ? '' : 'none';
    const names = Array.from(lsSelected).map(fp => {
      const d = lsDevices.find(x => x.fingerprint === fp);
      return d ? d.alias : fp.slice(0, 6);
    });
    if (info) {
      if (!names.length) info.textContent = 'Получатель не выбран — отметьте устройство в списке слева';
      else if (names.length === 1) info.textContent = 'Получатель: ' + names[0];
      else info.textContent = 'Получатели (' + names.length + '): ' + names.join(', ');
    }
    if (sendBtn) sendBtn.disabled = lsSending || !lsSelected.size || !lsFiles.length;
    let disabledBySending = lsSending;
    const pick = $ls('ls-pick-btn');
    if (pick) pick.disabled = disabledBySending;
  }

  function lsAddFileItems(items, label) {
    let added = 0;
    for (const it of (items || [])) {
      if (!it || !it.path) continue;
      const nm = it.name || String(it.path).split(/[\\/]/).pop();
      if (lsFiles.some(x => x.kind === 'file' && x.path === it.path && x.name === nm)) continue;
      lsFiles.push({ kind: 'file', path: it.path, name: nm, size: Number(it.size) || 0 });
      added++;
    }
    if (added) lsLog('Добавлено ' + (label || 'файлов') + ': ' + added + ' (всего ' + lsFiles.length + ')');
    lsRenderFiles();
    lsUpdateTargets();
    return added;
  }

  function lsAddFiles(fileList) {
    const items = [];
    for (const f of Array.from(fileList || [])) {
      let p = '';
      try { p = window.api.pathForFile(f); } catch (e) {}
      if (!p) continue;
      items.push({ path: p, name: f.name || p.split(/[\\/]/).pop(), size: Number(f.size) || 0 });
    }
    return lsAddFileItems(items, 'файлов');
  }

  function lsAddText(text) {
    const t = String(text == null ? '' : text);
    if (!t.trim()) return false;
    let size = t.length;
    try { size = new TextEncoder().encode(t).length; } catch (e) {}
    lsFiles.push({ kind: 'text', text: t, name: t, size });
    lsLog('Добавлено текстовое сообщение (' + lsFmtBytes(size) + ')');
    lsRenderFiles();
    lsUpdateTargets();
    return true;
  }

  async function lsPickFolder() {
    try {
      const r = await window.api.lsPickFolder();
      if (!r || r.canceled) return;
      if (!r.ok) { if (window.snack) snack('LocalSend: ' + ((r && r.error) || 'не удалось выбрать папку'), 6000); return; }
      const added = lsAddFileItems(r.files || [], 'файлов из папки');
      if (added) lsLog('Папка «' + (String(r.dir || '').split(/[\\/]/).pop() || '') + '»: ' + added + ' файл(ов)');
    } catch (e) { lsLog('Ошибка выбора папки: ' + e.message); }
  }

  async function lsAddClipboard() {
    try {
      const r = await window.api.lsClipboard();
      if (!r || !r.ok) { if (window.snack) snack('LocalSend: ' + ((r && r.error) || 'буфер обмена пуст'), 6000); return; }
      if (r.kind === 'text') {
        if (lsAddText(r.text || '')) lsLog('Текст из буфера обмена добавлен к отправке');
        else if (window.snack) snack('В буфере обмена только пробелы — текст не добавлен');
      } else if (r.kind === 'files' && Array.isArray(r.files)) {
        const added = lsAddFileItems(r.files, 'файлов из буфера');
        if (added) lsLog('Из буфера обмена добавлено файлов: ' + added);
      }
    } catch (e) { lsLog('Ошибка чтения буфера обмена: ' + e.message); }
  }

  async function lsPickDownloadDir() {
    try {
      const r = await window.api.lsPickDownloadDir();
      if (!r || r.canceled) return;
      if (!r.ok) { if (window.snack) snack('LocalSend: ' + ((r && r.error) || 'не удалось выбрать папку'), 6000); return; }
      if (r.state) lsApplyState(r.state);
      if (window.snack) snack('LocalSend: папка сохранения изменена', 3000);
    } catch (e) { lsLog('Ошибка выбора папки сохранения: ' + e.message); }
  }

  function lsRenderFiles() {
    const box = $ls('ls-queue');
    if (!box) return;
    box.innerHTML = '';
    for (let i = 0; i < lsFiles.length; i++) {
      const f = lsFiles[i];
      const isText = f.kind === 'text';
      const row = document.createElement('div');
      row.className = 'ls-file-row';
      const ic = document.createElement('span');
      ic.className = 'ls-file-ic' + (isText ? ' msg' : '');
      ic.textContent = isText ? '💬' : '📄';
      const info = document.createElement('span');
      info.className = 'ls-file-info';
      const nm = document.createElement('span');
      nm.className = 'ls-file-name';
      nm.textContent = isText ? ('Сообщение: ' + lsPreviewText(f.text)) : lsSafeName(f.name);
      nm.title = isText ? lsSafeName(f.text) : (f.path || '');
      const sz = document.createElement('span');
      sz.className = 'ls-file-size';
      sz.textContent = (isText ? 'текст · ' : '') + lsFmtBytes(f.size);
      info.appendChild(nm); info.appendChild(sz);
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'ls-file-remove';
      rm.title = 'Убрать из списка';
      rm.textContent = '✕';
      rm.disabled = lsSending;
      rm.addEventListener('click', () => {
        if (lsSending) return;
        lsFiles.splice(i, 1);
        lsRenderFiles();
        lsUpdateTargets();
      });
      row.appendChild(ic); row.appendChild(info); row.appendChild(rm);
      box.appendChild(row);
    }
  }

  function lsSetSending(on) {
    lsSending = !!on;
    lsUpdateTargets();
    lsRenderFiles();
    const refresh = $ls('ls-refresh-btn');
    if (refresh) refresh.disabled = !!on;
    const visible = $ls('ls-visible');
    if (visible) visible.disabled = !!on;
    ['ls-pick-btn', 'ls-pick-folder-btn', 'ls-add-text-btn', 'ls-clipboard-btn', 'ls-pick-dir-btn', 'ls-auto-accept'].forEach(id => {
      const b = $ls(id); if (b) b.disabled = !!on;
    });
  }

  function lsShowProgress(show) {
    const box = $ls('ls-progress-box');
    if (box) box.classList.toggle('hidden', !show);
  }
  function lsSetProgress(pct, label) {
    const bar = $ls('ls-progress-bar'), p = $ls('ls-progress-pct'), l = $ls('ls-progress-label');
    const v = Math.max(0, Math.min(100, Number(pct) || 0));
    if (bar) bar.style.width = v + '%';
    if (p) p.textContent = v + '%';
    if (l && label !== undefined) l.textContent = label;
  }

  async function lsSend() {
    if (lsSending) return;
    if (!lsSelected.size) return;
    if (!lsFiles.length) return;
    lsSetSending(true);
    lsShowProgress(true);
    lsSetProgress(0, 'Начинаю передачу…');
    const targets = Array.from(lsSelected);
    const files = lsFiles.filter(f => f.kind === 'file').map(f => ({ path: f.path, name: f.name }));
    const texts = lsFiles.filter(f => f.kind === 'text').map(f => f.text);
    try {
      const r = await window.api.lsSend({ targets, files, texts });
      if (!r || !r.ok) {
        lsSetSending(false);
        lsShowProgress(false);
        lsLog('✗ ' + ((r && r.error) || 'не удалось отправить'));
        if (window.snack) snack('LocalSend: ' + ((r && r.error) || 'не удалось отправить'), 6000);
        return;
      }
      // send-done приходит событием; но на случай, если событие уже прошло — обработаем здесь
      if (!lsSending) return;
    } catch (e) {
      lsSetSending(false);
      lsShowProgress(false);
      lsLog('✗ ' + e.message);
      if (window.snack) snack('LocalSend: ' + e.message, 6000);
    }
  }

  function lsHandleSendProgress(ev) {
    lsShowProgress(true);
    if (ev.phase === 'prepare') {
      lsSetProgress(2, 'Ожидаю подтверждения от «' + ev.target + '»…');
    } else if (ev.phase === 'upload') {
      const fn = ev.fileName ? ' · ' + ev.fileName : '';
      lsSetProgress(ev.pct || 0, 'Отправка на «' + ev.target + '» ' + (ev.fileIndex || 1) + '/' + (ev.fileCount || 1) + fn +
        ' · ' + lsFmtBytes(ev.sent) + ' / ' + lsFmtBytes(ev.total));
    } else if (ev.phase === 'done') {
      lsSetProgress(100, 'Готово: ' + ev.target);
    } else if (ev.phase === 'error') {
      lsSetProgress(0, 'Ошибка: ' + ev.target + ' — ' + (ev.error || ''));
    }
  }

  function lsHandleSendDone(ev) {
    const results = (ev && ev.results) || [];
    const ok = results.filter(r => r && r.ok);
    const bad = results.filter(r => r && !r.ok);
    const allOk = results.length > 0 && bad.length === 0;
    if (allOk) {
      lsSetProgress(100, 'Отправлено: ' + ok.map(r => r.alias).join(', '));
    }
    lsSetSending(false);
    if (allOk) {
      lsLog('✓ Передача завершена: ' + ok.map(r => r.alias).join(', '));
      if (window.snack) snack('LocalSend: отправлено' + (ok.length > 1 ? ' (' + ok.length + ' устройства)' : ''), 5000);
      lsFiles = [];
      lsRenderFiles();
      lsUpdateTargets();
      setTimeout(() => { if (!lsSending) lsShowProgress(false); }, 1800);
    } else {
      const errs = bad.map(r => r.alias + ': ' + (r.error || 'ошибка')).join('; ');
      lsLog('✗ Ошибки передачи: ' + errs);
      if (window.snack) snack('LocalSend: ' + (errs || 'передача не удалась'), 8000);
      setTimeout(() => { if (!lsSending) lsShowProgress(false); }, 2500);
    }
    lsUpdateTargets();
  }

  function lsStopIncomingTimer() {
    if (lsIncomingTick) { clearInterval(lsIncomingTick); lsIncomingTick = null; }
  }
  function lsHideIncoming() {
    lsStopIncomingTimer();
    lsIncoming = null;
    const card = $ls('ls-incoming');
    if (card) card.classList.add('hidden');
  }
  function lsUpdateIncomingTimer() {
    const el = $ls('ls-incoming-timer');
    if (!el) return;
    const left = Math.max(0, Math.ceil((lsIncomingDeadline - Date.now()) / 1000));
    el.textContent = left + ' с';
    if (left <= 0) lsStopIncomingTimer();
  }

  function lsShowIncoming(ev) {
    lsIncoming = ev;
    lsIncomingDeadline = Date.now() + (Number(ev.timeoutSec) || 60) * 1000;
    const card = $ls('ls-incoming');
    if (!card) return;
    card.classList.remove('hidden');
    const from = $ls('ls-incoming-from');
    if (from) {
      const meta = [ev.from && ev.from.deviceModel, ev.from && ev.from.ip].filter(Boolean).join(' · ');
      from.textContent = '«' + ((ev.from && ev.from.alias) || 'Устройство') + '»' + (meta ? ' · ' + meta : '') +
        ' хочет отправить ' + (ev.files || []).length + ' файл(ов), ' + lsFmtBytes(ev.totalSize);
    }
    const box = $ls('ls-incoming-files');
    if (box) {
      box.innerHTML = '';
      const files = (ev.files || []);
      files.slice(0, 12).forEach(f => {
        const row = document.createElement('div');
        row.className = 'ls-incoming-file';
        const n = document.createElement('span');
        const hasTxt = !!f.preview;
        n.textContent = hasTxt ? ('💬 ' + lsPreviewText(f.preview)) : ('📄 ' + lsSafeName(f.fileName));
        n.title = hasTxt ? lsSafeName(f.preview) : lsSafeName(f.fileName);
        const s = document.createElement('span');
        s.className = 'muted small';
        s.textContent = lsFmtBytes(f.size);
        row.appendChild(n); row.appendChild(s);
        box.appendChild(row);
      });
      if (files.length > 12) {
        const more = document.createElement('div');
        more.className = 'muted small';
        more.textContent = '… и ещё ' + (files.length - 12) + ' файл(ов)';
        box.appendChild(more);
      }
    }
    const acc = $ls('ls-accept-btn'), dec = $ls('ls-decline-btn');
    if (acc) acc.disabled = false;
    if (dec) dec.disabled = false;
    lsStopIncomingTimer();
    lsUpdateIncomingTimer();
    lsIncomingTick = setInterval(lsUpdateIncomingTimer, 500);
    lsLog('Входящая передача от «' + ((ev.from && ev.from.alias) || 'Устройство') + '»: ' + (ev.files || []).length + ' файл(ов), ' + lsFmtBytes(ev.totalSize));
    if (window.snack) snack('LocalSend: входящая передача от «' + ((ev.from && ev.from.alias) || 'Устройство') + '»', 15000, {
      actionText: 'Открыть',
      onAction: () => { try { goPage('localsend'); } catch (e) {} }
    });
    try { card.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  }

  async function lsRespondIncoming(accept) {
    if (!lsIncoming) return;
    const requestId = lsIncoming.requestId;
    const acc = $ls('ls-accept-btn'), dec = $ls('ls-decline-btn');
    if (acc) acc.disabled = true;
    if (dec) dec.disabled = true;
    lsStopIncomingTimer();
    try {
      const r = await window.api.lsRespond({ requestId, accept: !!accept });
      if (!r || !r.ok) {
        lsLog('Запрос уже неактуален: ' + ((r && r.error) || ''));
        lsHideIncoming();
        return;
      }
      if (accept) {
        const from = $ls('ls-incoming-from');
        if (from) from.textContent = 'Приём файлов… Ожидаю данные от устройства.';
        const box = $ls('ls-incoming-files');
        if (box) box.innerHTML = '<div class="muted small">Файлы сохраняются в папку приёма…</div>';
        lsLog('Приём подтверждён, ожидаю файлы…');
        const card = $ls('ls-incoming');
        if (card) card.classList.add('hidden');
        lsIncoming = null;
      } else {
        lsLog('Входящая передача отклонена');
        lsHideIncoming();
      }
    } catch (e) {
      lsLog('Ошибка ответа на входящую передачу: ' + e.message);
      if (acc) acc.disabled = false;
      if (dec) dec.disabled = false;
    }
  }

  function lsShowReceived(ev) {
    const card = $ls('ls-received');
    if (!card) return;
    card.classList.remove('hidden');
    const files = ev.files || [];
    const info = $ls('ls-received-info');
    if (info) info.textContent = 'От «' + ((ev.from && ev.from.alias) || 'Устройство') + '» · ' + files.length + ' файл(ов) · ' + lsFmtBytes(ev.totalSize);
    const box = $ls('ls-received-files');
    if (box) {
      box.innerHTML = '';
      files.forEach(f => {
        const row = document.createElement('div');
        row.className = 'ls-received-file';
        const n = document.createElement('span');
        const hasTxt = !!f.preview;
        n.textContent = hasTxt ? ('💬 ' + lsPreviewText(f.preview)) : ('✅ ' + lsSafeName(f.fileName));
        n.title = hasTxt ? lsSafeName(f.preview) : (f.path || '');
        const s = document.createElement('span');
        s.className = 'muted small';
        s.textContent = lsFmtBytes(f.size);
        row.appendChild(n); row.appendChild(s);
        box.appendChild(row);
      });
    }
    lsLog('✓ Получено файлов: ' + files.length + ' от «' + ((ev.from && ev.from.alias) || 'Устройство') + '» → ' + (ev.dir || ''));
    if (window.snack) snack('LocalSend: получено файлов — ' + files.length, 6000, {
      actionText: 'Открыть',
      onAction: () => { try { goPage('localsend'); } catch (e) {} }
    });
    try { card.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  }

  function lsFmtTime(ts) {
    try {
      const d = new Date(ts);
      const p2 = (n) => String(n).padStart(2, '0');
      const now = new Date();
      const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
      const time = p2(d.getHours()) + ':' + p2(d.getMinutes());
      return sameDay ? time : time + ' · ' + p2(d.getDate()) + '.' + p2(d.getMonth() + 1) + '.' + d.getFullYear();
    } catch (e) { return ''; }
  }

  function lsRenderHistory() {
    const box = $ls('ls-history-list');
    if (!box) return;
    box.innerHTML = '';
    const list = Array.isArray(lsHistory) ? lsHistory : [];
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'ls-history-empty';
      empty.textContent = 'История пока пуста. Здесь появятся отправленные и принятые файлы и сообщения.';
      box.appendChild(empty);
      return;
    }
    for (const h of list) {
      const item = document.createElement('div');
      item.className = 'ls-history-item' + (h.ok === false ? ' err' : '');
      const head = document.createElement('div');
      head.className = 'ls-history-head';
      const dir = document.createElement('span');
      dir.className = 'ls-history-dir ' + (h.direction === 'received' ? 'recv' : 'sent');
      dir.textContent = h.direction === 'received' ? '📥' : '📤';
      const title = document.createElement('span');
      title.className = 'ls-history-title';
      const peer = h.peerAlias || 'Устройство';
      title.textContent = (h.direction === 'received' ? 'Получено от «' + peer + '»' : 'Отправлено → «' + peer + '»');
      const time = document.createElement('span');
      time.className = 'ls-history-time';
      time.textContent = lsFmtTime(h.ts);
      head.appendChild(dir); head.appendChild(title); head.appendChild(time);
      item.appendChild(head);
      const files = Array.isArray(h.files) ? h.files : [];
      const meta = document.createElement('div');
      meta.className = 'ls-history-meta';
      meta.textContent = (peer && h.peerIp ? h.peerIp + ' · ' : '') + files.length + ' файл(ов) · ' + lsFmtBytes(h.totalSize || 0) +
        (h.note ? ' · ' + h.note : '');
      item.appendChild(meta);
      if (files.length) {
        const fl = document.createElement('div');
        fl.className = 'ls-history-files';
        fl.textContent = files.slice(0, 12).map(f => f.preview
          ? '💬 ' + lsPreviewText(f.preview) + (f.size ? ' (' + lsFmtBytes(f.size) + ')' : '')
          : '• ' + lsSafeName(f.name || '') + (f.size ? ' (' + lsFmtBytes(f.size) + ')' : '')).join('\n') +
          (files.length > 12 ? '\n… и ещё ' + (files.length - 12) + ' файл(ов)' : '');
        item.appendChild(fl);
      }
      if (h.ok === false && h.error) {
        const er = document.createElement('div');
        er.className = 'ls-history-error';
        er.textContent = 'Ошибка: ' + h.error;
        item.appendChild(er);
      }
      box.appendChild(item);
    }
  }

  async function lsOpenHistory() {
    try {
      const r = await window.api.lsGetHistory();
      if (r && r.ok && Array.isArray(r.history)) lsHistory = r.history;
    } catch (e) {}
    lsRenderHistory();
    openDlg('dlg-ls-history');
  }

  function lsOnEvent(ev) {
    if (!ev || ev.kind !== 'localsend') return;
    lsBoot();
    switch (ev.event) {
      case 'state':
        lsApplyState(ev.state);
        break;
      case 'devices':
        if (Array.isArray(ev.devices)) lsSetDevices(ev.devices);
        if (ev.self) {
          const alias = $ls('ls-self-alias');
          if (alias) alias.textContent = ev.self.alias || 'ADB Wi-Fi Коннектор';
        }
        break;
      case 'log':
        lsLog(ev.text);
        break;
      case 'send-progress':
        lsHandleSendProgress(ev);
        break;
      case 'send-done':
        lsHandleSendDone(ev);
        break;
      case 'incoming':
        lsShowIncoming(ev);
        break;
      case 'incoming-auto-accepted':
        lsLog('Автоматически принимаю файлы от «' + ((ev.from && ev.from.alias) || 'Устройство') + '» → ' + (ev.dir || lsState?.downloadDir || ''));
        break;
      case 'history':
        if (Array.isArray(ev.history)) {
          lsHistory = ev.history;
          const dlg = $ls('dlg-ls-history');
          if (dlg && !dlg.classList.contains('hidden')) lsRenderHistory();
          const histBtn = $ls('ls-history-btn');
          if (histBtn) histBtn.title = 'История LocalSend (' + lsHistory.length + ')';
        }
        break;
      case 'incoming-accepted':
        lsLog('Получатель подтвердил приём');
        break;
      case 'incoming-closed':
      case 'incoming-canceled':
      case 'incoming-timeout':
        if (!lsIncoming || lsIncoming.requestId === ev.requestId) lsHideIncoming();
        if (ev.event === 'incoming-timeout') lsLog('Входящая передача истекла по времени');
        if (ev.event === 'incoming-canceled') lsLog('Отправитель отменил передачу');
        break;
      case 'received':
        lsHideIncoming();
        lsShowReceived(ev);
        break;
      default:
        break;
    }
  }

  window.lsPageEnter = async function lsPageEnter() {
    lsBoot();
    try {
      const st = await window.api.lsStart();
      if (st) lsApplyState(st);
      const st2 = await window.api.lsGetState();
      if (st2) lsApplyState(st2);
    } catch (e) {
      lsLog('Ошибка запуска LocalSend: ' + e.message);
      const st = $ls('ls-status');
      if (st) st.textContent = 'Ошибка: ' + e.message;
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', lsBoot);
  else lsBoot();
})();
