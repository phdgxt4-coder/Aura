/* Aura - performance core
   Picks the quality tier for this device and watches real frame cost so the
   optional decoration can switch itself off on a slow phone. No UI in here.

   ?quality=high | balanced | low  overrides the automatic choice. */
var AuraPerf = (function () {
  'use strict';
  var q = (location.search.match(/[?&]quality=(high|balanced|low)/) || [])[1];
  var cores = navigator.hardwareConcurrency || 4;
  var mem = navigator.deviceMemory || 4;
  var conn = navigator.connection || {};
  var smallScreen = Math.min(screen.width || 9999, screen.height || 9999) <= 820;
  var touchOnly = matchMedia('(hover:none)').matches || ('ontouchstart' in window);
  var tier = q || (conn.saveData || cores <= 4 || mem <= 2 ? 'low'
    : (smallScreen || touchOnly || cores <= 6) ? 'balanced' : 'high');

  var api = {
    tier: tier,
    lite: tier !== 'high',
    /* 0 = uncapped (every frame), otherwise the minimum gap between canvas frames */
    frameMs: tier === 'high' ? 0 : (tier === 'low' ? 40 : 32),
    dprCap: tier === 'high' ? 2 : (tier === 'low' ? 1.25 : 1.5),
    heavy: false,
    idle: function (fn, ms) {
      return (window.requestIdleCallback || function (f) { return setTimeout(f, 1); })(fn, { timeout: ms || 2000 });
    }
  };

  /* Frame watchdog: only armed once something is actually playing. If the device
     cannot hold roughly 40fps, drop the optional layers for the rest of the session. */
  var armed = false;
  api.watch = function () {
    if (armed || api.heavy) return;
    armed = true;
    var t0 = 0, last = 0, n = 0, sum = 0, worst = 0;
    function tick(now) {
      if (!last) { last = now; t0 = now; }
      var d = now - last; last = now;
      if (n++ > 8) { sum += d; if (d > worst) worst = d; }
      if (now - t0 < 2200) { requestAnimationFrame(tick); return; }
      var avg = sum / Math.max(1, n - 9);
      if (avg > 26 || worst > 90) api.degrade('frames');
    }
    requestAnimationFrame(tick);
  };

  api.degrade = function (reason) {
    if (api.heavy) return;
    api.heavy = true;
    document.documentElement.classList.add('perf-low');
    try { document.dispatchEvent(new CustomEvent('aura:degrade', { detail: { reason: reason } })); } catch (e) {}
  };

  return api;
})();

;
/* Aura - DOM handles and app state
   Element lookups, quality tier and the shared mutable state every module reads. */
const $ = id => document.getElementById(id);
let videoEl = $('videoEl');
/* Every handler the engine attaches to the media element is recorded here so the
   platform bridge can clone the element and replay them on the clone. */
window.__auraMediaListeners = [];
function listenMedia(type, fn, opts) {
  window.__auraMediaListeners.push([type, fn, opts]);
  videoEl.addEventListener(type, fn, opts);
}
const coverImg = $('coverImg');
const albumDisk = $('albumDisk');
const stageWrap = $('stageWrap');
const playerCard = $('playerCard');
const visualCanvas = $('visualCanvas');
const auroraCanvas = $('auroraCanvas');
const spectrumWrap = $('spectrumWrap');
const lyricsOverlay = $('lyricsOverlay');
const lyricsLine = $('lyricsLine');
const progressBar = $('progressBar');
const progressFill = $('progressFill');
const loading = $('loading');
const playlistEl = $('playlist');
const emptyState = $('emptyState');
const miniPlayer = $('miniPlayer');
/* Quality tier comes from core/perf.js: phones get the balanced tier by default
   (30fps canvas, 1.5x pixel cap, fewer particles) and ?quality=high overrides it. */
const LITE = AuraPerf.lite;
if (LITE) document.documentElement.classList.add('lite');
const FRAME_MS = AuraPerf.frameMs;
let _lwIdx = -1, _lwWord = -1, _hasTFor = null, _hasT = false, _prect = null, _seekRaf = 0, _seekV = 0, _lastSec = -1, colorsDirty = true;

let playlist = [];
let currentIndex = -1;
let isPlaying = false;
let isShuffle = false;
let repeatMode = 0;
let currentMode = 'audio';
let lyricsData = [];
let currentLyricIdx = -1;
let audioCtx = null;
let analyser = null;
let dataArray = null;
let sourceNode = null;
let rafId = null;
let particles = [];
let dominantColors = [[124,140,255],[192,132,252]];
let smoothedBass = 0, smoothedMid = 0;
let animIntensity = 0;

;
/* Aura - Storage
   IndexedDB for media files, localStorage for preferences. Every call degrades to "nothing persists" instead of throwing. */
/* ============== Storage: IndexedDB (files) + localStorage (prefs) ==============
   Every call here is wrapped so a blocked/unavailable/corrupted store degrades to
   "nothing persists this session" instead of breaking playback. */
const DB_NAME = 'auraPlayerDB';
const DB_VERSION = 1;
const STORE_NAME = 'tracks';
const PREFS_KEY = 'aura_prefs_v1';
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(function(resolve) {
    if (!window.indexedDB) return resolve(null);
    var req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (e) { return resolve(null); }
    req.onupgradeneeded = function() {
      var db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = function() { resolve(req.result); };
    req.onerror = function() { resolve(null); };
    req.onblocked = function() { resolve(null); };
  });
  return dbPromise;
}

let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistLibrary, 600); // debounce: don't hammer IndexedDB per keystroke/edit
}

let persisting = false, persistAgain = false;
function persistLibrary() {
  if (persisting) { persistAgain = true; return; }
  persisting = true;
  openDB().then(function(db) {
    var done = function() { persisting = false; if (persistAgain) { persistAgain = false; schedulePersist(); } };
    if (!db) { done(); return; }
    try {
      var tx = db.transaction(STORE_NAME, 'readwrite'), st = tx.objectStore(STORE_NAME), keep = {};
      playlist.forEach(function(it, order) {
        if (!(it.file instanceof Blob)) return;
        var cf = it.coverFile instanceof Blob ? it.coverFile : null, lr = it.lyricsRaw || '', tf = it.thumbFile instanceof Blob ? it.thumbFile : null;
        if (it._id == null) {
          st.add({ order: order, name: it.name, isVideo: it.isVideo, file: it.file, coverFile: cf, thumbFile: tf, lyricsRaw: lr })
            .onsuccess = function(e) { it._id = e.target.result; keep[it._id] = 1; };
        } else {
          keep[it._id] = 1;
          st.get(it._id).onsuccess = function(e) {
            var r = e.target.result;
            if (!r) { it._id = null; return; }
            if (r.order !== order || r.name !== it.name || r.lyricsRaw !== lr || it._cdirty) {
              r.order = order; r.name = it.name; r.lyricsRaw = lr; r.coverFile = cf; r.thumbFile = tf; it._cdirty = false;
              st.put(r);
            }
          };
        }
      });
      if (st.getAllKeys) st.getAllKeys().onsuccess = function(e) {
        e.target.result.forEach(function(k) { if (!keep[k]) st.delete(k); });
      };
      tx.oncomplete = done; tx.onerror = done; tx.onabort = done;
    } catch (e) { done(); }
  });
}

function hydrateLibrary() {
  return openDB().then(function(db) {
    if (!db) return;
    return new Promise(function(resolve) {
      try {
        var tx = db.transaction(STORE_NAME, 'readonly');
        var req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = function() {
          try {
            var rows = (req.result || []).slice().sort(function(a, b) { return a.order - b.order; });
            playlist = rows.filter(function(r) { return r && r.file instanceof Blob; }).map(function(r) {
              var coverUrl = r.coverFile instanceof Blob ? URL.createObjectURL(r.coverFile) : null;
              return {
                _id: r.id,
                name: r.name || 'بدون اسم',
                url: URL.createObjectURL(r.file),
                file: r.file,
                isVideo: !!r.isVideo,
                cover: coverUrl,
                thumb: r.thumbFile instanceof Blob ? URL.createObjectURL(r.thumbFile) : null,
                thumbFile: r.thumbFile instanceof Blob ? r.thumbFile : null,
                coverFile: r.coverFile instanceof Blob ? r.coverFile : null,
                lyrics: parseLRC(r.lyricsRaw || ''),
                lyricsRaw: r.lyricsRaw || ''
              };
            });
          } catch (e) { playlist = []; } // corrupted row shape — start clean instead of crashing
          resolve();
        };
        req.onerror = function() { resolve(); };
      } catch (e) { resolve(); }
    });
  }).catch(function() {});
}

let prefsTimer = null;
function savePrefsDebounced() {
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(savePrefs, 300);
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      volume: videoEl.volume, shuffle: isShuffle, repeat: repeatMode, mode: currentMode
    }));
  } catch (e) {}
}

function loadPrefs() {
  try {
    var raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return null;
    var p = JSON.parse(raw);
    return (p && typeof p === 'object') ? p : null;
  } catch (e) { return null; } // corrupted JSON — fall back to defaults rather than throw
}

;
/* Aura - user data
   Favourites, play counts, listening time, recent history and preferences that
   are not playback state. localStorage only, and every read degrades to an
   empty object so a blocked store never breaks playback. */
var AuraData = (function () {
  'use strict';
  var KEY = 'aura_data_v1';
  var mem = null;

  function blank() { return { fav: {}, plays: {}, recent: [], seconds: 0, settings: {} }; }
  function read() {
    if (mem) return mem;
    try { mem = JSON.parse(localStorage.getItem(KEY) || 'null') || blank(); } catch (e) { mem = blank(); }
    ['fav', 'plays', 'settings'].forEach(function (k) { if (!mem[k] || typeof mem[k] !== 'object') mem[k] = {}; });
    if (!Array.isArray(mem.recent)) mem.recent = [];
    if (typeof mem.seconds !== 'number') mem.seconds = 0;
    return mem;
  }
  var t = null;
  function save() {
    clearTimeout(t);
    t = setTimeout(function () {
      try { localStorage.setItem(KEY, JSON.stringify(read())); } catch (e) {}
    }, 250);
  }
  function key(it) {
    if (!it) return '';
    if (it._id != null) return 'id:' + it._id;
    if (it.native && it.nativeId) return 'nat:' + it.nativeId;
    return 'name:' + (it.name || '');
  }

  return {
    key: key,
    isFav: function (it) { return !!read().fav[key(it)]; },
    toggleFav: function (it) {
      var d = read(), k = key(it);
      if (d.fav[k]) delete d.fav[k]; else d.fav[k] = { name: it.name, at: Date.now() };
      save();
      return !!d.fav[k];
    },
    markPlay: function (it) {
      var d = read(), k = key(it);
      if (!k) return;
      var p = d.plays[k] || { name: it.name, count: 0 };
      p.name = it.name; p.count++; p.at = Date.now();
      d.plays[k] = p;
      d.recent = [k].concat(d.recent.filter(function (x) { return x !== k; })).slice(0, 60);
      save();
    },
    addSeconds: function (s) { read().seconds += s; save(); },
    stats: function () {
      var d = read();
      var top = Object.keys(d.plays).map(function (k) { return Object.assign({ key: k }, d.plays[k]); })
        .sort(function (a, b) { return b.count - a.count; }).slice(0, 10);
      return { seconds: d.seconds, plays: Object.keys(d.plays).length, top: top };
    },
    recentKeys: function () { return read().recent.slice(); },
    setting: function (k, def) { var v = read().settings[k]; return v === undefined ? def : v; },
    setSetting: function (k, v) { read().settings[k] = v; save(); },
    exportJSON: function () { return JSON.stringify(read()); },
    importJSON: function (raw) {
      var p = JSON.parse(raw);
      if (!p || typeof p !== 'object') throw new Error('bad file');
      mem = Object.assign(blank(), p);
      save();
      return true;
    },
    reset: function () { mem = blank(); try { localStorage.removeItem(KEY); } catch (e) {} },
    flush: save
  };
})();

;
/* Aura - Utilities
   Time formatting, escaping, safe image URLs, play icons and mode switching. */
function formatTime(s) {
  if (!isFinite(s)) return '0:00';
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}

function updatePlayIcons() {
  var playing = isPlaying;
  $('icPlay').style.display = playing ? 'none' : 'block';
  $('icPause').style.display = playing ? 'block' : 'none';
  $('miniIcPlay').style.display = playing ? 'none' : 'block';
  $('miniIcPause').style.display = playing ? 'block' : 'none';
  albumDisk.classList.toggle('spinning', playing && currentMode === 'audio');
  playerCard.classList.toggle('playing', playing);
  document.body.classList.toggle('is-playing', playing);
}



