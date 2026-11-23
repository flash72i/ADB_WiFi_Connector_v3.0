// apkicon.js — извлечение родной иконки из APK без внешних зависимостей
'use strict';
const zlib = require('zlib');

function parseZip(buf) {
  // EOCD с конца
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const name = buf.slice(off + 46, off + 46 + nlen).toString('utf8');
    const lh = buf.readUInt32LE(off + 42); // local header offset
    entries[name] = { method, csize, lh };
    off += 46 + nlen + elen + clen;
  }
  return { entries, buf };
}
function zipRead(z, name) {
  const e = z.entries[name];
  if (!e) return null;
  const lh = e.lh;
  const nlen = z.buf.readUInt16LE(lh + 26);
  const elen = z.buf.readUInt16LE(lh + 28);
  const start = lh + 30 + nlen + elen;
  const raw = z.buf.slice(start, start + e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) { try { return zlib.inflateRawSync(raw); } catch (e2) { return null; } }
  return null;
}

// --- бинарный AXML: строковый пул + атрибуты <application>: иконка И НАЗВАНИЕ (label) ---
const ICON = 0x01010002;
const LABEL = 0x01010001;
const ATTR_PACKAGE = 0x01010003;      // <manifest package=...>
const ATTR_VERSIONCODE = 0x0101021b;  // <manifest versionCode=...>
const ATTR_VERSIONNAME = 0x0101021c;  // <manifest versionName=...>
// правильное чтение длин UTF-8/UTF-16 в строковых пулах AXML — старый код
// читал длину строки с ошибкой на строках длиннее 127 байт (имена обрезались/ломались:
// «неполное имя приложения»), и TikTok (label через ресурс) не находился поиском.
function readVarLen(buf, o) {
  // длина в пуле AXML: 1 байт, либо 2 байта если у первого выставлен старший бит
  if (o >= buf.length) return { v: 0, n: 1 };
  const b = buf[o];
  if (b & 0x80) return { v: ((b & 0x7f) << 8) | (buf[o + 1] || 0), n: 2 };
  return { v: b, n: 1 };
}
function axmlAppAttrs(ax) {
  // возвращает { icon, label, labelStr, package, versionName, versionCode }
  const out = { icon: 0, label: 0, labelStr: null, package: null, versionName: null, versionCode: null };
  if (ax.readUInt32LE(0) !== 0x00080003) return out;
  let p = 8;
  if (ax.readUInt16LE(p) !== 0x0001) return out; // string pool chunk type 0x0001
  const spChunk = p;
  const strCount = ax.readUInt32LE(spChunk + 8);
  const flags = ax.readUInt32LE(spChunk + 16);
  const stringsOff = ax.readUInt32LE(spChunk + 20);
  const utf8 = (flags & (1 << 8)) !== 0;
  const strOffsets = [];
  for (let i = 0; i < strCount; i++) strOffsets.push(ax.readUInt32LE(spChunk + 28 + i * 4));
  const absStr = spChunk + stringsOff;
  const readStr = (i) => {
    if (i < 0 || i >= strCount) return '';
    const o = absStr + strOffsets[i];
    if (o >= ax.length) return '';
    if (utf8) {
      // формат UTF-8 пула: [u16 charLen][u16 byteLen][байты] — оба счётчика могут быть 2-байтными
      const c1 = readVarLen(ax, o);
      const c2 = readVarLen(ax, o + c1.n);
      const start = o + c1.n + c2.n;
      if (start + c2.v > ax.length) return '';
      return ax.slice(start, start + c2.v).toString('utf8');
    }
    // UTF-16: u16-единиц, старший бит = расширенная длина (15 бит << 16 | следующая)
    let len = ax.readUInt16LE(o);
    let dataOff = o + 2;
    if (len & 0x8000) { len = ((len & 0x7fff) << 16) | ax.readUInt16LE(o + 2); dataOff = o + 4; }
    if (dataOff + len * 2 > ax.length) return '';
    return ax.slice(dataOff, dataOff + len * 2).toString('utf16le');
  };
  // res id pool
  p = spChunk + ax.readUInt32LE(spChunk + 4);
  let resIds = [];
  if (ax.readUInt16LE(p) === 0x0180) {
    const cnt = (ax.readUInt32LE(p + 4) - 8) / 4;
    for (let i = 0; i < cnt; i++) resIds.push(ax.readUInt32LE(p + 8 + i * 4));
  }
  // обход элементов: собираем <manifest> (package/version) и <application> (иконка/имя)
  let gotManifest = false, gotApp = false;
  for (let i = p; i < ax.length - 20 && !(gotManifest && gotApp); i += 4) {
    if (ax.readUInt32LE(i) === 0x00100102) { // start_element type 0x0002, header 16
      if (i + 36 > ax.length) break;
      const attrCount = ax.readUInt16LE(i + 26);
      const A = i + 36;
      if (A + attrCount * 20 > ax.length) break;
      const elName = readStr(ax.readUInt32LE(i + 20));
      if (elName === 'manifest' && !gotManifest) {
        gotManifest = true;
        for (let k = 0; k < attrCount; k++) {
          const base = A + k * 20;
          if (base + 20 > ax.length) break;
          const nameIdx = ax.readUInt32LE(base + 4);
          const valType = ax[base + 15];
          const valData = ax.readUInt32LE(base + 16);
          const rid = nameIdx < resIds.length ? resIds[nameIdx] : nameIdx;
          let attrName = '';
          try { attrName = readStr(nameIdx); } catch (e) {}
          if ((attrName === 'package' || rid === ATTR_PACKAGE) && valType === 0x03) { try { out.package = readStr(valData) || out.package; } catch (e) {} }
          else if (rid === ATTR_VERSIONNAME && valType === 0x03) { try { out.versionName = readStr(valData) || null; } catch (e) {} }
          else if (rid === ATTR_VERSIONCODE && (valType === 0x10 || valType === 0x12)) out.versionCode = valData;
          else if (rid === ATTR_VERSIONCODE && valType === 0x03) { try { const v = readStr(valData); if (v) out.versionCode = parseInt(v, 10) || null; } catch (e) {} }
        }
      } else if (elName === 'application' && !gotApp) {
        gotApp = true;
        for (let k = 0; k < attrCount; k++) {
          const base = A + k * 20;
          if (base + 20 > ax.length) break;
          const nameIdx = ax.readUInt32LE(base + 4);
          const valType = ax[base + 15];
          const valData = ax.readUInt32LE(base + 16);
          const rid = nameIdx < resIds.length ? resIds[nameIdx] : nameIdx;
          if (rid === ICON && valType === 0x01) out.icon = valData;
          else if (rid === LABEL) {
            if (valType === 0x01) out.label = valData;          // ссылка на строковый ресурс
            else if (valType === 0x03) {                        // буквальная строка в пуле манифеста
              try { const s = readStr(valData); if (s) out.labelStr = s; } catch (e) {}
            }
          }
        }
      }
    }
  }
  return out;
}

