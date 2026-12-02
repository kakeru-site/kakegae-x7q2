/* かけがえ: かける専用の写真保存アプリ
   - 写真・動画はブラウザの中で暗号化(AES-GCM)してから Firebase に送る。合言葉はどこにも保存しない
   - 同じ写真は1枚だけ: 中身から HMAC の ID を作り、同じ ID は2つ作れない
   - 速さ: 一覧は端末に(暗号化したまま)覚えておき、2回目からは新しい分だけ取る。アップは4枚同時 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getFirestore, doc, getDoc, setDoc, collection, getDocs, query, where, Timestamp, serverTimestamp, deleteDoc } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { ZipWriter } from "./zip.js?v=13";
import { getStorage, ref, uploadBytes, uploadBytesResumable, getBytes, deleteObject } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js";

const app = initializeApp({
  apiKey: "AIzaSyDMFs-m2sIJzXa2sKtG7DVhKNNBcU4Ahr8", authDomain: "batarungotai.firebaseapp.com", projectId: "batarungotai",
  storageBucket: "batarungotai.firebasestorage.app", messagingSenderId: "397468782727", appId: "1:397468782727:web:59ab0d085871b187cbe822"
});
const db = getFirestore(app), st = getStorage(app);
const C_META = 'kakegae_meta', C_ITEM = 'kakegae_items', C_ALB = 'kakegae_albums', ST_DIR = 'kakegae/';
const APP_VER = '15';
const dbgLog = [];
function dbg(m) { const d = new Date(); dbgLog.push(String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0') + ' ' + m); while (dbgLog.length > 8) dbgLog.shift(); const b = document.querySelector('#dbgbox'); if (b) b.textContent = dbgLog.join('\n'); }
const $ = s => document.querySelector(s), enc = new TextEncoder(), dec = new TextDecoder();

/* ---------- 端末のメモ(IndexedDB。中身は暗号化したまま) ---------- */
let _idb = null;
function idb() {
  return _idb || (_idb = new Promise((res, rej) => {
    try {
      const q = indexedDB.open('kakegae', 2);
      q.onupgradeneeded = () => { const d = q.result; if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' }); if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv'); if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs', { keyPath: 'id' }); };
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    } catch (e) { rej(e); }
  }).catch(() => null));
}
async function tx(store, mode, fn) {
  const d = await idb(); if (!d) return null;
  return new Promise(res => { try { const t = d.transaction(store, mode), s = t.objectStore(store), r = fn(s); t.oncomplete = () => res(r && r.result !== undefined ? r.result : null); t.onerror = t.onabort = () => res(null); } catch (e) { res(null); } });
}
const kvGet = k => tx('kv', 'readonly', s => s.get(k)), kvSet = (k, v) => tx('kv', 'readwrite', s => s.put(v, k)), kvDel = k => tx('kv', 'readwrite', s => s.delete(k));
const docAll = () => tx('docs', 'readonly', s => s.getAll()), docPut = r => tx('docs', 'readwrite', s => s.put(r)), docClear = () => tx('docs', 'readwrite', s => s.clear());

/* ---------- 見た写真の端末キャッシュ(暗号化したまま。通信をへらす) ---------- */
const CACHE_CAP = 500 * 1048576;   // 端末にためる上限(500MB)。古いものから自動で消す
let cacheIdx = null;               // Map id -> {size, at}
const blobGet = id => tx('blobs', 'readonly', s => s.get(id));
const blobPutRaw = r => tx('blobs', 'readwrite', s => s.put(r));
const blobDelRaw = id => tx('blobs', 'readwrite', s => s.delete(id));
const blobClearRaw = () => tx('blobs', 'readwrite', s => s.clear());
async function cacheLoad() { if (cacheIdx) return cacheIdx; const arr = (await kvGet('blobIndex')) || []; cacheIdx = new Map(arr.map(x => [x.id, { size: x.size, at: x.at }])); return cacheIdx; }
async function cachePersist() { if (!cacheIdx) return; await kvSet('blobIndex', [...cacheIdx.entries()].map(([id, v]) => ({ id, size: v.size, at: v.at }))); }
async function cacheGet(id) { try { const r = await blobGet(id); return r ? r.data : null; } catch (e) { return null; } }
async function cachePut(id, data) {
  try {
    await cacheLoad(); if (cacheIdx.has(id)) return;
    await blobPutRaw({ id, data }); cacheIdx.set(id, { size: data.length, at: Date.now() });
    let total = 0; cacheIdx.forEach(v => total += v.size);
    if (total > CACHE_CAP) { const old = [...cacheIdx.entries()].sort((a, b) => a[1].at - b[1].at); for (const [eid, v] of old) { if (total <= CACHE_CAP) break; if (eid === id) continue; await blobDelRaw(eid); cacheIdx.delete(eid); total -= v.size; } }
    await cachePersist();
  } catch (e) { }
}
async function cacheDel(id) { try { await cacheLoad(); if (cacheIdx.has(id)) { cacheIdx.delete(id); await cachePersist(); } await blobDelRaw(id); } catch (e) { } }
async function cacheClear() { try { cacheIdx = new Map(); await kvDel('blobIndex'); await blobClearRaw(); } catch (e) { } }
async function cacheBytes() { try { await cacheLoad(); let t = 0; cacheIdx.forEach(v => t += v.size); return t; } catch (e) { return 0; } }

/* ---------- 暗号 ---------- */
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, '0')).join('');
let KEY = null, HKEY = null;
async function derive(pass, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(pass.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' }, base, 512));
  KEY = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  HKEY = await crypto.subtle.importKey('raw', bits.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function seal(u8) { const iv = crypto.getRandomValues(new Uint8Array(12)), ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, KEY, u8)); const o = new Uint8Array(12 + ct.length); o.set(iv); o.set(ct, 12); return o; }
async function open(u8) { return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u8.subarray(0, 12) }, KEY, u8.subarray(12))); }
const sealJson = async o => b64(await seal(enc.encode(JSON.stringify(o))));
const openJson = async s => JSON.parse(dec.decode(await open(unb64(s))));