function setMode(mode) {
  currentMode = mode;
  $('tabAudio').classList.toggle('active', mode === 'audio');
  $('tabVideo').classList.toggle('active', mode === 'video');
  stageWrap.classList.toggle('music', mode === 'audio');
  stageWrap.classList.toggle('cinema', mode === 'video');
  $('lyricsActions').style.display = mode === 'audio' ? 'flex' : 'none';
  renderPlaylist();
  if (currentIndex >= 0) {
    const item = playlist[currentIndex];
    if ((mode === 'audio' && item.isVideo) || (mode === 'video' && !item.isVideo)) {
      stopMedia(); currentIndex = -1; resetUI();
    }
  }
  resizeCanvases();
  savePrefs();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

/** Only allow safe image URLs (blob, data:image, http(s), relative). Blocks javascript: etc. */
function safeImgSrc(u) {
  if (!u || typeof u !== 'string') return '';
  var s = u.trim();
  if (/^(blob:|data:image\/|https?:\/\/|\/)/i.test(s)) return s.replace(/"/g, '%22');
  return '';
}

;
/* Aura - Audio graph
   One AudioContext plus analyser fed from the media element. */
function initAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.78;
  dataArray = new Uint8Array(analyser.frequencyBinCount);
  try {
    sourceNode = audioCtx.createMediaElementSource(videoEl);
    sourceNode.connect(analyser);
    window.__boost=audioCtx.createGain();analyser.connect(window.__boost);window.__boost.connect(audioCtx.destination);
  } catch(e) {}
}

function getFreqData() {
  if (!analyser || !dataArray) return null;
  analyser.getByteFrequencyData(dataArray);
  return dataArray;
}

;
/* Aura - equaliser
   Three bands on the existing audio graph. The player already routes the media
   element through analyser -> gain -> destination, so the filters slot in
   between the analyser and the gain node. Values are in dB, -8..+8. */
(function () {
  'use strict';
  var BANDS = [
    { f: 90, type: 'lowshelf' },
    { f: 1200, type: 'peaking' },
    { f: 6000, type: 'highshelf' }
  ];
  var filters = [];
  var ready = false;

  function build() {
    if (ready || !audioCtx || !analyser) return;
    var node = analyser;
    BANDS.forEach(function (b, i) {
      var f = audioCtx.createBiquadFilter();
      f.type = b.type;
      f.frequency.value = b.f;
      f.Q.value = 0.9;
      f.gain.value = +AuraData.setting('eq' + i, 0) || 0;
      node.connect(f);
      node = f;
      filters[i] = f;
    });
    node.connect(window.__boost || audioCtx.destination);
    ready = true;
  }

  var _init = initAudio;
  initAudio = function () {
    var had = !!audioCtx;
    _init.apply(this, arguments);
    if (had || ready) return;
    /* the original graph already connected analyser -> boost, so rebuild the
       chain by disconnecting that one edge first */
    try { analyser.disconnect(window.__boost || audioCtx.destination); } catch (e) {}
    build();
  };

  window.AuraEQ = {
    bands: BANDS.map(function (b) { return b.f; }),
    get: function (i) { return +AuraData.setting('eq' + i, 0) || 0; },
    set: function (i, db) {
      var v = Math.max(-8, Math.min(8, +db || 0));
      AuraData.setSetting('eq' + i, v);
      if (filters[i]) { try { filters[i].gain.value = v; } catch (e) {} }
      return v;
    },
    reset: function () { for (var i = 0; i < BANDS.length; i++) this.set(i, 0); }
  };
})();

;
/* Aura - Lyrics engine
   LRC / enhanced-LRC parser, line lookup and per-word karaoke state. */
function parseLRC(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const META = /\[(?:ti|ar|al|au|by|re|ve|length|offset|la|id|tool|total|#)\s*:[^\]]*\]/gi;
  const STAMPS = /^\s*((?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*)+)/;
  const STAMP = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const WTAG = /<(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?>/;
  const toSec = (m, s, f) => (+m) * 60 + (+s) + (f ? +('0.' + f) : 0);
  const om = raw.match(/\[offset\s*:\s*(-?\d+)\s*\]/i);
  const offset = om ? (+om[1]) / 1000 : 0;
  const result = [];
  raw.split(/\r?\n/).forEach(function (line0) {
    // drop metadata tags and invisible bidi marks that break matching on pasted RTL text
    let line = line0.replace(META, '').replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
    if (!line.trim()) return;
    const stamps = [];
    const sm = line.match(STAMPS);
    if (sm) {
      let m;
      STAMP.lastIndex = 0;
      while ((m = STAMP.exec(sm[1])) !== null) stamps.push(toSec(m[1], m[2], m[3]) - offset);
      line = line.slice(sm[0].length);
    }
    // enhanced LRC: <mm:ss.xx>word<mm:ss.xx>word  (split keeps the 3 captured groups of every tag)
    const parts = line.split(new RegExp(WTAG.source));
    const words = [], wt = [];
    let end = null, tagged = false;
    const pushText = function (txt, t, tNext) {
      const toks = txt.split(/\s+/).filter(Boolean);
      toks.forEach(function (tok, i) {
        words.push(tok);
        wt.push(t == null ? null : (tNext != null && tNext > t ? t + (tNext - t) * i / toks.length : t + i * 0.2));
      });
    };
    if (parts.length === 1) {
      pushText(line, null, null);
    } else {
      tagged = true;
      const tags = [];
      for (let k = 1; k + 3 < parts.length; k += 4) {
        tags.push({ t: toSec(parts[k], parts[k + 1], parts[k + 2]) - offset, txt: parts[k + 3] || '' });
      }
      if (parts[0].trim() && tags.length) pushText(parts[0], stamps.length ? stamps[0] : tags[0].t, tags[0].t);
      tags.forEach(function (g, i) {
        if (!g.txt.trim()) { if (i === tags.length - 1) end = g.t; return; }
        pushText(g.txt, g.t, i + 1 < tags.length ? tags[i + 1].t : null);
      });
    }
    if (!words.length) return;
    const hasWt = tagged && wt.every(function (x) { return x != null; });
    const content = words.join(' ');
    const base = stamps.length ? stamps : (hasWt ? [wt[0]] : []);
    if (base.length) {
      base.forEach(function (st, i) {
        const own = hasWt && i === 0;
        result.push({ time: st, text: content, words: words.slice(), wt: own ? wt.slice() : null, end: own ? end : null });
      });
    } else {
      result.push({ time: -1, text: content, words: words, wt: null, end: null });
    }
  });
  return result.sort((a, b) => a.time - b.time);
}

function setLyrics(raw) {
  lyricsData = parseLRC(raw || '');
  currentLyricIdx = -1;
  if (currentIndex >= 0) {
    playlist[currentIndex].lyrics = lyricsData;
    playlist[currentIndex].lyricsRaw = raw || '';
  }
  if (!lyricsData.length) {
    lyricsOverlay.classList.remove('has-lyrics');
    lyricsLine.textContent = '';
  } else {
    lyricsOverlay.classList.add('has-lyrics');
    showLyric(0);
  }
  renderPlaylist();
  schedulePersist();
}

function showLyric(idx) {
  if (idx < 0 || idx >= lyricsData.length || idx === currentLyricIdx) return;
  currentLyricIdx = idx;
  _lwIdx = -1;
  const line = lyricsData[idx];
  lyricsLine.innerHTML = line.words.map((w, i) =>
    '<span class="word" data-i="' + i + '">' + escapeHtml(w) + '</span>'
  ).join(' ');
  lyricsLine.classList.add('active');
}

function updateLyrics(time) {
  if (!lyricsData.length) return;
  if (lyricsData !== _hasTFor) { _hasTFor = lyricsData; _hasT = lyricsData.some(l => l.time >= 0); }
  if (!_hasT) return;
  let idx = -1;
  for (let i = 0; i < lyricsData.length; i++) {
    if (lyricsData[i].time >= 0 && lyricsData[i].time <= time + 0.12) idx = i;
    else if (lyricsData[i].time > time) break;
  }
  if (idx >= 0) {
    showLyric(idx);
    const line = lyricsData[idx];
    let activeWord = -1;
    if (line.wt) { // real per-word timing from enhanced LRC
      for (let i = 0; i < line.wt.length; i++) { if (line.wt[i] <= time + 0.03) activeWord = i; else break; }
    } else {
      const nextT = lyricsData[idx + 1] ? lyricsData[idx + 1].time : (line.time + 4);
      const progress = Math.min(1, (time - line.time) / Math.max(0.5, nextT - line.time));
      activeWord = Math.floor(progress * line.words.length);
    }
    if (idx !== _lwIdx || activeWord !== _lwWord) {
      _lwIdx = idx; _lwWord = activeWord;
      lyricsLine.querySelectorAll('.word').forEach((el, i) => {
        el.classList.toggle('sung', i <= activeWord);
      });
    }
  }
}

;
/* Aura - media library
   One shape, two providers:

     browser : files the user picks. They become Blobs, get object URLs and are
               stored in IndexedDB so they survive a reload.
     native  : an Android wrapper that scans the device (window.AuraNative).
               It hands back plain items with a playable url. Nothing is copied
               into IndexedDB because the scan is cheap to repeat on launch.

   Native contract (see docs/APK.md):
     window.AuraNative.listMedia() -> JSON string or object
       { audio: [ {id,title,artist,album,duration,url,cover} ],
         video: [ {id,title,artist,duration,url,cover} ] }
     window.AuraNative.canRead()     -> bool (optional: permission already granted)
     window.AuraNative.requestRead() -> Promise<bool> (optional)
*/
var AuraLibrary = (function () {
  'use strict';

  function bridge() { return window.AuraNative || null; }
  function hasNative() { var b = bridge(); return !!(b && typeof b.listMedia === 'function'); }

  function parse(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') { try { return JSON.parse(raw); } catch (e) { return null; } }
    return raw;
  }

  function item(o, isVideo) {
    if (!o || !o.url) return null;
    return {
      name: String(o.title || o.name || (isVideo ? 'فيديو' : 'أغنية')),
      artist: String(o.artist || ''),
      album: String(o.album || ''),
      url: String(o.url),
      file: null,
      isVideo: !!isVideo,
      cover: o.cover || null,
      thumb: o.cover || null,
      duration: +o.duration || 0,
      lyrics: [],
      lyricsRaw: '',
      native: true,
      nativeId: String(o.id || o.url),
      _id: null
    };
  }

  /* Merge the device scan into the playlist without touching local files. */
  function merge(items) {
    var current = playlist[currentIndex] || null;
    var keep = playlist.filter(function (it) { return !it.native; });
    playlist = keep.concat(items);
    currentIndex = current ? playlist.indexOf(current) : -1;
    renderPlaylist();
    return items.length;
  }

  function scan() {
    var b = bridge();
    if (!b || typeof b.listMedia !== 'function') return Promise.resolve(0);
    var ready = true;
    try {
      if (typeof b.canRead === 'function' && !b.canRead() && typeof b.requestRead === 'function') {
        ready = Promise.resolve(b.requestRead());
      }
    } catch (e) { ready = true; }
    return Promise.resolve(ready).then(function (ok) {
      if (ok === false) {
        try { if (window.toast) window.toast('من غير إذن الوصول للملفات مش هقدر أعرض مكتبة الجهاز'); } catch (e) {}
        return 0;
      }
      var data = parse(b.listMedia());
      if (!data) return 0;
      var items = [];
      (data.audio || []).forEach(function (o) { var it = item(o, false); if (it) items.push(it); });
      (data.video || []).forEach(function (o) { var it = item(o, true); if (it) items.push(it); });
      return merge(items);
    }).catch(function () { return 0; });
  }

  return { hasNative: hasNative, scan: scan, refresh: scan };
})();

function mediaKind(f) {
  var t = f.type || '', n = (f.name || '').toLowerCase();
  if (/^audio\//.test(t)) return 'audio';
  if (/^video\//.test(t)) return 'video';
  if (/\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|wma|aiff?|amr|weba)$/.test(n)) return 'audio';
  if (/\.(mp4|m4v|mov|webm|mkv|avi|3gp|ogv)$/.test(n)) return 'video';
  return '';
}

function addFiles(files) {
  var items = [];
  files.forEach(function (f) {
    var k = mediaKind(f); if (!k) return;
    items.push({
      name: f.name.replace(/\.[^/.]+$/, ''),
      artist: '',
      url: URL.createObjectURL(f),
      file: f,
      isVideo: k === 'video',
      cover: null, coverFile: null, lyrics: [], lyricsRaw: '', _id: null
    });
  });
  if (!items.length) return;
  var shouldAutoplay = currentIndex < 0;
  playlist = playlist.concat(items);
  renderPlaylist();
  if (shouldAutoplay) {
    var i = playlist.findIndex(function (p) {
      return currentMode === 'audio' ? !p.isVideo : p.isVideo;
    });
    if (i >= 0) playIndex(i);
  }
  schedulePersist();
}

;
/* Aura - Playback engine
   Play/pause, next/previous, seeking, media events and the progress bar. */
function defaultCover() {
  const c1 = dominantColors[0], c2 = dominantColors[1];
  return 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400">' +
    '<defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">' +
    '<stop offset="0%" stop-color="rgb(' + c1.join(',') + ')"/>' +
    '<stop offset="100%" stop-color="rgb(' + c2.join(',') + ')"/>' +
    '</linearGradient></defs>' +
    '<rect width="400" height="400" fill="url(#g)"/>' +
    '<circle cx="200" cy="200" r="60" fill="rgba(0,0,0,.2)"/>' +
    '<circle cx="200" cy="200" r="25" fill="rgba(0,0,0,.35)"/></svg>'
  );
}

function playIndex(index) {
  if (index < 0 || index >= playlist.length) return;
  const item = playlist[index];
  if ((currentMode === 'audio' && item.isVideo) || (currentMode === 'video' && !item.isVideo))
    setMode(item.isVideo ? 'video' : 'audio');
  currentIndex = index;
  loading.classList.add('show');
  initAudio();
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
  videoEl.preload = item.isVideo ? 'metadata' : 'auto';
  videoEl.src = item.url; // setting src already starts loading; the extra load() restarted it twice
  $('trackTitle').textContent = item.name;
  $('trackMeta').textContent = item.isVideo ? 'فيديو' : 'صوت';
  $('miniTitle').textContent = item.name;
  $('miniSub').textContent = item.isVideo ? 'فيديو' : 'صوت';
  miniPlayer.classList.add('show');
  const cover = safeImgSrc(item.cover) || defaultCover();
  const thumb = safeImgSrc(item.thumb) || cover;
  coverImg.src = cover;
  coverImg.alt = item.name ? ('غلاف: ' + item.name) : 'غلاف الأغنية';
  $('miniCover').src = thumb;
  coverImg.onload = function() { if (item.cover) extractColors(coverImg); };

  lyricsData = item.lyrics || [];
  currentLyricIdx = -1;
  if (lyricsData.length) {
    lyricsOverlay.classList.add('has-lyrics');
    showLyric(0);
  } else {
    lyricsOverlay.classList.remove('has-lyrics');
    lyricsLine.textContent = '';
  }
  markActive();
  videoEl.onloadedmetadata = function() {
    loading.classList.remove('show');
    $('durTime').textContent = formatTime(videoEl.duration);
    videoEl.play().then(function() {
      isPlaying = true;
      updatePlayIcons();
    }).catch(function() {
      isPlaying = false;
      updatePlayIcons();
    });
  };
  videoEl.onerror = function() {
    loading.classList.remove('show');
    $('trackMeta').textContent = '—';
  };
}

function togglePlay() {
  if (currentIndex < 0) {
    const idx = playlist.findIndex(function(p) {
      return currentMode === 'audio' ? !p.isVideo : p.isVideo;
    });
    if (idx >= 0) playIndex(idx);
    return;
  }
  if (!videoEl.paused) {
    videoEl.pause();
  } else {
    initAudio();
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(function(){});
    videoEl.play().catch(function() {});
  }
  // isPlaying is driven by the play/pause events to avoid race
  updatePlayIcons();
}


function nextTrack() {
  const cands = playlist.map(function(p,i){return {p:p,i:i};})
    .filter(function(c){return currentMode === 'audio' ? !c.p.isVideo : c.p.isVideo;});
  if (!cands.length) return;
  var next;
  if (isShuffle) next = cands[Math.floor(Math.random()*cands.length)].i;
  else {
    var pos = cands.findIndex(function(c){return c.i === currentIndex;});
    if (pos < 0) next = cands[0].i;
    else if (pos + 1 < cands.length) next = cands[pos+1].i;
    else if (repeatMode === 1) next = cands[0].i;
    else return;
  }
  playIndex(next);
}

function prevTrack() {
  if (videoEl.currentTime > 3) { videoEl.currentTime = 0; return; }
  var cands = playlist.map(function(p,i){return {p:p,i:i};})
    .filter(function(c){return currentMode === 'audio' ? !c.p.isVideo : c.p.isVideo;});
  if (!cands.length) return;
  var pos = cands.findIndex(function(c){return c.i === currentIndex;});
  playIndex(cands[pos <= 0 ? cands.length-1 : pos-1].i);
}

var audioIdleTm = 0;
listenMedia('timeupdate', function() {
  if (!videoEl.duration || !isFinite(videoEl.duration)) return;
  var t = videoEl.currentTime, d = videoEl.duration, pct = t / d * 100;
  // Prefer transform-driven progress (premium layer). Keep width as fallback for non-premium paths.
  if (window.__setProgress) window.__setProgress(t / d);
  else progressFill.style.width = pct + '%';
  progressBar.setAttribute('aria-valuenow', Math.round(pct));
  progressBar.setAttribute('aria-valuetext', formatTime(t) + ' / ' + formatTime(d));
  var sNow = t | 0;
  if (sNow !== _lastSec) { _lastSec = sNow; $('curTime').textContent = formatTime(t); }
  if (currentMode === 'audio') updateLyrics(t);
});
listenMedia('ended', function() {
  if (repeatMode === 2) { videoEl.currentTime = 0; videoEl.play().catch(function(){}); }
  else nextTrack();
});
listenMedia('play', function() {
  isPlaying = true; updatePlayIcons(); startLoop();
  clearTimeout(audioIdleTm);
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(function() {});
});
listenMedia('pause', function() {
  isPlaying = false; updatePlayIcons();
  clearTimeout(audioIdleTm);
  audioIdleTm = setTimeout(function() {
    if (videoEl.paused && audioCtx && audioCtx.state === 'running') audioCtx.suspend().catch(function() {});
  }, 45000);
});


var dragging = false;
progressBar.addEventListener('pointerdown', function(e) {
  dragging = true;
  _prect = progressBar.getBoundingClientRect(); // cached once per drag: no layout read per move
  progressBar.classList.add('dragging');
  seek(e);
  progressBar.setPointerCapture(e.pointerId);
});
progressBar.addEventListener('pointermove', function(e) { if (dragging) seek(e); }, { passive: true });
function endDrag() { dragging = false; _prect = null; progressBar.classList.remove('dragging'); }
progressBar.addEventListener('pointerup', endDrag);
progressBar.addEventListener('pointercancel', endDrag);
function seek(e) {
  if (!videoEl.duration) return;
  var rect = _prect || progressBar.getBoundingClientRect();
  var pct = (e.clientX - rect.left) / rect.width;
  if (document.dir === 'rtl') pct = 1 - pct;
  _seekV = Math.max(0, Math.min(1, pct)) * videoEl.duration;
  if (!_seekRaf) _seekRaf = requestAnimationFrame(function() { _seekRaf = 0; videoEl.currentTime = _seekV; }); // one decoder seek per frame
}
progressBar.addEventListener('keydown', function(e) {
  if (!videoEl.duration) return;
  var step = e.shiftKey ? 10 : 5;
  if (e.code === 'ArrowRight' || e.code === 'ArrowUp') {
    e.preventDefault();
    videoEl.currentTime = Math.min(videoEl.duration, videoEl.currentTime + step);
  } else if (e.code === 'ArrowLeft' || e.code === 'ArrowDown') {
    e.preventDefault();
    videoEl.currentTime = Math.max(0, videoEl.currentTime - step);
  } else if (e.code === 'Home') {
    e.preventDefault(); videoEl.currentTime = 0;
  } else if (e.code === 'End') {
    e.preventDefault(); videoEl.currentTime = videoEl.duration;
  }
});


$('btnPlay').addEventListener('click', function(e) { ripple(e); togglePlay(); });
$('miniPlay').addEventListener('click', togglePlay);
$('btnNext').addEventListener('click', function(e) { ripple(e); nextTrack(); });
$('miniNext').addEventListener('click', nextTrack);
$('btnPrev').addEventListener('click', function(e) { ripple(e); prevTrack(); });
$('miniPrev').addEventListener('click', prevTrack);
$('btnShuffle').addEventListener('click', function() {
  isShuffle = !isShuffle;
  this.classList.toggle('active', isShuffle);
  this.setAttribute('aria-pressed', String(isShuffle));
  savePrefs();
});
$('btnRepeat').addEventListener('click', function() {
  repeatMode = (repeatMode + 1) % 3;
  this.classList.toggle('active', repeatMode > 0);
  var label = ['تكرار: متوقف','تكرار: الكل','تكرار: واحد'][repeatMode];
  this.title = label;
  this.setAttribute('aria-label', label);
  this.setAttribute('aria-pressed', String(repeatMode > 0));
  savePrefs();
});
$('btnMute').addEventListener('click', function() {
  videoEl.muted = !videoEl.muted;
  $('icVol').style.display = videoEl.muted ? 'none' : 'block';
  $('icMute').style.display = videoEl.muted ? 'block' : 'none';
  this.setAttribute('aria-pressed', String(videoEl.muted));
  this.setAttribute('aria-label', videoEl.muted ? 'إلغاء الكتم' : 'كتم الصوت');
});
$('volSlider').addEventListener('input', function() {
  videoEl.volume = $('volSlider').value;
  videoEl.muted = false;
  $('icVol').style.display = 'block';
  $('icMute').style.display = 'none';
  $('btnMute').setAttribute('aria-pressed', 'false');
  savePrefsDebounced();
});
$('tabAudio').addEventListener('click', function() { setMode('audio'); });
$('tabVideo').addEventListener('click', function() { setMode('video'); });

$('btnAdd').addEventListener('click', function() { $('fileInput').click(); });
$('fileInput').addEventListener('change', function(e) {
  addFiles([].slice.call(e.target.files));
  e.target.value = '';
});

;
/* Aura - operating-system integration
   Lock screen / notification controls, the last position, and keeping the
   screen awake while something plays. Every call is guarded, so an old WebView
   without these APIs behaves exactly as it did before. */
(function () {
  'use strict';
  var RESUME_KEY = 'aura_resume_v1';

  /* ---------- media session ---------- */
  function artwork(it) {
    var c = it && (it.thumb || it.cover);
    if (!c || !/^(https?:|data:|blob:)/.test(c)) return [];
    return [{ src: c, sizes: '512x512' }];
  }
  function publish(it) {
    if (!('mediaSession' in navigator) || !window.MediaMetadata) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: (it && it.name) || 'Aura',
        artist: (it && it.artist) || 'Aura',
        album: (it && it.album) || 'Aura',
        artwork: artwork(it)
      });
    } catch (e) {}
  }
  var bound = false;
  function bind() {
    if (bound || !('mediaSession' in navigator)) return;
    bound = true;
    var s = navigator.mediaSession;
    function set(action, fn) { try { s.setActionHandler(action, fn); } catch (e) {} }
    set('play', function () { if (videoEl.paused) togglePlay(); });
    set('pause', function () { if (!videoEl.paused) togglePlay(); });
    set('nexttrack', function () { nextTrack(); });
    set('previoustrack', function () { prevTrack(); });
    set('seekbackward', function (d) { videoEl.currentTime = Math.max(0, videoEl.currentTime - ((d && d.seekOffset) || 10)); });
    set('seekforward', function (d) { videoEl.currentTime = Math.min(videoEl.duration || 0, videoEl.currentTime + ((d && d.seekOffset) || 10)); });
    set('seekto', function (d) { if (d && typeof d.seekTime === 'number') videoEl.currentTime = d.seekTime; });
    set('stop', function () { stopMedia(); });
  }
  function state() {
    if (!('mediaSession' in navigator)) return;
    try { navigator.mediaSession.playbackState = videoEl.paused ? 'paused' : 'playing'; } catch (e) {}
  }
  var _play = playIndex;
  playIndex = function (i) {
    var r = _play(i);
    publish(playlist[i]);
    bind();
    state();
    return r;
  };
  listenMedia('play', function () { state(); wakeLock(true); AuraPerf.watch(); });
  listenMedia('pause', function () { state(); wakeLock(false); save(); });

  /* ---------- screen wake lock ---------- */
  var lock = null;
  function wakeLock(on) {
    if (!navigator.wakeLock) return;
    if (on) {
      if (lock) return;
      navigator.wakeLock.request('screen').then(function (l) {
        lock = l;
        l.addEventListener('release', function () { lock = null; });
      }).catch(function () {});
    } else if (lock) {
      try { lock.release(); } catch (e) {}
      lock = null;
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && !videoEl.paused) wakeLock(true);
  });

  /* ---------- resume where you left off ---------- */
  function save() {
    try {
      var it = playlist[currentIndex];
      if (!it) return;
      localStorage.setItem(RESUME_KEY, JSON.stringify({
        key: it._id != null ? 'id:' + it._id : ('name:' + it.name),
        time: videoEl.currentTime || 0,
        mode: currentMode,
        at: Date.now()
      }));
    } catch (e) {}
  }
  setInterval(function () { if (!videoEl.paused) save(); }, 5000);
  window.addEventListener('pagehide', save);
  document.addEventListener('visibilitychange', function () { if (document.hidden) save(); });

  function restore() {
    var r = null;
    try { r = JSON.parse(localStorage.getItem(RESUME_KEY) || 'null'); } catch (e) { r = null; }
    if (!r || !r.key) return;
    var idx = playlist.findIndex(function (it) {
      return (it._id != null && ('id:' + it._id) === r.key) || ('name:' + it.name) === r.key;
    });
    if (idx < 0) return;
    var it = playlist[idx];
    if (it.isVideo && currentMode !== 'video') setMode('video');
    if (!it.isVideo && currentMode !== 'audio') setMode('audio');
    playIndex(idx);
    if (r.time > 3) {
      var t = r.time;
      listenMedia('loadedmetadata', function () {
        try { videoEl.currentTime = Math.min(t, videoEl.duration || t); } catch (e) {}
      }, { once: true });
    }
    /* never autoplay on launch: browsers block it and it would be rude anyway */
    try { videoEl.pause(); } catch (e) {}
    isPlaying = false;
    updatePlayIcons();
  }
  var _hydrate = hydrateLibrary;
  hydrateLibrary = function () {
    return _hydrate.apply(this, arguments).then(function () {
      setTimeout(restore, 0);
    });
  };
})();

;
/* Aura - Colour theme
   Dominant colours from the cover art drive the CSS custom properties. */
function extractColors(img) {
  try {
    const c = document.createElement('canvas');
    c.width = 40; c.height = 40;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 40, 40);
    const data = ctx.getImageData(0, 0, 40, 40).data;
    const buckets = {};
    for (let i = 0; i < data.length; i += 16) {
      const r = data[i], g = data[i+1], b = data[i+2];
      if (r+g+b < 40 || r+g+b > 720) continue;
      const key = (r>>4)*16 + ',' + (g>>4)*16 + ',' + (b>>4)*16;
      buckets[key] = (buckets[key] || 0) + 1;
    }
    const sorted = Object.entries(buckets).sort((a,b) => b[1]-a[1]);
    if (sorted.length >= 2) {
      dominantColors = sorted.slice(0,2).map(e => e[0].split(',').map(Number));
    } else if (sorted.length === 1) {
      dominantColors = [sorted[0][0].split(',').map(Number), [192,132,252]];
    }
    applyColors();
  } catch(e) {}
}

function applyColors() {
  colorsDirty = true;
  const c1 = dominantColors[0], c2 = dominantColors[1];
  document.documentElement.style.setProperty('--primary', c1.join(','));
  document.documentElement.style.setProperty('--secondary', c2.join(','));
  $('bgBlur').style.background =
    'radial-gradient(ellipse at 30% 20%,rgba(' + c1.join(',') + ',.25),transparent 55%),' +
    'radial-gradient(ellipse at 70% 80%,rgba(' + c2.join(',') + ',.2),transparent 50%)';
}

;
/* Aura - Visualiser
   Canvas spectrum ring, aurora field and particles driven by the analyser. */
const vCtx = visualCanvas.getContext('2d');
const aCtx = auroraCanvas.getContext('2d');
const DPR = Math.min(window.devicePixelRatio || 1, LITE ? 1.5 : 2);
const AS = LITE ? 0.3 : 0.5; // aurora is soft gradients: low-res render is visually identical, ~16x less fill
const BARS = 64, PMAX = 30, K2 = LITE ? 2 : 1;
const A_I = LITE ? 0.1164 : 0.06, A_B = LITE ? 0.2775 : 0.15, A_M = LITE ? 0.2256 : 0.12, A_D = LITE ? 0.8464 : 0.92;
let vw = 1, vh = 1, aw_ = 1, ah_ = 1, lastAW = 0, lastAH = 0;
const bCos = new Float32Array(BARS), bSin = new Float32Array(BARS), bX = new Float32Array(BARS), bY = new Float32Array(BARS);
const bIdx = new Uint16Array(BARS);
for (let i = 0; i < BARS; i++) { const a = (i / BARS) * Math.PI * 2 - Math.PI / 2; bCos[i] = Math.cos(a); bSin[i] = Math.sin(a); }
let bIdxLen = 0, barGrad = [], arcColor = '#fff';
const auroraSprite = [document.createElement('canvas'), document.createElement('canvas')];
auroraSprite.forEach(function(c) { c.width = c.height = 128; });
for (let i = 0; i < PMAX; i++) particles.push({ x: 0, y: 0, vx: 0, vy: 0, life: 0, size: 0 });
let liveP = 0, lastTick = 0, tickN = 0, vDirty = false, specBars = null, specLast = null, specVisible = false;

function rebuildColorCaches() { // runs only when the cover colours change, never per frame
  const c1 = dominantColors[0], c2 = dominantColors[1], cols = [c1, c2];
  barGrad.length = 0;
  for (let q = 0; q <= 8; q++) {
    const v = q / 8, g = vCtx.createLinearGradient(0, 0, 1, 0);
    g.addColorStop(0, 'rgba(' + c1.join(',') + ',' + (0.3 + v * 0.5) + ')');
    g.addColorStop(1, 'rgba(' + c2.join(',') + ',' + (0.6 + v * 0.4) + ')');
    barGrad.push(g);
  }
  arcColor = 'rgb(' + c1.join(',') + ')';
  for (let j = 0; j < 2; j++) {
    const x = auroraSprite[j].getContext('2d'), col = cols[j].join(',');
    x.clearRect(0, 0, 128, 128);
    const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(' + col + ',.12)'); g.addColorStop(0.5, 'rgba(' + col + ',.04)'); g.addColorStop(1, 'rgba(' + col + ',0)');
    x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  }
}

function resizeCanvases() {
  const rect = stageWrap.getBoundingClientRect();
  vw = Math.max(1, Math.round(rect.width));
  vh = Math.max(1, Math.round(rect.height));
  const cw = Math.round(vw * DPR), ch = Math.round(vh * DPR);
  if (visualCanvas.width !== cw || visualCanvas.height !== ch) { visualCanvas.width = cw; visualCanvas.height = ch; }
  vCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
  vCtx.imageSmoothingEnabled = true; vCtx.imageSmoothingQuality = 'high';
  const rad = Math.min(vw, vh) * 0.32;
  for (let i = 0; i < BARS; i++) { bX[i] = vw / 2 + bCos[i] * rad; bY[i] = vh / 2 + bSin[i] * rad; }
  vDirty = false;
  const W = Math.max(1, window.innerWidth), H = Math.max(1, window.innerHeight);
  if (W !== lastAW || Math.abs(H - lastAH) > 150) { // ignore mobile URL-bar height jitter
    lastAW = W; lastAH = H;
    aw_ = Math.max(1, Math.round(W * AS)); ah_ = Math.max(1, Math.round(H * AS));
    auroraCanvas.width = aw_; auroraCanvas.height = ah_;
    aCtx.setTransform(1, 0, 0, 1, 0, 0);
    aCtx.imageSmoothingEnabled = true; aCtx.imageSmoothingQuality = 'high';
  }
}

function initSpectrum() {
  spectrumWrap.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (let i = 0; i < 48; i++) {
    const bar = document.createElement('div');
    bar.className = 'spectrum-bar';
    frag.appendChild(bar);
  }
  spectrumWrap.appendChild(frag);
  specBars = [].slice.call(spectrumWrap.children);
  specLast = new Int16Array(specBars.length).fill(-1);
}

let loopActive = false;
function startLoop() {
  if (loopActive) return;
  loopActive = true;
  rafId = requestAnimationFrame(drawFrame);
}
function stopLoop() {
  loopActive = false;
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
}

function drawFrame(now) {
  if (FRAME_MS && now - lastTick < FRAME_MS - 2) { if (loopActive) rafId = requestAnimationFrame(drawFrame); return; }
  lastTick = now; tickN++;
  if (colorsDirty) { colorsDirty = false; rebuildColorCaches(); }
  const freq = getFreqData();
  animIntensity += ((isPlaying ? 1 : 0) - animIntensity) * A_I;

  if (freq && animIntensity > 0.01) {
    const len = freq.length, bEnd = len * 0.15, mEnd = len * 0.5;
    let bass = 0, mid = 0;
    for (let i = 0; i < len; i++) { if (i < bEnd) bass += freq[i]; else if (i < mEnd) mid += freq[i]; }
    bass /= (bEnd * 255); mid /= (len * 0.35 * 255);
    smoothedBass += (bass - smoothedBass) * A_B;
    smoothedMid += (mid - smoothedMid) * A_M;
  } else { smoothedBass *= A_D; smoothedMid *= A_D; }

  const draw = currentMode === 'audio' && animIntensity > 0.02;
  if (draw || vDirty) { vCtx.clearRect(0, 0, vw, vh); vDirty = draw; }
  if (draw) {
    if (freq && bIdxLen !== freq.length) { bIdxLen = freq.length; for (let i = 0; i < BARS; i++) bIdx[i] = Math.floor(i * bIdxLen / BARS); }
    for (let i = 0; i < BARS; i++) {
      const val = freq ? freq[bIdx[i]] / 255 : 0;
      const bh = (8 + val * 42) * animIntensity;
      // one cached gradient in a rotated/scaled unit space: zero per-frame gradient/string allocation
      vCtx.setTransform(DPR * bCos[i] * bh, DPR * bSin[i] * bh, -DPR * bSin[i], DPR * bCos[i], DPR * bX[i], DPR * bY[i]);
      vCtx.fillStyle = barGrad[(val * 8 + 0.5) | 0];
      vCtx.fillRect(0, -1.25, 1, 2.5);
    }
    vCtx.setTransform(DPR, 0, 0, DPR, 0, 0);
    vCtx.globalAlpha = 0.15 * animIntensity;
    vCtx.beginPath();
    vCtx.arc(vw / 2, vh / 2, Math.min(vw, vh) * 0.32 + 4 + smoothedBass * 12, 0, Math.PI * 2);
    vCtx.strokeStyle = arcColor;
    vCtx.lineWidth = 3 + smoothedBass * 8;
    vCtx.stroke();
    vCtx.globalAlpha = 1;
  }

  if (freq && specBars) {
    const vis = animIntensity > 0.1;
    if (vis !== specVisible) { specVisible = vis; spectrumWrap.classList.toggle('visible', vis); }
    const step = Math.floor(freq.length / specBars.length);
    for (let i = 0; i < specBars.length; i++) {
      const val = freq[i * step] / 255;
      const qn = ((Math.max(5, val * 46 * animIntensity) / 46) * 64 + 0.5) | 0;
      if (qn !== specLast[i]) { specLast[i] = qn; specBars[i].style.transform = 'scaleY(' + (qn / 64).toFixed(3) + ')'; }
    }
  }

  const ak = currentMode === 'video' ? 4 : 2;
  if (tickN % ak === 0) drawAurora(smoothedBass, smoothedMid, ak);
  if (window.__premiumFrame) window.__premiumFrame(smoothedBass, smoothedMid);
  updateParticles(smoothedBass);

  const stillActive = isPlaying || animIntensity > 0.01 || liveP > 0;
  if (stillActive && loopActive) rafId = requestAnimationFrame(drawFrame);
  else { loopActive = false; rafId = null; }
}

function drawAurora(bass, mid, k) {
  k = k || 1;
  const f = 0.08 + (1 - animIntensity) * 0.04, fk = 1 - Math.pow(1 - f, k);
  aCtx.globalAlpha = 1;
  aCtx.fillStyle = 'rgba(6,8,15,' + fk.toFixed(3) + ')';
  aCtx.fillRect(0, 0, aw_, ah_);
  if (animIntensity < 0.02) return;
  const t = performance.now() * 0.0003;
  aCtx.globalAlpha = Math.min(1, animIntensity * (fk / f));
  for (let i = 0; i < 3; i++) {
    const x = aw_ * (0.3 + 0.4 * Math.sin(t + i * 2.1));
    const y = ah_ * (0.3 + 0.3 * Math.cos(t * 0.7 + i * 1.5));
    const r = (120 + bass * 180 + mid * 80) * (0.6 + i * 0.2) * AS;
    aCtx.drawImage(auroraSprite[i % 2], x - r, y - r, r * 2, r * 2);
  }
  aCtx.globalAlpha = 1;
}

function updateParticles(bass) {
  if (currentMode !== 'audio' || animIntensity < 0.05) {
    if (liveP) { for (let i = 0; i < PMAX; i++) particles[i].life = 0; liveP = 0; } // fixes a never-ending idle loop
    return;
  }
  if (liveP < PMAX && Math.random() < bass * 0.3) {
    for (let i = 0; i < PMAX; i++) {
      const p = particles[i];
      if (p.life <= 0) {
        p.x = vw / 2 + (Math.random() - 0.5) * 60; p.y = vh / 2 + (Math.random() - 0.5) * 60;
        p.vx = (Math.random() - 0.5) * 2.5; p.vy = (Math.random() - 0.5) * 2.5 - 1;
        p.life = 1; p.size = 1.5 + Math.random() * 2.5; liveP++; break;
      }
    }
  }
  if (!liveP) return;
  vCtx.fillStyle = arcColor;
  for (let i = 0; i < PMAX; i++) {
    const p = particles[i];
    if (p.life <= 0) continue;
    p.x += p.vx * K2; p.y += p.vy * K2; p.life -= 0.012 * K2; p.vy -= 0.02 * K2;
    if (p.life <= 0) { liveP--; continue; }
    vCtx.globalAlpha = p.life * 0.6;
    vCtx.beginPath();
    vCtx.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2);
    vCtx.fill();
  }
  vCtx.globalAlpha = 1;
  vDirty = true;
}

;
/* Aura - Playlist view
   Renders the queue, keeps the active row in sync and removes items. */