// совместимость со старым API
function axmlIconResId(ax) { return axmlAppAttrs(ax).icon; }

// --- resources.arsc: resId -> путь файла (строки-значения из глобального пула) ---
function makePool(buf, base) {
  const cnt = buf.readUInt32LE(base + 8);
  const fl = buf.readUInt32LE(base + 16);
  const so = buf.readUInt32LE(base + 20);
  const offs = [];
  for (let i = 0; i < cnt; i++) offs.push(buf.readUInt32LE(base + 28 + i * 4));
  const abs = base + so;
  return (i) => {
    if (i < 0 || i >= cnt) return '';
    const o = abs + offs[i];
    if (fl & (1 << 8)) {
      let charLen = buf[o]; let off = o + 1;
      if (charLen & 0x80) { charLen = ((charLen & 0x7f) << 8) | buf[off]; off++; }
      let byteLen = buf[off]; off++;
      if (byteLen & 0x80) { byteLen = ((byteLen & 0x7f) << 8) | buf[off]; off++; }
      return buf.slice(off, off + byteLen).toString('utf8');
    }
    const len = buf.readUInt16LE(o);
    return buf.slice(o + 2, o + 2 + len * 2).toString('utf16le');
  };
}
function arscValue(arsc, resId) {
  const wantedType = (resId >> 16) & 0xff, wantedEntry = resId & 0xffff;
  let globalStr = null;
  let p = arsc.readUInt16LE(2);
  if (arsc.readUInt16LE(p) === 0x0001) globalStr = makePool(arsc, p);
  // собираем ВСЕ кандидаты и отдаём первый НЕПУСТОЙ — раньше брали первую
  // попавшуюся конфигурацию, у части приложений она пустая («пустое имя»), а у TikTok
  // default-строка перекрывалась другой конфигурацией
  const found = [];
  while (p + 8 <= arsc.length) {
    const type = arsc.readUInt16LE(p), size = arsc.readUInt32LE(p + 4);
    if (size <= 0) break;
    if (type === 0x0200) {
      const pkgStart = p;
      let q = pkgStart + 288;
      while (q + 16 <= Math.min(pkgStart + size, arsc.length)) {
        const st = arsc.readUInt16LE(q), sh = arsc.readUInt16LE(q + 2), ss = arsc.readUInt32LE(q + 4);
        if (ss <= 0) break;
        if (st === 0x0201) {
          const id = arsc[q + 8];
          const entryCount = arsc.readUInt32LE(q + 12);
          const entriesStart = arsc.readUInt32LE(q + 16);
          if (id === wantedType && wantedEntry < entryCount) {
            const off = arsc.readUInt32LE(q + sh + wantedEntry * 4);
            if (off !== 0xffffffff) {
              const er = q + entriesStart + off;
              const flags = er + 16 <= arsc.length ? arsc.readUInt16LE(er + 2) : 0x0001;
              if (!(flags & 0x0001) && er + 16 <= arsc.length) {
                const valType = arsc[er + 11];
                const valData = arsc.readUInt32LE(er + 12);
                if (valType === 0x03 && globalStr) {
                  try { const s = globalStr(valData); if (s && s.trim()) found.push({ type: 0x03, str: s.trim() }); } catch (e) {}
                } else {
                  found.push({ type: valType, data: valData });
                }
              }
            }
          }
        }
        q += ss;
      }
    }
    p += size;
  }
  return found.length ? found[0] : null;
}
function arscResolve(arsc, resId, depth) {
  depth = depth || 0;
  const v = arscValue(arsc, resId);
  if (!v) return null;
  if (v.type === 0x03) return v.str;
  // название может быть ссылкой на другую строку (у Яндекс Браузера — ровно так)
  if (v.type === 0x01 && depth < 5) return arscResolve(arsc, v.data >>> 0, depth + 1);
  return null;
}
// цвет ресурса (background adaptive-иконки часто задан цветом, а не картинкой)
function arscColor(arsc, resId, depth) {
  depth = depth || 0;
  const v = arscValue(arsc, resId);
  if (!v || depth > 5) return null;
  if (v.type === 0x1c || v.type === 0x1d) return v.data >>> 0;
  if (v.type === 0x01) return arscColor(arsc, v.data >>> 0, depth + 1);
  return null;
}