/* ---------- ロック画面 ---------- */
let first = false, salt = null, check = null, fid = null;
async function lockInit() {
  const m = await getDoc(doc(db, C_META, 'main'));
  if (!m.exists()) { first = true; $('#lockSub').textContent = '初めて開きます。新しい合言葉を決めてください\n(忘れると二度と開けません)'; $('#pw2').classList.remove('hide'); $('#lockGo').textContent = '決める'; return; }
  salt = unb64(m.data().salt); check = m.data().check;
  fid = await kvGet('face');
  if (fid && fid.salt === m.data().salt && window.PublicKeyCredential) { $('#faceGo').classList.remove('hide'); unlockFace(true); }
}
async function finishUnlock() {
  $('#lock').classList.add('hide'); $('#app').classList.remove('hide'); $('#pw').value = $('#pw2').value = '';
  $('#main').innerHTML = '<div class="empty">読み込み中…</div>'; await loadAll();
}
async function unlock() {
  const pw = $('#pw').value, msg = $('#lockMsg'); msg.textContent = '';
  if (!pw) return;
  $('#lockGo').disabled = true; msg.textContent = '開いています…';
  try {
    if (first) {
      if (pw.length < 6) { msg.textContent = '6文字以上にしてください'; return; }
      if (pw !== $('#pw2').value) { msg.textContent = '2つが一致しません'; return; }
      salt = crypto.getRandomValues(new Uint8Array(16)); await derive(pw, salt);
      await setDoc(doc(db, C_META, 'main'), { salt: b64(salt), check: await sealJson({ ok: 'kakegae' }), at: serverTimestamp() });
    } else {
      await derive(pw, salt);
      try { const r = await openJson(check); if (r.ok !== 'kakegae') throw 0; } catch (e) { KEY = HKEY = null; msg.textContent = '合言葉が違います'; return; }
    }
    await finishUnlock();
  } catch (e) { msg.textContent = 'うまくいきませんでした(' + (e.message || e) + ')'; }
  finally { $('#lockGo').disabled = false; }
}
async function unlockFace(auto) {
  if (!fid) return; const msg = $('#lockMsg');
  try {
    await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), allowCredentials: [{ id: fid.cred, type: 'public-key', transports: ['internal'] }], userVerification: 'required', timeout: 60000, rpId: location.hostname } });
    KEY = fid.key; HKEY = fid.hkey;
    try { const r = await openJson(check); if (r.ok !== 'kakegae') throw 0; } catch (e) { KEY = HKEY = null; await kvDel('face'); fid = null; $('#faceGo').classList.add('hide'); msg.textContent = '顔認証の登録が古くなりました。合言葉で開いてください'; return; }
    await finishUnlock();
  } catch (e) { if (!auto) msg.textContent = '顔認証で開けませんでした。合言葉でも開けます'; }
}
async function enrollFace() {
  if (!window.PublicKeyCredential) return toast('この端末は顔認証に対応していません');
  try {
    const c = await navigator.credentials.create({ publicKey: { rp: { name: 'かけがえ', id: location.hostname }, user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'kakeru', displayName: 'かける' }, challenge: crypto.getRandomValues(new Uint8Array(32)), pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' }, timeout: 60000 } });
    await kvSet('face', { cred: new Uint8Array(c.rawId), key: KEY, hkey: HKEY, salt: b64(salt) });
    fid = await kvGet('face'); toast(fid ? '顔認証で開けるようにしました' : '登録できませんでした');
  } catch (e) { toast('登録をやめました'); }
}
async function relock() { revokeAll(); location.reload(); }
$('#lockGo').onclick = unlock; $('#faceGo').onclick = () => unlockFace(false); $('#pw').onkeydown = $('#pw2').onkeydown = e => { if (e.key === 'Enter') unlock(); };
$('#lockBtn').onclick = relock;
let lockT;
document.addEventListener('visibilitychange', () => { if (document.hidden && KEY) { clearTimeout(lockT); lockT = setTimeout(() => { if (document.hidden && !running) relock(); }, 5 * 60 * 1000); } else clearTimeout(lockT); });   // アップ中は自動ロックしない

/* ---------- データ(端末のメモ + 新しい分だけ取得) ---------- */
let items = [], albums = [];
const itemMap = new Map(), seen = new Set(), urls = new Set(), modMap = new Map();
const blobUrl = (u8, type) => { const u = URL.createObjectURL(new Blob([u8], { type })); urls.add(u); return u; };
function revokeAll() { urls.forEach(u => URL.revokeObjectURL(u)); urls.clear(); }
const thumbOf = it => { if (it._u) return it._u; if (!it.tb) return ''; return it._p || (it._p = open(unb64(it.tb)).then(u8 => { it._u = blobUrl(u8, 'image/jpeg'); return it._u; }).catch(() => '')); };
async function ingest(rec) {
  modMap.set(rec.id, rec.mod);
  if (rec.del) { itemMap.delete(rec.id); seen.delete(rec.id); return; }
  try { const old = itemMap.get(rec.id); const m = await openJson(rec.meta); const it = { id: rec.id, m, tb: rec.thumb || '' }; if (old && old.tb === it.tb) { it._u = old._u; it._p = old._p; } itemMap.set(rec.id, it); seen.add(rec.id); } catch (e) { }
}
const rebuild = () => { items = [...itemMap.values()].sort((p, q) => q.m.d - p.m.d); };
async function loadAll() {
  const sv = await kvGet('salt');
  if (sv !== b64(salt)) { await docClear(); await cacheClear(); await kvDel('last'); await kvSet('salt', b64(salt)); }   // 合言葉が変わったらキャッシュも作り直す
  const cached = (await docAll()) || [];
  await Promise.all(cached.map(ingest)); rebuild();
  const fresh = cached.length === 0;
  const done = sync(); if (fresh) await done;
  go('all'); done.then(() => { if (!document.hidden) { rebuild(); if (!['up'].includes(tab) && $('#viewer').classList.contains('hide')) render(); } }).catch(() => { });
}
async function sync() {
  const last = await kvGet('last');
  const q = last ? query(collection(db, C_ITEM), where('mod', '>', Timestamp.fromMillis(last - 3000))) : collection(db, C_ITEM);
  const [a, b] = await Promise.all([getDocs(q), getDocs(collection(db, C_ALB))]);
  let mx = last || 0; const recs = [];
  for (const d of a.docs) { const x = d.data(), mod = x.mod && x.mod.toMillis ? x.mod.toMillis() : 0; recs.push({ id: d.id, meta: x.meta, thumb: x.thumb || '', del: x.del ? 1 : 0, mod }); mx = Math.max(mx, mod); }
  await Promise.all(recs.map(async r => { await docPut(r.del ? { id: r.id, del: 1, mod: r.mod } : r); await ingest(r); }));
  await kvSet('last', mx); rebuild();
  const al = []; await Promise.all(b.docs.map(async d => { try { al.push({ id: d.id, ...(await openJson(d.data().meta)) }); } catch (e) { } }));
  albums = al.sort((p, q) => p.at - q.at);
}

/* ---------- 画面 ---------- */
let curTitle = '', dragSkip = false;
let tab = 'all', curAlb = null, selMode = false, picked = new Set();
const fmtDay = ms => { const d = new Date(ms); return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日'; };
const fmtDur = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
const fmtSize = n => n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : (n / 1048576).toFixed(1) + ' MB';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/* ファイル(PDF など): 名前・種類・アイコン */
const extOf = n => { const m = /\.([^./\\]{1,10})$/.exec(n || ''); return m ? m[1].toLowerCase() : ''; };
const stemOf = n => (n || '').replace(/\.[^./\\]{1,10}$/, '');
const MIME = { pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', md: 'text/plain', json: 'application/json', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', zip: 'application/zip', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime' };
const mimeOf = f => f.type || MIME[extOf(f.name)] || 'application/octet-stream';
const isPdf = it => it.m.mt === 'application/pdf' || extOf(it.m.n) === 'pdf';
const isText = it => /^text\/|json/.test(it.m.mt || '');
function fIcon(it) {
  const e = extOf(it.m.n), mt = it.m.mt || '';
  if (isPdf(it)) return '📕'; if (mt.startsWith('image/')) return '🖼'; if (mt.startsWith('video/')) return '🎬'; if (mt.startsWith('audio/')) return '🎵';
  if (/^(xls|xlsx|csv|numbers)$/.test(e)) return '📊'; if (/^(ppt|pptx|key)$/.test(e)) return '📽'; if (/^(zip|rar|7z|lzh)$/.test(e)) return '🗜'; return '📄';
}
const titleOf = it => it.m.ti || stemOf(it.m.n) || it.id;
function saveName(it) {   // 保存するときの名前(付けた名前 + 元の拡張子)
  const e = extOf(it.m.n); if (!it.m.ti) return it.m.n || it.id;
  return e && extOf(it.m.ti) !== e ? it.m.ti + '.' + e : it.m.ti;
}
function toast(t) { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => e.classList.remove('on'), 2400); }
function go(t, alb) {
  tab = t; curAlb = alb || null; selMode = false; picked.clear();
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  render();
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => go(b.dataset.t));
$('#selBtn').onclick = () => { selMode = !selMode; picked.clear(); render(); };
/* ---- iPhone の写真アプリのように、指でなぞって選ぶ ---- */
function updSel() { if (selMode) $('#ttl').textContent = picked.size ? picked.size + '件を選択中' : curTitle; }
function setPicked(c, on) { const id = c.dataset.id; if (picked.has(id) === on) return; on ? picked.add(id) : picked.delete(id); c.classList.toggle('picked', on); const k = c.querySelector('.chk'); if (k) k.textContent = on ? '✓' : ''; updSel(); }
function bindDragSelect(main) {
  const cont = main.querySelector('.sel'); if (!cont) return;
  let s = null, raf = 0, py = 0;
  const cellAt = (x, y) => { const e = document.elementFromPoint(x, y); return e && e.closest ? e.closest('.cell') : null; };
  const loop = () => { if (!s || !s.drag) { raf = 0; return; } const r = main.getBoundingClientRect(); if (py < r.top + 70) main.scrollTop -= Math.min(22, (r.top + 70 - py) / 3 + 4); else if (py > r.bottom - 70) main.scrollTop += Math.min(22, (py - (r.bottom - 70)) / 3 + 4); const c = cellAt(s.x, py); if (c) setPicked(c, s.on); raf = requestAnimationFrame(loop); };
  cont.onpointerdown = e => { const c = e.target.closest ? e.target.closest('.cell') : null; if (!c) return; s = { id: c.dataset.id, c, x0: e.clientX, y0: e.clientY, x: e.clientX, on: !picked.has(c.dataset.id), drag: false }; py = e.clientY; };
  cont.onpointermove = e => {
    if (!s) return; s.x = e.clientX; py = e.clientY;
    if (!s.drag) { if (Math.hypot(e.clientX - s.x0, e.clientY - s.y0) < 8) return; s.drag = true; setPicked(s.c, s.on); if (!raf) raf = requestAnimationFrame(loop); }
    const c = cellAt(e.clientX, e.clientY); if (c) setPicked(c, s.on);
    if (e.cancelable) e.preventDefault();
  };
  const end = () => { if (s && s.drag) { dragSkip = true; setTimeout(() => dragSkip = false, 80); } s = null; };
  cont.onpointerup = end; cont.onpointercancel = end; cont.onpointerleave = null;
}
$('#allBtn').onclick = () => { const L = list(); if (picked.size >= L.length) picked.clear(); else L.forEach(i => picked.add(i.id)); render(); };
function list() {
  if (tab === 'fav') return items.filter(i => i.m.fav);
  if (tab === 'alb' && curAlb) return items.filter(i => i.m.alb === curAlb);
  if (tab === 'file') { const q = fq.trim().toLowerCase(); return items.filter(i => i.m.t === 'f' && (!q || (titleOf(i) + ' ' + (i.m.n || '') + ' ' + (i.m.c || '')).toLowerCase().includes(q))); }
  return items.filter(i => i.m.t !== 'f');
}
function render() {
  const main = $('#main'), canSel = tab === 'all' || tab === 'fav' || tab === 'file' || curAlb, sel = selMode && canSel;
  $('#selBtn').classList.toggle('hide', !canSel);
  $('#selBtn').textContent = sel ? 'やめる' : '選択'; $('#allBtn').classList.toggle('hide', !sel);
  $('#selbar').classList.toggle('hide', !sel); main.style.paddingBottom = sel ? '70px' : '0';
  if (tab === 'up') { $('#ttl').textContent = 'アップロード'; return renderUp(); }
  if (tab === 'alb' && !curAlb) { $('#ttl').textContent = 'アルバム'; return renderAlbums(); }
  if (tab === 'file') { $('#ttl').textContent = curTitle = 'ファイル'; updSel(); return renderFiles(sel); }
  const alb = curAlb && albums.find(a => a.id === curAlb);
  $('#ttl').textContent = curTitle = tab === 'fav' ? 'お気に入り' : alb ? alb.name : '写真';
  $('#allBtn').classList.toggle('hide', !sel); updSel();
  const L = list();
  if (!L.length) { main.innerHTML = (alb ? albumBar() : '') + '<div class="empty">' + (tab === 'fav' ? 'ハートを付けた写真がここに集まります' : alb ? 'このアルバムは空です' : 'まだ何もありません<br>下の「アップ」から入れてください') + '</div>'; bindAlbBar(alb); return; }
  let h = alb ? albumBar() : '', last = '';
  h += '<div class="' + (sel ? 'sel' : '') + '">';
  for (const it of L) {
    const day = fmtDay(it.m.d);
    if (day !== last) { if (last) h += '</div>'; h += '<div class="day">' + day + '</div><div class="grid">'; last = day; }
    h += '<div class="cell' + (picked.has(it.id) ? ' picked' : '') + '" data-id="' + it.id + '"><img alt="">' + (it.m.t === 'v' ? '<span class="dur">▶ ' + fmtDur(it.m.dur || 0) + '</span>' : '') + (it.m.t === 'f' ? '<span class="fnm">' + esc(titleOf(it)) + '</span>' : '') + (it.m.fav ? '<span class="fav">💗</span>' : '') + (it.m.c ? '<span class="cm">💬</span>' : '') + '<span class="chk">' + (picked.has(it.id) ? '✓' : '') + '</span></div>';
  }
  h += '</div></div>'; main.innerHTML = h;
  const byId = new Map(L.map(i => [i.id, i]));
  main.querySelectorAll('.cell').forEach(c => {
    const it = byId.get(c.dataset.id), img = c.querySelector('img');
    if (!it.tb) { img.remove(); c.insertAdjacentHTML('afterbegin', '<span class="ph0">' + (it.m.t === 'f' ? fIcon(it) : it.m.t === 'v' ? '🎬' : '🖼') + '</span>'); }
    if (it._u) img.src = it._u; else { const p = thumbOf(it); if (p) Promise.resolve(p).then(u => { if (u && c.isConnected) img.src = u; }); }
    c.onclick = () => {
      const id = c.dataset.id;
      if (dragSkip) return;
      if (sel) { setPicked(c, !picked.has(id)); }
      else openViewer(L, id);
    };
  });
  if (sel) bindDragSelect(main);
  bindAlbBar(alb);
}
const albumBar = () => '<div class="albbar"><button class="btn ghost" id="albBack">‹ 戻る</button><button class="btn ghost" id="albRen">名前</button><button class="btn ghost" id="albDel">アルバムを削除</button></div>';
function bindAlbBar(alb) { if (!alb) return; $('#albBack').onclick = () => go('alb'); $('#albRen').onclick = () => renameAlbum(alb); $('#albDel').onclick = () => deleteAlbum(alb); }
/* ---------- ファイル(PDF など)の一覧 ---------- */
let fq = '';
function renderFiles(sel) {
  const main = $('#main'), L = list(), all = items.filter(i => i.m.t === 'f');
  let h = '<div class="fbar"><input id="fq" type="search" placeholder="名前で探す" value="' + esc(fq) + '"><button class="btn" id="fAdd">＋ 追加</button></div><div id="jobs" style="padding:0 14px"></div>';
  if (!all.length) h += '<div class="empty">PDF や書類などのファイルを入れられます<br>「＋ 追加」から選んで、名前を付けてください</div>';
  else if (!L.length) h += '<div class="empty">「' + esc(fq) + '」に合うファイルはありません</div>';
  else {
    h += '<div class="' + (sel ? 'sel' : '') + '">';
    for (const it of L) h += '<div class="cell frow' + (picked.has(it.id) ? ' picked' : '') + '" data-id="' + it.id + '"><span class="fic">' + (it.tb ? '<img alt="">' : fIcon(it)) + '</span><div class="ft"><b>' + esc(titleOf(it)) + '</b><small>' + esc(it.m.n || '') + ' · ' + fmtSize(it.m.s || 0) + ' · ' + fmtDay(it.m.d) + '</small></div>' + (it.m.fav ? '<span class="fav">💗</span>' : '') + (it.m.c ? '<span class="cm">💬</span>' : '') + '<span class="chk">' + (picked.has(it.id) ? '✓' : '') + '</span></div>';
    h += '</div>';
  }
  main.innerHTML = h;
  const qi = $('#fq'); qi.oninput = () => { fq = qi.value; const y = qi.selectionStart; renderFiles(sel); const n = $('#fq'); n.focus(); try { n.setSelectionRange(y, y); } catch (e) { } };
  $('#fAdd').onclick = pickDocs;
  const byId = new Map(L.map(i => [i.id, i]));
  main.querySelectorAll('.frow').forEach(c => {
    const it = byId.get(c.dataset.id), img = c.querySelector('img');
    if (img) { if (it._u) img.src = it._u; else Promise.resolve(thumbOf(it)).then(u => { if (u && c.isConnected) img.src = u; }); }
    c.onclick = () => { if (dragSkip) return; if (sel) setPicked(c, !picked.has(it.id)); else openViewer(L, it.id); };
  });
  if (sel) bindDragSelect(main);
  drawJobs();
}
function pickDocs() { $('#file2').click(); }
function takeDocs() {
  const inp = $('#file2'), fs = [...(inp.files || [])]; if (!fs.length) return; inp.value = '';
  nameDocs(fs);
}
$('#file2').addEventListener('change', takeDocs);
function nameDocs(fs) {   // 選んだファイルそれぞれに名前を付けてから送る
  let h = '<h3>名前を付けてください</h3><div class="note" style="padding-top:0">あとから変えることもできます</div>';
  fs.forEach((f, i) => { h += '<div class="fn"><small>' + fIcon({ m: { n: f.name, mt: mimeOf(f) } }) + ' ' + esc(f.name) + '(' + fmtSize(f.size) + ')</small><input data-i="' + i + '" maxlength="100" value="' + esc(stemOf(f.name)) + '"></div>'; });
  h += '<div class="row"><button class="btn ghost" id="dNo">やめる</button><button class="btn" id="dOk">' + fs.length + '件をアップロード</button></div>';
  const b = dlg(h);
  b.querySelector('#dNo').onclick = closeDlg;
  b.querySelector('#dOk').onclick = () => {
    const ins = [...b.querySelectorAll('input[data-i]')];
    for (const x of ins) { const f = fs[+x.dataset.i]; jobs.push({ f, ti: x.value.trim() || stemOf(f.name), kind: 'f', st: 'wait', p: 0 }); }
    closeDlg(); toast(fs.length + '件の送信を始めます'); if (tab !== 'file') go('file'); else render(); runJobs();
  };
}
async function renameFile(it) {
  const n = await ask('ファイルの名前', titleOf(it), 100); if (!n || n === it.m.ti) return;
  it.m.ti = n; try { await saveMeta(it); toast('名前を変えました'); } catch (e) { toast('保存できませんでした'); }
}
function renderAlbums() {
  let h = '<div class="albs">';
  for (const a of albums) { const mem = items.filter(i => i.m.alb === a.id), cv = mem[0]; h += '<div class="alb" data-id="' + a.id + '"><div class="cv">' + (cv && cv.tb ? '<img alt="" data-cv="' + cv.id + '">' : '📁') + '</div><div class="nm">' + esc(a.name) + '<small>' + mem.length + '枚</small></div></div>'; }
  h += '<div class="alb" id="albNew"><div class="cv">＋</div><div class="nm">新規作成<small>アルバムを作る</small></div></div></div>';
  $('#main').innerHTML = h;
  $('#main').querySelectorAll('img[data-cv]').forEach(i => { const it = itemMap.get(i.dataset.cv); Promise.resolve(thumbOf(it)).then(u => { if (u) i.src = u; }); });
  $('#main').querySelectorAll('.alb[data-id]').forEach(e => e.onclick = () => go('alb', e.dataset.id));
  $('#albNew').onclick = async () => { const n = await ask('アルバムの名前', ''); if (n) { await newAlbum(n); render(); } };
}

/* ---------- ダイアログ ---------- */
function dlg(html) { $('#dbox').innerHTML = html; $('#dlg').classList.remove('hide'); return $('#dbox'); }
function closeDlg() { $('#dlg').classList.add('hide'); $('#dbox').innerHTML = ''; }
$('#dlg').onclick = e => { if (e.target.id === 'dlg') { closeDlg(); if (dlg.resolve) dlg.resolve(null); } };
function ask(title, val, max) { return new Promise(res => { dlg.resolve = res; const b = dlg('<h3>' + title + '</h3><input id="dIn" value="' + esc(val) + '" maxlength="' + (max || 30) + '"><div class="row"><button class="btn ghost" id="dNo">やめる</button><button class="btn" id="dOk">決める</button></div>'); const i = b.querySelector('#dIn'); setTimeout(() => i.focus(), 50); b.querySelector('#dNo').onclick = () => { closeDlg(); res(null); }; b.querySelector('#dOk').onclick = () => { closeDlg(); res(i.value.trim() || null); }; }); }
function confirmDlg(title, okLabel, danger) { return new Promise(res => { dlg.resolve = res; const b = dlg('<h3 style="white-space:pre-line">' + title + '</h3><div class="row"><button class="btn ghost" id="dNo">やめる</button><button class="btn' + (danger ? ' danger' : '') + '" id="dOk">' + okLabel + '</button></div>'); b.querySelector('#dNo').onclick = () => { closeDlg(); res(false); }; b.querySelector('#dOk').onclick = () => { closeDlg(); res(true); }; }); }
function pickAlbum() { return new Promise(res => { dlg.resolve = res; let h = '<h3>どのアルバムに入れますか?</h3>'; for (const a of albums) h += '<button class="opt" data-id="' + a.id + '">📁 ' + esc(a.name) + '</button>'; h += '<button class="opt" data-id="__new">＋ 新しいアルバム</button><button class="opt" data-id="__none">アルバムから外す</button>'; const b = dlg(h); b.querySelectorAll('.opt').forEach(o => o.onclick = async () => { const id = o.dataset.id; closeDlg(); if (id === '__new') { const n = await ask('アルバムの名前', ''); res(n ? (await newAlbum(n)).id : null); } else res(id); }); }); }

/* ---------- 設定(保存容量・顔認証) ---------- */
$('#setBtn').onclick = () => {
  const n = items.length, vids = items.filter(i => i.m.t === 'v').length, docs = items.filter(i => i.m.t === 'f').length, size = items.reduce((s, i) => s + (i.m.s || 0), 0);
  const yen = size / 1073741824 * 3.5;
  const b = dlg('<h3>保存容量 <small style="color:var(--sub);font-weight:400">(版 v' + APP_VER + ')</small></h3><div class="stat"><div class="big">' + fmtSize(size) + '</div><div>写真 ' + (n - vids - docs) + '枚 / 動画 ' + vids + '本 / ファイル ' + docs + '件(計 ' + n + '件)</div><div class="mut">料金の目安: 月 約' + (yen < 1 ? '1円未満' : Math.round(yen) + '円') + '(1GBあたり約3.5円で計算)<br>※正確な使用量は Firebase コンソールの Storage で確認できます</div></div>' +
    '<h3 style="margin-top:18px">端末のキャッシュ</h3><div class="mut" id="cacheLine" style="line-height:1.8">計算中…</div><button class="opt" id="ccBtn">キャッシュを消す(次に見るとき、また読み込みます)</button>' +
    '<h3 style="margin-top:18px">ロック</h3>' +
    '<button class="opt" id="fidBtn">' + (fid ? '✓ 顔認証で開く: オン(押すとオフ)' : '顔認証(Face ID)で開けるようにする') + '</button><button class="opt" id="zipBtn">💾 全部まとめて ZIP で保存(パソコン用)</button><button class="opt" id="lkBtn">今すぐロックする</button><div class="row"><button class="btn ghost" id="dNo">閉じる</button></div>');
  b.querySelector('#dNo').onclick = closeDlg; b.querySelector('#lkBtn').onclick = relock; b.querySelector('#zipBtn').onclick = () => { closeDlg(); backupZip(); };
  b.querySelector('#fidBtn').onclick = async () => { closeDlg(); if (fid) { await kvDel('face'); fid = null; toast('顔認証をオフにしました'); } else await enrollFace(); };
  cacheBytes().then(cb => { const e = $('#cacheLine'); if (e) e.innerHTML = '一度見た写真を端末にためて、次からは通信せずに表示します（上限 ' + fmtSize(CACHE_CAP) + '）。<br>いま ' + fmtSize(cb) + ' 使用中'; });
  b.querySelector('#ccBtn').onclick = async () => { await cacheClear(); plain.clear(); const e = $('#cacheLine'); if (e) e.innerHTML = 'キャッシュを消しました（0 MB）'; toast('キャッシュを消しました'); };
};

/* ---------- アルバム ---------- */
async function newAlbum(name) { const id = hex(crypto.getRandomValues(new Uint8Array(8))), a = { id, name, at: Date.now() }; await setDoc(doc(db, C_ALB, id), { meta: await sealJson({ name, at: a.at }) }); albums.push(a); return a; }
async function renameAlbum(a) { const n = await ask('新しい名前', a.name); if (!n) return; a.name = n; await setDoc(doc(db, C_ALB, a.id), { meta: await sealJson({ name: n, at: a.at }) }); render(); }
async function deleteAlbum(a) { if (!await confirmDlg('「' + a.name + '」を削除しますか?\n(写真は残ります)', '削除', true)) return; for (const it of items.filter(i => i.m.alb === a.id)) { delete it.m.alb; await saveMeta(it); } await deleteDoc(doc(db, C_ALB, a.id)); albums = albums.filter(x => x.id !== a.id); go('alb'); }

/* ---------- 保存・削除 ---------- */
async function saveMeta(it) {
  const rec = { meta: await sealJson(it.m), thumb: it.tb || '', mod: serverTimestamp() };
  await setDoc(doc(db, C_ITEM, it.id), rec);
  await docPut({ id: it.id, meta: rec.meta, thumb: rec.thumb, del: 0, mod: Date.now() });
}
async function toggleFav(its) {
  const on = its.some(i => !i.m.fav);
  await Promise.all(its.map(i => { if (on) i.m.fav = 1; else delete i.m.fav; return saveMeta(i); }));
  return on;
}
async function removeItems(its) {
  await Promise.all(its.map(async i => {
    await setDoc(doc(db, C_ITEM, i.id), { del: 1, mod: serverTimestamp() });   // 目印だけ残す(他の端末にも消えたことが伝わる)
    await docPut({ id: i.id, del: 1, mod: Date.now() }); try { await deleteObject(ref(st, ST_DIR + i.id)); } catch (e) { }
    itemMap.delete(i.id); seen.delete(i.id); plain.delete(i.id); cacheDel(i.id);
  }));
  rebuild();
}
async function download(its) {
  for (const it of its) {
    try {
      toast('保存の準備中…');
      const u8 = await fetchPlain(it), u = URL.createObjectURL(new Blob([u8], { type: it.m.mt || 'application/octet-stream' })), a = document.createElement('a');
      a.href = u; a.download = saveName(it); document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 30000);
    } catch (e) { toast('保存できませんでした'); }
  }
}
const picks = () => items.filter(i => picked.has(i.id));
$('#sbFav').onclick = async () => { const p = picks(); if (!p.length) return; const on = await toggleFav(p); toast(on ? 'お気に入りに入れました' : 'お気に入りから外しました'); selMode = false; picked.clear(); render(); };
$('#sbAlb').onclick = async () => { const p = picks(); if (!p.length) return; const id = await pickAlbum(); if (id == null) return; await Promise.all(p.map(i => { if (id === '__none') delete i.m.alb; else i.m.alb = id; return saveMeta(i); })); toast('移動しました'); selMode = false; picked.clear(); render(); };
$('#sbDl').onclick = async () => { const p = picks(); if (!p.length) return; await download(p); };
$('#sbDel').onclick = async () => { const p = picks(); if (!p.length) return; if (!await confirmDlg(p.length + '件を削除しますか?\nもとには戻せません', '削除', true)) return; await removeItems(p); toast('削除しました'); selMode = false; picked.clear(); render(); };

/* ---------- ビューア(となりを先読み) ---------- */
const plain = new Map();   // id -> Promise<Uint8Array>(復号済み。最大6件)
function fetchPlain(it) {
  if (plain.has(it.id)) { const p = plain.get(it.id); plain.delete(it.id); plain.set(it.id, p); return p; }
  const p = (async () => {
    const c = await cacheGet(it.id);                       // まず端末のキャッシュを見る(通信ゼロ)
    if (c) return open(c);
    const b = new Uint8Array(await getBytes(ref(st, ST_DIR + it.id)));   // 無ければ1回だけダウンロード
    cachePut(it.id, b);                                    // 次回のために、暗号化したまま端末へ保存
    return open(b);
  })();
  p.catch(() => plain.delete(it.id)); plain.set(it.id, p);
  while (plain.size > 6) plain.delete(plain.keys().next().value);
  return p;
}
let vList = [], vIdx = 0, vToken = 0;
function openViewer(L, id) { vList = L; vIdx = L.findIndex(i => i.id === id); $('#viewer').classList.remove('hide'); showV(); }
async function showV() {
  const it = vList[vIdx]; if (!it) return closeV();
  const tok = ++vToken, vst = $('#vst');
  const isF = it.m.t === 'f';
  $('#vTitle').textContent = (isF ? titleOf(it) : fmtDay(it.m.d)) + '  (' + (vIdx + 1) + '/' + vList.length + ')';
  $('#vRen').classList.toggle('hide', !isF);
  $('#vFav').textContent = it.m.fav ? '💗' : '♡'; showCmt(it);
  const th = it._u || '';
  vst.innerHTML = (th ? '<img class="ph" src="' + th + '">' : '<div class="ld">開いています…</div>') + (vIdx > 0 ? '<button class="arr l" id="vPrev">‹</button>' : '') + (vIdx < vList.length - 1 ? '<button class="arr r" id="vNext">›</button>' : '');
  const pv = $('#vPrev'), nx = $('#vNext'); if (pv) pv.onclick = () => { vIdx--; showV(); }; if (nx) nx.onclick = () => { vIdx++; showV(); };
  try {
    const u8 = await fetchPlain(it); if (tok !== vToken) return;
    let el;
    if (isF) el = fileView(it, u8);
    else { const u = blobUrl(u8, it.m.mt || (it.m.t === 'v' ? 'video/mp4' : 'image/jpeg')); el = document.createElement(it.m.t === 'v' ? 'video' : 'img');
      el.src = u; if (it.m.t === 'v') { el.controls = true; el.playsInline = true; if (!it.tb || !it.m.dur) backfillVideo(it, u); } }
    const old = vst.querySelector('.ph,.ld'); if (old) old.replaceWith(el); else vst.prepend(el);
    const nx2 = vList[vIdx + 1]; if (nx2 && nx2.m.t === 'i') fetchPlain(nx2).catch(() => { });   // 先読みは「次の1枚」だけ(通信をへらす)
  } catch (e) { if (tok === vToken) { const l = vst.querySelector('.ld,.ph'); if (l) l.outerHTML = '<div class="ld">開けませんでした</div>'; } }
}
function fileView(it, u8) {   // ファイルの中身を見せる。見せられない種類は「保存して開く」案内
  const mt = it.m.mt || 'application/octet-stream', u = blobUrl(u8, isPdf(it) ? 'application/pdf' : mt);
  if (isPdf(it)) { const w = document.createElement('div'); w.className = 'pdfw'; w.innerHTML = '<iframe></iframe><small>うまく表示されないときは、下の ⬇︎ で保存すると開けます</small>'; const f = w.firstChild; f.src = u; f.title = titleOf(it); return w; }
  if (mt.startsWith('image/')) { const i = document.createElement('img'); i.src = u; return i; }
  if (mt.startsWith('video/') || mt.startsWith('audio/')) { const v = document.createElement(mt.startsWith('video/') ? 'video' : 'audio'); v.src = u; v.controls = true; v.playsInline = true; return v; }
  if (isText(it) && u8.length < 2 * 1048576) { const p = document.createElement('pre'); p.textContent = dec.decode(u8); return p; }
  const d = document.createElement('div'); d.className = 'fcard'; d.innerHTML = '<b>' + fIcon(it) + '</b>' + esc(titleOf(it)) + '<br><small>' + esc(it.m.n || '') + ' · ' + fmtSize(it.m.s || 0) + '</small><br><br>この種類は、ここでは表示できません<br>下の ⬇︎ で保存すると開けます'; return d;
}
async function backfillVideo(it, u) {   // サムネイルか長さが空の動画は、開いたときに埋める
  const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = u;
  try {
    const r = await videoFrame(v); let ch = false;
    if (r.dur && !it.m.dur) { it.m.dur = r.dur; ch = true; }
    if (r.w && !it.m.w) { it.m.w = r.w; it.m.h = r.h; ch = true; }
    if (r.thumb && !it.tb) { it.tb = b64(await seal(r.thumb)); it._u = it._p = null; ch = true; }
    if (ch) await saveMeta(it);
  } catch (e) { } finally { v.removeAttribute('src'); v.load(); }
}
function showCmt(it) { const e = $('#vcm'); if (!e) return; e.textContent = it.m.c || 'タップしてコメントを書く'; e.classList.toggle('empty', !it.m.c); }
function editCmt() {
  const it = vList[vIdx]; if (!it) return;
  const b = dlg('<h3>コメント</h3><textarea id="cIn" maxlength="1000" placeholder="この写真のメモ"></textarea><div class="row"><button class="btn ghost" id="cNo">やめる</button>' + (it.m.c ? '<button class="btn danger" id="cDel">削除</button>' : '') + '<button class="btn" id="cOk">保存</button></div>');
  const t = b.querySelector('#cIn'); t.value = it.m.c || ''; setTimeout(() => t.focus(), 50);
  const save = async v => { v = v.trim(); closeDlg(); if (v) it.m.c = v; else delete it.m.c; showCmt(it); try { await saveMeta(it); toast(v ? 'コメントを保存しました' : 'コメントを削除しました'); } catch (e) { toast('保存できませんでした'); } };
  b.querySelector('#cNo').onclick = closeDlg; b.querySelector('#cOk').onclick = () => save(t.value);
  const d = b.querySelector('#cDel'); if (d) d.onclick = () => save('');
}
$('#vCmt').onclick = editCmt; $('#vcm').onclick = editCmt;
function closeV() { vToken++; $('#viewer').classList.add('hide'); $('#vst').innerHTML = ''; render(); }
$('#vClose').onclick = closeV;
$('#vFav').onclick = async () => { const it = vList[vIdx]; await toggleFav([it]); $('#vFav').textContent = it.m.fav ? '💗' : '♡'; };
$('#vAlb').onclick = async () => { const it = vList[vIdx], id = await pickAlbum(); if (id == null) return; if (id === '__none') delete it.m.alb; else it.m.alb = id; await saveMeta(it); toast('移動しました'); };
$('#vDl').onclick = () => download([vList[vIdx]]);
$('#vRen').onclick = async () => { const it = vList[vIdx]; if (!it) return; await renameFile(it); showV(); };
$('#vDel').onclick = async () => { const it = vList[vIdx]; if (!await confirmDlg((it.m.t === 'f' ? '「' + titleOf(it) + '」' : 'この写真') + 'を削除しますか?\nもとには戻せません', '削除', true)) return; await removeItems([it]); vList = vList.filter(i => i.id !== it.id); if (vIdx >= vList.length) vIdx = vList.length - 1; vList.length ? showV() : closeV(); };
$('#vInfo').onclick = () => { const it = vList[vIdx]; dlg('<h3>' + esc(it.m.t === 'f' ? titleOf(it) : it.m.n || '') + '</h3><div style="color:var(--sub);line-height:1.9;font-size:14px">' + (it.m.t === 'f' ? '元のファイル名: ' + esc(it.m.n || '') + '<br>追加した日: ' : '') + fmtDay(it.m.d) + ' ' + new Date(it.m.d).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) + '<br>' + (it.m.w ? it.m.w + '×' + it.m.h + '<br>' : '') + fmtSize(it.m.s || 0) + '</div><div class="row"><button class="btn ghost" id="dNo">閉じる</button></div>').querySelector('#dNo').onclick = closeDlg; };
let tx0 = 0; $('#vst').addEventListener('touchstart', e => tx0 = e.touches[0].clientX, { passive: true });
$('#vst').addEventListener('touchend', e => { const dx = e.changedTouches[0].clientX - tx0; if (Math.abs(dx) > 60) { if (dx < 0 && vIdx < vList.length - 1) { vIdx++; showV(); } else if (dx > 0 && vIdx > 0) { vIdx--; showV(); } } });
document.addEventListener('keydown', e => { if ($('#viewer').classList.contains('hide')) return; if (e.key === 'Escape') closeV(); if (e.key === 'ArrowLeft' && vIdx > 0) { vIdx--; showV(); } if (e.key === 'ArrowRight' && vIdx < vList.length - 1) { vIdx++; showV(); } });

/* ---------- アップロード(4枚同時) ---------- */
let jobs = [], running = false;
let staged = [], stageSkipped = 0, thumbIO = null;
const monthKey = ms => { const d = new Date(ms || Date.now()); return d.getFullYear() * 100 + d.getMonth() + 1; };
const monthLabel = k => Math.floor(k / 100) + '年' + (k % 100) + '月';
function stage(fs) {   // 選んだ写真から、保存済みを自動で外して、確認画面に並べる
  const known = new Set(items.map(i => i.m.n + '|' + i.m.s)), have = new Set(staged.map(x => x.fp));
  for (const f of fs) { const fp = f.name + '|' + f.size; if (known.has(fp) || have.has(fp)) { stageSkipped++; continue; } have.add(fp); staged.push({ f, fp, ck: true, mo: monthKey(f.lastModified) }); }
  dbg('確認画面に並べた件数: ' + staged.length + '(保存済みで除外 ' + stageSkipped + ')');
  toast(fs.length + '件を選びました' + (staged.length ? '' : '(すべて保存済みか、読み込めませんでした)'));
  if (tab !== 'up') go('up'); else renderUp();
}
function loadThumb(img, f) {
  if (!f.type.startsWith('image/')) { img.replaceWith(Object.assign(document.createElement('span'), { className: 'ph0', textContent: '🎬' })); return; }
  createImageBitmap(f, { resizeWidth: 200, resizeQuality: 'low' }).then(bm => { const c = document.createElement('canvas'); c.width = bm.width; c.height = bm.height; c.getContext('2d').drawImage(bm, 0, 0); c.toBlob(b => { if (b) img.src = blobUrl(b, 'image/jpeg'); }, 'image/jpeg', .6); }).catch(() => { img.replaceWith(Object.assign(document.createElement('span'), { className: 'ph0', textContent: '🖼' })); });
}
function renderUp() {
  const main = $('#main');
  const pickBox = '<div class="drop' + (staged.length ? ' small' : '') + '">' + (staged.length ? '' : '写真や動画を選んでください<br>まとめて何枚でも選べます<br>保存済みの写真は自動で外れます<br><small>PDF などのファイルは「ファイル」タブから入れられます</small><br>') + '<button class="btn" id="pick">' + (staged.length ? '追加で選ぶ' : '選ぶ') + '</button></div>';
  if (!staged.length) {
    main.innerHTML = '<div class="up">' + (stageSkipped ? '<div class="note">保存済みの ' + stageSkipped + '件は外しました</div>' : '') + pickBox + '<div id="jobs"></div></div>';
    $('#pick').onclick = pickFiles; dbgBox(); drawJobs(); return;
  }
  const by = {}; for (const x of staged) (by[x.mo] = by[x.mo] || []).push(x);
  const months = Object.keys(by).map(Number).sort((p, q) => q - p);
  let h = '<div class="up rv">' + pickBox + '<div class="note">' + (stageSkipped ? '保存済みの ' + stageSkipped + '件は外しました。' : '') + '外したい写真は、タップしてチェックを外してください</div>';
  for (const mo of months) {
    const L = by[mo], on = L.filter(x => x.ck).length;
    h += '<div class="mh"><span>' + monthLabel(mo) + '  <small>' + on + '/' + L.length + '件</small></span><button class="ib" data-mo="' + mo + '">' + (on === L.length ? 'この月を全部外す' : 'この月を全部チェック') + '</button></div><div class="grid">';
    for (const x of L) h += '<div class="cell' + (x.ck ? ' on' : '') + '" data-i="' + staged.indexOf(x) + '"><img alt=""><span class="chk">' + (x.ck ? '✓' : '') + '</span></div>';
    h += '</div>';
  }
  h += '<div id="jobs"></div><div style="height:90px"></div></div>';
  main.innerHTML = h;
  const n = staged.filter(x => x.ck).length;
  main.insertAdjacentHTML('beforeend', '<div id="goBar"><button class="btn" id="goUp"' + (n ? '' : ' disabled') + '>' + n + '件をアップロード</button><button class="btn ghost" id="goNo">やめる</button></div>');
  $('#pick').onclick = pickFiles;
  $('#goNo').onclick = () => { staged = []; stageSkipped = 0; $('#goBar') && $('#goBar').remove(); renderUp(); };
  $('#goUp').onclick = () => { let n = 0; for (const x of staged) if (x.ck) { jobs.push({ f: x.f, st: 'wait', p: 0 }); n++; } staged = []; stageSkipped = 0; renderUp(); toast(n + '件の送信を始めます'); dbg('アップロードを押しました: ' + n + '件'); runJobs(); };
  main.querySelectorAll('[data-mo]').forEach(bt => bt.onclick = () => { const L = by[bt.dataset.mo], all = L.every(x => x.ck); L.forEach(x => x.ck = !all); const y = main.scrollTop; renderUp(); $('#main').scrollTop = y; });
  main.querySelectorAll('.cell').forEach(c => { c.onclick = () => { const x = staged[c.dataset.i]; x.ck = !x.ck; renderUp.keep = main.scrollTop; const y = main.scrollTop; renderUp(); $('#main').scrollTop = y; }; });
  if (thumbIO) thumbIO.disconnect();
  thumbIO = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { thumbIO.unobserve(e.target); const x = staged[e.target.parentNode.dataset.i]; if (x) loadThumb(e.target, x.f); } }), { root: main, rootMargin: '300px' });
  main.querySelectorAll('.cell img').forEach(i => thumbIO.observe(i));
  dbgBox(); drawJobs();
}
let drawT = 0;
function drawJobs() { if (drawT) return; drawT = setTimeout(() => { drawT = 0; drawJobsNow(); }, 150); }   // 何百件でも重くならないよう、まとめて描く
function drawJobsNow() {
  const j = $('#jobs'); if (!j) return;
  const lab = { wait: '待機中', run: '送信中', ok: '完了', dup: '保存済み', err: '失敗' };
  const cnt = { wait: 0, run: 0, ok: 0, dup: 0, err: 0 }; for (const x of jobs) cnt[x.st]++;
  if (!jobs.length) { j.innerHTML = ''; return; }
  const done = cnt.ok + cnt.dup + cnt.err, pct = Math.round(done / jobs.length * 100);
  let h = '<div class="sum"><div class="bar big"><i style="width:' + pct + '%"></i></div><div class="sumt">' + done + ' / ' + jobs.length + '件 処理済み(完了 ' + cnt.ok + (cnt.dup ? ' / 保存済み ' + cnt.dup : '') + (cnt.err ? ' / 失敗 ' + cnt.err : '') + ')</div>' + (cnt.err && !cnt.run && !cnt.wait ? '<button class="btn" id="retry" style="margin:8px 0">失敗した ' + cnt.err + '件をもう一度送る</button>' : '') + (cnt.run + cnt.wait ? '<div class="sumt">アップ中は、この画面を開いたままにしてください</div>' : '') + '</div>';
  const show = jobs.filter(x => x.st === 'run' || x.st === 'err').slice(0, 12);
  h += show.map(x => '<div class="job"><span class="n">' + esc(x.ti || x.f.name) + '</span><span class="s ' + x.st + '">' + lab[x.st] + '</span></div>' + (x.err ? '<div class="jerr">' + esc(String(x.err).slice(0, 80)) + '</div>' : '') + (x.st === 'run' ? '<div class="bar"><i style="width:' + Math.round(x.p) + '%"></i></div>' : '')).join('');
  j.innerHTML = h;
  const r = $('#retry'); if (r) r.onclick = () => { jobs.forEach(x => { if (x.st === 'err') { x.st = 'wait'; x.err = ''; x.tries = 0; } }); runJobs(); };
}
function pickFiles() { dbg('「選ぶ」を押しました'); $('#file').click(); }
function dbgBox() { const m = $('#main'); if (m && !$('#dbgbox')) m.insertAdjacentHTML('beforeend', '<div id="dbgbox"></div>'); const b = $('#dbgbox'); if (b) b.textContent = dbgLog.join('\n'); }
function takeFiles(why) {   // change / input / 画面に戻ったとき のどれでも拾う
  const inp = $('#file'), fs = [...(inp.files || [])]; if (!fs.length) return;
  inp.value = ''; dbg('写真を受け取りました(' + why + '): ' + fs.length + '件'); 
  try { stage(fs); } catch (e) { dbg('エラー: ' + (e.message || e)); toast('エラー: ' + (e.message || e)); }
}
$('#file').addEventListener('change', () => takeFiles('change'));
$('#file').addEventListener('input', () => takeFiles('input'));
window.addEventListener('focus', () => setTimeout(() => takeFiles('focus'), 400));
document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(() => takeFiles('visible'), 400); });
function putBlob(path, u8, onp) {
  const r = ref(st, path);
  if (u8.length < 16 * 1048576) return uploadBytes(r, u8).then(() => onp(1));
  return new Promise((res, rej) => { const t = uploadBytesResumable(r, u8); t.on('state_changed', s => onp(s.bytesTransferred / s.totalBytes), rej, res); });
}
async function runJobs() {
  dbg('送信開始 running=' + running); if (running) return; running = true;
  let wl = null; try { navigator.wakeLock.request('screen').then(l => { wl = l; if (!running) l.release(); }).catch(() => { }); } catch (e) { }   // アップ中は画面を消さない(返事は待たない)
  const worker = async () => {
    for (; ;) {
      const j = jobs.find(x => x.st === 'wait'); if (!j) return; j.st = 'run'; j.p = 2; drawJobs();
      try { await Promise.race([(async () => {
        const buf = new Uint8Array(await j.f.arrayBuffer());
        const id = j.id = hex(new Uint8Array(await crypto.subtle.sign('HMAC', HKEY, buf)));
        if (seen.has(id)) { j.st = 'dup'; drawJobs(); return; }
        seen.add(id);
        const kind = j.kind || (j.f.type.startsWith('video/') ? 'v' : 'i'), isV = kind === 'v', mt = mimeOf(j.f);
        const infoP = kind === 'f' ? (mt.startsWith('image/') ? imageInfo(j.f, buf).then(r => ({ w: r.w, h: r.h, thumb: r.thumb })) : Promise.resolve({})) : isV ? videoInfo(j.f) : imageInfo(j.f, buf);                                   // 重複確認と同時に進める
        const remote = await getDoc(doc(db, C_ITEM, id));
        if (remote.exists() && !remote.data().del) { j.st = 'dup'; drawJobs(); return; }
        const [info, sealed] = await Promise.all([infoP, seal(buf)]); j.p = 15; drawJobs();
        const m = { n: j.f.name, t: kind, mt, s: j.f.size, w: info.w, h: info.h, d: kind === 'f' ? Date.now() : info.d || j.f.lastModified || Date.now(), dur: info.dur };
        if (kind === 'f') m.ti = j.ti || stemOf(j.f.name);
        if (!m.w) { delete m.w; delete m.h; } if (!m.dur) delete m.dur;
        const [th, meta] = await Promise.all([info.thumb ? seal(info.thumb) : null, sealJson(m)]);
        const tb = th ? b64(th) : '';
        await putBlob(ST_DIR + id, sealed, f => { j.p = 15 + 80 * f; });
        j.p = 97; drawJobs();
        await setDoc(doc(db, C_ITEM, id), { meta, thumb: tb, mod: serverTimestamp() });
        await docPut({ id, meta, thumb: tb, del: 0, mod: Date.now() });
        itemMap.set(id, { id, m, tb }); rebuild();
        j.st = 'ok'; j.p = 100; drawJobs();
      })(), new Promise((_, rej) => setTimeout(() => rej(new Error('時間切れ(通信が止まりました)')), 120000 + j.f.size / 40000))]); } catch (e) {
        if (j.id) seen.delete(j.id);
        if ((j.tries = (j.tries || 0) + 1) < 3) { j.st = 'wait'; await new Promise(r => setTimeout(r, 1500 * j.tries)); }   // 電波が弱いときは自動で2回までやり直す
        else { dbg('失敗: ' + j.f.name + ' ' + (e.message || e)); j.st = 'err'; j.err = e.name === 'NotReadableError' ? 'ファイルを読み込めません(iCloudの写真は、先に端末へダウンロードしてください)' : (e.message || String(e)); }
        drawJobs();
      }
    }
  };
  const t = setInterval(drawJobs, 500);
  await Promise.all([worker(), worker(), worker(), worker()]);
  clearInterval(t); drawJobs(); running = false; try { wl && wl.release(); } catch (e) { }
  const ok = jobs.filter(x => x.st === 'ok').length; if (ok) toast(ok + '件を保存しました');
  if (tab === 'file' && $('#viewer').classList.contains('hide') && $('#dlg').classList.contains('hide') && document.activeElement !== $('#fq')) render();   // ファイル一覧に今入れた分を出す
}
/* サムネイル・サイズ・撮影日 */
function drawThumb(src, w, h) {
  const k = Math.min(1, 280 / Math.max(w, h)), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(async b => r(b ? new Uint8Array(await b.arrayBuffer()) : null), 'image/jpeg', .65));
}
async function imageInfo(f, buf) {
  const d = exifDate(buf), url = URL.createObjectURL(f);
  try {
    const img = await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout')), 20000); const i = new Image(); i.onload = () => { clearTimeout(t); res(i); }; i.onerror = () => { clearTimeout(t); rej(new Error('画像を開けません')); }; i.src = url; });
    return { w: img.naturalWidth, h: img.naturalHeight, d, thumb: await drawThumb(img, img.naturalWidth, img.naturalHeight) };
  } catch (e) { return { d, thumb: null }; } finally { URL.revokeObjectURL(url); }
}
const waitEv = (el, ev, ms) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + ev)), ms); el.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true }); el.addEventListener('error', () => { clearTimeout(t); rej(new Error('video error')); }, { once: true }); });
async function videoFrame(v) {   // 動画の1コマ目あたりを取る。取れなくても長さと大きさは返す
  const out = {};
  try {
    if (!(v.readyState >= 1)) await waitEv(v, 'loadedmetadata', 20000);
    out.dur = isFinite(v.duration) ? v.duration : 0; out.w = v.videoWidth; out.h = v.videoHeight;
    const at = Math.min(1, (out.dur || 0) / 3) || 0.01;
    const sk = waitEv(v, 'seeked', 15000); v.currentTime = at; await sk;
    out.thumb = await drawThumb(v, v.videoWidth, v.videoHeight);
  } catch (e) { }
  return out;
}
async function videoInfo(f) {
  const url = URL.createObjectURL(f), v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
  try { const r = await videoFrame(v); return { w: r.w, h: r.h, dur: r.dur, thumb: r.thumb || null }; } finally { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
}
function exifDate(u8) {
  try {
    if (u8[0] !== 0xFF || u8[1] !== 0xD8) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); let p = 2;
    while (p < 65536 && p < u8.length - 4) {
      if (u8[p] !== 0xFF) return null; const mk = u8[p + 1], len = dv.getUint16(p + 2);
      if (mk === 0xE1 && dec.decode(u8.subarray(p + 4, p + 8)) === 'Exif') {
        const t = p + 10, le = dv.getUint16(t) === 0x4949, g16 = o => dv.getUint16(t + o, le), g32 = o => dv.getUint32(t + o, le);
        const find = (off, tag) => { const n = g16(off); for (let i = 0; i < n; i++) { const e = off + 2 + i * 12; if (g16(e) === tag) return g32(e + 8); } return null; };
        const sub = find(g32(4), 0x8769); if (sub == null) return null; const dp = find(sub, 0x9003); if (dp == null) return null;
        const s = dec.decode(u8.subarray(t + dp, t + dp + 19)), m = s.match(/(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/);
        return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : null;
      }
      p += 2 + len;
    }
  } catch (e) { } return null;
}

lockInit().catch(e => { $('#lockMsg').textContent = '接続できませんでした'; });

window.addEventListener('error', e => { try { toast('エラー: ' + (e.message || '')); } catch (x) { } });
window.addEventListener('unhandledrejection', e => { try { toast('エラー: ' + ((e.reason && e.reason.message) || e.reason || '')); } catch (x) { } });

/* ---------- 全部まとめて ZIP(USB などに残す用。暗号を解いた原本。月ごとのフォルダ) ---------- */
let zipBusy = false;
async function backupZip() {
  if (zipBusy) return toast('作成中です');
  const list = [...items].sort((p, q) => p.m.d - q.m.d);
  if (!list.length) return toast('保存する写真がありません');
  const total = list.reduce((s, i) => s + (i.m.s || 0), 0), d0 = new Date(), p2 = n => String(n).padStart(2, '0');
  const fname = 'かけがえ_' + d0.getFullYear() + p2(d0.getMonth() + 1) + p2(d0.getDate()) + '.zip';
  // 保存先は、ボタンを押した直後に選ぶ(パソコンの Chrome / Edge は、書きながらディスクに保存するので大きくても大丈夫)
  let sink, w = null, parts = [];
  if (window.showSaveFilePicker) {
    try { const h = await showSaveFilePicker({ suggestedName: fname, types: [{ description: 'ZIP ファイル', accept: { 'application/zip': ['.zip'] } }] }); w = await h.createWritable(); sink = { write: u8 => w.write(u8) }; }
    catch (e) { return toast('保存をやめました'); }
  } else {
    if (!await confirmDlg('この端末では、保存の途中経過をメモリにためます。\n全部で ' + fmtSize(total) + ' あります。\nパソコンの Chrome か Edge で作るのがおすすめです。\nこのまま続けますか?', '続ける', false)) return;
    sink = { write: u8 => { parts.push(u8); } };
  }
  zipBusy = true; let cancel = false;
  const box = dlg('<h3>ZIP を作っています</h3><div class="stat"><div class="big" id="zN">0 / ' + list.length + '</div><div class="bar big" style="margin:10px 0"><i id="zBar"></i></div><div class="mut" id="zInfo">この画面を開いたままにしてください</div></div><div class="row"><button class="btn ghost" id="zCancel">やめる</button></div>');
  box.querySelector('#zCancel').onclick = () => { cancel = true; };
  const info = t => { const e = $('#zInfo'); if (e) e.textContent = t; };
  const failed = [], used = new Set(), rows = ['保存名,名前,元のファイル名,撮影日時,アルバム,お気に入り,コメント'], csv = v => '"' + String(v).replace(/"/g, '""') + '"';
  const albName = id => (albums.find(a => a.id === id) || {}).name || '';
  try {
    const zip = new ZipWriter(sink, {});
    const fetchOne = async it => {   // 大きいファイルは時間がかかる。止まったら(目安: 1MBあたり数秒+60秒)最大3回やり直す
      const c = await cacheGet(it.id); if (c) return open(c);   // 端末にあれば、ダウンロードしない
      for (let k = 1; ; k++) {
        try { const lim = 60000 + (it.m.s || 0) / 100000 * 1000; const b = new Uint8Array(await Promise.race([getBytes(ref(st, ST_DIR + it.id)), new Promise((_, rej) => setTimeout(() => rej(new Error('時間切れ')), lim))])); cachePut(it.id, b); return await open(b); }
        catch (e) { if (k >= 3 || cancel) throw e; }
      }
    };
    const win = []; let next = 0, done = 0, bytes = 0;
    const fill = () => { while (win.length < 3 && next < list.length) { const it = list[next++], p = fetchOne(it); p.catch(() => { }); win.push({ it, p }); } };
    fill();
    while (win.length) {
      if (cancel) throw new Error('cancel');
      const { it, p } = win.shift(); fill();
      info('取り込み中: ' + (it.m.n || '') + '(' + fmtSize(it.m.s || 0) + ')  ' + fmtSize(bytes) + ' / 約 ' + fmtSize(total));
      try {
        const u8 = await p, d = new Date(it.m.d || 0);
        let base = (it.m.t === 'f' ? saveName(it) : it.m.n || it.id).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
        let nm = it.m.t === 'f' ? 'ファイル/' + base : d.getFullYear() + '-' + p2(d.getMonth() + 1) + '/' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '_' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '_' + base;
        for (let k = 2; used.has(nm); k++) nm = nm.replace(/(\.[^./]*)?$/, '_' + k + '$1');
        used.add(nm); await zip.add(nm, u8, it.m.d || Date.now()); bytes += u8.length;
        rows.push([csv(nm), csv(it.m.t === 'f' ? titleOf(it) : ''), csv(it.m.n || ''), csv(d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())), csv(albName(it.m.alb)), it.m.fav ? '1' : '', csv(it.m.c || '')].join(','));
      } catch (e) { failed.push((it.m.n || it.id) + '  ' + (e.message || e)); }
      done++; const n = $('#zN'); if (n) n.textContent = done + ' / ' + list.length; const bar = $('#zBar'); if (bar) bar.style.width = Math.round(done / list.length * 100) + '%'; info(fmtSize(bytes) + ' / 約 ' + fmtSize(total) + '  この画面を開いたままにしてください');
    }
    const te = new TextEncoder(), bom = new Uint8Array([0xEF, 0xBB, 0xBF]), cat = (...a) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let k = 0; for (const x of a) { o.set(x, k); k += x.length; } return o; };
    await zip.add('一覧.csv', cat(bom, te.encode(rows.join('\r\n') + '\r\n')), Date.now());
    if (failed.length) await zip.add('取得できなかったファイル.txt', te.encode(failed.join('\r\n')), Date.now());
    await zip.finish();
    if (w) { await w.close(); w = null; }
    else { const u = URL.createObjectURL(new Blob(parts, { type: 'application/zip' })), a = document.createElement('a'); a.href = u; a.download = fname; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); }
    closeDlg(); zipBusy = false;
    dlg('<h3>ZIP を保存しました</h3><div class="stat"><div class="big">' + (list.length - failed.length) + '件</div><div>' + esc(fname) + '</div>' + (failed.length ? '<div class="mut" style="color:var(--danger)">' + failed.length + '件は取得できませんでした(ZIP の中に一覧を入れました)</div>' : '<div class="mut">月ごとのフォルダに分けてあります。一覧.csv も入っています</div>') + '<div class="mut">USB と、別の場所の2か所に置いてください。この ZIP は暗号がかかっていません。保管に注意してください</div></div><div class="row"><button class="btn" id="dNo">閉じる</button></div>').querySelector('#dNo').onclick = closeDlg;
  } catch (e) {
    try { if (w) await w.abort(); } catch (x) { }
    closeDlg(); zipBusy = false; toast(e.message === 'cancel' ? 'やめました(保存したファイルは消えます)' : 'ZIP を作れませんでした: ' + (e.message || e));
  }
}