function renderPlaylist() {
  playlistEl.innerHTML = '';
  const filtered = playlist.map((item, idx) => ({item, idx}))
    .filter(({item}) => currentMode === 'audio' ? !item.isVideo : item.isVideo);
  if (!filtered.length) {
    emptyState.style.display = 'flex';
    emptyState.querySelector('span').textContent = 'المكتبة فارغة';
    return;
  }
  emptyState.style.display = 'none';
  let html = '';
  for (let n = 0; n < filtered.length; n++) {
    const item = filtered[n].item, idx = filtered[n].idx, isActive = idx === currentIndex;
    const safeName = escapeHtml(item.name);
    const src = safeImgSrc(item.thumb || item.cover);
    const thumb = src
      ? '<img src="' + src + '" alt="" decoding="async" loading="lazy"/>'
      : (item.isVideo
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z"/></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>');
    html += '<li class="plist-item' + (isActive ? ' active' : '') + (n < 12 ? ' enter' : '') + '" style="--i:' + n + '" role="option" tabindex="0" aria-selected="' + isActive + '">' +
      '<div class="plist-thumb">' + thumb + '</div>' +
      '<div class="plist-meta"><div class="plist-name">' + safeName + '</div>' +
      '<div class="plist-sub"><span>' + (item.isVideo ? 'فيديو' : 'صوت') + '</span>' +
      (item.lyrics && item.lyrics.length ? '<span>· كلمات</span>' : '') +
      '<div class="plist-eq" aria-hidden="true"><span></span><span></span><span></span></div></div></div>' +
      '<button class="plist-remove" data-i="' + idx + '" aria-label="حذف ' + safeName + '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" fill="none" stroke-width="2.2" stroke-linecap="round"/></svg></button></li>';
  }
  playlistEl.innerHTML = html;
  playlistEl.classList.toggle('lp', filtered.length > 40);
  const lis = playlistEl.children;
  for (let n = 0; n < lis.length; n++) lis[n]._i = filtered[n].idx;
}


function markActive() {
  const lis = playlistEl.children;
  for (let n = 0; n < lis.length; n++) {
    const on = lis[n]._i === currentIndex;
    if (lis[n].classList.contains('active') !== on) {
      lis[n].classList.toggle('active', on);
      lis[n].setAttribute('aria-selected', String(on));
    }
  }
}

playlistEl.addEventListener('click', e => {
  const rm = e.target.closest('.plist-remove');
  if (rm) { e.stopPropagation(); removeItem(+rm.getAttribute('data-i')); return; }
  const li = e.target.closest('.plist-item');
  if (li) playIndex(li._i);
});
playlistEl.addEventListener('keydown', e => {
  const li = e.target;
  if (!li.classList || !li.classList.contains('plist-item')) return;
  if (e.code === 'Enter' || e.code === 'Space') { e.preventDefault(); playIndex(li._i); }
});

function removeItem(index) {
  var it = playlist[index];
  if (!it) return;
  try { if (it.url) URL.revokeObjectURL(it.url); } catch (e) {}
  try { if (it.thumb) URL.revokeObjectURL(it.thumb); } catch (e) {}
  try { if (it.cover && String(it.cover).indexOf('blob:') === 0) URL.revokeObjectURL(it.cover); } catch (e) {}
  try { if (it._burl && String(it._burl).indexOf('blob:') === 0) URL.revokeObjectURL(it._burl); } catch (e) {}
  playlist.splice(index, 1);
  if (currentIndex === index) {
    stopMedia(); currentIndex = -1;
    if (playlist.length) {
      const next = Math.min(index, playlist.length - 1);
      if ((currentMode === 'audio' && !playlist[next].isVideo) || (currentMode === 'video' && playlist[next].isVideo))
        playIndex(next);
      else resetUI();
    } else resetUI();
  } else if (currentIndex > index) currentIndex--;
  renderPlaylist();
  schedulePersist();
}

;
/* Aura - Idle UI
   Clears the player chrome and stops the media element. */
function resetUI() {
  $('trackTitle').textContent = '—';
  $('trackMeta').textContent = '';
  $('curTime').textContent = '0:00';
  $('durTime').textContent = '0:00';
  progressFill.style.width = '0%';
  if (window.__setProgress) window.__setProgress(0);
  lyricsLine.textContent = '';
  lyricsOverlay.classList.remove('has-lyrics');
  coverImg.src = '';
  coverImg.alt = 'غلاف الأغنية';
  $('miniTitle').textContent = '—';
  $('miniSub').textContent = '—';
  $('miniCover').src = '';

  miniPlayer.classList.remove('show');
  isPlaying = false;
  updatePlayIcons();
}

function stopMedia() {
  videoEl.pause();
  videoEl.removeAttribute('src');
  videoEl.load();
  isPlaying = false;
  updatePlayIcons();
}

;
/* Aura - Owner mode and upload sheet
   Hidden owner switch plus the mobile-first add-media flow. */
/* ===== Stealth owner mode: hidden way to add local media =====
   Activate: Ctrl+Shift+O (or Cmd+Shift+O)  OR  triple-click the brand logo
   When active: Add button appears + drag-drop accepts files
   Normal users never see any add UI and drag-drop is ignored. */
var ownerMode = false;
function setOwnerMode(on) {
  if (on && !(window.__askOwner && window.__askOwner(function () { setOwnerMode(true); }))) return;
  ownerMode = !!on;
  document.documentElement.classList.toggle('owner-mode', ownerMode);
  try {
    if (typeof window.toast === 'function') window.toast(ownerMode ? 'وضع المالك: مفعّل' : 'وضع المالك: متوقف');
  } catch (e) {}
}
window.__setOwnerMode = setOwnerMode; // console: __setOwnerMode(true)


document.addEventListener('keydown', function(e) {
  if (!(e.ctrlKey || e.metaKey) || !e.shiftKey) return;
  if (e.code === 'KeyO' || e.key === 'O' || e.key === 'o') {
    e.preventDefault();
    setOwnerMode(!ownerMode);
  } else if ((e.code === 'KeyA' || e.key === 'A' || e.key === 'a') && ownerMode) {
    e.preventDefault();
    openUploadSheet();
  }
});

(function() {
  var brand = document.querySelector('.brand');
  if (!brand) return;
  var clicks = 0, t = 0;
  brand.addEventListener('click', function() {
    var now = Date.now();
    if (now - t > 700) clicks = 0;
    t = now; clicks++;
    if (clicks >= 3) { clicks = 0; setOwnerMode(!ownerMode); }
  });
})();

['dragenter','dragover','dragleave','drop'].forEach(function(ev) {
  document.body.addEventListener(ev, function(e) {
    if (!ownerMode) return;
    e.preventDefault(); e.stopPropagation();
  }, { passive: false });
});
document.body.addEventListener('drop', function(e) {
  if (!ownerMode) return;
  e.preventDefault(); e.stopPropagation();
  addFiles([].slice.call(e.dataTransfer.files || []));
});

/* ===== Mobile upload sheet controller ===== */
(function () {
  var modal = $('uploadModal');
  var stepType = $('upStepType'), stepFile = $('upStepFile'), stepMeta = $('upStepMeta');
  var btnNext = $('upNext'), btnSubmit = $('upSubmit'), btnCancel = $('upCancel'), btnClose = $('upClose');
  var pickMedia = $('upPickMedia'), pickCover = $('upPickCover');
  var mediaInput = $('upMediaInput'), coverInput = $('upCoverInput');
  var fileNameEl = $('upFileName'), coverPrev = $('upCoverPrev'), coverImgEl = $('upCoverImg');
  var nameInput = $('upName'), lyricsTA = $('upLyrics'), songExtras = $('upSongExtras');
  var typeAudio = $('upTypeAudio'), typeVideo = $('upTypeVideo');
  var fab = $('upFab');
  var state = { type: null, file: null, cover: null, coverUrl: null };

  function reset() {
    state = { type: null, file: null, cover: null, coverUrl: null };
    typeAudio.classList.remove('selected');
    typeVideo.classList.remove('selected');
    stepType.hidden = false; stepFile.hidden = true; stepMeta.hidden = true;
    btnNext.hidden = false; btnSubmit.hidden = true;
    btnNext.disabled = true;
    fileNameEl.hidden = true; fileNameEl.textContent = '';
    coverPrev.hidden = true; coverImgEl.removeAttribute('src');
    nameInput.value = ''; lyricsTA.value = '';
    mediaInput.value = ''; coverInput.value = '';
    $('upTitle').textContent = 'رفع ملف';
    $('upFileHint').textContent = 'اختر الملف';
  }
  function showStep(which) {
    stepType.hidden = which !== 'type';
    stepFile.hidden = which !== 'file';
    stepMeta.hidden = which !== 'meta';
    btnNext.hidden = which === 'meta';
    btnSubmit.hidden = which !== 'meta';
    if (which === 'type') btnNext.disabled = !state.type;
    if (which === 'file') btnNext.disabled = !state.file;
  }
  function openUploadSheet() {
    if (!ownerMode) { setOwnerMode(true); return; }
    reset();
    modal.classList.add('show');
    try { typeAudio.focus(); } catch (e) {}
  }
  function closeUploadSheet() {
    modal.classList.remove('show');
    if (state.coverUrl) { try { URL.revokeObjectURL(state.coverUrl); } catch (e) {} state.coverUrl = null; }
  }
  window.openUploadSheet = openUploadSheet;

  typeAudio.addEventListener('click', function () {
    state.type = 'audio';
    typeAudio.classList.add('selected'); typeVideo.classList.remove('selected');
    btnNext.disabled = false;
    $('upFileHint').textContent = 'اختر ملف الصوت';
    mediaInput.accept = 'audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus,.wma,.mp4';
    songExtras.hidden = false;
  });
  typeVideo.addEventListener('click', function () {
    state.type = 'video';
    typeVideo.classList.add('selected'); typeAudio.classList.remove('selected');
    btnNext.disabled = false;
    $('upFileHint').textContent = 'اختر ملف الفيديو';
    mediaInput.accept = 'video/*,.mp4,.mov,.webm,.mkv,.m4v';
    songExtras.hidden = true;
  });

  btnNext.addEventListener('click', function () {
    if (!stepType.hidden) {
      if (!state.type) return;
      showStep('file');
      return;
    }
    if (!stepFile.hidden) {
      if (!state.file) return;
      nameInput.value = state.file.name.replace(/\.[^/.]+$/, '');
      showStep('meta');
      try { nameInput.focus(); } catch (e) {}
    }
  });

  pickMedia.addEventListener('click', function () { mediaInput.click(); });
  mediaInput.addEventListener('change', function () {
    var f = mediaInput.files && mediaInput.files[0];
    if (!f) return;
    var mk_ = mediaKind(f), ok = state.type === 'audio' ? !!mk_ : mk_ === 'video';
    if (!ok) {
      try { if (window.toast) window.toast(state.type === 'audio' ? 'اختَر ملف صوت' : 'اختَر ملف فيديو'); } catch (e) {}
      return;
    }
    state.file = f;
    fileNameEl.hidden = false;
    fileNameEl.textContent = f.name;
    btnNext.disabled = false;
  });

  pickCover.addEventListener('click', function () { coverInput.click(); });
  coverInput.addEventListener('change', function () {
    var f = coverInput.files && coverInput.files[0];
    if (!f || f.type.indexOf('image/') !== 0) return;
    if (state.coverUrl) { try { URL.revokeObjectURL(state.coverUrl); } catch (e) {} }
    state.cover = f;
    state.coverUrl = URL.createObjectURL(f);
    coverImgEl.src = state.coverUrl;
    coverPrev.hidden = false;
  });

  btnSubmit.addEventListener('click', function () {
    if (!state.file || !state.type) return;
    var name = (nameInput.value || '').trim() || state.file.name.replace(/\.[^/.]+$/, '');
    var item = {
      name: name,
      url: URL.createObjectURL(state.file),
      file: state.file,
      isVideo: state.type === 'video',
      cover: null, coverFile: null, thumb: null, thumbFile: null,
      lyrics: [], lyricsRaw: '', _id: null
    };
    if (state.type === 'audio') {
      if (state.cover) {
        item.coverFile = state.cover;
        item.cover = state.coverUrl || URL.createObjectURL(state.cover);
        state.coverUrl = null; // ownership transferred
      }
      var raw = (lyricsTA.value || '').trim();
      if (raw) {
        item.lyricsRaw = raw;
        try { item.lyrics = parseLRC(raw); } catch (e) { item.lyrics = []; }
      }
    }
    var shouldAutoplay = currentIndex < 0;
    playlist.push(item);
    renderPlaylist();
    schedulePersist();
    closeUploadSheet();
    try { if (window.toast) window.toast(state.type === 'video' ? 'تم إضافة الفيديو' : 'تم إضافة الأغنية'); } catch (e) {}
    if (shouldAutoplay || (currentMode === 'audio' && !item.isVideo) || (currentMode === 'video' && item.isVideo)) {
      var idx = playlist.length - 1;
      if ((currentMode === 'audio' && !item.isVideo) || (currentMode === 'video' && item.isVideo)) playIndex(idx);
    }
  });

  btnCancel.addEventListener('click', closeUploadSheet);
  btnClose.addEventListener('click', closeUploadSheet);
  modal.addEventListener('click', function (e) { if (e.target === modal) closeUploadSheet(); });

  if (fab) {
    fab.addEventListener('click', function () { openUploadSheet(); });
  }

  // When owner mode turns on, FAB becomes visible via CSS; also rewire old Add button
  var oldSet = setOwnerMode;
  setOwnerMode = function (on) {
    oldSet(on);
    ownerMode = document.documentElement.classList.contains('owner-mode');
  };
  window.__setOwnerMode = setOwnerMode;

  // Hook existing sidebar Add button to the sheet when visible
  var btnAdd = $('btnAdd');
  if (btnAdd) {
    btnAdd.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      openUploadSheet();
    }, true);
  }
})();

;
/* Aura - Editors and shortcuts
   Lyrics editor, LRC/cover pickers, cover thumbnails, ripple and keyboard shortcuts. */
function openLyricsEditor() {


  if (currentIndex < 0) return;
  $('lyricsTA').value = playlist[currentIndex].lyricsRaw || '';
  $('lyricsModal').classList.add('show');
}
$('btnEditLyrics').addEventListener('click', function() {
  if (currentIndex < 0 || currentMode !== 'audio') return;
  openLyricsView();
});
$('btnLoadLrc').addEventListener('click', function() {
  if (currentIndex < 0) { try { window.toast('شغّل أغنية أولاً'); } catch (e) {} return; }
  $('lrcInput').click();
});
$('lrcInput').addEventListener('change', function(e) {
  var f = e.target.files[0];
  if (!f) return;
  var r = new FileReader();
  r.onload = function() {
    var buf = new Uint8Array(r.result), txt;
    try { txt = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch (x) { try { txt = new TextDecoder('windows-1256').decode(buf); } catch (y) { txt = new TextDecoder().decode(buf); } }
    txt = txt.replace(/^\uFEFF/, '');
    setLyrics(txt); $('lyricsTA').value = txt;
    try { if (window.toast) window.toast(lyricsData.length ? 'تم تحميل الكلمات' : 'الملف لا يحتوي على كلمات'); } catch (z) {}
  };
  r.readAsArrayBuffer(f);
  e.target.value = '';
});
$('btnCover').addEventListener('click', function() {
  if (currentIndex < 0) return;
  $('coverInput').click();
});
function makeCoverBlobs(file) { // decode once (off main thread), emit 1024px cover + 160px thumb
  return new Promise(function(resolve) {
    if (!window.createImageBitmap) { resolve(null); return; }
    createImageBitmap(file).then(function(bmp) {
      function scaled(max, q) {
        var sc = Math.min(1, max / Math.max(bmp.width, bmp.height));
        if (sc === 1 && max === 1024 && file.size < 700000) return Promise.resolve(file);
        var c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(bmp.width * sc)); c.height = Math.max(1, Math.round(bmp.height * sc));
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        return new Promise(function(r) { c.toBlob(function(b) { r(b || file); }, 'image/webp', q); });
      }
      return Promise.all([scaled(1024, 0.88), scaled(160, 0.8)]).then(function(r) {
        if (bmp.close) bmp.close();
        resolve({ cover: r[0], thumb: r[1] });
      });
    }).catch(function() { resolve(null); });
  });
}
function setItemCover(item, cb, tb) {
  var oc = item.cover, ot = item.thumb;
  setTimeout(function() {
    if (oc && oc.indexOf('blob:') === 0) URL.revokeObjectURL(oc);
    if (ot) URL.revokeObjectURL(ot);
  }, 1500);
  item.coverFile = cb; item.cover = URL.createObjectURL(cb);
  item.thumbFile = tb || null; item.thumb = tb ? URL.createObjectURL(tb) : null;
  item._cdirty = true;
}
function upgradeCovers() { // one-time, idle-time migration of covers saved by older versions
  var q = playlist.filter(function(it) { return it.coverFile instanceof Blob && !it.thumbFile; });
  (function next() {
    var it = q.shift();
    if (!it) return;
    makeCoverBlobs(it.coverFile).then(function(v) {
      if (v && playlist.indexOf(it) >= 0) setItemCover(it, v.cover, v.thumb);
      if (!q.length) { renderPlaylist(); schedulePersist(); }
      (window.requestIdleCallback || setTimeout)(next);
    });
  })();
}
$('coverInput').addEventListener('change', function(e) {
  var f = e.target.files[0], item = playlist[currentIndex];
  e.target.value = '';
  if (!f || !item) return;
  makeCoverBlobs(f).then(function(v) {
    setItemCover(item, v ? v.cover : f, v ? v.thumb : null);
    if (playlist[currentIndex] === item) {
      coverImg.src = item.cover;
      $('miniCover').src = item.thumb || item.cover;
      coverImg.onload = function() { extractColors(coverImg); };
    }
    renderPlaylist();
    schedulePersist();
  });
});
$('modalClose').addEventListener('click', function() { $('lyricsModal').classList.remove('show'); });
$('modalCancel').addEventListener('click', function() { $('lyricsModal').classList.remove('show'); });
$('modalSave').addEventListener('click', function() {
  setLyrics($('lyricsTA').value);
  $('lyricsModal').classList.remove('show');
});
function ripple(e) {
  var btn = e.currentTarget;
  var r = document.createElement('span');
  r.className = 'ripple';
  var rect = btn.getBoundingClientRect();
  var size = Math.max(rect.width, rect.height);
  r.style.width = r.style.height = size + 'px';
  r.style.left = (e.clientX - rect.left - size/2) + 'px';
  r.style.top = (e.clientY - rect.top - size/2) + 'px';
  btn.appendChild(r);
  setTimeout(function() { r.remove(); }, 500);
}
document.addEventListener('keydown', function(e) {
  var t = e.target;
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable) return;
  if (t === progressBar || (t.closest && t.closest('.progress-bar'))) return; // progress has its own arrows
  if (document.documentElement.classList.contains('lv-open')) return; // lyrics view handles its own keys
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight') { e.preventDefault(); videoEl.currentTime = Math.min(videoEl.duration||0, videoEl.currentTime+5); }
  else if (e.code === 'ArrowLeft') { e.preventDefault(); videoEl.currentTime = Math.max(0, videoEl.currentTime-5); }
  else if (e.code === 'ArrowUp') {
    e.preventDefault();
    $('volSlider').value = Math.min(1, +$('volSlider').value + 0.05);
    videoEl.volume = $('volSlider').value;
    try { $('volSlider').dispatchEvent(new Event('input')); } catch (err) {}
  } else if (e.code === 'ArrowDown') {
    e.preventDefault();
    $('volSlider').value = Math.max(0, +$('volSlider').value - 0.05);
    videoEl.volume = $('volSlider').value;
    try { $('volSlider').dispatchEvent(new Event('input')); } catch (err) {}
  } else if (e.code === 'KeyN') nextTrack();
  else if (e.code === 'KeyP') prevTrack();
});

var rzRaf = 0;
window.addEventListener('resize', function() {
  if (rzRaf) return;
  rzRaf = requestAnimationFrame(function() { rzRaf = 0; resizeCanvases(); });
}, { passive: true });
document.addEventListener('visibilitychange', function() {
  document.documentElement.classList.toggle('is-hidden', document.hidden);
  if (document.hidden) {
    stopLoop();
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; persistLibrary(); }
    if (prefsTimer) { clearTimeout(prefsTimer); prefsTimer = null; savePrefs(); }
  } else if (isPlaying) startLoop();
}, { passive: true });

;
/* Aura - video experience
   Videos get their own controls on top of the picture: skip, speed, full screen.
   The queue switches to a grid of 16:9 cards so a phone shows the whole library
   at a glance. Nothing here touches audio mode. */
(function () {
  'use strict';
  var SPEEDS = [1, 1.25, 1.5, 2, 0.75];
  var speedIdx = 0;

  var IC = {
    back: '<svg viewBox="0 0 24 24"><path d="M11 17l-6-5 6-5M18 17l-6-5 6-5"/></svg>',
    fwd: '<svg viewBox="0 0 24 24"><path d="M13 17l6-5-6-5M6 17l6-5-6-5"/></svg>',
    full: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6zM14 5v14h4V5z"/></svg>'
  };

  var bar = document.createElement('div');
  bar.className = 'video-bar';
  bar.id = 'videoBar';
  bar.innerHTML =
    '<button class="vb" data-act="back" aria-label="ارجع ١٠ ثواني">' + IC.back + '</button>' +
    '<button class="vb vb-play" data-act="toggle" aria-label="تشغيل">' + IC.play + '</button>' +
    '<button class="vb" data-act="fwd" aria-label="قدّم ١٠ ثواني">' + IC.fwd + '</button>' +
    '<button class="vb vb-txt" data-act="speed" aria-label="سرعة التشغيل">1×</button>' +
    '<button class="vb" data-act="pip" aria-label="صورة داخل صورة">' +
    '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><rect x="12" y="12" width="7" height="5" rx="1.4"/></svg></button>' +
    '<button class="vb" data-act="full" aria-label="ملء الشاشة">' + IC.full + '</button>';
  stageWrap.appendChild(bar);

  var speedBtn = bar.querySelector('[data-act="speed"]');
  var playBtn = bar.querySelector('[data-act="toggle"]');

  function skip(sec) {
    if (!videoEl.duration) return;
    videoEl.currentTime = Math.max(0, Math.min(videoEl.duration, videoEl.currentTime + sec));
    buzz(8);
  }
  function buzz(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {}
  }
  function fullscreen() {
    var el = stageWrap;
    var fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (fs) {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
      return;
    }
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) { try { req.call(el); } catch (e) {} }
  }

  /* one speed for the whole app: the stored value, shown on this button too */
  function syncSpeedFromStore() {
    var v = +AuraData.setting('speed', 1) || 1;
    var k = SPEEDS.indexOf(v);
    if (k < 0) { SPEEDS.push(v); k = SPEEDS.length - 1; }
    speedIdx = k;
    speedBtn.textContent = String(v).replace('.', '٫') + '×';
    speedBtn.classList.toggle('on', v !== 1);
  }
  function setSpeed(i) {
    speedIdx = ((i % SPEEDS.length) + SPEEDS.length) % SPEEDS.length;
    var v = SPEEDS[speedIdx];
    AuraData.setSetting('speed', v);
    try { videoEl.defaultPlaybackRate = v; videoEl.playbackRate = v; } catch (e) {}
    syncSpeedFromStore();
  }
  listenMedia('ratechange', syncSpeedFromStore);
  syncSpeedFromStore();

  bar.addEventListener('click', function (e) {
    var b = e.target.closest('.vb');
    if (!b) return;
    e.stopPropagation();
    switch (b.getAttribute('data-act')) {
      case 'back': skip(-10); break;
      case 'fwd': skip(10); break;
      case 'toggle': togglePlay(); break;
      case 'speed': setSpeed(speedIdx + 1); buzz(8); break;
      case 'full': fullscreen(); break;
      case 'pip': if (window.AuraPiP) window.AuraPiP(); break;
    }
  });

  /* keep the button icon honest and reset speed for the next clip */
  var _upi = updatePlayIcons;
  updatePlayIcons = function () {
    _upi();
    playBtn.innerHTML = isPlaying ? IC.pause : IC.play;
    playBtn.setAttribute('aria-label', isPlaying ? 'إيقاف مؤقت' : 'تشغيل');
  };

  var _play = playIndex;
  playIndex = function (i) {
    var r = _play(i);
    syncSpeedFromStore();
    if (playlist[i] && playlist[i].isVideo && currentMode !== 'video') setMode('video');
    return r;
  };

  /* the queue becomes a poster grid in video mode */
  var _mode = setMode;
  setMode = function (m) {
    _mode(m);
    playlistEl.classList.toggle('grid', m === 'video');
    document.documentElement.classList.toggle('video-mode', m === 'video');
  };
  playlistEl.classList.toggle('grid', currentMode === 'video');
})();

;
/* Aura - bottom sheet
   One reusable panel used by the library, the settings and the queue tools.
   Slides up on phones, centres on desktop, closes on backdrop or Escape. */