function mimeOf(path) {
  if (/\.webp$/i.test(path)) return 'image/webp';
  if (/\.jpe?g$/i.test(path)) return 'image/jpeg';
  if (/\.gif$/i.test(path)) return 'image/gif';
  if (/\.bmp$/i.test(path)) return 'image/bmp';
  return 'image/png';
}

// --- АДАПТИВНЫЕ ИКОНКИ (Android 8+, mipmap-anydpi-v26/*.xml) ---
// У массы приложений (в т.ч. из RuStore/наших локальных APK) растровой иконки нет вовсе —
// только adaptive-icon XML со ссылками <foreground>/<background>. Прежний код такие APK
// пропускал («иконки приложений не все показываются»). Разбираем бинарный AXML: находим
// элемент adaptive-icon, читаем атрибуты ПО ИМЕНИ (не по id — надёжно для любых сборок),
// ссылки-ресурсы резолвим через resources.arsc в путь растра (png/webp/jpg).
function axmlAdaptiveRefs(ax) {
  if (!ax || ax.readUInt32LE(0) !== 0x00080003) return null;
  let p = 8;
  if (ax.readUInt16LE(p) !== 0x0001) return null; // string pool
  const spChunk = p;
  const strCount = ax.readUInt32LE(spChunk + 8);
  const flags = ax.readUInt32LE(spChunk + 16);
  const stringsOff = ax.readUInt32LE(spChunk + 20);
  const utf8 = (flags & (1 << 8)) !== 0;
  const strOffsets = [];
  for (let i = 0; i < strCount; i++) strOffsets.push(ax.readUInt32LE(spChunk + 28 + i * 4));
  const absStr = spChunk + stringsOff;
  const readStr = (i) => {
    if (i < 0 || i >= strCount) return '';
    const o = absStr + strOffsets[i];
    if (o >= ax.length) return '';
    if (utf8) {
      const c1 = readVarLen(ax, o);
      const c2 = readVarLen(ax, o + c1.n);
      const start = o + c1.n + c2.n;
      if (start + c2.v > ax.length) return '';
      return ax.slice(start, start + c2.v).toString('utf8');
    }
    let len = ax.readUInt16LE(o);
    let dataOff = o + 2;
    if (len & 0x8000) { len = ((len & 0x7fff) << 16) | ax.readUInt16LE(o + 2); dataOff = o + 4; }
    if (dataOff + len * 2 > ax.length) return '';
    return ax.slice(dataOff, dataOff + len * 2).toString('utf16le');
  };
  // adaptive-icon состоит из вложенных <foreground>/<background>/<monochrome>,
  // у каждого — один атрибут android:drawable. Раньше атрибуты искали на самом
  // <adaptive-icon>, где их нет, — иконка не находилась ни у Сбера, ни у Chrome.
  const refs = {};
  let found = false;
  for (let i = spChunk + ax.readUInt32LE(spChunk + 4); i < ax.length - 20; i += 4) {
    if (ax.readUInt32LE(i) !== 0x00100102) continue; // START_ELEMENT
    const elName = readStr(ax.readUInt32LE(i + 20));
    if (elName !== 'foreground' && elName !== 'background' && elName !== 'monochrome') continue;
    const attrCount = ax.readUInt16LE(i + 28);
    if (!attrCount) continue;
    const base = i + ax.readUInt16LE(i + 2) + ax.readUInt16LE(i + 24);
    const valType = ax[base + 15];
    const valData = ax.readUInt32LE(base + 16);
    if (valType === 0x01) { refs[elName] = valData; found = true; }        // ссылка на ресурс
    else if (valType === 0x03) { try { refs[elName] = readStr(valData); found = true; } catch (e) {} }
  }
  return found ? refs : null;
}
function adaptiveFromAxml(z, arsc, ax) {
  const refs = axmlAdaptiveRefs(ax);
  if (!refs) return null;
  for (const key of ['foreground', 'background']) {
    let path = refs[key];
    if (path == null) continue;
    if (typeof path === 'number') {
      if (!arsc) continue;
      path = arscResolve(arsc, path);
      if (!path) continue;
    }
    path = String(path).replace(/^@?/, '');
    if (!/^res\//.test(path)) path = 'res/' + path.replace(/^\//, '');
    if (/\.xml$/i.test(path)) continue; // вектор — отрисовать нечем
    const data = zipRead(z, path);
    if (data && data.length > 32) return { mime: mimeOf(path), data, name: path };
  }
  return null;
}
function adaptiveIconScan(z, arsc) {
  // кандидат: любой XML в mipmap/drawable с признаком adaptive (anydpi/v26/v33) или ic_launcher
  const names = Object.keys(z.entries)
    .filter(n => /^res\/(?:mipmap|drawable)[^/]*\/[^/]+\.xml$/i.test(n))
    .filter(n => /anydpi|v26|v33|ic_launcher/i.test(n));
  for (const n of names) {
    try {
      const ax = zipRead(z, n);
      const ic = ax && adaptiveFromAxml(z, arsc, ax);
      if (ic) return ic;
    } catch (e) {}
  }
  return null;
}

// мета APK: иконка + человеческое имя + пакет + версия — ОДНО чтение, четыре результата
// (package/versionName нужны новой вкладке «Установка APK» и мини-окну файлов)
function extractMeta(apkBuf) {
  const out = { icon: null, label: null, package: null, versionName: null, versionCode: null };
  const z = parseZip(apkBuf);
  if (!z) return null;
  const ax = zipRead(z, 'AndroidManifest.xml');
  if (!ax) return null;
  const attrs = axmlAppAttrs(ax);
  const arsc = zipRead(z, 'resources.arsc');
  out.package = attrs.package || null;
  out.versionName = attrs.versionName || null;
  out.versionCode = attrs.versionCode || null;
  if (attrs.labelStr) out.label = attrs.labelStr;
  else if (attrs.label && arsc) {
    const s = arscResolve(arsc, attrs.label);
    if (s && !/^@|^res\//.test(s)) out.label = s;
  }
  if (attrs.icon && arsc) {
    const path = arscResolve(arsc, attrs.icon);
    if (path && !/\.xml$/i.test(path)) {
      const data = zipRead(z, path);
      if (data && data.length > 32) out.icon = { mime: mimeOf(path), data };
    } else if (path && /\.xml$/i.test(path)) {
      // android:icon указывает на adaptive-icon XML — достаём foreground/background
      try {
        const ax2 = zipRead(z, path);
        const ic = ax2 && adaptiveFromAxml(z, arsc, ax2);
        if (ic) out.icon = ic;
      } catch (e) {}
    }
  }
  if (!out.icon) {
    // adaptive-иконки (anydpi-v26) до растрового фолбэка — иконки есть у тех APK,
    // где раньше был только робот/буква
    try {
      const ad = adaptiveIconScan(z, arsc);
      if (ad) out.icon = ad;
    } catch (e) {}
  }
  if (!out.icon) {
    const best = largestRasterIcon(z);
    if (best) out.icon = { mime: mimeOf(best.name), data: best.data };
  }
  // даже без иконки/имени мета полезна (пакет+версия для вкладки установки)
  if (!out.icon && !out.label && !out.package) return null;
  return out;
}

function extractIcon(apkBuf) {
  const m = extractMeta(apkBuf);
  return m && m.icon ? { mime: m.icon.mime, data: m.icon.data } : null;
}

function largestRasterIcon(z) {
  let best = null;
  for (const name of Object.keys(z.entries)) {
    const m = name.match(/^res\/(?:mipmap|drawable)[^/]*\/[^/]+\.(png|webp|jpe?g|gif|bmp)$/i);
    if (!m) continue;
    const e = z.entries[name];
    const launcher = /ic_launcher|app_icon|icon\.png|ic_logo/i.test(name);
    // приоритет: СНАЧАЛА размер среди ic_launcher-кандидатов (раньше любое имя с
    // ic_launcher побеждало даже крошечную ldpi-иконку — вылезали мыльные/пустые картинки),
    // затем просто крупнейший растр как фолбэк
    const score = (launcher ? 1e12 : 0) + (e.csize || 0);
    if (!best || score > best.score) {
      const d = zipRead(z, name);
      if (d && d.length > 64) best = { name, data: d, score };
    }
  }
  return best;
}

// --- ВЕКТОРНЫЕ ИКОНКИ (adaptive-слои часто VectorDrawable, а не PNG) ---
// У Сбера и Яндекс Браузера иконка в APK — только vector XML (растровый app_icon.png
// у Браузера — старая иконка, у Сбера растра нет вовсе). Рисуем VectorDrawable в SVG:
// Chromium покажет его в <img> без сторонних библиотек.
function parseAxml(ax) {
  if (!ax || ax.length < 8 || ax.readUInt32LE(0) !== 0x00080003) return null;
  let p = 8;
  if (ax.readUInt16LE(p) !== 0x0001) return null;
  const sp = p;
  const strCount = ax.readUInt32LE(sp + 8);
  const flags = ax.readUInt32LE(sp + 16);
  const stringsOff = ax.readUInt32LE(sp + 20);
  const utf8 = (flags & (1 << 8)) !== 0;
  const offs = [];
  for (let i = 0; i < strCount; i++) offs.push(ax.readUInt32LE(sp + 28 + i * 4));
  const abs = sp + stringsOff;
  const readStr = (i) => {
    if (i < 0 || i >= strCount) return '';
    const o = abs + offs[i];
    if (o >= ax.length) return '';
    if (utf8) {
      const c1 = readVarLen(ax, o);
      const c2 = readVarLen(ax, o + c1.n);
      const start = o + c1.n + c2.n;
      if (start + c2.v > ax.length) return '';
      return ax.slice(start, start + c2.v).toString('utf8');
    }
    let len = ax.readUInt16LE(o);
    let dataOff = o + 2;
    if (len & 0x8000) { len = ((len & 0x7fff) << 16) | ax.readUInt16LE(o + 2); dataOff = o + 4; }
    if (dataOff + len * 2 > ax.length) return '';
    return ax.slice(dataOff, dataOff + len * 2).toString('utf16le');
  };
  const root = { name: '#root', attrs: [], children: [] };
  const stack = [root];
  for (let i = sp + ax.readUInt32LE(sp + 4); i + 36 <= ax.length; i += 4) {
    const tok = ax.readUInt32LE(i);
    if (tok === 0x00100102) { // START_ELEMENT
      const name = readStr(ax.readUInt32LE(i + 20));
      const cnt = ax.readUInt16LE(i + 28);
      const b0 = i + ax.readUInt16LE(i + 2) + ax.readUInt16LE(i + 24);
      const attrs = [];
      for (let k = 0; k < cnt; k++) {
        const b = b0 + k * 20;
        if (b + 20 > ax.length) break;
        const t = ax[b + 15], d = ax.readUInt32LE(b + 16);
        attrs.push({ name: readStr(ax.readUInt32LE(b + 4)), type: t, data: d, str: t === 0x03 ? readStr(d) : null });
      }
      const el = { name, attrs, children: [] };
      stack[stack.length - 1].children.push(el);
      stack.push(el);
    } else if (tok === 0x00100103) { // END_ELEMENT
      if (stack.length > 1) stack.pop();
    }
  }
  return root;
}
function axAttr(el, name) { return el.attrs.find(a => a.name === name) || null; }
function axFloat(el, name, def) {
  const a = axAttr(el, name);
  if (!a) return def;
  if (a.type === 0x04) { const b = Buffer.alloc(4); b.writeUInt32LE(a.data >>> 0); return b.readFloatLE(0); }
  if (a.type === 0x10 || a.type === 0x11) return a.data | 0;
  if (a.type === 0x03) { const n = parseFloat(a.str); return isFinite(n) ? n : def; }
  return def;
}
function hexColor(n) {
  n = n >>> 0;
  const al = (n >>> 24) & 255, r = (n >>> 16) & 255, g = (n >>> 8) & 255, b = n & 255;
  const rgb = [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
  return '#' + rgb + (al === 255 ? '' : al.toString(16).padStart(2, '0'));
}
// цвет может быть литералом, ресурсом-цветом или градиентом (fillColor у Сбера
// и Яндекс Браузера ссылается на gradient XML — без него иконка выходит белой)
function axColor(a, ctx) {
  if (!a) return null;
  const arsc = ctx && ctx.arsc;
  if (a.type === 0x1c || a.type === 0x1d) return hexColor(a.data);
  if (a.type === 0x01) {
    const v = arsc ? arscValue(arsc, a.data >>> 0) : null;
    if (v) {
      if (v.type === 0x1c || v.type === 0x1d) return hexColor(v.data);
      if (v.type === 0x01) { const c = arscColor(arsc, v.data >>> 0); if (c != null) return hexColor(c); }
      if (v.type === 0x03 && ctx.gradients && ctx.gradients.has(v.str)) {
        const u = gradientSvg(ctx.gradients.get(v.str), ctx);
        if (u) return u;
      }
    }
  }
  if (a.type === 0x03 && /^#?[0-9a-f]{6,8}$/i.test(a.str || '')) return '#' + a.str.replace('#', '');
  return null;
}
function gradientSvg(ax, ctx) {
  const root = parseAxml(ax);
  const g = root && root.children.find(c => c.name === 'gradient');
  if (!g) return null;
  const stops = [];
  for (const ch of g.children) {
    if (ch.name !== 'item') continue;
    const c = axColor(axAttr(ch, 'color'), { arsc: ctx.arsc, gradients: null });
    if (!c) continue;
    const off = Math.max(0, Math.min(1, axFloat(ch, 'offset', 0)));
    stops.push('<stop offset="' + off + '" stop-color="' + c + '"/>');
  }
  if (!stops.length) return null;
  const id = 'g' + (++ctx.ids.n);
  if (axFloat(g, 'type', 0) === 1) {
    const cx = axFloat(g, 'centerX', 54), cy = axFloat(g, 'centerY', 54), r = axFloat(g, 'gradientRadius', 54);
    ctx.defs.push('<radialGradient id="' + id + '" gradientUnits="userSpaceOnUse" cx="' + cx + '" cy="' + cy + '" r="' + r + '">' + stops.join('') + '</radialGradient>');
  } else {
    const x1 = axFloat(g, 'startX', 0), y1 = axFloat(g, 'startY', 0);
    const x2 = axFloat(g, 'endX', 108), y2 = axFloat(g, 'endY', 108);
    ctx.defs.push('<linearGradient id="' + id + '" gradientUnits="userSpaceOnUse" x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '">' + stops.join('') + '</linearGradient>');
  }
  return 'url(#' + id + ')';
}
function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}
function svgNode(el, ctx, out) {
  if (el.name === 'path') {
    const d = axAttr(el, 'pathData');
    if (!d || !d.str) return;
    const fill = axColor(axAttr(el, 'fillColor'), ctx);
    const stroke = axColor(axAttr(el, 'strokeColor'), ctx);
    const sw = axFloat(el, 'strokeWidth', 0);
    if (!fill && !(stroke && sw > 0)) return;
    const fa = axFloat(el, 'fillAlpha', 1), sa = axFloat(el, 'strokeAlpha', 1);
    let s = '<path d="' + xmlEsc(d.str) + '"';
    s += fill ? ' fill="' + fill + '"' : ' fill="none"';
    if (fa !== 1) s += ' fill-opacity="' + fa + '"';
    if (axFloat(el, 'fillType', 0) === 1) s += ' fill-rule="evenodd"';
    if (stroke && sw > 0) {
      s += ' stroke="' + stroke + '" stroke-width="' + sw + '"';
      if (sa !== 1) s += ' stroke-opacity="' + sa + '"';
    }
    out.push(s + '/>');
    return;
  }
  if (el.name === 'group') {
    const tx = axFloat(el, 'translateX', 0), ty = axFloat(el, 'translateY', 0);
    const sx = axFloat(el, 'scaleX', 1), sy = axFloat(el, 'scaleY', 1);
    const rot = axFloat(el, 'rotation', 0), px = axFloat(el, 'pivotX', 0), py = axFloat(el, 'pivotY', 0);
    let tr = '';
    if (tx || ty) tr += 'translate(' + tx + ' ' + ty + ') ';
    if (rot) tr += 'rotate(' + rot + ' ' + px + ' ' + py + ') ';
    if (sx !== 1 || sy !== 1) tr += 'scale(' + sx + ' ' + sy + ') ';
    out.push('<g' + (tr ? ' transform="' + tr.trim() + '"' : '') + '>');
    let wrapped = false;
    for (const ch of el.children) {
      if (ch.name === 'clip-path') {
        const d = axAttr(ch, 'pathData');
        if (d && d.str) {
          const id = 'c' + (++ctx.ids.n);
          ctx.defs.push('<clipPath id="' + id + '"><path d="' + xmlEsc(d.str) + '"/></clipPath>');
          if (!wrapped) { out.push('<g clip-path="url(#' + id + ')">'); wrapped = true; }
        }
        continue;
      }
      svgNode(ch, ctx, out);
    }
    if (wrapped) out.push('</g>');
    out.push('</g>');
    return;
  }
  for (const ch of el.children || []) svgNode(ch, ctx, out);
}
function vectorContent(ax, ctx) {
  const root = parseAxml(ax);
  const vec = root && root.children.find(c => c.name === 'vector');
  if (!vec) return null;
  const vw = axFloat(vec, 'viewportWidth', 24) || 24;
  const vh = axFloat(vec, 'viewportHeight', 24) || 24;
  const body = [];
  let wrapped = false;
  for (const ch of vec.children) {
    if (ch.name === 'clip-path') {
      const d = axAttr(ch, 'pathData');
      if (d && d.str) {
        const id = 'c' + (++ctx.ids.n);
        ctx.defs.push('<clipPath id="' + id + '"><path d="' + xmlEsc(d.str) + '"/></clipPath>');
        if (!wrapped) { body.push('<g clip-path="url(#' + id + ')">'); wrapped = true; }
      }
      continue;
    }
    svgNode(ch, ctx, body);
  }
  if (wrapped) body.push('</g>');
  return { vw, vh, body };
}
function vectorToSvg(ax, arsc, gradients) {
  const ctx = { arsc, defs: [], ids: { n: 0 }, gradients: gradients || null };
  const c = vectorContent(ax, ctx);
  if (!c || !c.body.length) return null;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + c.vw + ' ' + c.vh + '" width="' + c.vw + '" height="' + c.vh + '">' +
    (ctx.defs.length ? '<defs>' + ctx.defs.join('') + '</defs>' : '') + c.body.join('') + '</svg>';
}
// adaptive-иконка: нижний слой (вектор/цвет) + верхний вектор, оба 108x108
function adaptiveSvg(fgAx, bgAx, bgColor, arsc, gradients) {
  const W = 108, H = 108;
  const ctx = { arsc, defs: [], ids: { n: 0 }, gradients: gradients || null };
  const fg = fgAx && vectorContent(fgAx, ctx);
  const bg = bgAx && vectorContent(bgAx, ctx);
  const body = [];
  const layer = (c, exp) => '<g' + exp + '>' + c.body.join('') + '</g>';
  if (bg) body.push(layer(bg, bg.vw === W && bg.vh === H ? '' : ' transform="scale(' + (W / bg.vw) + ' ' + (H / bg.vh) + ')"'));
  else if (bgColor != null) body.push('<rect width="' + W + '" height="' + H + '" fill="' + hexColor(bgColor) + '"/>');
  if (fg) body.push(layer(fg, fg.vw === W && fg.vh === H ? '' : ' transform="scale(' + (W / fg.vw) + ' ' + (H / fg.vh) + ')"'));
  if (!body.length) return null;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108" width="108" height="108">' +
    (ctx.defs.length ? '<defs>' + ctx.defs.join('') + '</defs>' : '') + body.join('') + '</svg>';
}
module.exports = { extractIcon, extractMeta, parseZip, zipRead, axmlAppAttrs, axmlIconResId, axmlAdaptiveRefs, arscValue, arscColor, arscResolve, parseAxml, vectorToSvg, adaptiveSvg };