var AuraSheet = (function () {
  'use strict';
  var current = null;

  function close() {
    if (!current) return;
    var el = current;
    current = null;
    el.bg.classList.remove('show');
    document.documentElement.classList.remove('sheet-open');
    setTimeout(function () { if (el.bg.parentNode) el.bg.remove(); }, 320);
    try { if (el.lastFocus && el.lastFocus.focus) el.lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  function open(opts) {
    close();
    var bg = document.createElement('div');
    bg.className = 'sheet-bg';
    var sh = document.createElement('div');
    sh.className = 'sheet' + (opts.wide ? ' wide' : '');
    sh.setAttribute('role', 'dialog');
    sh.setAttribute('aria-modal', 'true');
    sh.setAttribute('aria-label', opts.title || 'لوحة');
    sh.innerHTML =
      '<div class="sheet-grab" aria-hidden="true"></div>' +
      '<div class="sheet-head"><h3></h3>' +
      '<button class="icon-btn sheet-x" type="button" aria-label="إغلاق">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>' +
      '<div class="sheet-body"></div>';
    sh.querySelector('h3').textContent = opts.title || '';
    if (opts.html) sh.querySelector('.sheet-body').innerHTML = opts.html;
    bg.appendChild(sh);
    document.body.appendChild(bg);
    document.documentElement.classList.add('sheet-open');

    var api = { el: sh, body: sh.querySelector('.sheet-body'), close: close, bg: bg, lastFocus: document.activeElement };
    current = api;

    requestAnimationFrame(function () { bg.classList.add('show'); });
    bg.addEventListener('click', function (e) { if (e.target === bg) close(); });
    sh.querySelector('.sheet-x').addEventListener('click', close);
    document.addEventListener('keydown', esc);
    function esc(e) { if (e.key === 'Escape') { document.removeEventListener('keydown', esc); close(); } }

    if (opts.onMount) opts.onMount(api);
    return api;
  }

  return { open: open, close: close, isOpen: function () { return !!current; } };
})();

;
/* Aura - full screen player
   Tapping the cover or the mini player lifts the player card to a full screen
   view (the same element, no duplicate controls). Swipe down or the chevron
   returns it. Also owns sleep timer, share, picture in picture and favourites. */
(function () {
  'use strict';
  var card = playerCard;
  var open = false;

  /* big artwork for the full screen player (the vinyl stays for tracks without
     a cover, and video mode keeps the stage visible) */
  /* the card is lifted to <body> while it is full screen: any transformed
     ancestor would otherwise turn position:fixed into "fixed inside that box" */
  var home = document.createComment('player-card-home');
  card.parentNode.insertBefore(home, card);

  var npCover = document.createElement('img');
  npCover.className = 'np-cover';
  npCover.alt = '';
  npCover.decoding = 'async';
  stageWrap.appendChild(npCover);

  /* close button, created once */
  var closeBtn = document.createElement('button');
  closeBtn.className = 'np-close icon-btn';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'تصغير المشغّل');
  closeBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
  card.appendChild(closeBtn);

  /* extra actions that only make sense in full screen */
  var acts = document.createElement('div');
  acts.className = 'np-acts';
  acts.innerHTML =
    '<button class="np-act" type="button" data-a="fav" aria-label="المفضلة">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.35-7-9.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 7 3.5C19 15.65 12 20 12 20z"/></svg></button>' +
    '<button class="np-act" type="button" data-a="queue" aria-label="قائمة التشغيل">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg></button>' +
    '<button class="np-act" type="button" data-a="timer" aria-label="مؤقت النوم">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/></svg></button>' +
    '<button class="np-act" type="button" data-a="share" aria-label="مشاركة">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M8 8l4-4 4 4M5 14v5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5"/></svg></button>';
  acts.innerHTML +=
    '<button class="np-act" type="button" data-a="lyrics" aria-label="الكلمات">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h11M4 12h16M4 17h9"/><path d="M19 5v6"/></svg></button>' +
    '<button class="np-act" type="button" data-a="eq" aria-label="المعادل">' +
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 20V10M12 20V4M19 20v-7"/><circle cx="5" cy="8" r="2"/><circle cx="12" cy="2.6" r="2"/><circle cx="19" cy="11" r="2"/></svg></button>';
  card.appendChild(acts);

  function syncFav() {
    var on = AuraData.isFav(playlist[currentIndex]);
    var b = acts.querySelector('[data-a="fav"]');
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }

  function syncCover() {
    var it = playlist[currentIndex];
    var src = it && !it.isVideo ? (it.cover || it.thumb || it.poster || '') : '';
    if (src) {
      if (npCover.getAttribute('src') !== src) npCover.setAttribute('src', src);
      card.classList.add('has-cover');
      if (npCover.complete) AuraTheme.fromCover(npCover);
    } else {
      card.classList.remove('has-cover');
      npCover.removeAttribute('src');
      AuraTheme.reset();
    }
  }
  npCover.addEventListener('load', function () { if (card.classList.contains('fs')) AuraTheme.fromCover(npCover); });

  function setOpen(v) {
    if (open === v) return;
    open = v;
    card.classList.toggle('fs', v);
    document.documentElement.classList.toggle('np-open', v);
    try {
      if (v) document.body.appendChild(card);
      else if (home.parentNode) home.parentNode.insertBefore(card, home.nextSibling);
    } catch (e) {}
    if (v) {
      try { document.querySelector('.app-shell').style.overflow = 'hidden'; } catch (e) {}
      syncFav();
      syncCover();
      var s = document.querySelector('.app-shell'); if (s) s.dataset.npScroll = String(s.scrollTop);
    } else {
      var s2 = document.querySelector('.app-shell');
      if (s2) s2.style.overflow = '';
    }
  }
  window.openNowPlaying = function () { setOpen(true); };
  window.closeNowPlaying = function () { setOpen(false); };

  closeBtn.addEventListener('click', function () { setOpen(false); });
  albumDisk.addEventListener('click', function () { if (!open) setOpen(true); });
  coverImg.addEventListener('click', function () { if (!open) setOpen(true); });

  /* swipe down to dismiss */
  var sy = 0, dragging = false;
  card.addEventListener('touchstart', function (e) {
    if (!open || e.touches.length !== 1) return;
    if (e.target.closest('button,input,.progress-bar,.vol-slider')) return;
    sy = e.touches[0].clientY; dragging = true;
  }, { passive: true });
  card.addEventListener('touchend', function (e) {
    if (!dragging) return;
    dragging = false;
    var dy = e.changedTouches[0].clientY - sy;
    if (dy > 90) setOpen(false);
  }, { passive: true });

  /* actions */
  acts.addEventListener('click', function (e) {
    var b = e.target.closest('.np-act');
    if (!b) return;
    var it = playlist[currentIndex];
    switch (b.getAttribute('data-a')) {
      case 'fav':
        if (!it) return;
        var on = AuraData.toggleFav(it);
        syncFav();
        try { if (window.toast) window.toast(on ? 'اتضافت للمفضلة' : 'اتشالت من المفضلة'); } catch (x) {}
        break;
      case 'queue':
        setOpen(false);
        setTimeout(function () {
          var s = document.querySelector('.app-shell');
          var q = document.querySelector('.side-card');
          if (s && q) s.scrollTo({ top: q.offsetTop - 8, behavior: 'smooth' });
        }, 220);
        break;
      case 'timer':
        AuraSheet.open({
          title: 'مؤقّت النوم',
          html: '<div class="chips">' + [15, 30, 45, 60, 90].map(function (m) {
            return '<button class="chip" data-min="' + m + '" type="button">' + m + ' دقيقة</button>';
          }).join('') + '<button class="chip" data-min="0" type="button">إلغاء</button></div>' +
            '<p class="sheet-note" id="sleepNote"></p>',
          onMount: function (api) {
            var note = api.body.querySelector('#sleepNote');
            function paint() {
              var left = AuraSleep.remaining();
              note.textContent = left ? ('باقي ' + Math.ceil(left / 60) + ' دقيقة') : 'المؤقّت متوقف';
              [].forEach.call(api.body.querySelectorAll('.chip'), function (c) {
                c.classList.toggle('on', +c.getAttribute('data-min') === AuraSleep.minutes());
              });
            }
            api.body.addEventListener('click', function (e) {
              var c = e.target.closest('.chip');
              if (!c) return;
              AuraSleep.set(+c.getAttribute('data-min'));
              paint();
              try { if (window.toast) window.toast(+c.getAttribute('data-min') ? 'المؤقّت اتظبط' : 'المؤقّت اتلغى'); } catch (x) {}
            });
            paint();
          }
        });
        break;
      case 'share':
        share(it);
        break;
      case 'lyrics':
        if (window.openLyricsView) window.openLyricsView();
        break;
      case 'eq':
        openEq();
        break;
    }
  });

  function openEq() {
    var names = ['باص', 'وسط', 'حاد'];
    AuraSheet.open({
      title: 'المعادل',
      html: '<div class="eq">' + names.map(function (nm, i) {
        return '<label><span>' + nm + '</span><input type="range" min="-8" max="8" step="1" value="' +
          AuraEQ.get(i) + '" data-band="' + i + '"/><b data-val="' + i + '">' + (AuraEQ.get(i) > 0 ? '+' : '') + AuraEQ.get(i) + 'dB</b></label>';
      }).join('') + '</div><p class="sheet-note">بيتطبق على الصوت فورًا وبيتحفظ.</p>',
      onMount: function (api) {
        api.body.addEventListener('input', function (e) {
          var r = e.target.closest('input[data-band]');
          if (!r) return;
          var i = +r.getAttribute('data-band');
          var v = AuraEQ.set(i, +r.value);
          var out = api.body.querySelector('[data-val="' + i + '"]');
          if (out) out.textContent = (v > 0 ? '+' : '') + v + 'dB';
        });
      }
    });
  }

  function share(it) {
    if (!it) return;
    var text = it.name + (it.artist ? ' - ' + it.artist : '');
    if (navigator.share) {
      navigator.share({ title: 'Aura', text: text, url: location.href }).catch(function () {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(text + ' — ' + location.href).then(function () {
        try { if (window.toast) window.toast('اتنسخ اسم المقطع'); } catch (e) {}
      }, function () {});
    }
  }

  /* picture in picture for video */
  window.AuraPiP = function () {
    if (!document.pictureInPictureEnabled || !videoEl.requestPictureInPicture) return false;
    if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(function () {}); return true; }
    videoEl.requestPictureInPicture().catch(function () {});
    return true;
  };

  var _play = playIndex;
  playIndex = function (i) {
    var r = _play(i);
    if (open) syncFav();
    syncCover();
    if (playlist[i]) AuraData.markPlay(playlist[i]);
    return r;
  };

  /* listening time */
  var acc = 0;
  listenMedia('timeupdate', function () {
    if (videoEl.paused) return;
    acc += 0.25;
    if (acc >= 5) { AuraData.addSeconds(acc); acc = 0; }
  });

  /* sleep timer */
  var Sleep = (function () {
    var endAt = 0, minutes = 0, timer = 0;
    function tick() {
      if (!endAt) return;
      if (Date.now() >= endAt) { stop(); }
      else timer = setTimeout(tick, 1000);
    }
    function stop() {
      endAt = 0; minutes = 0; clearTimeout(timer);
      try { videoEl.pause(); } catch (e) {}
      try { if (window.toast) window.toast('المؤقّت خلص — اتوقف التشغيل'); } catch (e) {}
    }
    return {
      set: function (m) {
        clearTimeout(timer);
        minutes = m || 0;
        endAt = m ? Date.now() + m * 60000 : 0;
        if (m) timer = setTimeout(tick, 1000);
      },
      minutes: function () { return minutes; },
      remaining: function () { return endAt ? Math.max(0, (endAt - Date.now()) / 1000) : 0; }
    };
  })();
  window.AuraSleep = Sleep;

  /* favourite state on track change */
  var _upi = updatePlayIcons;
  updatePlayIcons = function () { _upi(); if (open) syncFav(); if (open) syncCover(); };
})();

;
/* Aura - library
   The shelf that makes a big collection usable: favourites, recently played,
   most played and everything, for songs and for videos, with instant search. */
(function () {
  'use strict';
  var TABS = [
    { id: 'fav', label: 'المفضلة' },
    { id: 'recent', label: 'آخر تشغيل' },
    { id: 'top', label: 'الأكثر تشغيلاً' },
    { id: 'all', label: 'الكل' }
  ];

  function currentModeItems() {
    return playlist.filter(function (it) { return currentMode === 'audio' ? !it.isVideo : it.isVideo; });
  }

  function items(tab) {
    var all = currentModeItems();
    var d = AuraData;
    if (tab === 'fav') return all.filter(function (it) { return d.isFav(it); });
    if (tab === 'recent') {
      var order = d.recentKeys();
      var byKey = {};
      all.forEach(function (it) { byKey[d.key(it)] = it; });
      return order.map(function (k) { return byKey[k]; }).filter(Boolean);
    }
    if (tab === 'top') {
      var counts = {};
      d.stats().top.forEach(function (t) { counts[t.key] = t.count; });
      return all.filter(function (it) { return counts[d.key(it)]; })
        .sort(function (a, b) { return (counts[d.key(b)] || 0) - (counts[d.key(a)] || 0); });
    }
    return all;
  }

  function row(it, idx) {
    var src = safeImgSrc(it.thumb || it.cover);
    var art = src ? '<img src="' + src + '" alt="" loading="lazy" decoding="async"/>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>';
    return '<li class="lib-row' + (idx === currentIndex ? ' active' : '') + '" data-i="' + idx + '" tabindex="0" role="option">' +
      '<span class="lib-thumb">' + art + '</span>' +
      '<span class="lib-meta"><b>' + escapeHtml(it.name) + '</b>' +
      '<small>' + escapeHtml(it.artist || (it.isVideo ? 'فيديو' : 'صوت')) + '</small></span>' +
      '<button class="lib-fav' + (AuraData.isFav(it) ? ' on' : '') + '" type="button" aria-label="المفضلة" data-fav="' + idx + '">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7-4.35-7-9.5A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 7 3.5C19 15.65 12 20 12 20z"/></svg></button></li>';
  }

  function open(startTab) {
    var tab = startTab || 'all';
    var q = '';
    AuraSheet.open({
      title: 'مكتبتي',
      wide: true,
      html:
        '<div class="lib-top">' +
        '<div class="chips" role="tablist">' + TABS.map(function (t) {
          return '<button class="chip' + (t.id === tab ? ' on' : '') + '" data-tab="' + t.id + '" role="tab" type="button">' + t.label + '</button>';
        }).join('') + '</div>' +
        '<div class="lib-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
        '<input type="search" placeholder="اسم الأغنية أو الفنان أو الألبوم" aria-label="بحث" dir="auto"/></div>' +
        '</div><ul class="lib-list" role="listbox"></ul><p class="lib-empty" hidden>مفيش حاجة هنا لسه</p>',
      onMount: function (api) {
        var list = api.body.querySelector('.lib-list');
        var empty = api.body.querySelector('.lib-empty');
        var input = api.body.querySelector('.lib-search input');

        function paint() {
          var src = items(tab);
          if (q) src = src.filter(function (it) {
            return ((it.name || '') + ' ' + (it.artist || '') + ' ' + (it.album || '')).toLowerCase().indexOf(q) >= 0;
          });
          list.innerHTML = src.map(function (it) { return row(it, playlist.indexOf(it)); }).join('');
          empty.hidden = src.length > 0;
          empty.textContent = q ? 'مفيش نتائج للبحث' : (tab === 'fav' ? 'مفيش مفضلة لسه — دوس القلب على أي مقطع' : 'مفيش حاجة هنا لسه');
        }

        api.body.addEventListener('click', function (e) {
          var c = e.target.closest('.chip');
          if (c) {
            tab = c.getAttribute('data-tab');
            [].forEach.call(api.body.querySelectorAll('.chip'), function (x) { x.classList.toggle('on', x === c); });
            paint();
            return;
          }
          var f = e.target.closest('.lib-fav');
          if (f) {
            e.stopPropagation();
            var it = playlist[+f.getAttribute('data-fav')];
            var on = AuraData.toggleFav(it);
            f.classList.toggle('on', on);
            if (tab === 'fav' && !on) paint();
            return;
          }
          var r = e.target.closest('.lib-row');
          if (r) { api.close(); playIndex(+r.getAttribute('data-i')); }
        });

        input.addEventListener('input', function () { q = input.value.trim().toLowerCase(); paint(); });
        paint();
      }
    });
  }

  window.openLibrary = open;
})();

;
/* Aura - settings
   Appearance, quality, sound, sleep, backup, statistics and about, in one
   panel. Nothing here can break playback: every value is read defensively. */
(function () {
  'use strict';

  function fmtDur(s) {
    s = Math.round(s || 0);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? (h + ' س ' + m + ' د') : (m + ' د');
  }

  function paint(api) {
    var body = api.body;
    var theme = AuraData.setting('theme', 'dark');
    var quality = (location.search.match(/[?&]quality=(high|balanced|low)/) || [])[1] || 'auto';
    var st = AuraData.stats();
    var speed = +AuraData.setting('speed', 1) || 1;

    body.querySelector('[data-theme-val]').textContent = theme === 'light' ? 'فاتح' : theme === 'auto' ? 'تلقائي' : 'داكن';
    body.querySelector('[data-q-val]').textContent = quality === 'auto' ? ('تلقائي (' + AuraPerf.tier + ')') : quality;
    body.querySelector('[data-speed-val]').textContent = speed + '×';
    body.querySelector('#stSeconds').textContent = fmtDur(st.seconds);
    body.querySelector('#stPlays').textContent = String(st.plays);
    body.querySelector('#stTop').innerHTML = st.top.slice(0, 5).map(function (t) {
      return '<li><span>' + escapeHtml(t.name || '') + '</span><b>' + t.count + '</b></li>';
    }).join('') || '<li class="muted">لسه مفيش تشغيل</li>';
    ['bass', 'mid', 'treble'].forEach(function (k, i) {
      var el = body.querySelector('[data-eq="' + i + '"]');
      if (el) el.value = String(AuraEQ.get(i));
    });
  }

  function open() {
    AuraSheet.open({
      title: 'الإعدادات',
      wide: true,
      html:
        '<section class="set-group"><h4>المظهر</h4>' +
        '<div class="set-row"><span>الوضع</span><button class="set-btn" data-act="theme" type="button"><b data-theme-val>داكن</b></button></div>' +
        '<div class="set-row"><span>جودة الرسم</span><button class="set-btn" data-act="quality" type="button"><b data-q-val>تلقائي</b></button></div>' +
        '</section>' +
        '<section class="set-group"><h4>الصوت</h4>' +
        '<div class="set-row"><span>السرعة</span><button class="set-btn" data-act="speed" type="button"><b data-speed-val>1×</b></button></div>' +
        '<div class="eq">' +
        '<label>باص<input type="range" min="-8" max="8" step="1" value="0" data-eq="0"/></label>' +
        '<label>وسط<input type="range" min="-8" max="8" step="1" value="0" data-eq="1"/></label>' +
        '<label>حاد<input type="range" min="-8" max="8" step="1" value="0" data-eq="2"/></label>' +
        '</div>' +
        '<div class="set-row"><span>مؤقّت النوم</span><button class="set-btn" data-act="sleep" type="button"><b>ظبط</b></button></div>' +
        '</section>' +
        '<section class="set-group"><h4>إحصاءات</h4>' +
        '<div class="set-row"><span>وقت الاستماع</span><b id="stSeconds">0 د</b></div>' +
        '<div class="set-row"><span>مقاطع اتشغلت</span><b id="stPlays">0</b></div>' +
        '<ul class="set-top" id="stTop"></ul>' +
        '</section>' +
        '<section class="set-group"><h4>النسخ الاحتياطي</h4>' +
        '<div class="set-row"><span>الإعدادات والمفضلة</span>' +
        '<span class="set-actions"><button class="set-btn" data-act="export" type="button">تصدير</button>' +
        '<button class="set-btn" data-act="import" type="button">استيراد</button></span></div>' +
        '<textarea class="set-ta" placeholder="الصق النسخة الاحتياطية هنا ثم دوس استيراد" dir="ltr"></textarea>' +
        '</section>' +
        '<section class="set-group"><h4>عن التطبيق</h4>' +
        '<p class="about">Aura — مشغّل أغاني وفيديوهات عربي. يعمل أوفلاين، بدون حسابات، وكل حاجة بتتخزن على جهازك.</p>' +
        '<div class="set-row"><span>الإصدار</span><b>2.3.0</b></div>' +
        '<div class="set-row"><span>المكتبة</span><b id="stCount">0</b></div>' +
        '<button class="set-danger" data-act="reset" type="button">مسح بياناتي من التطبيق</button>' +
        '</section>',
      onMount: function (api) {
        paint(api);
        api.body.querySelector('#stCount').textContent = String(playlist.length);

        api.body.addEventListener('click', function (e) {
          var b = e.target.closest('[data-act]');
          if (!b) return;
          var act = b.getAttribute('data-act');
          if (act === 'theme') {
            var order = ['dark', 'light', 'auto'];
            var cur = AuraData.setting('theme', 'dark');
            var next = order[(order.indexOf(cur) + 1) % order.length];
            AuraData.setSetting('theme', next);
            AuraTheme.apply(next);
            paint(api);
          } else if (act === 'quality') {
            var qs = ['auto', 'high', 'balanced', 'low'];
            var curQ = (location.search.match(/[?&]quality=(high|balanced|low)/) || [])[1] || 'auto';
            var nq = qs[(qs.indexOf(curQ) + 1) % qs.length];
            AuraData.setSetting('quality', nq);
            var sp2 = new URLSearchParams(location.search); if (nq === 'auto') sp2.delete('quality'); else sp2.set('quality', nq);
            var url = location.pathname + (sp2.toString() ? '?' + sp2.toString() : '') + location.hash;
            location.replace(url);
          } else if (act === 'speed') {
            var sp = [1, 1.25, 1.5, 2, 0.75, 0.5];
            var curS = +AuraData.setting('speed', 1) || 1;
            var ns = sp[(sp.indexOf(curS) + 1) % sp.length];
            AuraData.setSetting('speed', ns);
            videoEl.defaultPlaybackRate = ns; videoEl.playbackRate = ns;
            paint(api);
          } else if (act === 'sleep') {
            api.close();
            setTimeout(function () {
              AuraSheet.open({
                title: 'مؤقّت النوم',
                html: '<div class="chips">' + [15, 30, 45, 60, 90].map(function (m) {
                  return '<button class="chip" data-min="' + m + '" type="button">' + m + ' دقيقة</button>';
                }).join('') + '<button class="chip" data-min="0" type="button">إلغاء</button></div>',
                onMount: function (a2) {
                  a2.body.addEventListener('click', function (ev) {
                    var c = ev.target.closest('.chip');
                    if (!c) return;
                    AuraSleep.set(+c.getAttribute('data-min'));
                    a2.close();
                    try { if (window.toast) window.toast(+c.getAttribute('data-min') ? 'المؤقّت اتظبط' : 'المؤقّت اتلغى'); } catch (x) {}
                  });
                }
              });
            }, 260);
          } else if (act === 'export') {
            var ta = api.body.querySelector('.set-ta');
            ta.value = AuraData.exportJSON();
            ta.select();
            if (navigator.clipboard) navigator.clipboard.writeText(ta.value).catch(function () {});
            try { if (window.toast) window.toast('النسخة جاهزة ومتنسخة'); } catch (x) {}
          } else if (act === 'import') {
            var ta2 = api.body.querySelector('.set-ta');
            try {
              AuraData.importJSON(ta2.value);
              AuraTheme.apply(AuraData.setting('theme', 'dark'));
              paint(api);
              try { if (window.toast) window.toast('تم الاستيراد'); } catch (x) {}
            } catch (err) {
              try { if (window.toast) window.toast('النسخة غير صالحة'); } catch (x) {}
            }
          } else if (act === 'reset') {
            AuraData.reset();
            try { localStorage.removeItem('aura_prefs_v1'); localStorage.removeItem('aura_resume_v1'); } catch (x) {}
            location.reload();
          }
        });

        api.body.addEventListener('input', function (e) {
          var r = e.target.closest('[data-eq]');
          if (!r) return;
          AuraEQ.set(+r.getAttribute('data-eq'), +r.value);
        });
      }
    });
  }

  window.openSettings = open;
})();

;
/* Aura - appearance
   Dark is the design; light is a full override of the same tokens, and "auto"
   follows the system setting live. */
var AuraTheme = (function () {
  'use strict';
  var mq = window.matchMedia('(prefers-color-scheme: light)');
  var mode = AuraData.setting('theme', 'dark');

  function isLight() { return mode === 'light' || (mode === 'auto' && mq.matches); }

  function apply(m) {
    if (m) mode = m;
    var light = isLight();
    document.documentElement.classList.toggle('light', light);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', light ? '#eef1f8' : '#06080f');
  }

  try { mq.addEventListener('change', function () { if (mode === 'auto') apply(); }); } catch (e) {}
  apply();


  /* ---- dynamic colour from the artwork ----
     Samples a 32x32 copy of the cover, weights saturated pixels, and writes the
     result into the same --primary/--secondary/--tertiary tokens the whole UI
     already uses. Silently does nothing when the canvas is tainted. */
  function trip(c) { return Math.round(Math.max(0, Math.min(255, c[0]))) + ',' + Math.round(Math.max(0, Math.min(255, c[1]))) + ',' + Math.round(Math.max(0, Math.min(255, c[2]))); }
  function fromCover(img) {
    if (!img || !img.complete || !img.naturalWidth) return false;
    try {
      var cv = document.createElement('canvas');
      cv.width = cv.height = 32;
      var cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(img, 0, 0, 32, 32);
      var d = cx.getImageData(0, 0, 32, 32).data;
      var r = 0, g = 0, b = 0, n = 0;
      for (var i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 200) continue;
        var mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        var lum = (d[i] + d[i + 1] + d[i + 2]) / 3;
        if (lum < 22 || lum > 238) continue;
        var w = 0.3 + (mx ? (mx - mn) / mx : 0) * 1.7;
        r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; n += w;
      }
      if (!n) return false;
      var c1 = [r / n, g / n, b / n];
      var l = c1[0] * 0.299 + c1[1] * 0.587 + c1[2] * 0.114;
      if (l < 78) { var k = 78 / Math.max(l, 1); c1 = [c1[0] * k, c1[1] * k, c1[2] * k]; }
      var c2 = [c1[2] * 0.5 + c1[0] * 0.5, c1[0] * 0.4 + c1[1] * 0.4, c1[2] * 0.85 + c1[1] * 0.15];
      var c3 = [c1[0] * 0.7 + c1[1] * 0.4, c1[1] * 1.08, c1[2] * 0.85];
      var root = document.documentElement.style;
      root.setProperty('--primary', trip(c1));
      root.setProperty('--secondary', trip(c2));
      root.setProperty('--tertiary', trip(c3));
      return true;
    } catch (e) { return false; }
  }
  function resetColors() {
    var root = document.documentElement.style;
    root.removeProperty('--primary'); root.removeProperty('--secondary'); root.removeProperty('--tertiary');
  }

  return { apply: apply, isLight: isLight, mode: function () { return mode; }, fromCover: fromCover, reset: resetColors };
})();

;
/* Aura - bottom navigation (phones) and the gear button in the header. */
(function () {
  'use strict';
  var bar = document.createElement('nav');
  bar.className = 'tabbar';
  bar.setAttribute('aria-label', 'التنقل');
  bar.innerHTML = [
    ['songs', 'أغاني', '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'],
    ['videos', 'فيديوهات', '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5l5 2.5-5 2.5z"/>'],
    ['library', 'مكتبتي', '<path d="M4 5v14M9 5v14M14 5l5 14"/>'],
    ['settings', 'إعدادات', '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>']
  ].map(function (t) {
    return '<button class="tabbtn" type="button" data-tab="' + t[0] + '" aria-label="' + t[1] + '">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true">' + t[2] + '</svg><span>' + t[1] + '</span></button>';
  }).join('');
  document.body.appendChild(bar);

  function setActive(id) {
    [].forEach.call(bar.children, function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === id); });
  }

  bar.addEventListener('click', function (e) {
    var b = e.target.closest('.tabbtn');
    if (!b) return;
    var id = b.getAttribute('data-tab');
    setActive(id);
    try { if (navigator.vibrate) navigator.vibrate(8); } catch (x) {}
    if (id === 'songs') { AuraSheet.close(); setMode('audio'); window.scrollTo(0, 0); var s = document.querySelector('.app-shell'); if (s) s.scrollTo({ top: 0, behavior: 'smooth' }); }
    if (id === 'videos') { AuraSheet.close(); setMode('video'); var s2 = document.querySelector('.app-shell'); if (s2) s2.scrollTo({ top: 0, behavior: 'smooth' }); }
    if (id === 'library') { window.openLibrary(); }
    if (id === 'settings') { window.openSettings(); }
  });

  /* keep the highlight in step with the mode */
  var _mode = setMode;
  setMode = function (m) { _mode(m); setActive(m === 'video' ? 'videos' : 'songs'); };
  setActive(currentMode === 'video' ? 'videos' : 'songs');

  /* gear in the header (desktop, where the tab bar is hidden) */
  var top = document.querySelector('.top-actions');
  if (top) {
    var gear = document.createElement('button');
    gear.className = 'icon-btn gear';
    gear.type = 'button';
    gear.setAttribute('aria-label', 'الإعدادات');
    gear.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/></svg>';
    gear.addEventListener('click', function () { window.openSettings(); });
    top.appendChild(gear);
  }
})();

;
/* Aura - phone experience
   Everything here is additive: it only changes what a phone needs (gestures,
   an in-app scrolling shell, a searchable queue) and leaves the desktop
   layout alone. */
(function () {
  'use strict';
  var root = document.documentElement;
  var phoneQ = matchMedia('(max-width: 820px)');

  function syncPhone() { root.classList.toggle('phone', phoneQ.matches); }
  syncPhone();
  (phoneQ.addEventListener ? phoneQ.addEventListener('change', syncPhone) : phoneQ.addListener(syncPhone));

  function buzz(ms) { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} }

  /* the mini player only makes sense once the player card has scrolled away */
  if ('IntersectionObserver' in window) {
    var card = document.getElementById('playerCard');
    if (card) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          document.documentElement.classList.toggle('card-visible', e.intersectionRatio > 0.5);
        });
      }, { threshold: [0, 0.5, 1] }).observe(card);
    }
  }

  /* ---------- mini player: tap to open the full screen player ---------- */
  var shell = document.querySelector('.app-shell');
  miniPlayer.addEventListener('click', function (e) {
    if (e.target.closest('button')) return;
    if (window.openNowPlaying) window.openNowPlaying();
    else if (shell) shell.scrollTo({ top: 0, behavior: 'smooth' });
  });

  /* ---------- stage gestures: swipe to change track, double tap to play ---------- */
  var sx = 0, sy = 0, st = 0, tracking = false, lastTap = 0;
  stageWrap.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) { tracking = false; return; }
    var t = e.touches[0];
    sx = t.clientX; sy = t.clientY; st = Date.now(); tracking = true;
  }, { passive: true });
  stageWrap.addEventListener('touchend', function (e) {
    if (!tracking) return;
    tracking = false;
    var t = e.changedTouches[0];
    var dx = t.clientX - sx, dy = t.clientY - sy, dt = Date.now() - st;
    if (dt > 800) return;
    if (Math.abs(dx) > 56 && Math.abs(dx) > Math.abs(dy) * 1.6) {
      buzz(10);
      if (dx < 0) nextTrack(); else prevTrack();
      return;
    }
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {
      var now = Date.now();
      if (now - lastTap < 300) { lastTap = 0; buzz(10); togglePlay(); }
      else lastTap = now;
    }
  }, { passive: true });

  /* ---------- searchable queue ---------- */
  var q = '';
  var header = document.querySelector('.side-header');
  var wrap = document.createElement('div');
  wrap.className = 'queue-search';
  wrap.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
    '<input type="search" inputmode="search" placeholder="دوّر في المكتبة" aria-label="بحث في المكتبة" dir="auto"/>' +
    '<span class="qs-count" aria-live="polite"></span>';
  var input = wrap.querySelector('input');
  var counter = wrap.querySelector('.qs-count');
  if (header && header.parentNode) header.parentNode.insertBefore(wrap, header.nextSibling);

  function applyFilter() {
    var lis = playlistEl.children, shown = 0;
    for (var i = 0; i < lis.length; i++) {
      var li = lis[i], it = playlist[li._i];
      var hay = it ? ((it.name || '') + ' ' + (it.artist || '')) .toLowerCase() : '';
      var match = !q || hay.indexOf(q) >= 0;
      if (li.hidden !== !match) li.hidden = !match;
      if (match) shown++;
    }
    counter.textContent = q ? shown + ' من ' + lis.length : '';
    wrap.classList.toggle('active', !!q);
  }
  var _render = renderPlaylist;
  renderPlaylist = function () {
    _render();
    applyFilter();
  };
  input.addEventListener('input', function () {
    q = input.value.trim().toLowerCase();
    applyFilter();
  });
  input.addEventListener('keydown', function (e) { if (e.key === 'Escape') { input.value = ''; q = ''; applyFilter(); input.blur(); } });

  /* ---------- device library (only when an Android wrapper provides it) ---------- */
  if (window.AuraLibrary && AuraLibrary.hasNative()) {
    var scanBtn = document.createElement('button');
    scanBtn.type = 'button';
    scanBtn.className = 'add-btn scan-btn';
    scanBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg>جهازي';
    scanBtn.addEventListener('click', function () {
      scanBtn.classList.add('busy');
      AuraLibrary.scan().then(function (n) {
        scanBtn.classList.remove('busy');
        try { if (window.toast) window.toast(n ? ('اتضافت ' + n + ' ملف من الجهاز') : 'مفيش ملفات جديدة'); } catch (e) {}
      }, function () { scanBtn.classList.remove('busy'); });
    });
    if (header) header.appendChild(scanBtn);
  }

  /* ---------- small niceties ---------- */
  document.addEventListener('gesturestart', function (e) { e.preventDefault(); }, { passive: false });
  document.addEventListener('dblclick', function (e) { if (e.target.closest('.stage-wrap')) e.preventDefault(); }, { passive: false });
})();

;
/* Aura - Boot
   Applies saved preferences, hydrates the library and starts the app. */
videoEl.volume = 0.85;
initSpectrum();
resizeCanvases();

(function boot() {
  var prefs = loadPrefs();
  var initMode = (prefs && (prefs.mode === 'audio' || prefs.mode === 'video')) ? prefs.mode : 'audio';
  var initVolume = (prefs && typeof prefs.volume === 'number' && prefs.volume >= 0 && prefs.volume <= 1) ? prefs.volume : 0.85;
  isShuffle = !!(prefs && prefs.shuffle);
  repeatMode = (prefs && (prefs.repeat === 1 || prefs.repeat === 2)) ? prefs.repeat : 0;

  videoEl.volume = initVolume;
  $('volSlider').value = initVolume;
  $('btnShuffle').classList.toggle('active', isShuffle);
  $('btnShuffle').setAttribute('aria-pressed', String(isShuffle));
  var repeatLabel = ['تكرار: متوقف', 'تكرار: الكل', 'تكرار: واحد'][repeatMode];
  $('btnRepeat').classList.toggle('active', repeatMode > 0);
  $('btnRepeat').title = repeatLabel;
  $('btnRepeat').setAttribute('aria-label', repeatLabel);
  $('btnRepeat').setAttribute('aria-pressed', String(repeatMode > 0));

  hydrateLibrary().then(function() {
    setMode(initMode); // also renders the playlist
    startLoop();
    (window.requestIdleCallback || setTimeout)(upgradeCovers);
  });
})();

;
/* Aura - Premium layer
   Toasts, ripples, vinyl inertia, FLIP list animation, progress bead, ambient pulse. */
/* ==================================================================
   PREMIUM UI LAYER (visual only) — wraps existing functions without
   changing their names, arguments or behaviour.
   ================================================================== */
(function () {
  var RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  var EASE = 'cubic-bezier(.22,1,.36,1)';
  var rtl = document.dir === 'rtl';
  function anim(el, kf, opt) {
    if (RM.matches || !el || !el.animate) return;
    try { el.animate(kf, opt); } catch (e) {}
  }

  /* ---- Toasts ---- */
  var stack = document.createElement('div');
  stack.className = 'toast-stack';
  stack.setAttribute('role', 'status');
  stack.setAttribute('aria-live', 'polite');
  document.body.appendChild(stack);
  function toast(msg) {
    var t = document.createElement('div');
    t.className = 'toast';
    t.innerHTML = '<span class="dot"></span><span></span>';
    t.lastChild.textContent = msg;
    stack.appendChild(t);
    while (stack.children.length > 3) stack.firstChild.remove();
    setTimeout(function () {
      t.classList.add('out');
      setTimeout(function () { t.remove(); }, 420);
    }, 2400);
  }
  window.toast = toast;


  /* ---- Ripple on every button (play/next/prev already have their own) ---- */
  var RIP = '.ctrl,.icon-btn,.action-chip,.add-btn,.modal-btn';
  document.addEventListener('pointerdown', function (e) {
    if (RM.matches || e.button > 0 || !e.target.closest) return;
    var b = e.target.closest(RIP);
    if (!b || /^(btnPlay|btnNext|btnPrev)$/.test(b.id)) return;
    var r = b.getBoundingClientRect(), s = Math.max(r.width, r.height), sp = document.createElement('span');
    sp.className = 'ripple';
    sp.style.cssText = 'width:' + s + 'px;height:' + s + 'px;left:' + (e.clientX - r.left - s / 2) + 'px;top:' + (e.clientY - r.top - s / 2) + 'px';
    b.appendChild(sp);
    setTimeout(function () { sp.remove(); }, 520);
  }, { passive: true });

  /* ---- Playlist: staggered entrance only for NEW items ---- */
  var seen = new WeakSet(), lastMode = null, _render = renderPlaylist;
  renderPlaylist = function () {
    _render();
    var items = playlist.filter(function (it) { return currentMode === 'audio' ? !it.isVideo : it.isVideo; });
    var lis = playlistEl.children, modeChanged = lastMode !== currentMode, n = 0;
    lastMode = currentMode;
    for (var i = 0; i < lis.length && i < items.length; i++) {
      if (modeChanged || !seen.has(items[i])) {
        lis[i].style.setProperty('--i', Math.min(n++, 12));
        if (!RM.matches) lis[i].classList.add('enter');
      }
      seen.add(items[i]);
    }
  };

  /* ---- Playlist: slide-out removal + smooth re-flow (FLIP) ---- */
  var _remove = removeItem, removing = false;
  removeItem = function (index) {
    if (removing) return;
    var item = playlist[index];
    var name = item && item.name;
    var li = null;
    [].forEach.call(playlistEl.children, function (l) {
      var b = l.querySelector('.plist-remove');
      if (b && +b.getAttribute('data-i') === index) li = l;
    });
    if (name) toast('تم حذف: ' + name);
    if (!li || RM.matches) { _remove(index); return; }
    removing = true;
    var before = [].filter.call(playlistEl.children, function (l) { return l !== li; })
      .map(function (l) { return l.getBoundingClientRect().top; });
    li.classList.add('leaving');
    setTimeout(function () {
      _remove(index);
      removing = false;
      [].forEach.call(playlistEl.children, function (l, i) {
        if (before[i] == null) return;
        var dy = before[i] - l.getBoundingClientRect().top;
        if (Math.abs(dy) > 1) anim(l, [{ transform: 'translate3d(0,' + dy + 'px,0)' }, { transform: 'none' }], { duration: 480, easing: EASE });
      });
    }, 300);
  };

  /* ---- Play state: body flag, vinyl inertia, start pulse ---- */
  var MAXSPD = 0.045, ang = 0, spd = 0, tgt = 0, lastT = 0, vtm = 0, vAnim = null;
  function vapply() {
    if (!vAnim && coverImg.animate) {
      try { vAnim = coverImg.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 360 / MAXSPD, iterations: Infinity }); vAnim.pause(); } catch (e) { vAnim = null; }
    }
    if (vAnim) {
      if (spd > 0.0004) { vAnim.playbackRate = spd / MAXSPD; if (vAnim.playState !== 'running') vAnim.play(); }
      else if (vAnim.playState === 'running') vAnim.pause();
    } else coverImg.style.transform = 'rotate(' + ang.toFixed(1) + 'deg)';
  }
  var vv = 0;
  function vstep(now) {
    vtm = 0;
    now = now || performance.now();
    var dt = Math.min(100, now - lastT || 16);
    lastT = now;
    var w0 = tgt > spd ? 1 / 650 : 1 / 1100, z = tgt > spd ? .72 : 1.1;   /* motor spin-up overshoots slightly, spin-down is friction */
    vv += ((tgt - spd) * w0 * w0 - 2 * z * w0 * vv) * dt;
    spd += vv * dt;
    if (spd < 0) { spd = 0; vv = 0; }
    if (tgt === 0 && spd < 0.0004) { spd = 0; vv = 0; }
    var fl = spd > 0 ? 1 + .003 * Math.sin(now / 540) + .0015 * Math.sin(now / 91) : 1;   /* wow & flutter */
    var keep = spd; spd = keep * fl; ang = (ang + spd * dt) % 360; vapply(); spd = keep;
    if (tgt > 0 || spd !== tgt || Math.abs(vv) > 1e-6) vtm = requestAnimationFrame(vstep);
  }
  function vinylGo() {
    tgt = (!RM.matches && albumDisk.classList.contains('spinning')) ? MAXSPD : 0;
    if (!vtm && spd !== tgt) { lastT = performance.now(); vtm = requestAnimationFrame(vstep); }
  }

  var _upi = updatePlayIcons;
  updatePlayIcons = function () {
    _upi();
    vinylGo();
    if (isPlaying && !wasPlaying) {
      anim(albumDisk, [{ transform: 'scale(1)' }, { transform: 'scale(1.05)', offset: .4 }, { transform: 'scale(1)' }], { duration: 750, easing: EASE });
    }

    wasPlaying = isPlaying;
  };

  /* ---- Track change: cover zoom + title fade ---- */
  coverImg.addEventListener('load', function () {
    anim(albumDisk, [{ transform: 'scale(.9)', opacity: .35 }, { transform: 'scale(1)', opacity: 1 }], { duration: 700, easing: EASE });
    anim($('trackTitle'), [{ opacity: 0, transform: 'translate3d(0,8px,0)' }, { opacity: 1, transform: 'none' }], { duration: 550, easing: EASE });
    anim($('trackMeta'), [{ opacity: 0, transform: 'translate3d(0,8px,0)' }, { opacity: 1, transform: 'none' }], { duration: 550, delay: 70, easing: EASE, fill: 'backwards' });
  });

  /* ---- Colour change: cross-fade the ambient layers instead of snapping ---- */
  var _ac = applyColors, orbs = $('bgOrbs');
  var tert = [110, 205, 255], cur = [dominantColors[0].slice(), dominantColors[1].slice(), tert.slice()], tw = 0;
  function setVars(c) {
    var s = document.documentElement.style;
    s.setProperty('--primary', c[0].map(Math.round).join(','));
    s.setProperty('--secondary', c[1].map(Math.round).join(','));
    s.setProperty('--tertiary', c[2].map(Math.round).join(','));
  }
  function dist(a, b) { return Math.sqrt(Math.pow(a[0]-b[0],2) + Math.pow(a[1]-b[1],2) + Math.pow(a[2]-b[2],2)); }
  function pickTertiary(img, c1, c2) {
    try {
      var cv = document.createElement('canvas'); cv.width = cv.height = 32;
      var x = cv.getContext('2d'); x.drawImage(img, 0, 0, 32, 32);
      var d = x.getImageData(0, 0, 32, 32).data, bk = {};
      for (var i = 0; i < d.length; i += 4) {
        var mx = Math.max(d[i], d[i+1], d[i+2]), mn = Math.min(d[i], d[i+1], d[i+2]);
        if (mx < 50 || mn > 225) continue;
        var k = (d[i]>>4) + ',' + (d[i+1]>>4) + ',' + (d[i+2]>>4);
        bk[k] = (bk[k] || 0) + 1 + 2 * (mx - mn) / mx;
      }
      var list = Object.keys(bk).map(function (k) {
        return { c: k.split(',').map(function (n) { return n * 16 + 8; }), w: bk[k] };
      }).sort(function (a, b) { return b.w - a.w; });
      for (var j = 0; j < list.length; j++) if (dist(list[j].c, c1) > 70 && dist(list[j].c, c2) > 70) return list[j].c;
    } catch (e) {}
    return [0, 1, 2].map(function (n) { var m = (c1[n] + c2[n]) / 2; return m + (255 - m) * 0.3; });
  }
  applyColors = function () {
    var from = cur.map(function (c) { return c.slice(); });
    _ac();
    tert = pickTertiary(coverImg, dominantColors[0], dominantColors[1]);
    var to = [dominantColors[0].slice(), dominantColors[1].slice(), tert.slice()];
    anim($('bgBlur'), [{ opacity: .2 }, { opacity: .9 }], { duration: 1600, easing: EASE });
    anim(orbs, [{ opacity: .25 }, { opacity: 1 }], { duration: 1800, easing: EASE });
    cancelAnimationFrame(tw);
    if (RM.matches) { cur = to; setVars(to); return; }
    setVars(from);
    var t0 = performance.now(), D = 1600, lastS = 0;
    (function step(now) {
      var k = Math.min(1, (now - t0) / D), e = 1 - Math.pow(1 - k, 3);
      if (k === 1 || now - lastS > 32) {
        lastS = now;
        cur = to.map(function (c, i) { return c.map(function (v, j) { return from[i][j] + (v - from[i][j]) * e; }); });
        setVars(cur);
      }
      if (k < 1) tw = requestAnimationFrame(step);
    })(t0);
  };

  /* ---- Lyrics: soft line change ---- */
  var _sl = showLyric;
  showLyric = function (idx) {
    var prev = currentLyricIdx;
    _sl(idx);
    if (currentLyricIdx !== prev) {
      anim(lyricsLine, [{ opacity: 0, transform: 'translate3d(0,10px,0) scale(.98)' }, { opacity: 1, transform: 'translate3d(0,0,0) scale(1.03)' }], { duration: 450, easing: EASE });
    }
  };

  /* ---- Per-frame ambient pulse (opacity/transform only) ---- */
  var pulse = $('bgPulse'), _po = '', _ps = '';
  window.__premiumFrame = function (b, m) {
    if (!pulse || RM.matches) return;
    var o = (0.15 + b * 0.9 * animIntensity).toFixed(3), sc = 'scale(' + (0.9 + b * 0.35 + m * 0.1).toFixed(3) + ')';
    if (o !== _po) { _po = o; pulse.style.opacity = o; }
    if (sc !== _ps) { _ps = sc; pulse.style.transform = sc; }
  };

  /* ---- Progress bar: transform-driven fill + thumb, instant drag feedback ---- */
  var W = 0, curP = 0;
  function setP(p) {
    curP = Math.max(0, Math.min(1, p));
    progressBar.style.setProperty('--p', curP.toFixed(4));
    progressBar.style.setProperty('--tx', ((rtl ? -1 : 1) * curP * W).toFixed(1) + 'px');
  }
  window.__setProgress = setP; // used by timeupdate to avoid style.width + MutationObserver thrash
  function measure() { W = progressBar.clientWidth; setP(curP); }
  if (window.ResizeObserver) new ResizeObserver(measure).observe(progressBar);
  measure();
  // Fallback bridge only when something still writes progressFill.style.width
  new MutationObserver(function () {
    if (progressBar.classList.contains('dragging')) return;
    var w = parseFloat(progressFill.style.width);
    if (!isNaN(w)) setP(w / 100);
  }).observe(progressFill, { attributes: true, attributeFilter: ['style'] });
  function dragVisual(e) {
    if (!videoEl.duration) return;
    var r = _prect || progressBar.getBoundingClientRect(), p = (e.clientX - r.left) / r.width;
    setP(rtl ? 1 - p : p);
  }
  progressBar.addEventListener('pointerdown', dragVisual);
  progressBar.addEventListener('pointermove', function (e) { if (progressBar.classList.contains('dragging')) dragVisual(e); });


  /* ---- Volume fill + mute state ---- */
  var vs = $('volSlider'), vrow = vs.parentNode;
  function vsync() { vs.style.setProperty('--v', Math.round(vs.value * 100)); vrow.classList.toggle('muted', videoEl.muted); }
  vs.addEventListener('input', vsync);
  document.addEventListener('keydown', function (e) { if (e.code === 'ArrowUp' || e.code === 'ArrowDown') vsync(); });
  vsync();

  /* ---- Toast hooks (run after the original handlers) ---- */
  $('btnShuffle').addEventListener('click', function () { toast(isShuffle ? 'التشغيل العشوائي: مفعّل' : 'التشغيل العشوائي: متوقف'); });
  $('btnRepeat').addEventListener('click', function () { toast(['تكرار: متوقف', 'تكرار: الكل', 'تكرار: واحد'][repeatMode]); });
  $('btnMute').addEventListener('click', function () { vsync(); toast(videoEl.muted ? 'تم كتم الصوت' : 'تم إلغاء الكتم'); });
  $('fileInput').addEventListener('change', function (e) {
    var n = [].filter.call(e.target.files || [], function (f) { return !!mediaKind(f); }).length;
    if (n) toast(n === 1 ? 'تمت إضافة ملف واحد' : 'تمت إضافة ' + n + ' ملفات');
  }, true);
  $('coverInput').addEventListener('change', function (e) { if (e.target.files && e.target.files.length && currentIndex >= 0) toast('تم تحديث الغلاف'); }, true);
  $('modalSave').addEventListener('click', function () { toast('تم حفظ الكلمات'); });

  updatePlayIcons();
})();

;
/* Aura - Ambient decoration
   Dust, pointer light, cover tilt and bass-driven micro motion. */
/* ==================================================================
   PASS 2 — decorative helpers only (no app logic)
   ================================================================== */
(function () {
  var RM = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* floating dust */
  var dust = $('bgDust');
  if (dust && !RM.matches) {
    var n = LITE ? 8 : 16, frag = document.createDocumentFragment();
    for (var i = 0; i < n; i++) {
      var d = document.createElement('i');
      d.style.cssText = '--x:' + (Math.random() * 100).toFixed(1) + '%;--s:' + (1.5 + Math.random() * 2.5).toFixed(1) + 'px;' +
        '--d:' + (24 + Math.random() * 26).toFixed(1) + 's;--dl:-' + (Math.random() * 40).toFixed(1) + 's;' +
        '--dx:' + ((Math.random() - 0.5) * 120).toFixed(0) + 'px';
      frag.appendChild(d);
    }
    dust.appendChild(frag);
  }

  /* pointer light on cards (transform-only) */
  var fine = window.matchMedia('(hover:hover) and (pointer:fine)').matches;
  [playerCard, document.querySelector('.side-card')].forEach(function (card) {
    if (!card) return;
    var s = document.createElement('i'); s.className = 'spot'; s.setAttribute('aria-hidden', 'true');
    card.insertBefore(s, card.firstChild);
    if (!fine || RM.matches) return;
    var raf = 0, px = 0, py = 0;
    card.addEventListener('pointermove', function (e) {
      var r = card.getBoundingClientRect(); px = e.clientX - r.left; py = e.clientY - r.top;
      if (!raf) raf = requestAnimationFrame(function () { raf = 0; s.style.transform = 'translate3d(' + px.toFixed(0) + 'px,' + py.toFixed(0) + 'px,0)'; });
    }, { passive: true });
  });

  /* gentle cover tilt (mouse or touch) */
  var aw = $('albumWrap'), tx = 0, ty = 0, traf = 0;
  function tilt() { traf = 0; aw.style.setProperty('--rx', tx.toFixed(2) + 'deg'); aw.style.setProperty('--ry', ty.toFixed(2) + 'deg'); }
  function req() { if (!traf) traf = requestAnimationFrame(tilt); }
  stageWrap.addEventListener('pointermove', function (e) {
    if (RM.matches || currentMode !== 'audio') return;
    var r = stageWrap.getBoundingClientRect();
    ty = ((e.clientX - r.left) / r.width - 0.5) * 10;
    tx = -((e.clientY - r.top) / r.height - 0.5) * 10;
    req();
  }, { passive: true });
  ['pointerleave', 'pointerup', 'pointercancel'].forEach(function (ev) {
    stageWrap.addEventListener(ev, function () { tx = 0; ty = 0; req(); });
  });

  /* reflection follows the current cover */
  coverImg.addEventListener('load', function () {
    var src = coverImg.currentSrc || coverImg.src;
    if (src) aw.style.setProperty('--cover', 'url("' + src + '")');
  });

  /* bass-driven micro vibration (individual `scale` property, composites with existing animations) */
  var ring = document.querySelector('.album-ring'), old = window.__premiumFrame, _as = '', _rs = '';
  window.__premiumFrame = function (b, m) {
    if (old) old(b, m);
    if (RM.matches) return;
    var a1 = (1 + b * 0.025 * animIntensity).toFixed(3), r1 = (1 + b * 0.045 * animIntensity).toFixed(3);
    if (a1 !== _as) { _as = a1; aw.style.scale = a1; }
    if (ring && r1 !== _rs) { _rs = r1; ring.style.scale = r1; }
  };
})();

;
/* Aura - Video stage
   Keeps the stage at the real aspect ratio of the loaded video. */
/* ==================================================================
   VIDEO STAGE — follows the real aspect ratio of the loaded video
   ================================================================== */
listenMedia('loadedmetadata', function () {
  var w = videoEl.videoWidth, h = videoEl.videoHeight;
  if (currentMode === 'video' && w > 0 && h > 0) {
    stageWrap.style.setProperty('--va', Math.max(0.42, Math.min(2.4, w / h)).toFixed(4));
  } else {
    stageWrap.style.removeProperty('--va');
  }
  requestAnimationFrame(resizeCanvases);
});
(function () {
  var _sm = setMode;
  setMode = function (mode) {
    _sm(mode);
    if (mode !== 'video') stageWrap.style.removeProperty('--va');
  };
})();

;
/* Aura - Lyrics screen
   Full-screen karaoke view with per-word timing and auto-centering. */
/* ==================================================================
   LYRICS SCREEN — full-screen karaoke view (music only, never video)
   ================================================================== */
(function () {
  var view = $('lyricsView'), scroller = $('lvScroll'), box = $('lvLines'), prog = $('lvProgFill');
  var lines = [], builtFor = null, idx = -2, isOpen = false, raf = 0, userUntil = 0, lastFocus = null;
  var RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  var RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
  var STEPS = 24, lastProg = -1;

  function build() {
    builtFor = lyricsData;
    box.textContent = '';
    lines = []; idx = -2; lastProg = -1;
    $('lvTitle').textContent = $('trackTitle').textContent;
    $('lvSub').textContent = $('trackMeta').textContent;
    var has = lyricsData.length > 0;
    view.classList.toggle('empty', !has);
    if (!has) return;
    var frag = document.createDocumentFragment();
    lyricsData.forEach(function (l, i) {
      var el = document.createElement('div');
      var timed = l.time >= 0;
      el.className = 'lv-line' + (timed ? ' timed' : ' plain');
      el.dataset.i = i;
      var tn = -1;
      for (var j = i + 1; j < lyricsData.length; j++) if (lyricsData[j].time >= 0) { tn = lyricsData[j].time; break; }
      var chars = l.words.reduce(function (a, w) { return a + w.length + 1; }, 0);
      var words = l.words.map(function (w, k) {
        var s = document.createElement('span');
        s.className = 'lv-w' + (RTL_CHAR.test(w) ? '' : ' ltr');
        s.textContent = w;
        if (k) el.appendChild(document.createTextNode(' '));
        el.appendChild(s);
        return { el: s, s: 0, e: 0, f: -1 };
      });
      if (timed) {
        var cap = l.time + Math.max(2, chars * 0.085);
        var tEnd = l.wt
          ? Math.max(l.end != null ? l.end : 0, l.wt[l.wt.length - 1] + Math.max(0.4, l.words[l.words.length - 1].length * 0.085))
          : cap;
        if (tn >= 0) tEnd = Math.min(tEnd, tn);
        if (tEnd < l.time + 0.3) tEnd = l.time + 0.3;
        var acc = 0;
        words.forEach(function (w, k) {
          if (l.wt) {
            w.s = l.wt[k];
            w.e = k + 1 < l.wt.length ? l.wt[k + 1] : tEnd;
          } else {
            var span = (tEnd - l.time) / chars;
            w.s = l.time + acc * span; acc += l.words[k].length + 1; w.e = l.time + acc * span;
          }
          if (w.e <= w.s) w.e = w.s + 0.05;
        });
      }
      lines.push({ el: el, t: l.time, words: words });
      frag.appendChild(el);
    });
    box.appendChild(frag);
  }

  function setLine(li, cls, f) {
    var L = lines[li];
    L.el.classList.toggle('past', cls === 1);
    L.el.classList.toggle('on', cls === 2);
    if (L.t < 0) return;
    for (var k = 0; k < L.words.length; k++) {
      var w = L.words[k];
      if (w.f !== f) { w.f = f; w.el.style.setProperty('--f', (f / STEPS).toFixed(3)); }
    }
  }

  function center(li) {
    if (li < 0 || Date.now() < userUntil) return;
    var el = lines[li].el;
    var top = el.offsetTop + el.offsetHeight / 2 - scroller.clientHeight / 2;
    scroller.scrollTo({ top: Math.max(0, top), behavior: RM.matches ? 'auto' : 'smooth' });
  }

  function update() {
    if (builtFor !== lyricsData) build();
    var n = lines.length;
    if (!n) return;
    var t = videoEl.currentTime || 0, ni = -1;
    for (var i = 0; i < n; i++) {
      var s = lines[i].t;
      if (s >= 0 && s <= t + 0.04) ni = i; else if (s > t) break;
    }
    if (ni !== idx) {
      idx = ni;
      for (var li = 0; li < n; li++) setLine(li, li < ni ? 1 : (li === ni ? 2 : 0), li < ni ? STEPS : 0);
      center(ni);
    }
    if (ni >= 0) {
      var L = lines[ni];
      for (var k = 0; k < L.words.length; k++) {
        var w = L.words[k];
        var f = (t - w.s) / (w.e - w.s);
        var q = f <= 0 ? 0 : f >= 1 ? STEPS : Math.round(f * STEPS);
        if (q !== w.f) { w.f = q; w.el.style.setProperty('--f', (q / STEPS).toFixed(3)); }
      }
    }
    var d = videoEl.duration, p = d > 0 && isFinite(d) ? Math.round(t / d * 1000) : 0;
    if (p !== lastProg) { lastProg = p; prog.style.transform = 'scaleX(' + (p / 1000) + ')'; }
  }

  function loop() {
    raf = 0;
    if (!isOpen || document.hidden) return;
    update();
    if (isPlaying) raf = requestAnimationFrame(loop);
  }
  function kick() { if (isOpen && !raf && !document.hidden) raf = requestAnimationFrame(loop); }

  function icons() {
    $('lvIcPlay').style.display = isPlaying ? 'none' : 'block';
    $('lvIcPause').style.display = isPlaying ? 'block' : 'none';
    $('lvPlay').setAttribute('aria-label', isPlaying ? 'إيقاف مؤقت' : 'تشغيل');
  }

  function openView() {
    if (currentIndex < 0 || currentMode !== 'audio') return;
    lastFocus = document.activeElement;
    build();
    isOpen = true;
    view.classList.add('show');
    view.setAttribute('aria-hidden', 'false');
    document.documentElement.classList.add('lv-open');
    icons();
    userUntil = 0;
    update();
    requestAnimationFrame(function () { center(idx); });
    kick();
    try { $('lvClose').focus({ preventScroll: true }); } catch (e) {}
  }
  function closeView() {
    if (!isOpen) return;
    isOpen = false;
    view.classList.remove('show');
    view.setAttribute('aria-hidden', 'true');
    document.documentElement.classList.remove('lv-open');
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    try { if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }
  window.openLyricsView = openView;
  window.closeLyricsView = closeView;

  $('lvClose').addEventListener('click', closeView);
  $('lvEdit').addEventListener('click', openLyricsEditor);
  $('lvAdd').addEventListener('click', openLyricsEditor);
  $('lvLrc').addEventListener('click', function () { $('btnLoadLrc').click(); });
  $('lvPlay').addEventListener('click', function () { togglePlay(); });

  box.addEventListener('click', function (e) {
    var el = e.target.closest ? e.target.closest('.lv-line') : null;
    if (!el) return;
    var L = lines[+el.dataset.i];
    if (L && L.t >= 0 && videoEl.duration) { userUntil = 0; videoEl.currentTime = Math.max(0, L.t); kick(); }
  });
  ['wheel', 'touchstart', 'pointerdown'].forEach(function (ev) {
    scroller.addEventListener(ev, function () { userUntil = Date.now() + 3500; }, { passive: true });
  });
  ['play', 'pause', 'seeked', 'loadedmetadata', 'durationchange'].forEach(function (ev) {
    listenMedia(ev, kick);
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) kick(); });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var m = $('lyricsModal');
    if (m.classList.contains('show')) { m.classList.remove('show'); return; }
    closeView();
  });

  var _upi = updatePlayIcons;
  updatePlayIcons = function () { _upi(); icons(); kick(); };
  var _sl = setLyrics;
  setLyrics = function (raw) { _sl(raw); kick(); };
  var _sm2 = setMode;
  setMode = function (mode) { _sm2(mode); if (mode !== 'audio') closeView(); };
  var _pi = playIndex;
  playIndex = function (i) {
    _pi(i);
    if (isOpen) { if (currentMode !== 'audio') closeView(); else kick(); }
  };
})();

;
/* Aura - Earth widget
   Small WebGL globe driven by playback and the analyser. */
/* ==================================================================
   EARTH WIDGET — small WebGL globe, driven by playback + the analyser
   ================================================================== */
(function () {
  'use strict';
  var wrap = document.getElementById('earthWidget'), cv = document.getElementById('earthCanvas');
  if (!wrap || !cv) return;
  /* Decorative only, and it pulls four textures from a CDN: skip it on phones and
     on low-power devices so the player never waits on a third-party download. */
  if (document.documentElement.classList.contains('phone') ||
      (window.AuraPerf && AuraPerf.tier === 'low') ||
      (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
    wrap.hidden = true; wrap.style.display = 'none';
    return;
  }

  // Swap these for local files to run fully offline: window.EARTH_TEXTURES = {day,night,spec,cloud}
  var BASE = 'https://cdn.jsdelivr.net/gh/mrdoob/three.js@r128/examples/textures/planets/';
  var TEX = window.EARTH_TEXTURES || {
    day: BASE + 'earth_atmos_2048.jpg',
    night: BASE + 'earth_lights_2048.png',
    spec: BASE + 'earth_specular_2048.jpg',
    cloud: BASE + 'earth_clouds_1024.png'
  };
  var TW = 512, TH = 256, TAU = Math.PI * 2;
  var W0 = 0.1;                 // rad/s at full speed (~63 s per turn)
  var CLOUD_K = 1.12;           // clouds drift a little faster than the surface
  var SPIN_MS = 1700;
  var RMQ = window.matchMedia('(prefers-reduced-motion: reduce)');

  var gl = null, prog = null, buf = null, texA = null, texB = null, uRot, uCloud, uGlow, uAA;
  var ready = false, lost = false, raf = 0, last = 0, keepUntil = 0, disposed = false;
  var rot = 0, cloud = 0, w = 0, hover = 0, hoverV = 0, bassIn = 0, lastIn = 0, bassG = 0, bassAvg = 0;
  var pulse = 0, lastBeat = 0, spinOn = false, spinT = 0, lastScale = 1, lastGlow = -1, px = 0;

  var VS = 'attribute vec2 a;varying vec2 v;void main(){v=a;gl_Position=vec4(a,0.,1.);}';
  var FS = [
    '#ifdef GL_FRAGMENT_PRECISION_HIGH', 'precision highp float;', '#else', 'precision mediump float;', '#endif',
    'varying vec2 v;uniform sampler2D uA;uniform sampler2D uB;uniform float uRot,uCloud,uGlow,uAA;',
    'const float R=0.735,PI=3.14159265,TAU=6.2831853,TILT=0.4091;',
    'const vec3 SUN=vec3(-0.62,0.30,0.73);',
    'vec3 lin(vec3 c){return pow(c,vec3(2.2));}',
    'void main(){',
    ' vec2 p=v/R;float rr=length(p);vec3 sun=normalize(SUN);',
    ' vec3 atmo=vec3(0.28,0.52,1.0);',
    ' float cov=clamp((1.0-rr)/uAA+0.5,0.0,1.0);',
    ' vec3 sph=vec3(0.0);',
    ' if(rr<1.0+uAA){',
    '  float z=sqrt(max(1.0-rr*rr,0.0));vec3 n=vec3(p,z);',
    '  float ct=cos(TILT),st=sin(TILT);',
    '  vec3 q=vec3(n.x*ct-n.y*st,n.x*st+n.y*ct,n.z);',
    '  float th=atan(q.x,q.z);float lat=asin(clamp(q.y,-1.0,1.0));',
    '  float vv=0.5-lat/PI;float u=(th-uRot)/TAU+0.5;float uc=(th-uCloud)/TAU+0.5;',
    '  vec4 A=texture2D(uA,vec2(u,vv));vec4 Bn=texture2D(uB,vec2(u,vv));',
    '  float cl=texture2D(uB,vec2(uc,vv)).a;float cs=texture2D(uB,vec2(uc-0.006,vv+0.004)).a;',
    '  float ndl=dot(n,sun);float lam=max(ndl,0.0);',
    '  float dayF=smoothstep(-0.10,0.22,ndl);',
    '  vec3 alb=lin(A.rgb);float spec=A.a;',
    '  float cloudC=smoothstep(0.22,0.92,cl)*0.88;',
    '  float shadow=smoothstep(0.30,0.95,cs)*0.30*(1.0-cloudC);',
    '  vec3 H=normalize(sun+vec3(0.0,0.0,1.0));float ns=max(dot(n,H),0.0);',
    '  float sp=pow(ns,70.0)*spec*1.15+pow(ns,12.0)*spec*0.10;',
    '  float fres=pow(1.0-n.z,4.0);',
    '  vec3 sunCol=vec3(1.0,0.97,0.92);',
    '  vec3 s=alb*(1.0-shadow)*(lam*1.55*sunCol+0.015);',
    '  s+=sp*sunCol*dayF*(1.0-cloudC);',
    '  s+=atmo*fres*spec*0.22*dayF*(1.0-cloudC);',
    '  s=mix(s,vec3(lam*1.45+0.02),cloudC);',
    '  float nightF=1.0-smoothstep(-0.02,0.18,ndl);',
    '  s+=pow(Bn.rgb,vec3(1.3))*1.9*nightF*(1.0-cloudC*0.8);',
    '  s+=vec3(0.004,0.008,0.016)*nightF;',
    '  float rim=pow(1.0-n.z,2.6);float litRim=0.18+0.82*smoothstep(-0.35,0.55,ndl);',
    '  s+=atmo*rim*litRim*(0.55+uGlow*0.8);',
    '  s=s/(1.0+0.25*s);',
    '  sph=pow(max(s,0.0),vec3(1.0/2.2));',
    ' }',
    ' float outer=max(rr-1.0,0.0);',
    ' vec2 dv=rr>0.0001?p/rr:vec2(0.0);',
    ' float side=0.35+0.65*smoothstep(-0.6,0.7,dot(dv,normalize(sun.xy)));',
    ' float halo=exp(-outer*15.0)*0.38*side*(1.0+uGlow*0.9);',
    ' float ha=clamp(halo,0.0,0.7)*(1.0-cov);',
    ' gl_FragColor=vec4(sph*cov+atmo*ha,cov+ha);',
    '}'
  ].join('\n');

  /* ---------- procedural fallback (only used if the texture files cannot load) ---------- */
  function h3(x, y, z) {
    var h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(z, 1274126177);
    h = Math.imul(h ^ (h >>> 13), 1103515245);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  function vn(x, y, z) {
    var xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    var xf = x - xi, yf = y - yi, zf = z - zi;
    xf = xf * xf * (3 - 2 * xf); yf = yf * yf * (3 - 2 * yf); zf = zf * zf * (3 - 2 * zf);
    function l(a, b, t) { return a + (b - a) * t; }
    return l(
      l(l(h3(xi, yi, zi), h3(xi + 1, yi, zi), xf), l(h3(xi, yi + 1, zi), h3(xi + 1, yi + 1, zi), xf), yf),
      l(l(h3(xi, yi, zi + 1), h3(xi + 1, yi, zi + 1), xf), l(h3(xi, yi + 1, zi + 1), h3(xi + 1, yi + 1, zi + 1), xf), yf), zf);
  }
  function fbm(x, y, z) { return vn(x, y, z) * 0.5 + vn(x * 2, y * 2, z * 2) * 0.25 + vn(x * 4, y * 4, z * 4) * 0.15 + vn(x * 8, y * 8, z * 8) * 0.1; }
  function procedural(A, B) {
    for (var j = 0; j < TH; j++) {
      var lat = (0.5 - (j + 0.5) / TH) * Math.PI, cl = Math.cos(lat), sl = Math.sin(lat);
      for (var i = 0; i < TW; i++) {
        var lon = ((i + 0.5) / TW - 0.5) * TAU, x = cl * Math.cos(lon), y = sl, z = cl * Math.sin(lon);
        var e = fbm(x * 2.3 + 7.1, y * 2.3 + 3.7, z * 2.3 + 1.3), o = (j * TW + i) * 4;
        var land = e > 0.54, ice = Math.abs(lat) > 1.22, r, g, b, sp = 0, lights = 0;
        if (ice) { r = 235; g = 240; b = 245; }
        else if (land) {
          var m = Math.min(1, (e - 0.54) * 6), dry = Math.abs(lat) < 0.55 ? fbm(x * 5, y * 5, z * 5) : 0.2;
          r = 70 + dry * 120 + m * 20; g = 100 + (1 - dry) * 50 - m * 15; b = 55 + dry * 20;
        } else { var d = Math.min(1, (0.54 - e) * 5); r = 14 - d * 8; g = 60 - d * 28; b = 130 - d * 40; sp = 255; }
        if (land && !ice && fbm(x * 14, y * 14, z * 14) > 0.62 && Math.abs(lat) < 1.0) lights = 220;
        A[o] = r; A[o + 1] = g; A[o + 2] = b; A[o + 3] = sp;
        B[o] = lights; B[o + 1] = lights * 0.78; B[o + 2] = lights * 0.45;
        B[o + 3] = Math.max(0, Math.min(255, (fbm(x * 3.2 + 19, y * 3.2 + 5, z * 3.2 + 11) - 0.46) * 520));
      }
    }
  }

  /* ---------- texture loading: 4 files -> two packed 512x256 textures ---------- */
  function loadImg(url) {
    return new Promise(function (res) {
      var im = new Image(), done = false;
      function fin(v) { if (done) return; done = true; clearTimeout(to); im.onload = im.onerror = null; res(v); }
      var to = setTimeout(function () { fin(null); }, 15000);
      im.crossOrigin = 'anonymous'; im.decoding = 'async';
      im.onload = function () { fin(im); };
      im.onerror = function () { fin(null); };
      im.src = url;
    });
  }
  function toData(im) { // progressive halving on a black background, returns RGBA bytes of TWxTH
    var sw = im.naturalWidth || TW, sh = im.naturalHeight || TH, src = im, c = null;
    while (true) {
      var nw = Math.max(TW, sw >> 1), nh = Math.max(TH, sh >> 1);
      if (sw <= TW) { nw = TW; nh = TH; }
      c = document.createElement('canvas'); c.width = nw; c.height = nh;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#000'; x.fillRect(0, 0, nw, nh);
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
      x.drawImage(src, 0, 0, nw, nh);
      src = c; sw = nw; sh = nh;
      if (nw === TW && nh === TH) return x.getImageData(0, 0, TW, TH).data;
    }
  }
  function buildTextures() {
    return Promise.all([loadImg(TEX.day), loadImg(TEX.night), loadImg(TEX.spec), loadImg(TEX.cloud)]).then(function (im) {
      var A = new Uint8Array(TW * TH * 4), B = new Uint8Array(TW * TH * 4), n = TW * TH;
      if (!im[0]) { procedural(A, B); return [A, B]; }
      var d = toData(im[0]), s = im[2] ? toData(im[2]) : null, ni = im[1] ? toData(im[1]) : null, c = im[3] ? toData(im[3]) : null;
      for (var i = 0; i < n; i++) {
        var o = i * 4, r = d[o], g = d[o + 1], b = d[o + 2];
        A[o] = r; A[o + 1] = g; A[o + 2] = b;
        A[o + 3] = s ? s[o] : ((b > r * 1.15 && b >= g * 0.95) ? 255 : 0);
        if (ni) { B[o] = ni[o]; B[o + 1] = ni[o + 1]; B[o + 2] = ni[o + 2]; }
        B[o + 3] = c ? c[o] : 0;
      }
      if (!c) { var Q = new Uint8Array(TW * TH * 4), P = new Uint8Array(TW * TH * 4); procedural(Q, P); for (var k = 0; k < n; k++) B[k * 4 + 3] = P[k * 4 + 3]; }
      return [A, B];
    });
  }

  /* ---------- WebGL ---------- */
  function shader(type, src) {
    var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); return null; }
    return s;
  }
  function makeTex(data, unit) {
    var t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TW, TH, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    var an = gl.getExtension('EXT_texture_filter_anisotropic');
    if (an) gl.texParameterf(gl.TEXTURE_2D, an.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, gl.getParameter(an.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
    return t;
  }
  function initGL(texData) {
    if (!gl) {
      var o = { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, powerPreference: 'low-power', preserveDrawingBuffer: false };
      gl = cv.getContext('webgl', o) || cv.getContext('experimental-webgl', o);
      if (!gl) return false;
    }
    var vs = shader(gl.VERTEX_SHADER, VS), fs = shader(gl.FRAGMENT_SHADER, FS);
    if (!vs || !fs) return false;
    prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);
    buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    var loc = gl.getAttribLocation(prog, 'a'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    texA = makeTex(texData[0], 0); texB = makeTex(texData[1], 1);
    gl.uniform1i(gl.getUniformLocation(prog, 'uA'), 0); gl.uniform1i(gl.getUniformLocation(prog, 'uB'), 1);
    uRot = gl.getUniformLocation(prog, 'uRot'); uCloud = gl.getUniformLocation(prog, 'uCloud');
    uGlow = gl.getUniformLocation(prog, 'uGlow'); uAA = gl.getUniformLocation(prog, 'uAA');
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
    px = 0; lastGlow = -1;
    resize();
    return true;
  }
  function resize() {
    if (!gl) return;
    var css = cv.clientWidth || wrap.clientWidth * 1.36 || 60;
    var n = Math.max(24, Math.round(css * Math.min(window.devicePixelRatio || 1, 2)));
    if (n === px) return;
    px = n; cv.width = n; cv.height = n;
    gl.viewport(0, 0, n, n);
    gl.uniform1f(uAA, (1.25 * 2 / n) / 0.735);
    draw();
  }
  function draw() {
    if (!gl || lost || !ready) return;
    var g = Math.round(Math.min(1, 0.22 * hoverV + 0.35 * bassG) * 200) / 200;
    if (g !== lastGlow) { lastGlow = g; gl.uniform1f(uGlow, g); }
    gl.uniform1f(uRot, spinOn ? rot + spinAngle() : rot);
    gl.uniform1f(uCloud, cloud);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function spinAngle() {
    var k = Math.min(1, spinT / SPIN_MS);
    return (0.5 - 0.5 * Math.cos(Math.PI * k)) * TAU;   // ease in-out, exactly one turn
  }

  /* ---------- animation loop: runs only while something is moving ---------- */
  var FM = (typeof LITE !== 'undefined' && LITE) ? 32 : 0;
  function frame(now) {
    raf = 0;
    if (disposed || lost || !ready || document.hidden) return;
    if (FM && last && now - last < FM - 2) { raf = requestAnimationFrame(frame); return; }
    var dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016; last = now;
    var playing = !!isPlaying, rm = RMQ.matches;
    var target = rm ? W0 * 0.3 : (playing ? W0 : W0 * 0.22);
    w += (target - w) * (1 - Math.exp(-dt / (playing ? 1.4 : 1.8)));      // inertia both ways
    if (rm && !playing && w < 0.0006) w = 0;
    rot = (rot + w * dt) % TAU; cloud = (cloud + w * CLOUD_K * dt) % TAU;
    if (spinOn) { spinT += dt * 1000; if (spinT >= SPIN_MS) { spinOn = false; spinT = 0; } }
    hoverV += (hover - hoverV) * (1 - Math.exp(-dt / 0.18));
    var fresh = playing && now - lastIn < 160;
    bassG += ((fresh ? bassIn : 0) - bassG) * (1 - Math.exp(-dt / 0.2));
    pulse *= Math.exp(-dt / 0.16); if (pulse < 0.003) pulse = 0;
    if (!rm) {
      var sc = Math.round((1 + 0.016 * pulse) * 2000) / 2000;
      if (sc !== lastScale) { lastScale = sc; cv.style.transform = 'scale(' + sc + ') translateZ(0)'; }
    }
    draw();
    if (playing || w > 0 || spinOn || pulse > 0 || bassG > 0.004 || Math.abs(hover - hoverV) > 0.004 || now < keepUntil) raf = requestAnimationFrame(frame);
  }
  function wake(ms) {
    if (ms) keepUntil = Math.max(keepUntil, performance.now() + ms);
    if (!raf && ready && !lost && !disposed && !document.hidden) { last = 0; raf = requestAnimationFrame(frame); }
  }

  /* ---------- audio hook (analyser data comes from the player's own loop) ---------- */
  var prevHook = window.__premiumFrame;
  window.__premiumFrame = function (b, m) {
    if (prevHook) prevHook(b, m);
    if (!ready) return;
    var now = performance.now();
    bassIn = b; lastIn = now;
    if (!RMQ.matches && b - bassAvg > 0.035 && now - lastBeat > 240) { lastBeat = now; pulse = 1; }
    bassAvg += (b - bassAvg) * 0.05;
    wake();
  };

  /* ---------- wiring ---------- */
  wrap.addEventListener('click', function () {
    if (!ready || RMQ.matches || spinOn) return;
    spinOn = true; spinT = 0; wake();
  });
  wrap.addEventListener('pointerenter', function (e) { if (e.pointerType === 'mouse') { hover = 1; wake(900); } });
  wrap.addEventListener('pointerleave', function (e) { if (e.pointerType === 'mouse') { hover = 0; wake(900); } });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { if (raf) { cancelAnimationFrame(raf); raf = 0; } } else { last = 0; wake(300); }
  });
  cv.addEventListener('webglcontextlost', function (e) { e.preventDefault(); lost = true; if (raf) { cancelAnimationFrame(raf); raf = 0; } });
  cv.addEventListener('webglcontextrestored', function () {
    lost = false;
    buildTextures().then(function (t) { if (!disposed && initGL(t)) { ready = true; draw(); wake(300); } });
  });
  if (window.ResizeObserver) new ResizeObserver(function () { resize(); }).observe(wrap);
  else window.addEventListener('resize', resize, { passive: true });
  window.addEventListener('pagehide', function () {
    disposed = true; if (raf) cancelAnimationFrame(raf);
    if (gl) {
      try {
        gl.deleteTexture(texA); gl.deleteTexture(texB); gl.deleteBuffer(buf); gl.deleteProgram(prog);
        var ext = gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext();
      } catch (e) {}
    }
  });
  var _upi = updatePlayIcons;
  updatePlayIcons = function () { _upi(); wake(); };

  /* ---------- start (after the player is idle, so first paint is never delayed) ---------- */
  function start() {
    buildTextures().then(function (t) {
      if (disposed) return;
      if (!initGL(t)) { wrap.classList.add('nogl'); return; }
      ready = true; draw(); wrap.classList.add('ready'); wake(200);
    }).catch(function () { wrap.classList.add('nogl'); });
  }
  (window.requestIdleCallback || function (f) { setTimeout(f, 400); })(start, { timeout: 1500 });
})();

;
/* Aura - Platform bridge
   Active only when the player is embedded in the school platform (window.parent.__auraBridge). */
(function(){
 var B=null;try{B=(window.parent&&window.parent!==window)?window.parent.__auraBridge:null}catch(e){}
 if(!B)return; /* تشغيل مستقل = المشغّل الأصلي بدون أي تغيير */
 document.documentElement.classList.add('in-platform');
 var T=function(m){try{B.toast(m)}catch(e){}};
 var adm=function(){try{return !!B.admin()}catch(e){return false}};
 /* عنصرين: واحد موصّل بالمحلل الصوتي (أغاني/ملفات الجهاز) وواحد عادي (روابط خارجية — CORS) */
 var elGraph=videoEl,elPlain=elGraph.cloneNode(false);elPlain.removeAttribute('src');
 (window.__auraMediaListeners||[]).forEach(function(a){try{elPlain.addEventListener.apply(elPlain,a)}catch(e){}});
 function useEl(plain){
  var t=plain?elPlain:elGraph;if(videoEl===t)return;var o=videoEl;
  try{o.pause();o.removeAttribute('src');o.load()}catch(e){}
  try{t.volume=o.volume;t.muted=o.muted}catch(e){}
  if(o.parentNode)o.parentNode.replaceChild(t,o);videoEl=t;
 }
 function hideEmbed(){var e=stageWrap.querySelector('.emb');if(e)e.remove();stageWrap.classList.remove('embedding')}
 function dispName(kind,x,n){
  if(kind==='video'){return (!B.hideTitles()&&x.title)?x.title:('فيديو '+n)}
  return x.title||'أغنية';
 }
 function refresh(){
  var cur=playlist[currentIndex],ck=cur&&cur.key;
  var old={};playlist.forEach(function(it){if(it.remote)old[it.key]=it});
  var local=[];
  var rem=[],n=0;
  (B.songs()||[]).forEach(function(s){
   var k='s'+s.id,o=old[k]||{};
   rem.push({remote:'song',rid:s.id,key:k,name:dispName('song',s),artist:s.artist||'',url:o.url||'',isVideo:false,cover:s.cover||null,thumb:null,vol:s.vol||100,lyrics:parseLRC(s.lyrics||''),lyricsRaw:s.lyrics||'',_id:null});
  });
  (B.videos()||[]).forEach(function(v){
   n++;var k='v'+v.id;
   rem.push({remote:'video',rid:v.id,key:k,name:dispName('video',v,n),rawTitle:v.title||'',url:'',isVideo:true,cover:v.cover||null,thumb:null,lyrics:[],lyricsRaw:'',_id:null});
  });
  playlist=rem.concat(local);
  currentIndex=ck?playlist.findIndex(function(it){return it.key===ck}):(currentIndex>=0&&!cur?-1:currentIndex);
  if(currentIndex<0&&cur&&!cur.remote)currentIndex=playlist.indexOf(cur);
  renderPlaylist();syncChips();
 }
 window.__auraRefresh=refresh;
 /* أول رسم بعد ما المكتبة المحلية تتحمّل */
 var _sm=setMode,first=true;
 setMode=function(m){if(first){first=false;try{refresh()}catch(e){}}return _sm(m)};
 var rtok=0,_pi=playIndex;
 function setBoost(g){try{if(window.__boost&&audioCtx)window.__boost.gain.setTargetAtTime(g,audioCtx.currentTime,.02)}catch(e){}}
 function attachHls(u){
  if(videoEl.canPlayType('application/vnd.apple.mpegurl'))return;
  var go=function(){try{var h=new Hls();h.loadSource(u);h.attachMedia(videoEl);videoEl.__hls=h}catch(e){}};
  if(window.Hls)return go();
  var s=document.createElement('script');s.src='https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.13/hls.min.js';s.onload=go;document.head.appendChild(s);
 }
 function titleUI(it){
  $('trackTitle').textContent=it.name;$('miniTitle').textContent=it.name;
  var sub=it.isVideo?'فيديو':(it.artist||'صوت');$('trackMeta').textContent=sub;$('miniSub').textContent=sub;
  miniPlayer.classList.add('show');
 }
 function session(it){
  try{
   if(!navigator.mediaSession)return;
   navigator.mediaSession.metadata=new MediaMetadata({title:it.name||'منصة التفوق',artist:it.artist||'منصة التفوق',artwork:it.cover&&/^(https?:|data:|blob:)/.test(it.cover)?[{src:it.cover,sizes:'512x512'}]:[]});
   if(!session.d){session.d=1;
    var h=function(a,f){try{navigator.mediaSession.setActionHandler(a,f)}catch(e){}};
    h('play',function(){togglePlay()});h('pause',function(){togglePlay()});h('nexttrack',function(){nextTrack()});h('previoustrack',function(){prevTrack()});
    h('seekto',function(e){try{videoEl.currentTime=e.seekTime}catch(x){}});
   }
  }catch(e){}
 }
 function playEmbed(i,r){
  if(!r||!(r.kind==='yt'?/^[\w-]{6,20}$/.test(String(r.id)):/^\d+$/.test(String(r.id))))return;
  var it=playlist[i];stopMedia();hideEmbed();currentIndex=i;
  if(currentMode!=='video'){var cm=currentMode;currentMode='video'}
  setMode('video');
  var src=r.kind==='yt'?'https://www.youtube-nocookie.com/embed/'+r.id+'?autoplay=1&playsinline=1&rel=0&modestbranding=1':'https://player.vimeo.com/video/'+r.id+'?autoplay=1&playsinline=1';
  var f=document.createElement('iframe');f.className='emb';f.allow='autoplay; fullscreen; picture-in-picture; encrypted-media';f.setAttribute('allowfullscreen','');f.src=src;
  stageWrap.appendChild(f);stageWrap.classList.add('embedding');
  currentIndex=i;loading.classList.remove('show');titleUI(it);coverImg.src=safeImgSrc(it.cover)||defaultCover();coverImg.alt=it.name?('غلاف: '+it.name):'غلاف الأغنية';markActive();

 }
 playIndex=function(i){
  var it=playlist[i];if(!it)return;
  rtok++;hideEmbed();
  if(!it.remote){useEl(false);setBoost(1);_pi(i);syncChips();session(it);return}
  var tok=rtok;
  if(B.stopPlatform)B.stopPlatform();
  stopMedia();currentIndex=i;markActive();loading.classList.add('show');titleUI(it);
  if(it.isVideo&&currentMode!=='video'){setMode('video');currentIndex=i}
  if(!it.isVideo&&currentMode!=='audio'){setMode('audio');currentIndex=i}
  B.resolve(it.remote,it.rid).then(function(r){
   if(tok!==rtok)return;
   if(r.kind==='yt'||r.kind==='vimeo'){playEmbed(i,r);syncChips();return}
   var blob=/^blob:/.test(r.url);
   useEl(!blob);
   if(it._burl&&it._burl!==r.url&&/^blob:/.test(it._burl)){try{URL.revokeObjectURL(it._burl)}catch(e){}}
   it.url=r.url;it._burl=r.url;
   try{videoEl.setAttribute('referrerpolicy','no-referrer')}catch(e){}
   _pi(i);
   if(r.kind==='hls')attachHls(r.url);
   setBoost(blob&&!it.isVideo?Math.min(1.5,(it.vol||100)/100):1);
   syncChips();session(it);
  }).catch(function(e){
   if(tok!==rtok)return;loading.classList.remove('show');
   T((e&&e.message)||'تعذّر تشغيل الملف');
  });
 };
 /* قراءة فقط للطالب: مفيش تعديل كلمات/غلاف للملفات اللي من المنصة */
 function syncChips(){
  var it=playlist[currentIndex],de=document.documentElement;
  de.classList.toggle('cur-remote',!!(it&&it.remote));
  de.classList.toggle('is-admin',adm());
  de.classList.toggle('no-lyr',!(it&&it.lyrics&&it.lyrics.length));
 }
 /* كلمات: الأدمن بس يحفظها على المنصة */
 var _sl=setLyrics;
 setLyrics=function(raw){
  var it=playlist[currentIndex];
  if(it&&it.remote){
   if(!adm()){T('الكلمات بتتعدّل من الأدمن بس');return}
   B.saveLyrics(it.rid,raw||'').then(function(){T('اتحفظت كلمات الأغنية على المنصة')},function(){T('فشل حفظ الكلمات — اتأكد من الاتصال')});
  }
  return _sl(raw);
 };
 /* قائمة التشغيل: إخفاء حذف الملفات المحلية للمنصة + زرار تعديل الاسم */
 var _rp=renderPlaylist;
 renderPlaylist=function(){
  _rp();
  var lis=playlistEl.children;
  for(var n=0;n<lis.length;n++){
   var li=lis[n],it=playlist[li._i];if(!it)continue;
   var rm=li.querySelector('.plist-remove');
   if(it.remote){if(rm)rm.remove()}
   if(it.isVideo&&(!it.remote||adm())){
    var b=document.createElement('button');b.className='plist-edit';b.setAttribute('data-i',li._i);b.setAttribute('aria-label','تغيير الاسم');b.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';
    li.appendChild(b);
   }
  }
  if(!lis.length){
   var sp=emptyState.querySelector('span');
   if(sp&&currentMode==='audio'&&!B.signedIn())sp.textContent='سجّل دخول عشان تسمع أغاني المنصة';
  }
 };
 playlistEl.addEventListener('click',function(e){
  var b=e.target.closest('.plist-edit');if(!b)return;
  e.stopPropagation();e.preventDefault();
  var it=playlist[+b.getAttribute('data-i')];if(!it)return;
  B.ask('اسم الفيديو',it.remote?(it.rawTitle||''):it.name).then(function(v){
   if(v==null)return;v=String(v).trim();
   if(!it.remote){if(!v)return;it.name=v;renderPlaylist();if(playlist[currentIndex]===it)titleUI(it);schedulePersist();return}
   if(!v){T('اكتب اسم، أو الأدمن يفعّل «إخفاء أسماء الفيديوهات» من الإعدادات');return}
   B.renameVideo(it.rid,v).then(function(){T('اتغيّر الاسم');refresh()},function(){T('فشل تغيير الاسم')});
  });
 },true);
 /* أزرار علوية: رجوع للمنصة + رفع للمنصة (أدمن) */
 var top=document.querySelector('.top-actions');
 if(top){
  if(B.canBack()){var bk=document.createElement('button');bk.id='plBack';bk.className='pl-top';bk.type='button';bk.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg><span>المنصة</span>';bk.onclick=function(){B.close()};top.insertBefore(bk,top.firstChild)}
 }
 var add=$('btnAdd');
 if(add)add.style.display='none';
 window.addFiles=function(){};
 if(add&&add.parentNode){
  var up=document.createElement('button');up.id='btnUpPlat';up.className='add-btn plat';up.type='button';up.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M5 20h14"/></svg><span>رفع للمنصة</span>';
  up.onclick=function(){B.openUpload(currentMode)};add.parentNode.insertBefore(up,add);
 }
 window.__auraAdmin=function(){syncChips()};
 window.__auraPause=function(){try{videoEl.pause();hideEmbed()}catch(e){}};
 /* بدء */
 try{refresh()}catch(e){}
 syncChips();
 var chipTimer = setInterval(function(){ if (!document.hidden) syncChips(); }, 4000);
 document.addEventListener('visibilitychange', function(){
   if (document.hidden) { clearInterval(chipTimer); chipTimer = 0; }
   else if (!chipTimer) { syncChips(); chipTimer = setInterval(function(){ if (!document.hidden) syncChips(); }, 4000); }
 });
})();

;
/* Aura - Glass and motion
   Spring physics, parallax, orbit and glass layers. Transform-only writes. */
/* AURA GLASS v2 — light, spring physics, parallax, orbit (visual only)
   Writes only transform-family properties: GPU compositing, dt-based
   so it behaves the same on 60/90/120 Hz.
   ================================================================== */
(function () {
  'use strict';
  var doc = document, sin = Math.sin, cos = Math.cos, abs = Math.abs, PI = Math.PI;
  var RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var FINE = matchMedia('(hover:hover) and (pointer:fine)').matches;
  var q = function (s) { return doc.querySelector(s); };
  function mk(tag, cls, host, first) {
    var e = doc.createElement(tag); e.className = cls; e.setAttribute('aria-hidden', 'true');
    if (host) { first && host.firstChild ? host.insertBefore(e, host.firstChild) : host.appendChild(e); }
    return e;
  }
  function Sp(v, k, c) { this.x = v; this.t = v; this.v = 0; this.k = k; this.c = c; }
  Sp.prototype.step = function (dt) {
    var n = dt > .02 ? 2 : 1, h = dt / n;
    for (var i = 0; i < n; i++) { this.v += ((this.t - this.x) * this.k - this.v * this.c) * h; this.x += this.v * h; }
    return this;
  };
  Sp.prototype.rest = function () { return abs(this.t - this.x) < .002 && abs(this.v) < .002; };
  var clamp = function (v, a, b) { return v < a ? a : v > b ? b : v; };

  /* ---------- glass layers on every surface ---------- */
  var surf = [], roS = window.ResizeObserver ? new ResizeObserver(function (es) {
    es.forEach(function (en) {
      for (var i = 0; i < surf.length; i++) if (surf[i].c === en.target) {
        var s = surf[i]; s.w = en.target.offsetWidth; s.h = en.target.offsetHeight;
        s.ei.style.setProperty('--d', Math.ceil(Math.hypot(s.w, s.h)) + 'px'); s.lx = -1;
      }
    });
  }) : null;
  ['.player-card', '.side-card', '.mini-player', '.modal'].forEach(function (sel) {
    [].forEach.call(doc.querySelectorAll(sel), function (c) {
      mk('b', 'g-frost', c, 1);
      var sp = mk('b', 'g-spec', c, 1), ed = mk('b', 'g-edge', c), ei = mk('i', '', ed);
      surf.push({ c: c, sp: sp, ei: ei, w: c.offsetWidth, h: c.offsetHeight, lx: -1, ly: -1 });
      if (roS) roS.observe(c);
    });
  });

  /* ---------- background: aurora, fog, parallax ---------- */
  var bg = q('.bg-layer'), par = [];
  if (bg) {
    var au = mk('div', 'bg-aurora'); au.innerHTML = '<i></i><i></i>';
        bg.insertBefore(au, q('.bg-orbs')); 
    par = [['.bg-orbs', 14], ['.bg-aurora', 24], ['.bg-rays', 8], ['.bg-dust', 46]].map(function (p) {
      return { e: q(p[0]), k: p[1], x: new Sp(0, 18, 8), y: new Sp(0, 18, 8) };
    }).filter(function (p) { return p.e; });
  }
  var cg = FINE ? mk('div', 'cursor-glow', doc.body) : null;

  /* ---------- cover / vinyl ---------- */
  var stage = $('stageWrap'), aw = $('albumWrap'), disk = $('albumDisk'), earth = $('earthWidget'), cimg = $('coverImg');
  mk('i', 'vx-label', disk);
  var dust = mk('canvas', 'vx-dust', disk), rim = mk('i', 'aw-rim', aw), shadow = mk('i', 'stage-shadow');
  stage.insertBefore(shadow, aw);
  if (earth) stage.insertBefore(earth, aw);
  var cx = 0, cy = 0, R = 0, E = 32, lastD = 0;
  function seeded(s) { return function () { s = (s * 16807) % 2147483647; return (s - 1) / 2147483646; }; }
  function geom() {
    cx = aw.offsetLeft + aw.offsetWidth / 2; cy = aw.offsetTop + aw.offsetHeight / 2; R = aw.offsetWidth / 2;
    E = earth ? earth.offsetWidth || 32 : 32;
    shadow.style.width = (R * 1.5) + 'px'; shadow.style.left = (cx - R * .75) + 'px'; shadow.style.top = (cy + R * 1.04) + 'px';
    var d = disk.clientWidth; if (!d || d === lastD) return; lastD = d;
    var r = Math.min(window.devicePixelRatio || 1, 2), x, rnd = seeded(7), i, a, rr;
    dust.width = dust.height = Math.round(d * r);
    x = dust.getContext('2d'); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.scale(r, r);
    var c = d / 2;
    for (i = 0; i < 46; i++) {           /* dust specks */
      a = rnd() * 6.283; rr = (.26 + rnd() * .72) * c;
      x.fillStyle = 'rgba(255,255,255,' + (.12 + rnd() * .3).toFixed(2) + ')';
      x.beginPath(); x.arc(c + cos(a) * rr, c + sin(a) * rr, .35 + rnd() * .9, 0, 6.283); x.fill();
    }
    x.lineWidth = .5;
    for (i = 0; i < 9; i++) {            /* micro scratches */
      a = rnd() * 6.283; x.strokeStyle = 'rgba(255,255,255,' + (.05 + rnd() * .1).toFixed(2) + ')';
      x.beginPath(); x.arc(c, c, (.3 + rnd() * .66) * c, a, a + .1 + rnd() * .5); x.stroke();
    }
    for (i = 0; i < 3; i++) {            /* hairs */
      a = rnd() * 6.283; rr = (.4 + rnd() * .5) * c; var hx = c + cos(a) * rr, hy = c + sin(a) * rr;
      x.strokeStyle = 'rgba(255,255,255,.16)'; x.beginPath(); x.moveTo(hx, hy);
      x.bezierCurveTo(hx + 6, hy - 3, hx + 9, hy + 5, hx + 15, hy + 1); x.stroke();
    }
  }
  if (roS) { var gq = 0, ro2 = new ResizeObserver(function () { if (!gq) gq = requestAnimationFrame(function () { gq = 0; geom(); }); }); ro2.observe(stage); ro2.observe(aw); } else addEventListener('resize', geom);
  geom();

  /* spin angle of the record, read from the player's own animation so dust turns with the disc */
  var va = null;
  function spinAngle() {
    if (!va || va.playState === 'idle') {
      va = null; var l = cimg.getAnimations ? cimg.getAnimations() : [];
      for (var i = 0; i < l.length; i++) if (l[i].effect && l[i].effect.getTiming().iterations === Infinity) { va = l[i]; break; }
    }
    if (!va) return null;
    var d = va.effect.getTiming().duration, t = +va.currentTime || 0;
    return (t % d) / d * 360;
  }

  /* ---------- springs ---------- */
  var L = { x: new Sp(.16, 26, 9), y: new Sp(.1, 26, 9) };
  var tilt = { x: new Sp(0, 70, 11), y: new Sp(0, 70, 11) }, bob = new Sp(0, 40, 6), cgx = new Sp(0, 90, 16), cgy = new Sp(0, 90, 16);
  var ptr = { x: 0, y: 0, nx: 0, ny: 0, t: -1e9, dirty: false, down: false };
  var ph = 0, eth = 0, last = 0, raf = 0, skip = 0;
  var SR = null, PBR = null, fc = 0, lastSA = 999, lastDust = 999, lastRim = 999;

  /* magnetic + press + breathing buttons */
  var SEL = '.ctrl,.icon-btn,.action-chip,.add-btn,.mode-tab,.modal-btn,.up-type,.up-pick,.lv-play,.pl-top,.plist-edit';
  var mags = new Map(), hov = null, pressed = null;
  function M(e) {
    var m = mags.get(e);
    if (!m) { m = { x: new Sp(0, 200, 15), y: new Sp(0, 200, 15), s: new Sp(1, 260, 13), hover: 0, press: 0, play: e.classList.contains('play') }; mags.set(e, m); }
    return m;
  }
  function near(e) { return e.target && e.target.closest ? e.target.closest(SEL) : null; }
  doc.addEventListener('pointermove', function (e) {
    ptr.x = e.clientX; ptr.y = e.clientY; ptr.nx = (e.clientX / innerWidth - .5) * 2; ptr.ny = (e.clientY / innerHeight - .5) * 2;
    ptr.t = performance.now(); ptr.dirty = true;
    if (cg) cg.classList.add('on');
    if (e.pointerType === 'mouse') {
      var b = near(e);
      if (b !== hov) { if (hov) { var o = M(hov); o.hover = 0; o.x.t = o.y.t = 0; } hov = b; if (b) M(b).hover = 1; }
      if (b) { var r = b.getBoundingClientRect(), m = M(b), k = Math.min(10, r.width * .18);
        m.x.t = ((e.clientX - r.left) / r.width - .5) * k; m.y.t = ((e.clientY - r.top) / r.height - .5) * k; }
    }
    wake();
  }, { passive: true });
  doc.addEventListener('pointerdown', function (e) { ptr.down = true; var b = near(e); if (b) { M(b).press = 1; pressed = b; } wake(); }, { passive: true });
  function up() { ptr.down = false; if (pressed) { M(pressed).press = 0; pressed = null; } wake(); }
  doc.addEventListener('pointerup', up, { passive: true }); doc.addEventListener('pointercancel', up, { passive: true });
  doc.addEventListener('pointerout', function (e) { if (!e.relatedTarget) { if (cg) cg.classList.remove('on'); ptr.t = -1e9; if (hov) { var o = M(hov); o.hover = 0; o.x.t = o.y.t = 0; hov = null; } wake(); } }, { passive: true });

  /* liquid / magnetic / elastic progress thumb */
  var pb = $('progressBar'), thumb = $('progressThumb'), ti = thumb && thumb.firstElementChild;
  var pS = { sx: new Sp(1, 170, 12), sy: new Sp(1, 170, 12), ox: new Sp(0, 200, 14), oy: new Sp(0, 200, 14), big: new Sp(1, 220, 13), lp: 0 };
  var rtl = doc.dir === 'rtl';

  function frame(t) {
    raf = 0;
    if (doc.hidden) return;
    var dt = last ? Math.min(.05, (t - last) / 1000) : .016; last = t;
    var playing = typeof isPlaying !== 'undefined' && isPlaying, active = playing || ptr.down || t - ptr.t < 1800;
    if (!active && (skip ^= 1)) { raf = requestAnimationFrame(frame); return; }   /* idle: 30fps, orbit only */
    if (!active) dt *= 2;
    ph += dt * (playing ? 1 : 0);
    var bass = playing && typeof smoothedBass === 'number' ? smoothedBass : 0;

    /* dynamic light: top-left, drifts slowly with the music */
    var s = ph * .55;
    L.x.t = .16 + .07 * sin(s / 9) + .05 * cos(s / 14) + bass * .05 + ptr.nx * .04;
    L.y.t = .1 + .05 * cos(s / 11) + .03 * sin(s / 7) + ptr.ny * .03;
    L.x.step(dt); L.y.step(dt);
    var lx = L.x.x, ly = L.y.x, i, S;
    for (i = 0; i < surf.length; i++) {
      S = surf[i]; if (!S.w) continue;
      var px = Math.round(lx * S.w), py = Math.round(ly * S.h);
      if (px !== S.lx || py !== S.ly) { S.lx = px; S.ly = py; S.sp.style.transform = 'translate3d(' + px + 'px,' + py + 'px,0)'; }
    }
    var ang = Math.atan2(lx - .5, .5 - ly) * 180 / PI;

    /* cover: micro rotation, float, perspective, rim light, shadow */
    if (ptr.dirty || !SR || (++fc % 30) === 0) { SR = stage.getBoundingClientRect(); PBR = pb.getBoundingClientRect(); ptr.dirty = false; }
    var sr = SR, inside = FINE && t - ptr.t < 1800 && ptr.x > sr.left && ptr.x < sr.right && ptr.y > sr.top && ptr.y < sr.bottom;
    if (inside || (ptr.down && !FINE && ptr.x > sr.left && ptr.x < sr.right && ptr.y > sr.top && ptr.y < sr.bottom)) {
      tilt.y.t = ((ptr.x - sr.left) / sr.width - .5) * 14; tilt.x.t = -((ptr.y - sr.top) / sr.height - .5) * 14;
    } else { tilt.y.t = playing ? sin(ph * .45) * 2.2 : 0; tilt.x.t = playing ? cos(ph * .6) * 1.6 + bass * 2 : 0; }
    tilt.x.step(dt); tilt.y.step(dt);
    bob.t = playing ? -7 * sin(ph * .9) - bass * 6 : 0; bob.step(dt);
    if (!RM) {
      var ax = tilt.x.x, ay = tilt.y.x, th = Math.hypot(ax, ay);
      aw.style.rotate = th < .01 ? 'none' : ax.toFixed(3) + ' ' + ay.toFixed(3) + ' 0 ' + th.toFixed(3) + 'deg';
      aw.style.translate = (-ptr.nx * 4 - (lx - .16) * 20).toFixed(2) + 'px ' + bob.x.toFixed(2) + 'px';
      var h = clamp(-bob.x, 0, 20);
      shadow.style.transform = 'translate3d(' + ((.5 - lx) * 16).toFixed(1) + 'px,0,0) scale(' + (1 - h * .012).toFixed(3) + ',' + (1 - h * .008).toFixed(3) + ')';
      shadow.style.opacity = (.62 - h * .02).toFixed(3);
    }
    if (abs(ang - lastRim) > .05) { lastRim = ang; rim.style.transform = 'rotate(' + ang.toFixed(2) + 'deg)'; }
    var sa = ang - 40 + ptr.nx * 12 + tilt.y.x * 2;
    if (abs(sa - lastSA) > .4) { lastSA = sa; disk.style.setProperty('--sa', sa.toFixed(2) + 'deg'); }
    var da = spinAngle(); if (da !== null && abs(da - lastDust) > .05) { lastDust = da; dust.style.transform = 'rotate(' + da.toFixed(2) + 'deg)'; }

    /* earth: tiny, floating, slow orbit around the cover with depth */
    if (earth && !stage.classList.contains('cinema') && R) {
      eth += dt * 2 * PI / (playing ? 95 : 150) * (RM ? .3 : 1);
      var rx = R * 1.2 + E * .7, ry = R * .34, tl = -.32, ox = cos(eth) * rx, oy = sin(eth) * ry, dp = sin(eth);
      var ex = ox * cos(tl) - oy * sin(tl), ey = ox * sin(tl) + oy * cos(tl);
      earth.style.translate = (cx - E / 2 + ex).toFixed(2) + 'px ' + (cy - E / 2 + ey + bob.x * .5).toFixed(2) + 'px';
      earth.style.scale = (.8 + .24 * (dp * .5 + .5)).toFixed(3);
      earth.style.zIndex = dp > 0 ? 4 : 2;
    }

    /* background parallax + cursor glow */
    for (i = 0; i < par.length; i++) {
      var p = par[i]; p.x.t = -ptr.nx * p.k; p.y.t = -ptr.ny * p.k; p.x.step(dt); p.y.step(dt);
      p.e.style.translate = p.x.x.toFixed(2) + 'px ' + p.y.x.toFixed(2) + 'px';
    }
    if (cg) { cgx.t = ptr.x; cgy.t = ptr.y; cgx.step(dt); cgy.step(dt); cg.style.transform = 'translate3d(' + cgx.x.toFixed(1) + 'px,' + cgy.x.toFixed(1) + 'px,0)'; }

    /* magnetic buttons: spring press / hover / breathing */
    mags.forEach(function (m, e) {
      var br = 0;
      if (m.play && playing) br = .025 * sin(ph * 1.4); else if (m.hover) br = .012 * sin(ph * 3 + t / 400);
      m.s.t = (m.press ? .88 : m.hover ? 1.07 : 1) + br;
      m.x.step(dt); m.y.step(dt); m.s.step(dt);
      if (!m.hover && !m.press && !(m.play && playing) && m.x.rest() && m.y.rest() && m.s.rest()) {
        e.style.translate = ''; e.style.scale = ''; mags.delete(e); return;
      }
      e.style.translate = m.x.x.toFixed(2) + 'px ' + m.y.x.toFixed(2) + 'px'; e.style.scale = m.s.x.toFixed(4);
    });
    if (playing && !RM) {                /* BCS: breathe the play button even before first hover */
      var pl = $('btnPlay'); if (pl && !mags.has(pl)) M(pl);
    }

    /* progress: 60fps fill, elastic bead, magnetic pull */
    var drag = pb.classList.contains('dragging');
    if (playing && !drag && window.__setProgress && videoEl.duration) window.__setProgress(videoEl.currentTime / videoEl.duration);
    if (ti) {
      var cp = parseFloat(pb.style.getPropertyValue('--p')) || 0, w = pb.clientWidth || 1, vel = (cp - pS.lp) / dt * w; pS.lp = cp;
      var st = 1 + Math.min(.9, abs(vel) / 700); pS.sx.t = st; pS.sy.t = 1 / Math.sqrt(st);
      var br2 = PBR, tx = br2.left + (rtl ? 1 - cp : cp) * br2.width, ny = abs(ptr.y - (br2.top + br2.height / 2)) < 38 && ptr.x > br2.left - 20 && ptr.x < br2.right + 20 && t - ptr.t < 1800;
      var close = ny && abs(ptr.x - tx) < 64;
      pS.ox.t = close ? clamp((ptr.x - tx) * .16, -7, 7) : 0; pS.oy.t = close ? clamp((ptr.y - (br2.top + br2.height / 2)) * .4, -7, 7) : 0;
      pS.big.t = drag ? 1.35 : close ? 1.25 : ny ? 1.1 : 1;
      pS.sx.step(dt); pS.sy.step(dt); pS.ox.step(dt); pS.oy.step(dt); pS.big.step(dt);
      ti.style.scale = (pS.sx.x * pS.big.x).toFixed(3) + ' ' + (pS.sy.x * pS.big.x).toFixed(3);
      ti.style.translate = pS.ox.x.toFixed(2) + 'px ' + pS.oy.x.toFixed(2) + 'px';
    }
    raf = requestAnimationFrame(frame);
  }
  function wake() { if (!raf && !doc.hidden) { last = 0; raf = requestAnimationFrame(frame); } }
  doc.addEventListener('visibilitychange', function () { if (doc.hidden) { if (raf) cancelAnimationFrame(raf); raf = 0; } else wake(); });
  wake();
})();

;
/* Aura - Stable palette
   Fixed brand palette by default; the cover palette fallback is computed off the main thread. */
/* STABILITY: colours are computed off the main thread, stale results are
   dropped, and the theme changes ONCE (no per-frame tween on :root).
   Tracks without a cover get a stable palette from their title.
   ================================================================== */
(function () {
  'use strict';
  var tok = 0, cur = '', RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var FIXED = window.AURA_FIXED_THEME !== false;          /* fixed palette by default; set window.AURA_FIXED_THEME = false to follow covers */
  function applyFixed() {
    var c1 = [122, 162, 255], c2 = [177, 127, 255], c3 = [96, 224, 255], s = document.documentElement.style;
    dominantColors = [c1, c2]; colorsDirty = true;
    s.setProperty('--primary', c1.join(',')); s.setProperty('--secondary', c2.join(',')); s.setProperty('--tertiary', c3.join(','));
    $('bgBlur').style.background = 'radial-gradient(ellipse at 30% 20%,rgba(' + c1 + ',.26),transparent 55%),radial-gradient(ellipse at 70% 80%,rgba(' + c2 + ',.22),transparent 50%)';
  }
  if (FIXED) applyFixed();
  function hash(s) { var h = 2166136261; for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function hsl(h, s, l) {
    s /= 100; l /= 100; var a = s * Math.min(l, 1 - l);
    var f = function (n) { var k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1))))); };
    return [f(0), f(8), f(4)];
  }
  function pal(s) { var h = hash(String(s || 'x')) % 360; return [hsl(h, 70, 58), hsl((h + 42) % 360, 64, 52)]; }
  function lift(c) {                       /* never muddy, never black */
    var mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
    if (mx < 120) { var k = 120 / Math.max(mx, 1); c = c.map(function (v) { return Math.min(255, Math.round(v * k)); }); }
    if (mx - mn < 28) c = [c[0] + 30, c[1] + 10, c[2] + 50].map(function (v) { return Math.min(255, v); });
    return c;
  }
  function setCols(c1, c2) {
    if (FIXED) return;
    c1 = lift(c1); c2 = lift(c2);
    var key = c1 + '|' + c2; if (key === cur) return; cur = key;
    var c3 = [0, 1, 2].map(function (i) { var m = (c1[i] + c2[i]) / 2; return Math.round(m + (255 - m) * .3); });
    dominantColors = [c1, c2]; colorsDirty = true;
    var s = document.documentElement.style;
    s.setProperty('--primary', c1.join(',')); s.setProperty('--secondary', c2.join(',')); s.setProperty('--tertiary', c3.join(','));
    var bb = $('bgBlur');
    bb.style.background = 'radial-gradient(ellipse at 30% 20%,rgba(' + c1 + ',.25),transparent 55%),radial-gradient(ellipse at 70% 80%,rgba(' + c2 + ',.2),transparent 50%)';
    try { aCtx.globalAlpha = 1; aCtx.fillStyle = 'rgb(6,8,15)'; aCtx.fillRect(0, 0, aw_, ah_); } catch (x) {}   /* wipe aurora trails: old colours never blend into new ones */
  }
  applyColors = function () { setCols(dominantColors[0], dominantColors[1]); };

  function pick(d, src) {
    var b = {}, i;
    for (i = 0; i < d.length; i += 4) {
      var r = d[i], g = d[i + 1], bl = d[i + 2], mx = Math.max(r, g, bl), mn = Math.min(r, g, bl);
      if (mx < 40 || mn > 230 || d[i + 3] < 200) continue;
      var k = (r >> 5) + ',' + (g >> 5) + ',' + (bl >> 5), w = 1 + 2 * (mx - mn) / mx, e = b[k] || (b[k] = { n: 0, r: 0, g: 0, b: 0 });
      e.n += w; e.r += r * w; e.g += g * w; e.b += bl * w;
    }
    var l = Object.keys(b).map(function (k) { var e = b[k]; return { n: e.n, c: [Math.round(e.r / e.n), Math.round(e.g / e.n), Math.round(e.b / e.n)] }; })
      .sort(function (a, b) { return b.n - a.n; });
    if (!l.length) { var p = pal(src); return setCols(p[0], p[1]); }
    var c1 = l[0].c, c2 = null;
    for (i = 1; i < l.length; i++) { var c = l[i].c; if (Math.abs(c[0] - c1[0]) + Math.abs(c[1] - c1[1]) + Math.abs(c[2] - c1[2]) > 110) { c2 = c; break; } }
    setCols(c1, c2 || [c1[1], c1[2], c1[0]]);
  }
  extractColors = function (img) {
    if (FIXED) return;
    var t = ++tok, src = img.currentSrc || img.src;
    function ok() { return t === tok && (img.currentSrc || img.src) === src; }   /* drop stale results */
    function fail() { if (ok()) { var p = pal(src.slice(-64)); setCols(p[0], p[1]); } }
    function read(draw) {
      try {
        var cv = document.createElement('canvas'); cv.width = cv.height = 32;
        var x = cv.getContext('2d', { willReadFrequently: true }); draw(x);
        if (ok()) pick(x.getImageData(0, 0, 32, 32).data, src);
      } catch (e) { fail(); }                                                     /* CORS-tainted etc. */
    }
    if (/^https?:/i.test(src) && src.indexOf(location.origin) !== 0) {   /* external cover: read a CORS copy, never touch the visible image */
      var pr = new Image(); pr.crossOrigin = 'anonymous';
      pr.onload = function () { read(function (x) { x.drawImage(pr, 0, 0, 32, 32); }); };
      pr.onerror = fail; pr.src = src; return;
    }
    try {
      if (window.createImageBitmap) {
        createImageBitmap(img, { resizeWidth: 32, resizeHeight: 32, resizeQuality: 'low' }).then(function (bm) {
          read(function (x) { x.drawImage(bm, 0, 0); }); if (bm.close) bm.close();
        }).catch(function () { read(function (x) { x.drawImage(img, 0, 0, 32, 32); }); });
      } else read(function (x) { x.drawImage(img, 0, 0, 32, 32); });
    } catch (e) { fail(); }
  };
  var _pi = playIndex;
  playIndex = function (i) {
    var it = playlist[i]; tok++;
    if (it && !it.cover) { var p = pal(it.name); setCols(p[0], p[1]); }          /* no cover: stable palette, no work */
    return _pi(i);
  };
})();

;
/* Aura - Owner gate
   The upload tools are behind a device lock. There is no PIN in the source:
   the first time the gate opens on a device the owner creates the code, and
   only a hash of it is kept in local storage. This is a convenience lock, not
   real security - a public web page can never protect content by itself, so
   anything that truly matters belongs on a server. */
(function () {
  var KEY = 'aura.owner.pin';
  var granted = false;

  function hash(v) {
    /* small, dependency free hash; enough to keep the code out of plain storage */
    var h = 2166136261, s = 'aura|' + v;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function stored() { try { return localStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
  function save(v) { try { localStorage.setItem(KEY, hash(v)); return localStorage.getItem(KEY) === hash(v); } catch (e) { return false; } }

  function bridgeAdmin() {
    try { var B = window.parent !== window ? window.parent.__auraBridge : null; return B ? !!B.admin() : null; } catch (e) { return null; }
  }

  function ask(cb) {
    var ba = bridgeAdmin();
    if (ba !== null) { granted = ba; if (!ba) { try { window.toast('الرفع للأدمن فقط'); } catch (e) {} } return ba; }
    if (granted) return true;

    var first = !stored();
    var o = document.createElement('div'); o.className = 'modal-bg show';
    o.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="ownerTitle">' +
      '<div class="modal-head"><h3 id="ownerTitle">' + (first ? 'إنشاء رمز المالك' : 'وضع المالك') + '</h3></div>' +
      '<div class="modal-body"><label>' + (first ? 'اختار رمز للمالك على الجهاز ده' : 'رمز المالك') + '</label>' +
      '<input class="up-input" type="password" inputmode="numeric" autocomplete="new-password" dir="ltr"/>' +
      (first ? '<p class="sheet-note">الرمز بيتحفظ على الجهاز ده بس. ده قفل بسيط للراحة، مش تشفير قوي.</p>' : '') +
      '</div><div class="modal-foot"><button class="modal-btn cancel" type="button">إلغاء</button>' +
      '<button class="modal-btn save" type="button">' + (first ? 'إنشاء' : 'دخول') + '</button></div></div>';
    document.body.appendChild(o);
    var inp = o.querySelector('input'), bs = o.querySelectorAll('.modal-btn');
    function close() { o.remove(); }
    function go() {
      var v = inp.value.trim();
      if (v.length < 4) { try { window.toast('الرمز ٤ أرقام على الأقل'); } catch (e) {} return; }
      if (first) {
        if (!save(v)) { try { window.toast('مش قادر أحفظ الرمز على الجهاز (وضع خاص؟). جرّب تاني.'); } catch (e) {} return; }
        granted = true; close(); cb(); return;
      }
      if (hash(v) === stored()) { granted = true; close(); cb(); }
      else { inp.value = ''; try { window.toast('الرمز غلط'); } catch (e) {} }
    }
    bs[0].onclick = close; bs[1].onclick = go;
    inp.onkeydown = function (e) { if (e.key === 'Enter') go(); if (e.key === 'Escape') close(); };
    o.onclick = function (e) { if (e.target === o) close(); };
    setTimeout(function () { try { inp.focus(); } catch (e) {} }, 60);
    return false;
  }

  /* forget the device code (used by Settings > reset) */
  window.AuraOwnerReset = function () { try { localStorage.removeItem(KEY); } catch (e) {} granted = false; };
  Object.defineProperty(window, '__askOwner', { value: ask, writable: false, configurable: false });
})();

;
/* Aura - Read-only for visitors
   Only the owner (or platform admin) may change lyrics, LRC or covers. */
/* ==================================================================
   READ-ONLY FOR VISITORS: lyrics / LRC / cover can only be changed by the owner
   (owner mode with PIN, or platform admin). Visitors can still READ lyrics.
   ================================================================== */
(function () {
  var de = document.documentElement;
  function can() { return de.classList.contains('owner-mode') || de.classList.contains('is-admin'); }
  function deny(e) { if (!can()) { e.preventDefault(); e.stopImmediatePropagation(); try { window.toast('التعديل للمالك فقط'); } catch (x) {} } }
  ['btnLoadLrc', 'btnCover', 'lvEdit', 'lvAdd', 'lvLrc', 'modalSave'].forEach(function (id) { var b = $(id); if (b) b.addEventListener('click', deny, true); });
  ['lrcInput', 'coverInput'].forEach(function (id) { var i = $(id); if (i) i.addEventListener('change', function (e) { if (!can()) { e.stopImmediatePropagation(); i.value = ''; } }, true); });
  var _ol = openLyricsEditor; openLyricsEditor = function () { if (can()) return _ol.apply(this, arguments); };
  var _sl = setLyrics; setLyrics = function (raw) { if (!can()) return; return _sl(raw); };
})();

;
/* Aura - Mode tabs
   Sliding pill and the soft cross-fade between songs and videos. */
/* ==================================================================
   SMOOTH SONGS <-> VIDEOS: sliding tab pill + soft staggered entrance
   (state still changes synchronously, so no logic is delayed)
   ================================================================== */
(function () {
  var RM = matchMedia('(prefers-reduced-motion: reduce)').matches;
  var tabs = document.querySelector('.mode-tabs'); if (!tabs) return;
  var pill = document.createElement('i'); pill.className = 'tab-pill'; pill.setAttribute('aria-hidden', 'true'); tabs.insertBefore(pill, tabs.firstChild);
  function place() { var a = tabs.querySelector('.mode-tab.active'); if (!a) return; pill.style.width = a.offsetWidth + 'px'; pill.style.transform = 'translateX(' + a.offsetLeft + 'px)'; }
  place(); requestAnimationFrame(function () { requestAnimationFrame(function () { pill.classList.add('ready'); }); });
  if (window.ResizeObserver) new ResizeObserver(place).observe(tabs); addEventListener('resize', place);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(place);
  var _sm = setMode;
  setMode = function (m) {
    var changed = m !== currentMode;
    _sm(m); place();
    if (!changed || RM) return;
    [[stageWrap, 0], [document.querySelector('.track-info'), 60], [playlistEl, 120]].forEach(function (p) {
      if (p[0] && p[0].animate) try { p[0].animate([{ opacity: 0, transform: 'translate3d(0,14px,0) scale(.985)' }, { opacity: 1, transform: 'none' }], { duration: 520, delay: p[1], easing: 'cubic-bezier(.22,1,.36,1)', fill: 'backwards' }); } catch (e) {}
    });
  };
})();

;
/* Aura - installable app
   Registers the service worker on https (or localhost) and says so when a new
   version has been cached. Silent in a WebView or on file://. */
(function () {
  'use strict';
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol === 'file:') return;
  var local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  if (location.protocol !== 'https:' && !local) return;

  window.addEventListener('load', function () {
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      reg.addEventListener('updatefound', function () {
        var sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', function () {
          if (sw.state === 'installed' && navigator.serviceWorker.controller) {
            try { if (window.toast) window.toast('فيه نسخة جديدة — اقفل الصفحة وافتحها'); } catch (e) {}
          }
        });
      });
    }).catch(function () {});
  });
})();

;
/* Aura - Motion helpers
   Shared spring, transition and gesture primitives for the builder layer.
   Nothing here reads app state and nothing here is required by playback:
   every call degrades to "apply the end state now" when animation is not
   available or the user asked for less motion. */
var AuraMotion = (function () {
  'use strict';

  var mq = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* Reduced motion also covers the runtime "slow device" flag, so a phone that
     could not hold frames never pays for transitions again. */
  function reduce() {
    return mq.matches || document.documentElement.classList.contains('perf-low');
  }

  var EASE = {
    out: 'cubic-bezier(.22,1,.36,1)',
    inOut: 'cubic-bezier(.65,0,.35,1)',
    spring: 'cubic-bezier(.34,1.56,.64,1)',
    soft: 'cubic-bezier(.4,0,.2,1)'
  };

  function canAnimate(el) { return !!(el && el.animate); }

  /* one safe wrapper: never throws, never leaves a "backwards" fill behind */
  function animate(el, frames, opts) {
    if (!canAnimate(el) || reduce()) return null;
    var o = opts || {};
    var conf = {
      duration: o.duration == null ? 320 : o.duration,
      delay: o.delay || 0,
      easing: o.easing || EASE.out,
      fill: o.fill || 'both',
      iterations: o.iterations || 1
    };
    if (o.direction) conf.direction = o.direction;
    var a;
    try { a = el.animate(frames, conf); } catch (e) { return null; }
    if (o.fill !== 'forwards') {
      a.addEventListener('finish', function () { try { a.cancel(); } catch (e) {} });
    }
    return a;
  }

  /* number tween on rAF: for values CSS cannot transition (canvas, scroll) */
  function to(from, to, dur, step, done, easeFn) {
    var t0 = 0, raf = 0, cancelled = false;
    var ease = easeFn || function (t) { return 1 - Math.pow(1 - t, 3); };
    function frame(now) {
      if (cancelled) return;
      if (!t0) t0 = now;
      var k = Math.min(1, (now - t0) / Math.max(1, dur));
      try { step(from + (to - from) * ease(k), k); } catch (e) {}
      if (k < 1) raf = requestAnimationFrame(frame);
      else if (done) { try { done(); } catch (e) {} }
    }
    if (reduce() || !window.requestAnimationFrame) {
      try { step(to, 1); } catch (e) {}
      if (done) { try { done(); } catch (e) {} }
      return function () {};
    }
    raf = requestAnimationFrame(frame);
    return function () { cancelled = true; cancelAnimationFrame(raf); };
  }

  /* FLIP: measure, mutate the DOM, then play the difference away.
     Used for the cover lifting into the full screen player and for list moves. */
  function flip(el, mutate, opts) {
    if (!el || !el.getBoundingClientRect) { if (mutate) mutate(); return null; }
    var first = el.getBoundingClientRect();
    if (mutate) mutate();
    var last = el.getBoundingClientRect();
    var dx = first.left - last.left, dy = first.top - last.top;
    var sx = last.width ? first.width / last.width : 1;
    var sy = last.height ? first.height / last.height : 1;
    if (reduce() || !canAnimate(el)) return null;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < .01 && Math.abs(sy - 1) < .01) return null;
    var radius = (opts && opts.radius) || 0;
    var frames = [
      { transform: 'translate3d(' + dx + 'px,' + dy + 'px,0) scale(' + sx + ',' + sy + ')', borderRadius: radius + 'px', opacity: .9 },
      { transform: 'none', borderRadius: '0px', opacity: 1 }
    ];
    return animate(el, frames, { duration: (opts && opts.duration) || 520, easing: EASE.out });
  }

  /* stagger a group of elements into place; `step` is the gap in ms */
  function stagger(els, frames, opts) {
    var list = [].slice.call(els || []);
    if (!list.length) return [];
    var o = opts || {};
    return list.map(function (el, i) {
      return animate(el, frames, {
        duration: o.duration || 460,
        delay: (o.delay || 0) + i * (o.step == null ? 45 : o.step),
        easing: o.easing || EASE.out,
        fill: o.fill || 'both'
      });
    });
  }

  /* press feedback that does not fight :active styles already in CSS:
     it only adds a class, so the CSS layer owns the actual transform. */
  function press(el, opts) {
    if (!el || el.__auPress) return;
    el.__auPress = true;
    var o = opts || {};
    el.addEventListener('pointerdown', function () { el.classList.add('au-press'); }, { passive: true });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) {
      el.addEventListener(ev, function () { el.classList.remove('au-press'); }, { passive: true });
    });
    if (o.haptic) {
      el.addEventListener('pointerdown', function () { haptic(8); }, { passive: true });
    }
  }

  function haptic(ms) {
    try { if (navigator.vibrate && !reduce()) navigator.vibrate(ms || 8); } catch (e) {}
  }

  /* entrance when an element scrolls into view (used by the About page) */
  function reveal(els, opts) {
    var list = [].slice.call(els || []);
    if (!list.length) return;
    if (reduce() || !('IntersectionObserver' in window)) {
      list.forEach(function (el) { el.classList.add('au-in'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add('au-in');
        io.unobserve(e.target);
      });
    }, { threshold: .12, rootMargin: '0px 0px -8% 0px' });
    list.forEach(function (el) { io.observe(el); });
  }

  /* a scroll listener that only fires when the value really changed */
  function onScroll(el, fn) {
    var last = -1, raf = 0;
    function run() {
      raf = 0;
      var y = el === window ? (window.pageYOffset || 0) : el.scrollTop;
      if (y === last) return;
      last = y;
      fn(y);
    }
    function on() { if (!raf) raf = requestAnimationFrame(run); }
    el.addEventListener('scroll', on, { passive: true });
    return function () { el.removeEventListener('scroll', on); };
  }

  /* smooth scroll that respects reduced motion */
  function scrollTo(el, top, opts) {
    if (!el) return;
    var behavior = reduce() ? 'auto' : ((opts && opts.behavior) || 'smooth');
    try { el.scrollTo({ top: top, behavior: behavior }); }
    catch (e) { el.scrollTop = top; }
  }

  /* keeps a child vertically centred inside a scroll box (lyrics) */
  function centerIn(box, child, animateIt) {
    if (!box || !child) return;
    var b = box.getBoundingClientRect(), c = child.getBoundingClientRect();
    var target = box.scrollTop + (c.top - b.top) - (box.clientHeight - c.height) / 2;   /* independent of offsetParent */
    if (target < 0) target = 0;
    var max = box.scrollHeight - box.clientHeight;
    if (target > max) target = max;
    scrollTo(box, target, { behavior: animateIt === false ? 'auto' : 'smooth' });
  }

  return {
    reduce: reduce,
    ease: EASE,
    animate: animate,
    to: to,
    flip: flip,
    stagger: stagger,
    press: press,
    haptic: haptic,
    reveal: reveal,
    onScroll: onScroll,
    scrollTo: scrollTo,
    centerIn: centerIn
  };
})();
