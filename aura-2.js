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

;
/* Aura - Full screen player (builder layer)
   Owns the look and the extra surfaces of the full screen player: the cover
   backdrop, the track bar, the lyrics pane, a real waveform decoded from the
   file, playback speed, the sleep timer readout and an AirPlay button that
   only exists when the browser actually exposes one.
   js/ui/nowplaying.js keeps its layout and behaviour: this file styles
   .player-card.fs and appends elements to it, it never edits that module. */
(function () {
  'use strict';
  try { if (typeof videoEl !== 'undefined' && !window.WebKitPlaybackTargetAvailabilityEvent) { videoEl.disableRemotePlayback = true; } } catch (e) {}

  var card = playerCard;
  var bar = progressBar;
  var RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  var ICON = {
    airplay: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16V6.5A1.5 1.5 0 0 1 5.5 5h13A1.5 1.5 0 0 1 20 6.5V16"/><path d="M9 19h6l-3-4.5z"/></svg>',
    speed: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="13" r="8"/><path d="M12 13l3.2-3.2M12 5V3M4.2 8.4l-1.5-.9M19.8 8.4l1.5-.9"/></svg>',
    lyrics: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h11M4 12h16M4 17h9"/><path d="M19 5v6"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    note: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>'
  };
  var SPEEDS = [1, 1.25, 1.5, 2, 0.75, 0.5];

  function fmt(s) {
    s = Math.max(0, Math.round(s || 0));
    var m = Math.floor(s / 60), r = s % 60;
    return m + ':' + (r < 10 ? '0' : '') + r;
  }
  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  }
  function fsOpen() { return card.classList.contains('fs'); }
  function currentItem() { return playlist[currentIndex] || null; }

  /* Media events do not bubble, but they still travel down through capture,
     and listening on the document survives the element swap that
     platform/bridge.js does (it replaces videoEl with a clone). */
  function onMedia(type, fn) {
    document.addEventListener(type, function (e) {
      var t = e.target;
      if (t && (t === videoEl || t.tagName === 'VIDEO' || t.tagName === 'AUDIO')) fn(e);
    }, true);
  }

  /* ------------------------------------------------------------------ *
   * backdrop: the cover, blurred, behind everything                     *
   * ------------------------------------------------------------------ */
  var bg = el('div', 'au-np-bg');
  bg.setAttribute('aria-hidden', 'true');
  var bgImg = el('img', 'au-np-bg-img');
  bgImg.alt = '';
  bgImg.decoding = 'async';
  bg.appendChild(bgImg);
  bg.appendChild(el('i', 'au-np-bg-veil'));
  card.insertBefore(bg, card.firstChild);

  /* ------------------------------------------------------------------ *
   * top row: what is playing + the output route (only when available)   *
   * ------------------------------------------------------------------ */
  var top = el('div', 'au-np-top');
  top.innerHTML = '<span class="au-np-kicker"><span class="au-np-dot" aria-hidden="true"></span>بيتشغّل دلوقتي</span>' +
    '<span class="au-np-top-actions"></span>';
  var topActions = top.querySelector('.au-np-top-actions');

  var airplay = null;
  if (typeof videoEl.webkitShowPlaybackTargetPicker === 'function') {
    airplay = el('button', 'au-np-ic', ICON.airplay);
    airplay.type = 'button';
    airplay.setAttribute('aria-label', 'اختيار مخرج الصوت');
    airplay.title = 'مخرج الصوت';
    airplay.addEventListener('click', function () {
      try { videoEl.webkitShowPlaybackTargetPicker(); } catch (e) {}
    });
    topActions.appendChild(airplay);
  }
  card.insertBefore(top, bg.nextSibling);

  /* ------------------------------------------------------------------ *
   * lyrics pane (replaces the stage while it is open)                   *
   * ------------------------------------------------------------------ */
  var lyrics = el('div', 'au-np-lyrics');
  lyrics.innerHTML =
    '<div class="au-np-lyr-scroll" tabindex="0" role="group" aria-label="كلمات الأغنية">' +
    '<div class="au-np-lyr-box"></div></div>' +
    '<p class="au-np-lyr-empty">مفيش كلمات للمقطع ده</p>';
  var lyrScroll = lyrics.querySelector('.au-np-lyr-scroll');
  var lyrBox = lyrics.querySelector('.au-np-lyr-box');
  var lyrEmpty = lyrics.querySelector('.au-np-lyr-empty');
  stageWrap.parentNode.insertBefore(lyrics, stageWrap.nextSibling);

  var builtFor = null, lineEls = [], lyrIdx = -2, userScrollUntil = 0, autoScrollUntil = 0;

  function buildLyrics() {
    var data = lyricsData || [];
    builtFor = data;
    lineEls = [];
    lyrIdx = -2;
    lyrBox.textContent = '';
    lyrics.classList.toggle('empty', !data.length);
    lyrEmpty.hidden = !!data.length;
    if (!data.length) return;
    var frag = document.createDocumentFragment();
    data.forEach(function (line, i) {
      var n = el('div', 'au-np-lyr', escapeHtml(line.text || ''));
      if (line.time >= 0) {
        n.classList.add('timed');
        n.setAttribute('data-t', String(line.time));
        n.setAttribute('role', 'button');
        n.tabIndex = 0;
        n.title = 'روح لـ ' + fmt(line.time);
      }
      lineEls.push(n);
      frag.appendChild(n);
    });
    lyrBox.appendChild(frag);
  }

  function seekTo(t) {
    if (!isFinite(t) || !videoEl.duration) return;
    videoEl.currentTime = Math.max(0, Math.min(videoEl.duration, t));
    AuraMotion.haptic(6);
  }

  lyrBox.addEventListener('click', function (e) {
    var n = e.target.closest('.au-np-lyr.timed');
    if (n) seekTo(parseFloat(n.getAttribute('data-t')));
  });
  lyrBox.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var n = e.target.closest('.au-np-lyr.timed');
    if (!n) return;
    e.preventDefault();
    seekTo(parseFloat(n.getAttribute('data-t')));
  });
  lyrScroll.addEventListener('scroll', function () {
    /* a deliberate scroll pauses auto-centering for a few seconds; the scroll
       our own centering causes must not count as deliberate */
    if (Date.now() < autoScrollUntil) return;
    userScrollUntil = Date.now() + 4000;
  }, { passive: true });

  function paintLyrics() {
    if (!lyrics.classList.contains('on')) return;
    var data = lyricsData || [];
    if (data !== builtFor) buildLyrics();   /* lyrics can land after the pane opened */
    if (!lineEls.length) return;
    var t = videoEl.currentTime || 0, idx = -1;
    for (var i = 0; i < data.length; i++) {
      if (data[i].time >= 0 && data[i].time <= t + 0.1) idx = i;
      else if (data[i].time > t) break;
    }
    if (idx === lyrIdx) return;
    lyrIdx = idx;
    lineEls.forEach(function (n, i) { n.classList.toggle('now', i === idx); });
    if (idx >= 0 && lineEls[idx] && Date.now() > userScrollUntil) {
      autoScrollUntil = Date.now() + 900;
      AuraMotion.centerIn(lyrScroll, lineEls[idx], !RM.matches);
    }
  }

  /* ------------------------------------------------------------------ *
   * tools row: speed, lyrics, sleep timer readout                       *
   * ------------------------------------------------------------------ */
  var tools = el('div', 'au-np-tools');
  var speedBtn = el('button', 'au-np-chip', ICON.speed + '<b>1×</b>');
  speedBtn.type = 'button';
  speedBtn.setAttribute('aria-label', 'سرعة التشغيل');
  var lyrBtn = el('button', 'au-np-chip', ICON.lyrics + '<b>كلمات</b>');
  lyrBtn.type = 'button';
  lyrBtn.setAttribute('aria-pressed', 'false');
  lyrBtn.setAttribute('aria-label', 'كلمات الأغنية');
  var sleepPill = el('span', 'au-np-pill', '<b></b>');
  sleepPill.hidden = true;
  tools.appendChild(speedBtn);
  tools.appendChild(lyrBtn);
  tools.appendChild(sleepPill);
  card.appendChild(tools);

  function paintSpeed() {
    var v = +AuraData.setting('speed', 1) || 1;
    var b = speedBtn.querySelector('b');
    if (b) b.textContent = (String(v).replace('.', '٫')) + '×';
    speedBtn.classList.toggle('on', v !== 1);
  }
  function applySpeed(v) {
    try { videoEl.playbackRate = v; } catch (e) {}
    AuraData.setSetting('speed', v);
    paintSpeed();
    try { if (window.toast) window.toast('السرعة: ' + String(v).replace('.', '٫') + '×'); } catch (e) {}
  }
  speedBtn.addEventListener('click', function () {
    var cur = +AuraData.setting('speed', 1) || 1;
    var i = SPEEDS.indexOf(cur);
    applySpeed(SPEEDS[(i + 1) % SPEEDS.length]);
  });

  function setLyrics(on) {
    lyrics.classList.toggle('on', on);
    card.classList.toggle('au-lyrics', on);
    lyrBtn.classList.toggle('on', on);
    lyrBtn.setAttribute('aria-pressed', String(on));
    if (on) {
      buildLyrics();
      lyrIdx = -2;
      paintLyrics();
    }
  }
  lyrBtn.addEventListener('click', function () { setLyrics(!lyrics.classList.contains('on')); });

  function paintSleep() {
    var left = (window.AuraSleep && AuraSleep.remaining) ? AuraSleep.remaining() : 0;
    if (left > 0) {
      sleepPill.hidden = false;
      sleepPill.firstChild.textContent = 'مؤقّت النوم: ' + Math.ceil(left / 60) + ' د';
    } else {
      sleepPill.hidden = true;
    }
  }
  setInterval(function () { if (fsOpen()) paintSleep(); }, 15000);

  /* ------------------------------------------------------------------ *
   * waveform: peaks decoded from the file itself, drawn behind the bar  *
   * ------------------------------------------------------------------ */
  var wave = el('canvas', 'au-wave');
  wave.setAttribute('aria-hidden', 'true');
  bar.insertBefore(wave, bar.firstChild);

  var peaksCache = {}, peaksKey = '', peaks = null, waveW = 0, waveH = 0, lastRatio = -1, decodeToken = 0;

  function readBlob(blob, cb) {
    if (!blob) return cb(null);
    if (blob.arrayBuffer) { blob.arrayBuffer().then(cb, function () { cb(null); }); return; }
    try {
      var fr = new FileReader();
      fr.onload = function () { cb(fr.result); };
      fr.onerror = function () { cb(null); };
      fr.readAsArrayBuffer(blob);
    } catch (e) { cb(null); }
  }

  function peaksFromBuffer(ab) {
    var ch = ab.getChannelData(0);
    var n = 96, step = Math.floor(ch.length / n) || 1, out = [], max = 0.0001, i, j;
    for (i = 0; i < n; i++) {
      var peak = 0, start = i * step, end = Math.min(ch.length, start + step);
      for (j = start; j < end; j += 8) {           /* every 8th sample is plenty for a 96 bar shape */
        var v = ch[j] < 0 ? -ch[j] : ch[j];
        if (v > peak) peak = v;
      }
      out.push(peak);
      if (peak > max) max = peak;
    }
    for (i = 0; i < out.length; i++) out[i] = Math.pow(out[i] / max, .7);
    return out;
  }

  var MAX_WAVE_BYTES = 25 * 1024 * 1024;          /* decoding is not free: big files keep the plain bar */

  function requestPeaks(item) {
    peaks = null;
    wave.classList.remove('ready');
    if (!item || item.isVideo || !item.file) return;
    if (AuraPerf.tier === 'low' || AuraPerf.lite) return;   /* slow phone: keep the plain bar */
    if (item.file.size && item.file.size > MAX_WAVE_BYTES) return;
    var key = (AuraData.key(item) || '') + '|' + (item.url || '');
    peaksKey = key;
    if (peaksCache[key]) { peaks = peaksCache[key]; wave.classList.add('ready'); drawWave(); return; }
    var Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return;
    var token = ++decodeToken;
    var idle = window.requestIdleCallback || function (fn) { return setTimeout(fn, 280); };
    idle(function () {
    if (token !== decodeToken) return;
    readBlob(item.file, function (buf) {
      if (!buf || token !== decodeToken) return;
      var octx, done = false;
      try { octx = new Ctx(1, 1, 4000); } catch (e) { return; }
      function ok(ab) {
        if (done) return;
        done = true;
        if (token !== decodeToken || !ab) return;
        var p = peaksFromBuffer(ab);
        peaksCache[key] = p;
        peaks = p;
        wave.classList.add('ready');
        drawWave();
      }
      function fail() { done = true; }
      try {
        var ret = octx.decodeAudioData(buf, ok, fail);
        if (ret && ret.then) ret.then(ok, fail);
      } catch (e) { fail(); }
    });
    });
  }

  var sizeKey = '', themeKey = '', colPrim = '122,162,255', colSec = '177,127,255', rtlWave = false;

  function sizeWave() {
    if (!wave.clientWidth) return false;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var key = wave.clientWidth + 'x' + wave.clientHeight + 'x' + dpr;
    if (key === sizeKey) return true;             /* resizing clears the canvas: only when it really changed */
    waveW = wave.clientWidth;
    waveH = wave.clientHeight || 26;
    wave.width = Math.round(waveW * dpr);
    wave.height = Math.round(waveH * dpr);
    var cx = wave.getContext('2d');
    if (!cx) return false;
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sizeKey = key;
    return true;
  }

  /* the palette and the writing direction only change with the theme */
  function palette() {
    var de = document.documentElement;
    var key = (de.className || '') + '|' + (de.getAttribute('dir') || '') + '|' + (de.getAttribute('data-theme') || '');
    if (key === themeKey) return;
    themeKey = key;
    var css = getComputedStyle(de);
    colPrim = (css.getPropertyValue('--primary') || '122,162,255').trim();
    colSec = (css.getPropertyValue('--secondary') || '177,127,255').trim();
    rtlWave = (css.direction || de.getAttribute('dir') || 'rtl') === 'rtl';
  }

  function drawWave() {
    if (!peaks || !wave.classList.contains('ready')) return;
    if (!sizeWave()) return;
    var cx = wave.getContext('2d');
    if (!cx) return;
    cx.clearRect(0, 0, waveW, waveH);
    var ratio = videoEl.duration ? Math.min(1, (videoEl.currentTime || 0) / videoEl.duration) : 0;
    palette();
    var prim = colPrim, sec = colSec;
    var n = peaks.length, gap = 1.6, bw = Math.max(1.2, (waveW - gap * (n - 1)) / n), mid = waveH / 2;
    for (var i = 0; i < n; i++) {
      var x = rtlWave ? (waveW - (i * (bw + gap)) - bw) : (i * (bw + gap));
      var h = Math.max(2, peaks[i] * (waveH - 2));
      var played = (i + .5) / n <= ratio;
      cx.fillStyle = played ? 'rgba(' + prim + ',.95)' : 'rgba(255,255,255,.22)';
      roundRect(cx, x, mid - h / 2, bw, h, Math.min(bw / 2, 1.6));
      cx.fill();
      if (played) {
        cx.fillStyle = 'rgba(' + sec + ',.35)';
        roundRect(cx, x, mid - h / 2, bw, h / 2, Math.min(bw / 2, 1.6));
        cx.fill();
      }
    }
    lastRatio = ratio;
  }

  function roundRect(cx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    cx.beginPath();
    cx.moveTo(x + r, y);
    cx.lineTo(x + w - r, y);
    cx.quadraticCurveTo(x + w, y, x + w, y + r);
    cx.lineTo(x + w, y + h - r);
    cx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    cx.lineTo(x + r, y + h);
    cx.quadraticCurveTo(x, y + h, x, y + h - r);
    cx.lineTo(x, y + r);
    cx.quadraticCurveTo(x, y, x + r, y);
    cx.closePath();
  }

  /* ------------------------------------------------------------------ *
   * track sync                                                          *
   * ------------------------------------------------------------------ */
  function syncTrack(animateIn) {
    var it = currentItem();
    var src = it ? (it.cover || it.thumb || it.poster || '') : '';
    src = src ? (window.safeImgSrc ? safeImgSrc(src) : src) : '';
    if (src) {
      if (bgImg.getAttribute('src') !== src) bgImg.setAttribute('src', src);
      bg.classList.add('has');
      card.classList.add('has-cover');
    } else {
      bgImg.removeAttribute('src');
      bg.classList.remove('has');
    }
    if (animateIn && src) {
      AuraMotion.animate(bg, [{ opacity: 0 }, { opacity: 1 }], { duration: 620 });
    }
    requestPeaks(it);
    if (lyrics.classList.contains('on')) { buildLyrics(); paintLyrics(); }
    paintSpeed();
    paintSleep();
  }

  /* ------------------------------------------------------------------ *
   * open / close                                                        *
   * ------------------------------------------------------------------ */
  var homeRect = null;

  function onOpen() {
    var stage = stageWrap.getBoundingClientRect();
    syncTrack(true);
    setLyrics(false);
    if (!RM.matches && !AuraMotion.reduce()) {
      /* the cover grows out of where the artwork was: a shared element in feel */
      var cover = card.querySelector('.np-cover') || card.querySelector('.album-disk');
      if (cover) {
        var r = cover.getBoundingClientRect();
        AuraMotion.animate(cover, [
          { transform: 'translate3d(' + (r.left - stage.left) + 'px,' + (r.top - stage.top) + 'px,0) scale(' + (r.width / (stage.width || 1)) + ')' },
          { transform: 'none' }
        ], { duration: 460, easing: AuraMotion.ease.out });
      }
      AuraMotion.animate(card, [{ opacity: .4 }, { opacity: 1 }], { duration: 260 });
    }
    paintSleep();
    setTimeout(function () { if (fsOpen()) drawWave(); }, 60);
  }

  function onClose() {
    setLyrics(false);
    userScrollUntil = 0;
  }

  /* nowplaying.js opens and closes through its own private setOpen(), so
     wrapping the window globals only caught the calls that went through them.
     Watching the card class catches every route: the cover tap, the close
     button, the swipe down and the queue shortcut. */
  var wasFs = fsOpen();
  if (window.MutationObserver) {
    new MutationObserver(function () {
      var now = fsOpen();
      if (now === wasFs) return;
      wasFs = now;
      if (now) onOpen(); else onClose();
    }).observe(card, { attributes: true, attributeFilter: ['class'] });
  }

  /* a track change while the player is up repaints everything in place */
  var _play = playIndex;
  playIndex = function (i) {
    var r = _play(i);
    if (fsOpen()) syncTrack(true);
    return r;
  };

  var _icons = updatePlayIcons;
  updatePlayIcons = function () {
    _icons();
    if (fsOpen()) { paintSpeed(); paintSleep(); }
  };

  /* ------------------------------------------------------------------ *
   * live updates                                                        *
   * ------------------------------------------------------------------ */
  function reapplySpeed() {
    var v = +AuraData.setting('speed', 1) || 1;
    try { videoEl.defaultPlaybackRate = v; videoEl.playbackRate = v; } catch (e) {}
  }

  var lastPaint = 0;
  onMedia('timeupdate', function () {
    if (!fsOpen()) return;
    var now = Date.now();
    if (now - lastPaint < 180) return;
    lastPaint = now;
    if (lyrics.classList.contains('on')) paintLyrics();
    if (peaks) {
      var ratio = videoEl.duration ? videoEl.currentTime / videoEl.duration : 0;
      if (Math.abs(ratio - lastRatio) > .004) drawWave();
    }
  });
  onMedia('seeked', function () { if (peaks && fsOpen()) drawWave(); });
  onMedia('play', function () { if (peaks && fsOpen()) drawWave(); });
  /* a new source resets playbackRate, so put the saved speed back each time */
  onMedia('loadedmetadata', function () {
    reapplySpeed();
    if (peaks && fsOpen()) drawWave();
  });
  onMedia('emptied', reapplySpeed);
  /* if another screen changes the rate, the chip follows it */
  onMedia('ratechange', function () {
    var v = videoEl.playbackRate || 1;
    if (Math.abs(v - (+AuraData.setting('speed', 1) || 1)) > 0.01) {
      try { AuraData.setSetting('speed', v); } catch (e) {}
      paintSpeed();
    }
  });

  var rz = 0;
  window.addEventListener('resize', function () {
    clearTimeout(rz);
    rz = setTimeout(function () { if (fsOpen()) drawWave(); }, 180);
  });

  /* ------------------------------------------------------------------ *
   * queue sheet (the real queue, not a picture of one)                  *
   * ------------------------------------------------------------------ */
  function openQueue() {
    var rows = playlist.map(function (it, i) { return { it: it, i: i }; })
      .filter(function (r) { return currentMode === 'audio' ? !r.it.isVideo : r.it.isVideo; });
    if (!rows.length) {
      AuraSheet.open({ title: 'قائمة التشغيل', html: '<p class="sheet-note">مفيش حاجة في القائمة لسه.</p>' });
      return;
    }
    var html = '<ul class="au-queue" role="listbox">' + rows.map(function (r) {
      var src = r.it.thumb || r.it.cover || '';
      src = src ? (window.safeImgSrc ? safeImgSrc(src) : '') : '';
      var art = src ? '<img src="' + escapeHtml(src) + '" alt="" loading="lazy" decoding="async"/>' : ICON.note;
      return '<li class="au-q-row' + (r.i === currentIndex ? ' on' : '') + '" data-i="' + r.i + '" role="option" tabindex="0">' +
        '<span class="au-q-art">' + art + '</span>' +
        '<span class="au-q-meta"><b>' + escapeHtml(r.it.name || 'بدون اسم') + '</b>' +
        '<small>' + (r.it.isVideo ? 'فيديو' : 'صوت') + '</small></span>' +
        '<span class="au-q-bars" aria-hidden="true"><i></i><i></i><i></i></span></li>';
    }).join('') + '</ul>';
    AuraSheet.open({
      title: 'قائمة التشغيل',
      html: html,
      onMount: function (api) {
        api.body.addEventListener('click', function (e) {
          var row = e.target.closest('.au-q-row');
          if (!row) return;
          api.close();
          playIndex(+row.getAttribute('data-i'));
        });
        api.body.addEventListener('keydown', function (e) {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          var row = e.target.closest('.au-q-row');
          if (!row) return;
          e.preventDefault();
          api.close();
          playIndex(+row.getAttribute('data-i'));
        });
      }
    });
  }
  window.AuraOpenQueue = openQueue;

  /* public surface for the About page and the menu */
  window.AuraPlayerScreen = {
    open: function () { window.openNowPlaying(); },
    queue: openQueue,
    lyrics: function () { if (!fsOpen()) window.openNowPlaying(); setLyrics(true); }
  };

  /* first paint for the (possible) case that the player is already open */
  if (fsOpen()) syncTrack(false);
  paintSpeed();
})();

;
/* Aura - First run (builder layer)
   Four short pages that explain the app once, remembered on the device.
   Skip finishes immediately; swipe, the dots or the buttons all work.
   Re-openable from the About page (window.openOnboarding). */
(function () {
  'use strict';

  var SEEN = 'onboarded';
  var root = document.documentElement;
  var overlay = null, track = null, dots = [], slides = [], idx = 0, open = false, lastFocus = null;
  var inerted = [];

  var PAGES = [
    {
      kicker: 'أهلاً بيك',
      title: 'Aura',
      body: 'مشغّل أغاني وفيديوهات عربي، هادي وسريع، وبيفتح على طول.',
      art: '<div class="au-art au-art-a" aria-hidden="true">' +
        '<span class="au-art-ring r1"></span><span class="au-art-ring r2"></span>' +
        '<span class="au-art-core"><svg viewBox="0 0 24 24"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></span>' +
        '</div>'
    },
    {
      kicker: 'على جهازك',
      title: 'مكتبتك معاك',
      body: 'ضيف ملفاتك من التليفون. كل حاجة بتتخزن على الجهاز — مفيش حساب ومفيش رفع لأي سيرفر.',
      art: '<div class="au-art au-art-b" aria-hidden="true">' +
        '<span class="au-art-card c1"><svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg></span>' +
        '<span class="au-art-card c2"><svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg></span>' +
        '<span class="au-art-card c3"><svg viewBox="0 0 24 24"><path d="M4 7h11M4 12h16M4 17h9"/></svg></span>' +
        '</div>'
    },
    {
      kicker: 'شاشة كاملة',
      title: 'دوس على الغلاف',
      body: 'غلاف كبير، كلمات بتتحرك مع الأغنية، سرعة تشغيل، ومؤقّت نوم.',
      art: '<div class="au-art au-art-c" aria-hidden="true">' +
        '<span class="au-art-cover"></span>' +
        '<span class="au-art-wave"><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>' +
        '</div>'
    },
    {
      kicker: 'كل حاجة في إيدك',
      title: 'اسحب وغيّر',
      body: 'اسحب على الغلاف يمين أو شمال عشان تغيّر المقطع، ودوس مرتين للتشغيل.',
      art: '<div class="au-art au-art-d" aria-hidden="true">' +
        '<span class="au-art-swipe"><svg viewBox="0 0 24 24"><path d="M4 12h16"/><path d="M8 8l-4 4 4 4"/><path d="M16 8l4 4-4 4"/></svg></span>' +
        '</div>'
    }
  ];

  function build() {
    slides = [];
    dots = [];
    overlay = document.createElement('div');
    overlay.className = 'au-onb';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'مقدمة Aura');
    overlay.innerHTML =
      '<div class="au-onb-glow" aria-hidden="true"></div>' +
      '<header class="au-onb-top">' +
      '<span class="au-onb-brand"><i aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></i>Aura</span>' +
      '<button class="au-onb-skip" type="button">تخطي</button>' +
      '</header>' +
      '<div class="au-onb-view"><div class="au-onb-track"></div></div>' +
      '<footer class="au-onb-foot">' +
      '<div class="au-onb-dots" role="tablist" aria-label="صفحات المقدمة"></div>' +
      '<div class="au-onb-actions">' +
      '<button class="au-onb-btn ghost" type="button" data-act="prev" aria-label="السابق">السابق</button>' +
      '<button class="au-onb-btn main" type="button" data-act="next">التالي</button>' +
      '</div></footer>';

    track = overlay.querySelector('.au-onb-track');
    PAGES.forEach(function (p, i) {
      var s = document.createElement('section');
      s.className = 'au-onb-slide';
      s.setAttribute('role', 'tabpanel');
      s.setAttribute('aria-label', p.title + ' — ' + (i + 1) + ' من ' + PAGES.length);
      s.innerHTML = '<div class="au-onb-art">' + p.art + '</div>' +
        '<p class="au-onb-kicker">' + p.kicker + '</p>' +
        '<h2>' + p.title + '</h2>' +
        '<p class="au-onb-body">' + p.body + '</p>';
      track.appendChild(s);
      slides.push(s);
    });

    var dotsBox = overlay.querySelector('.au-onb-dots');
    PAGES.forEach(function (p, i) {
      var d = document.createElement('button');
      d.type = 'button';
      d.className = 'au-onb-dot';
      d.setAttribute('role', 'tab');
      d.setAttribute('aria-label', 'صفحة ' + (i + 1));
      d.addEventListener('click', function () { go(i); });
      dotsBox.appendChild(d);
      dots.push(d);
    });

    overlay.querySelector('.au-onb-skip').addEventListener('click', finish);
    overlay.addEventListener('click', function (e) {
      var b = e.target.closest('[data-act]');
      if (!b) return;
      go(idx + (b.getAttribute('data-act') === 'next' ? 1 : -1));
    });

    document.body.appendChild(overlay);
    bindSwipe();
  }

  function paint() {
    var w = overlay.querySelector('.au-onb-view').clientWidth;
    track.style.transform = 'translate3d(' + (-idx * w) + 'px,0,0)';
    dots.forEach(function (d, i) {
      d.classList.toggle('on', i === idx);
      d.setAttribute('aria-selected', String(i === idx));
    });
    slides.forEach(function (s, i) {
      s.classList.toggle('on', i === idx);
      s.setAttribute('aria-hidden', String(i !== idx));
    });
    var next = overlay.querySelector('[data-act="next"]');
    next.textContent = idx === PAGES.length - 1 ? 'يلا نبدأ' : 'التالي';
    var prev = overlay.querySelector('[data-act="prev"]');
    prev.disabled = idx === 0;
    if (slides[idx]) {
      var art = slides[idx].querySelector('.au-art');
      AuraMotion.animate(art, [{ opacity: 0, transform: 'scale(.86)' }, { opacity: 1, transform: 'none' }],
        { duration: 560, easing: AuraMotion.ease.spring });
      AuraMotion.animate(slides[idx].querySelectorAll('.au-onb-kicker,.au-onb-slide h2,.au-onb-body'),
        [{ opacity: 0, transform: 'translate3d(0,14px,0)' }, { opacity: 1, transform: 'none' }],
        { duration: 420, step: 60 });
    }
  }

  function go(i) {
    if (!open) return;
    if (i >= PAGES.length) { finish(); return; }
    idx = Math.max(0, i);
    paint();
    AuraMotion.haptic(6);
  }

  /* ------------------------------------------------------------------ *
   * focus: the dialog keeps the keyboard inside it, and the page behind  *
   * it stops taking focus or clicks while it is open                     *
   * ------------------------------------------------------------------ */
  function focusables() {
    var all = overlay.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])');
    return [].filter.call(all, function (n) { return !n.disabled && n.offsetParent !== null; });
  }

  function trap(e) {
    if (e.key !== 'Tab') return;
    var f = focusables();
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function setInert(on) {
    if (on) {
      [].forEach.call(document.body.children, function (n) {
        if (n === overlay || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(n.tagName)) return;
        if (n.hasAttribute('inert')) return;
        n.setAttribute('inert', '');
        inerted.push(n);
      });
    } else {
      inerted.forEach(function (n) { n.removeAttribute('inert'); });
      inerted = [];
    }
  }

  function bindSwipe() {
    var view = overlay.querySelector('.au-onb-view');
    var x0 = 0, y0 = 0, dragging = false, dx = 0, w = 0;
    view.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button > 0) return;
      dragging = true; dx = 0; x0 = e.clientX; y0 = e.clientY;
      w = view.clientWidth;
      track.style.transition = 'none';
      try { view.setPointerCapture(e.pointerId); } catch (err) {}
    });
    view.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      dx = e.clientX - x0;
      if (Math.abs(e.clientY - y0) > Math.abs(dx) * 1.4) return;
      var edge = (idx === 0 && dx > 0) || (idx === PAGES.length - 1 && dx < 0);
      var shift = edge ? dx * .28 : dx;
      track.style.transform = 'translate3d(' + (-idx * w + shift) + 'px,0,0)';
    });
    function end() {
      if (!dragging) return;
      dragging = false;
      track.style.transition = '';
      if (dx < -48 && idx < PAGES.length - 1) go(idx + 1);
      else if (dx > 48 && idx > 0) go(idx - 1);
      else paint();
    }
    view.addEventListener('pointerup', end);
    view.addEventListener('pointercancel', end);
    /* pointerleave is not an end: with the pointer captured, leaving the box
       mid drag is normal and must not cancel the swipe */
  }

  function show() {
    if (!overlay) build();
    lastFocus = document.activeElement;
    open = true;
    idx = 0;
    overlay.classList.add('show');
    root.classList.add('au-onb-open');
    setInert(true);
    document.addEventListener('keydown', trap);
    paint();
    setTimeout(function () {
      var b = overlay.querySelector('[data-act="next"]');
      if (b && b.focus) try { b.focus({ preventScroll: true }); } catch (e) {}
    }, 260);
    document.addEventListener('keydown', keys);
  }

  function keys(e) {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); dismiss(); }
    else if (e.key === 'ArrowLeft') go(idx + 1);
    else if (e.key === 'ArrowRight') go(idx - 1);
  }

  function hide() {
    if (!overlay) return;
    open = false;
    overlay.classList.remove('show');
    root.classList.remove('au-onb-open');
    setInert(false);
    document.removeEventListener('keydown', keys);
    document.removeEventListener('keydown', trap);
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  /* skip or the last button: this is a decision, so it is remembered */
  function finish() {
    try { AuraData.setSetting(SEEN, true); } catch (e) {}
    closeAndRemove();
  }

  /* escape: closed for now, not marked as seen, so the intro can come back */
  function dismiss() {
    closeAndRemove();
  }

  function closeAndRemove() {
    var node = overlay;              /* the node leaving, not whatever overlay points at in 420 ms */
    hide();
    setTimeout(function () {
      if (node && node.parentNode) node.parentNode.removeChild(node);
      if (overlay === node) overlay = null;
    }, 420);
  }

  window.openOnboarding = function () {
    if (!overlay) build();
    overlay.classList.remove('show');
    show();
  };

  function maybeFirstRun() {
    var seen = false;
    try { seen = !!AuraData.setting(SEEN, false); } catch (e) {}
    if (seen) return;
    setTimeout(show, 620);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', maybeFirstRun);
  else maybeFirstRun();

  window.addEventListener('resize', function () {
    if (open && overlay) paint();
  });
})();

;
/* Aura - About page (builder layer)
   Version, what the app is, the developer, the libraries it actually uses,
   privacy and terms. Every line here matches what the repository really does:
   no paid service, no account, no upload of the user's files.
   Also adds the small "المزيد" button in the header, the way into this page. */
(function () {
  'use strict';

  var VERSION = window.AURA_VERSION || '3.4.0';
  var root = document.documentElement;
  var page = null, open = false, lastFocus = null, inerted = [];

  var SECTIONS = [
    {
      h: 'إيه هو Aura',
      p: 'مشغّل أغاني وفيديوهات عربي للهواتف. ملفاتك بتشتغل من غير حساب، ومفيش أي ملف من ملفاتك بيترفع لسيرفر. التطبيق بيكمّل شغل من غير نت بعد أول تحميل، على الملفات اللي على جهازك.'
    },
    {
      h: 'المطوّر',
      name: '\ud835\udcdc\ud835\udcde\ud835\udce1\ud835\udcd0'
    },
    {
      h: 'الإصدار',
      rows: [
        ['إصدار التطبيق', VERSION],
        ['الواجهة', 'عربي (RTL)']
      ]
    },
    {
      h: 'مكتبات ومكوّنات',
      p: 'مفيش أُطر عمل ولا مكتبات واجهة: كل الكود JavaScript عادي و SVG مكتوب للمشروع.',
      rows: [
        ['أيقونات الواجهة', 'SVG مرسومة لمشروع Aura'],
        ['خط الواجهة', 'Cairo من Google Fonts — رخصة SIL Open Font License'],
        ['خلفية الأرض', 'صور من أمثلة three.js عبر jsDelivr — رخصة MIT'],
        ['بثّ الروابط (HLS)', 'hls.js من cdnjs — رخصة Apache 2.0'],
        ['يوتيوب وفيميو', 'مشغّل مدمج من عندهم لما تفتح رابط']
      ]
    },
    {
      h: 'الخصوصية',
      p: 'ملفاتك وإعداداتك بتفضل على جهازك (IndexedDB و localStorage). مفيش حساب، مفيش رفع لملفاتك، ومفيش تتبّع أو تحليلات من التطبيق نفسه.',
      p2: 'وفي حاجات بتيجي من بره: الخط من Google Fonts، خلفية الأرض من jsDelivr، مكتبة hls.js من cdnjs، ولو فتحت رابط يوتيوب أو فيميو الفيديو بيشتغل من عندهم. وصفحة "جديد من المطوّر" بتجيب محتوى المطوّر (نصوص وصور وفيديو) من مستضيف المستودع، وبتحفظ آخر نسخة على جهازك. السيرفرات دي كلها بتشوف الـ IP بتاعك زي أي موقع بتزوره.',
      p3: 'لما تفتح البحث عن الكلمات، اسم الأغنية والفنان (من اسم الملف، ظاهرين في الخانة) بيتبعتوا لموقع lrclib.net عشان يدوّر على الكلمات. مفيش حاجة تانية من ملفاتك بتتبعت.'
    },
    {
      h: 'الشروط',
      p: 'التطبيق بيتقدّم زي ما هو، للاستخدام الشخصي. الملفات اللي بتضيفها مسؤوليتك، وتأكد إن عندك حق استخدامها.'
    },
    {
      h: 'شكر',
      p: 'شكر لكل اللي جرّبوا التطبيق وبعتوا ملاحظات.'
    }
  ];

  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  function build() {
    page = document.createElement('div');
    page.className = 'au-about';
    page.setAttribute('role', 'dialog');
    page.setAttribute('aria-modal', 'true');
    page.setAttribute('aria-label', 'عن التطبيق');

    var html = '<div class="au-about-bg" aria-hidden="true"></div>' +
      '<header class="au-about-head">' +
      '<div class="au-about-title"><b>عن التطبيق</b><span>Aura ' + VERSION + '</span></div>' +
      '<button class="au-about-x" type="button" aria-label="إغلاق">' +
      '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg></button>' +
      '</header>' +
      '<div class="au-about-scroll">' +
      '<section class="au-about-hero">' +
      '<span class="au-about-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/></svg></span>' +
      '<h2>Aura</h2><p>مشغّل أغاني وفيديوهات — عربي، على جهازك.</p>' +
      '</section>';

    SECTIONS.forEach(function (s) {
      html += '<section class="au-about-sec au-reveal"><h3>' + esc(s.h) + '</h3>';
      if (s.name) html += '<p class="au-about-dev" dir="ltr"><span class="au-dev-name" aria-hidden="true">' + esc(s.name) + '</span><span class="au-sr" lang="en">MORA</span></p>';
      if (s.p) html += '<p>' + esc(s.p) + '</p>';
      if (s.p2) html += '<p>' + esc(s.p2) + '</p>';
      if (s.p3) html += '<p>' + esc(s.p3) + '</p>';
      if (s.rows) {
        html += '<dl class="au-about-rows">' + s.rows.map(function (r) {
          return '<div><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>';
        }).join('') + '</dl>';
      }
      if (s.link) {
        html += '<a class="au-about-link" href="' + s.link.href + '" target="_blank" rel="noopener noreferrer">' +
          esc(s.link.label) + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M10 5H5v14h14v-5"/></svg></a>';
      }
      html += '</section>';
    });

    html += '<section class="au-about-sec au-reveal"><h3>المقدمة</h3>' +
      '<p>تقدر تشوف صفحات الترحيب تاني في أي وقت.</p>' +
      '<button class="au-about-btn" type="button" data-act="onb">شوف المقدمة</button>' +
      '</section>' +
      '<p class="au-about-foot">Aura ' + VERSION + ' — صُنع في مصر 🇪🇬</p>' +
      '</div>';

    page.innerHTML = html;
    document.body.appendChild(page);

    page.querySelector('.au-about-x').addEventListener('click', hide);
    page.querySelector('[data-act="onb"]').addEventListener('click', function () {
      hide();
      setTimeout(function () { if (window.openOnboarding) window.openOnboarding(); }, 260);
    });
    page.addEventListener('click', function (e) {
      if (e.target === page || e.target.classList.contains('au-about-bg')) hide();
    });
  }

  function focusables() {
    var all = page.querySelectorAll('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])');
    return [].filter.call(all, function (n) { return !n.disabled && n.offsetParent !== null; });
  }

  function trap(e) {
    if (e.key !== 'Tab') return;
    var f = focusables();
    if (!f.length) return;
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function setInert(on) {
    if (on) {
      [].forEach.call(document.body.children, function (n) {
        if (n === page || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(n.tagName)) return;
        if (n.hasAttribute('inert')) return;
        n.setAttribute('inert', '');
        inerted.push(n);
      });
    } else {
      inerted.forEach(function (n) { n.removeAttribute('inert'); });
      inerted = [];
    }
  }

  function show() {
    if (!page) build();
    lastFocus = document.activeElement;
    open = true;
    page.classList.add('show');
    root.classList.add('au-about-open');
    setInert(true);
    document.addEventListener('keydown', trap);
    var scroller = page.querySelector('.au-about-scroll');
    if (scroller) scroller.scrollTop = 0;
    AuraMotion.reveal(page.querySelectorAll('.au-reveal'));
    setTimeout(function () {
      [].forEach.call(page.querySelectorAll('.au-reveal'), function (n) { n.classList.add('au-in'); });
    }, 1200);
    document.addEventListener('keydown', keys);
    setTimeout(function () {
      var x = page.querySelector('.au-about-x');
      if (x) try { x.focus({ preventScroll: true }); } catch (e) {}
    }, 200);
  }

  function hide() {
    if (!page || !open) return;
    open = false;
    page.classList.remove('show');
    root.classList.remove('au-about-open');
    setInert(false);
    document.removeEventListener('keydown', keys);
    document.removeEventListener('keydown', trap);
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  function keys(e) { if (e.key === 'Escape') { e.preventDefault(); hide(); } }

  window.openAbout = show;

  /* ------------------------------------------------------------------ *
   * the header button: one quiet way in                                 *
   * ------------------------------------------------------------------ */
  function addMenu() {
    var top = document.querySelector('.top-actions');
    if (!top || document.getElementById('auMenuBtn')) return;
    var b = document.createElement('button');
    b.id = 'auMenuBtn';
    b.type = 'button';
    b.className = 'icon-btn au-menu-btn';
    b.setAttribute('aria-label', 'المزيد');
    b.title = 'المزيد';
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
    b.addEventListener('click', openMenu);
    top.appendChild(b);
  }

  function openMenu() {
    AuraSheet.open({
      title: 'المزيد',
      html:
        '<div class="au-menu">' +
        '<button class="au-menu-row" type="button" data-act="player">' +
        '<span class="au-menu-ic"><svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></span>' +
        '<span><b>الشاشة الكاملة</b><small>غلاف كبير وكلمات ومواقيت</small></span></button>' +
        '<button class="au-menu-row" type="button" data-act="queue">' +
        '<span class="au-menu-ic"><svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg></span>' +
        '<span><b>قائمة التشغيل</b><small>شوف اللي جاي واختار</small></span></button>' +
        '<button class="au-menu-row" type="button" data-act="onb">' +
        '<span class="au-menu-ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v4h1"/></svg></span>' +
        '<span><b>المقدمة</b><small>صفحات الترحيب</small></span></button>' +
        '<button class="au-menu-row" type="button" data-act="about">' +
        '<span class="au-menu-ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5h.01"/></svg></span>' +
        '<span><b>عن التطبيق</b><small>الإصدار والحقوق والخصوصية</small></span></button>' +
        '</div>',
      onMount: function (api) {
        api.body.addEventListener('click', function (e) {
          var b = e.target.closest('.au-menu-row');
          if (!b) return;
          var act = b.getAttribute('data-act');
          api.close();
          setTimeout(function () {
            if (act === 'player') { if (window.AuraPlayerScreen) window.AuraPlayerScreen.open(); }
            else if (act === 'queue') { if (window.AuraOpenQueue) window.AuraOpenQueue(); }
            else if (act === 'onb') { if (window.openOnboarding) window.openOnboarding(); }
            else if (act === 'about') show();
          }, 260);
        });
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addMenu);
  else addMenu();
})();


/* ======================================================================
   Aura - Discover / Updates screen (Developer feed UI only)
   This file only DRAWS. The feed data layer (fetch feed.json, cache,
   offline) belongs to the lead. Contract:

     AuraDiscover.setState({
       status:   'loading' | 'ready' | 'offline' | 'error',
       items:    [{ id, type:'video'|'image'|'text', title, body, date,
                    thumb, src, url, duration }],       // thumb/src/url: https only
       updatedAt: ms timestamp of the data shown,
       fromCache: true when items come from the offline cache
     })
     AuraDiscover.onRefresh(fn)   - fn() runs when the user taps refresh/retry
     document event 'aura:discover-open' (detail = item, cancelable) - the app
       may play a video itself; if nobody calls preventDefault the item's url
       opens in a new tab.
     window.openDiscover() opens the screen. */
(function () {
  'use strict';
  var root = document.documentElement;
  var page = null, open = false, lastFocus = null, inerted = [];
  var state = { status: 'loading', items: [], updatedAt: 0, fromCache: false };
  var filter = 'all', refreshFn = null;
  var SEEN = 'aura_disc_seen';

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function safeUrl(u) { return typeof u === 'string' && /^https:\/\//i.test(u) ? u : ''; }
  function toArabicDigits(n) { n = Number(n); if (!isFinite(n)) n = 0; return String(n).replace(/\d/g, function (d) { return '٠١٢٣٤٥٦٧٨٩'[d]; }); }

  function ago(ts) {
    if (!ts) return '';
    var s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 60) return 'دلوقتي';
    if (s < 3600) { var m = Math.floor(s / 60); return 'من ' + toArabicDigits(m) + (m === 1 ? ' دقيقة' : m === 2 ? ' دقيقتين' : m < 11 ? ' دقايق' : ' دقيقة'); }
    if (s < 86400) { var h = Math.floor(s / 3600); return 'من ' + (h === 1 ? 'ساعة' : h === 2 ? 'ساعتين' : toArabicDigits(h) + (h < 11 ? ' ساعات' : ' ساعة')); }
    var d = Math.floor(s / 86400);
    return 'من ' + (d === 1 ? 'يوم' : d === 2 ? 'يومين' : toArabicDigits(d) + (d < 11 ? ' أيام' : ' يوم'));
  }
  function dateText(v) {
    var t = typeof v === 'number' ? v : Date.parse(v);
    if (!t || isNaN(t)) return '';
    try { return new Date(t).toLocaleDateString('ar-EG', { day: 'numeric', month: 'long', year: 'numeric' }); } catch (e) { return ''; }
  }
  function dur(sec) {
    sec = Math.round(Number(sec) || 0);
    if (!sec) return '';
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  var ICON = {
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    off: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18M8.5 8.8A9 9 0 0 0 4 11.5M2 8.8A14 14 0 0 1 9 5.4M12.5 6.1A14 14 0 0 1 22 8.8M16.5 12A9 9 0 0 1 20 14M10 15.5a4 4 0 0 1 4 0M12 19h.01"/></svg>',
    box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8l9-5 9 5v8l-9 5-9-5zM3 8l9 5 9-5M12 13v8"/></svg>',
    warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2zM12 10v5M12 18h.01"/></svg>',
    spark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>'
  };

  var FILTERS = [['all', 'الكل'], ['video', 'فيديو'], ['image', 'صور'], ['text', 'أخبار']];

  function card(it, i) {
    var type = it.type === 'video' || it.type === 'image' ? it.type : 'text';
    var thumb = safeUrl(it.thumb) || (type === 'image' ? safeUrl(it.src) : '');
    var h = '<article class="au-dc au-dc-' + type + '" data-i="' + i + '">';
    if (type !== 'text') {
      h += '<button type="button" class="au-dc-media" data-open="' + i + '" aria-label="' + esc((type === 'video' ? 'شغّل: ' : 'افتح: ') + (it.title || '')) + '">';
      h += thumb ? '<img src="' + esc(thumb) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '<span class="au-dc-ph" aria-hidden="true">' + ICON.spark + '</span>';
      if (type === 'video') {
        h += '<span class="au-dc-play" aria-hidden="true">' + ICON.play + '</span>';
        if (dur(it.duration)) h += '<span class="au-dc-dur" dir="ltr">' + dur(it.duration) + '</span>';
      }
      h += '</button>';
    }
    h += '<div class="au-dc-body">';
    h += '<div class="au-dc-meta"><span class="au-dc-tag">' + (type === 'video' ? 'فيديو' : type === 'image' ? 'صورة' : 'خبر') + '</span>';
    if (dateText(it.date)) h += '<time>' + esc(dateText(it.date)) + '</time>';
    h += '</div>';
    if (it.title) h += '<h3>' + esc(it.title) + '</h3>';
    if (it.body) h += '<p>' + esc(it.body) + '</p>';
    if (type === 'text' && safeUrl(it.url)) h += '<button type="button" class="au-dc-more" data-open="' + i + '">افتح الرابط</button>';
    h += '</div></article>';
    return h;
  }

  function skeleton() {
    var s = '';
    for (var i = 0; i < 3; i++) s += '<div class="au-dc au-dc-sk" aria-hidden="true"><div class="au-dc-media"></div><div class="au-dc-body"><i></i><i class="w"></i><i class="n"></i></div></div>';
    return '<div class="au-dc-list" role="status" aria-label="بيحمّل">' + s + '</div>';
  }

  function emptyBox(icon, title, text, btn) {
    return '<div class="au-dc-empty"><span class="au-dc-eico" aria-hidden="true">' + icon + '</span><h3>' + esc(title) + '</h3><p>' + esc(text) + '</p>' +
      (btn ? '<button type="button" class="au-about-btn" data-refresh>' + esc(btn) + '</button>' : '') + '</div>';
  }

  function render() {
    if (!page) return;
    var body = page.querySelector('.au-dc-content'), banner = page.querySelector('.au-dc-banner');
    var items = state.items || [], st = state.status;
    var shown = items.filter(function (it) { return filter === 'all' || (it.type || 'text') === filter; });
    var b = '';
    if (st === 'offline' && items.length) b = '<span class="au-dc-bico">' + ICON.off + '</span>مفيش نت. ده آخر محتوى اتحفظ' + (state.updatedAt ? ' (' + ago(state.updatedAt) + ')' : '') + '.';
    else if (st === 'error' && items.length) b = '<span class="au-dc-bico">' + ICON.warn + '</span>التحديث ما نفعش. بنعرض آخر نسخة محفوظة.';
    else if (state.updatedAt && st === 'ready') b = 'آخر تحديث ' + ago(state.updatedAt);
    banner.innerHTML = b;
    banner.hidden = !b;
    banner.className = 'au-dc-banner' + (st === 'ready' ? ' calm' : '');
    page.querySelector('.au-dc-refresh').classList.toggle('spin', st === 'loading');
    page.querySelector('.au-dc-refresh').disabled = st === 'loading';
    page.querySelector('.au-dc-filters').hidden = true; /* videos only, no type filter */
    body.setAttribute('aria-busy', st === 'loading' ? 'true' : 'false');

    if (st === 'loading' && !items.length) body.innerHTML = skeleton();
    else if (!items.length && st === 'offline') body.innerHTML = emptyBox(ICON.off, 'مفيش نت', 'لسه ما اتحفظش محتوى من المطوّر. اتصل بالنت مرة وهيتحفظ لما تفتح الصفحة دي.', 'جرّب تاني');
    else if (!items.length && st === 'error') body.innerHTML = emptyBox(ICON.warn, 'مقدرناش نحمّل', 'حصلت مشكلة وإحنا بنجيب المحتوى. جرّب تاني بعد شوية.', 'جرّب تاني');
    else if (!items.length) body.innerHTML = emptyBox(ICON.box, 'مفيش جديد دلوقتي', 'المطوّر لسه ما نشرش حاجة. لما ينشر هتلاقيها هنا.', 'حدّث');
    else if (!shown.length) body.innerHTML = emptyBox(ICON.box, 'مفيش حاجة من النوع ده', 'جرّب نوع تاني من الفلاتر فوق.', '');
    else body.innerHTML = '<div class="au-dc-list">' + shown.map(function (it) { return card(it, items.indexOf(it)); }).join('') + '</div>';
    page.querySelector('.au-dc-live').textContent = st === 'loading' ? 'بيحمّل' : st === 'offline' ? 'مفيش نت' : '';
    updateDot();
  }

  function unreadCount() {
    var seen = 0;
    try { seen = Number(localStorage.getItem(SEEN)) || 0; } catch (e) {}
    return (state.items || []).filter(function (it) { var t = typeof it.date === 'number' ? it.date : Date.parse(it.date); return t && t > seen; }).length;
  }
  function updateDot() {
    var b = document.getElementById('auDiscBtn');
    if (b) b.classList.toggle('has-new', unreadCount() > 0 && !open);
  }
  function markSeen() { try { localStorage.setItem(SEEN, String(Date.now())); } catch (e) {} }

  function build() {
    page = document.createElement('div');
    page.className = 'au-about au-disc';
    page.setAttribute('role', 'dialog');
    page.setAttribute('aria-modal', 'true');
    page.setAttribute('aria-label', 'جديد من المطوّر');
    page.innerHTML = '<div class="au-about-bg" aria-hidden="true"></div>' +
      '<header class="au-about-head"><div class="au-about-title"><b>جديد من المطوّر</b><span>محتوى بينزّله المطوّر للكل. للقراءة بس</span></div>' +
      '<div class="au-dc-acts"><button class="au-about-x au-dc-refresh" type="button" aria-label="تحديث">' + ICON.refresh + '</button>' +
      '<button class="au-about-x au-dc-x" type="button" aria-label="إغلاق">' + ICON.x + '</button></div></header>' +
      '<div class="au-about-scroll au-dc-scroll"><div class="au-dc-banner" hidden></div>' +
      '<div class="au-dc-filters" role="group" aria-label="نوع المحتوى" hidden>' +
      FILTERS.map(function (f) { return '<button type="button" data-f="' + f[0] + '" aria-pressed="' + (f[0] === 'all') + '" class="' + (f[0] === 'all' ? 'on' : '') + '">' + f[1] + '</button>'; }).join('') + '</div>' +
      '<div class="au-dc-content"></div>' +
      '<p class="au-dc-note">ده المحتوى العام من المطوّر. مكتبتك الشخصية على جهازك لوحدها ومش بتتأثر.</p></div>' +
      '<div class="au-dc-live" role="status" aria-live="polite"></div>';
    document.body.appendChild(page);
    page.querySelector('.au-dc-x').addEventListener('click', hide);
    page.addEventListener('click', function (e) {
      var t = e.target;
      var f = t.closest && t.closest('[data-f]');
      if (f) {
        filter = f.getAttribute('data-f');
        [].forEach.call(page.querySelectorAll('[data-f]'), function (n) { var on = n === f; n.classList.toggle('on', on); n.setAttribute('aria-pressed', on); });
        render(); return;
      }
      if (t.closest && (t.closest('.au-dc-refresh') || t.closest('[data-refresh]'))) { if (refreshFn) refreshFn(); return; }
      var o = t.closest && t.closest('[data-open]');
      if (o) {
        var it = state.items[Number(o.getAttribute('data-open'))];
        if (!it) return;
        if (viewerOpen(it)) return;
        var ev;
        try { ev = new CustomEvent('aura:discover-open', { detail: it, cancelable: true }); } catch (x) { ev = null; }
        var handled = ev ? !document.dispatchEvent(ev) : false;
        if (!handled) { var u = safeUrl(it.url) || safeUrl(it.src); if (u) window.open(u, '_blank', 'noopener,noreferrer'); }
      }
    });
  }

  function trapKey(e) {
    if (viewer && viewer.classList.contains('show')) { viewerKey(e); return; }
    if (e.key === 'Escape') { e.preventDefault(); hide(); return; }
    if (e.key !== 'Tab') return;
    var all = [].filter.call(page.querySelectorAll('button,[href]'), function (n) { return !n.disabled && !n.hidden && n.offsetParent !== null; });
    if (!all.length) return;
    var a = all[0], z = all[all.length - 1];
    if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
    else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  }

  /* ---------------- full-screen viewer: swipe / next / prev ---------------- */
  var viewer = null, vList = [], vIdx = 0, vObs = null, vAuto = true, vMuted = false;
  var VICON = {
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>',
    up: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 15l7-7 7 7"/></svg>',
    down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9l7 7 7-7"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>',
    playi: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    vol: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zM16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>',
    mute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zM17 9.5l5 5M22 9.5l-5 5"/></svg>'
  };

  function vSrc(it) { return safeUrl(it.src); }
  function playable(it) { return it && (it.type === 'video' || it.type === 'image') && (vSrc(it) || (it.type === 'image' && safeUrl(it.thumb))); }

  function viewerOpen(item) {
    var all = state.items || [];
    vList = all.filter(function (it) { return playable(it) && (filter === 'all' || (it.type || 'text') === filter || it === item); });
    var i = vList.indexOf(item);
    if (i < 0) return false;
    vIdx = i;
    buildViewer();
    viewer.classList.add('show');
    viewer.setAttribute('aria-hidden', 'false');
    var sc = viewer.querySelector('.au-dv-scroll');
    sc.style.scrollBehavior = 'auto';
    sc.scrollTop = i * sc.clientHeight;
    sc.style.scrollBehavior = '';
    wireObserver();
    activate(i);
    vHint();
    setTimeout(function () { var b = viewer && viewer.querySelector('.au-dv-back'); if (b) try { b.focus({ preventScroll: true }); } catch (e) {} }, 150);
    return true;
  }

  function buildViewer() {
    if (viewer && viewer.parentNode) viewer.parentNode.removeChild(viewer);
    viewer = document.createElement('div');
    viewer.className = 'au-dv';
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.setAttribute('aria-label', 'عرض المحتوى');
    var h = '<div class="au-dv-scroll">';
    vList.forEach(function (it, i) {
      var poster = safeUrl(it.thumb);
      h += '<section class="au-dv-s" data-k="' + i + '" aria-label="' + esc(it.title || '') + '">';
      if (it.type === 'video') h += '<video playsinline webkit-playsinline preload="none"' + (poster ? ' poster="' + esc(poster) + '"' : '') + '></video><span class="au-dv-spin" aria-hidden="true"></span>';
      else h += '<img src="' + esc(vSrc(it) || poster) + '" alt="' + esc(it.title || '') + '" decoding="async" referrerpolicy="no-referrer" draggable="false">';
      h += '<div class="au-dv-info">' + (it.title ? '<h3>' + esc(it.title) + '</h3>' : '') + (it.body ? '<p>' + esc(it.body) + '</p>' : '') + '</div></section>';
    });
    h += '</div>' +
      '<div class="au-dv-top"><button type="button" class="au-dv-btn au-dv-back" aria-label="رجوع">' + VICON.back + '</button>' +
      '<span class="au-dv-count"></span>' +
      '<button type="button" class="au-dv-btn au-dv-mute" aria-label="كتم الصوت" aria-pressed="false">' + VICON.vol + '</button></div>' +
      '<div class="au-dv-bar"><input class="au-dv-seek" type="range" min="0" max="1000" value="0" step="1" aria-label="موضع التشغيل" dir="ltr">' +
      '<div class="au-dv-row">' +
      '<button type="button" class="au-dv-auto on" aria-pressed="true">تشغيل تلقائي للتالي</button>' +
      '<div class="au-dv-pn"><button type="button" class="au-dv-btn au-dv-prev" aria-label="السابق">' + VICON.up + '</button>' +
      '<button type="button" class="au-dv-btn au-dv-pp big" aria-label="إيقاف مؤقت">' + VICON.pause + '</button>' +
      '<button type="button" class="au-dv-btn au-dv-next" aria-label="التالي">' + VICON.down + '</button></div></div></div>' +
      '<div class="au-dv-hint" aria-hidden="true">اسحب لفوق للتالي</div>' +
      '<div class="au-dv-live" role="status" aria-live="polite"></div>';
    viewer.innerHTML = h;
    page.appendChild(viewer);
    vAuto = true;
    viewer.addEventListener('click', function (e) {
      var t = e.target;
      if (t.closest('.au-dv-back')) return viewerClose();
      if (t.closest('.au-dv-prev')) return go(vIdx - 1);
      if (t.closest('.au-dv-next')) return go(vIdx + 1);
      if (t.closest('.au-dv-pp')) return toggle();
      if (t.closest('.au-dv-mute')) { vMuted = !vMuted; applyMute(); return; }
      var a = t.closest('.au-dv-auto');
      if (a) { vAuto = !vAuto; a.classList.toggle('on', vAuto); a.setAttribute('aria-pressed', vAuto); return; }
      if (t.closest('.au-dv-seek')) return;
      if (t.closest('.au-dv-s')) toggle();
    });
    var sk = viewer.querySelector('.au-dv-seek');
    sk.addEventListener('input', function () {
      var v = curVideo();
      if (v && v.duration) v.currentTime = v.duration * sk.value / 1000;
    });
  }

  function curVideo() { return viewer ? viewer.querySelector('.au-dv-s[data-k="' + vIdx + '"] video') : null; }

  function wireObserver() {
    if (vObs) vObs.disconnect();
    if (!('IntersectionObserver' in window)) return;
    vObs = new IntersectionObserver(function (es) {
      es.forEach(function (en) {
        if (en.isIntersecting && en.intersectionRatio >= 0.6) {
          var k = Number(en.target.getAttribute('data-k'));
          if (k !== vIdx) activate(k);
        }
      });
    }, { root: viewer.querySelector('.au-dv-scroll'), threshold: [0.6] });
    [].forEach.call(viewer.querySelectorAll('.au-dv-s'), function (n) { vObs.observe(n); });
  }

  function load(k, play) {
    var sl = viewer.querySelector('.au-dv-s[data-k="' + k + '"]');
    var v = sl && sl.querySelector('video');
    if (!v) return;
    var u = vSrc(vList[k]);
    if (!v.getAttribute('src') && u) { v.preload = play ? 'auto' : 'metadata'; v.src = u; if (!play) v.load(); }
    if (!v._w) {
      v._w = 1;
      v.addEventListener('waiting', function () { sl.classList.add('wait'); });
      v.addEventListener('playing', function () { sl.classList.remove('wait'); syncPP(); });
      v.addEventListener('canplay', function () { sl.classList.remove('wait'); });
      v.addEventListener('pause', syncPP);
      v.addEventListener('timeupdate', function () { if (v === curVideo() && v.duration) viewer.querySelector('.au-dv-seek').value = Math.round(v.currentTime / v.duration * 1000); });
      v.addEventListener('error', function () {
        if (!v.getAttribute('src')) return;
        sl.classList.remove('wait');
        if (!sl.querySelector('.au-dv-err')) sl.querySelector('.au-dv-info').insertAdjacentHTML('afterbegin', '<p class="au-dv-err">الفيديو ده مش بيشتغل دلوقتي. اسحب للتالي.</p>');
      });
      v.addEventListener('ended', function () {
        if (v === curVideo() && vAuto && vIdx < vList.length - 1) go(vIdx + 1);
      });
    }
    v.muted = vMuted;
  }

  function unload(k) {
    var v = viewer.querySelector('.au-dv-s[data-k="' + k + '"] video');
    if (!v) return;
    try { v.pause(); } catch (e) {}
    if (v.getAttribute('src')) { v.removeAttribute('src'); v.load(); }
  }

  function activate(k) {
    if (k < 0 || k >= vList.length) return;
    vIdx = k;
    for (var i = 0; i < vList.length; i++) {
      if (i === k) continue;
      if (Math.abs(i - k) === 1) {
        load(i, false);
        var nv = viewer.querySelector('.au-dv-s[data-k="' + i + '"] video');
        if (nv) { try { nv.pause(); if (nv.currentTime) nv.currentTime = 0; } catch (e) {} }
      } else unload(i);
    }
    load(k, true);
    var v = curVideo();
    if (v) {
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () { vMuted = true; applyMute(); var p2 = v.play(); if (p2 && p2.catch) p2.catch(syncPP); });
    }
    viewer.querySelector('.au-dv-count').textContent = toArabicDigits(k + 1) + ' من ' + toArabicDigits(vList.length);
    viewer.querySelector('.au-dv-prev').disabled = k === 0;
    viewer.querySelector('.au-dv-next').disabled = k === vList.length - 1;
    viewer.querySelector('.au-dv-seek').value = 0;
    viewer.classList.toggle('img', !v);
    viewer.querySelector('.au-dv-live').textContent = (vList[k].title || '') + '، ' + toArabicDigits(k + 1) + ' من ' + toArabicDigits(vList.length);
    applyMute(); syncPP();
  }

  function go(k) {
    if (k < 0 || k >= vList.length) return;
    var sc = viewer.querySelector('.au-dv-scroll');
    var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    try { sc.scrollTo({ top: k * sc.clientHeight, behavior: reduce ? 'auto' : 'smooth' }); } catch (e) { sc.scrollTop = k * sc.clientHeight; }
    activate(k);
  }

  function toggle() {
    var v = curVideo();
    if (!v) return;
    if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } else v.pause();
  }
  function syncPP() {
    if (!viewer) return;
    var v = curVideo(), b = viewer.querySelector('.au-dv-pp');
    var paused = !v || v.paused;
    viewer.classList.toggle('paused', !!(v && paused));
    b.innerHTML = paused ? VICON.playi : VICON.pause;
    b.setAttribute('aria-label', paused ? 'تشغيل' : 'إيقاف مؤقت');
    b.disabled = !v;
  }
  function applyMute() {
    if (!viewer) return;
    var b = viewer.querySelector('.au-dv-mute');
    b.innerHTML = vMuted ? VICON.mute : VICON.vol;
    b.setAttribute('aria-pressed', vMuted);
    b.setAttribute('aria-label', vMuted ? 'شغّل الصوت' : 'كتم الصوت');
    var v = curVideo(); if (v) v.muted = vMuted;
  }
  function vHint() {
    var h = viewer.querySelector('.au-dv-hint');
    var shown = false; try { shown = localStorage.getItem('aura_disc_hint') === '1'; } catch (e) {}
    if (shown || vList.length < 2) { h.hidden = true; return; }
    h.classList.add('show');
    setTimeout(function () { h.classList.remove('show'); }, 2600);
    try { localStorage.setItem('aura_disc_hint', '1'); } catch (e) {}
  }

  function viewerClose(silent) {
    if (!viewer || !viewer.classList.contains('show')) return;
    if (vObs) vObs.disconnect();
    [].forEach.call(viewer.querySelectorAll('video'), function (v) { try { v.pause(); } catch (e) {} v.removeAttribute('src'); v.load(); });
    viewer.classList.remove('show');
    viewer.setAttribute('aria-hidden', 'true');
    if (!silent && page) { var b = page.querySelector('.au-dc-x'); if (b) try { b.focus({ preventScroll: true }); } catch (e) {} }
  }

  function viewerKey(e) {
    var k = e.key;
    if (k === 'Escape') { e.preventDefault(); viewerClose(); }
    else if (k === 'ArrowDown' || k === 'PageDown') { e.preventDefault(); go(vIdx + 1); }
    else if (k === 'ArrowUp' || k === 'PageUp') { e.preventDefault(); go(vIdx - 1); }
    else if (k === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); toggle(); }
    else if (k === 'Tab') {
      var all = [].filter.call(viewer.querySelectorAll('button,input'), function (n) { return !n.disabled && n.offsetParent !== null; });
      if (!all.length) return;
      var a = all[0], z = all[all.length - 1];
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
    }
  }

  function show() {
    if (!page) build();
    lastFocus = document.activeElement;
    open = true;
    render();
    page.classList.add('show');
    root.classList.add('au-about-open');
    [].forEach.call(document.body.children, function (n) {
      if (n === page || /^(SCRIPT|STYLE|LINK|TEMPLATE)$/.test(n.tagName) || n.hasAttribute('inert')) return;
      n.setAttribute('inert', ''); inerted.push(n);
    });
    document.addEventListener('keydown', trapKey);
    page.querySelector('.au-dc-scroll').scrollTop = 0;
    markSeen(); updateDot();
    if (refreshFn && state.status !== 'loading') refreshFn();
    setTimeout(function () { var x = page.querySelector('.au-dc-x'); if (x) try { x.focus({ preventScroll: true }); } catch (e) {} }, 200);
  }

  function hide() {
    if (!page || !open) return;
    viewerClose(true);
    open = false;
    page.classList.remove('show');
    root.classList.remove('au-about-open');
    inerted.forEach(function (n) { n.removeAttribute('inert'); }); inerted = [];
    document.removeEventListener('keydown', trapKey);
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
    updateDot();
  }

  window.AuraDiscover = {
    open: show, close: hide,
    setState: function (s) {
      if (!s) return;
      if (s.status) state.status = s.status;
      if (s.items) state.items = s.items.filter(function (x) { return x && typeof x === 'object'; });
      if (s.updatedAt != null) state.updatedAt = isFinite(Number(s.updatedAt)) ? Number(s.updatedAt) : 0;
      if (s.fromCache != null) state.fromCache = !!s.fromCache;
      render();
    },
    onRefresh: function (fn) { refreshFn = typeof fn === 'function' ? fn : null; }
  };
  window.openDiscover = show;

  function addBtn() {
    var top = document.querySelector('.top-actions');
    if (!top || document.getElementById('auDiscBtn')) return;
    var b = document.createElement('button');
    b.id = 'auDiscBtn'; b.type = 'button'; b.className = 'icon-btn au-disc-btn';
    b.setAttribute('aria-label', 'جديد من المطوّر'); b.title = 'جديد من المطوّر';
    b.innerHTML = ICON.spark + '<i class="au-disc-dot" aria-hidden="true"></i>';
    b.addEventListener('click', show);
    top.insertBefore(b, top.firstChild);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addBtn); else addBtn();
})();

;
/* Aura - Android back button
   Every open layer (sheet, full screen player, About, developer feed, feed
   viewer) owns one history entry, so the system Back gesture closes the top
   layer instead of leaving the app.
   Invariant: number of pushed entries == number of open layers. When a layer
   closes by itself (button, Escape) the extra entry is popped after a short
   settle delay; if another layer opened in that time (sheet to sheet) nothing
   is popped, so a swap never closes the new sheet. */
(function () {
  'use strict';
  var root = document.documentElement;
  var depth = 0, selfBack = 0, wasOpen = {}, timer = 0;

  function clickIn(sel) { var b = document.querySelector(sel); if (b) b.click(); }
  /* top first */
  var LAYERS = [
    { n: 'modal',    open: function () { return !!document.querySelector('.modal-bg.show'); },
      close: function () { clickIn('.modal-bg.show .modal-btn.cancel'); } },
    { n: 'viewer',   open: function () { return !!document.querySelector('.au-dv.show'); },
      close: function () { clickIn('.au-dv .au-dv-back'); } },
    { n: 'sheet',    open: function () { return !!document.querySelector('.sheet-bg'); },
      close: function () { if (window.AuraSheet) AuraSheet.close(); } },
    { n: 'discover', open: function () { return !!document.querySelector('.au-disc.show'); },
      close: function () { if (window.AuraDiscover) AuraDiscover.close(); } },
    { n: 'about',    open: function () { return !!document.querySelector('.au-about.show:not(.au-disc)'); },
      close: function () { clickIn('.au-about.show:not(.au-disc) .au-about-x'); } },
    { n: 'player',   open: function () { return root.classList.contains('np-open'); },
      close: function () { if (window.closeNowPlaying) window.closeNowPlaying(); } }
  ];

  function openCount() { var c = 0; LAYERS.forEach(function (l) { if (l.open()) c++; }); return c; }

  function scan() {
    LAYERS.forEach(function (l) {
      var o = l.open();
      if (o && !wasOpen[l.n]) { try { history.pushState({ aura: ++depth }, ''); } catch (e) {} }
      wasOpen[l.n] = o;
    });
    clearTimeout(timer);
    timer = setTimeout(settle, 140);
  }
  function settle() {
    var n = openCount();
    while (depth - selfBack > n) { selfBack++; try { history.back(); } catch (e) { selfBack--; depth--; } }
  }

  var pend = 0;
  function sched() { if (pend) return; pend = 1; requestAnimationFrame(function () { pend = 0; scan(); }); }
  new MutationObserver(sched).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  new MutationObserver(sched).observe(root, { attributes: true, attributeFilter: ['class'] });

  window.addEventListener('popstate', function () {
    if (selfBack > 0) { selfBack--; depth = Math.max(0, depth - 1); return; }
    if (depth <= 0) return;
    depth--;
    for (var i = 0; i < LAYERS.length; i++) {
      if (LAYERS[i].open()) { LAYERS[i].close(); break; }
    }
    setTimeout(scan, 60);
  });
})();

;
/* Aura - Developer feed data layer.
   The owner publishes content by committing feed.json (and media files) to the
   same GitHub Pages site. The app only READS it: no token, no account, no
   write path in client code. Personal media (the on-device library) is a
   separate mode and never touches this file.

   Flow: fetch ./feed.json (same origin) -> validate -> keep a copy in
   localStorage -> hand it to AuraDiscover. Offline or failing: show the last
   copy with fromCache = true. */
(function () {
  'use strict';
  var KEY = 'aura_feed_cache_v1';
  var MAX_ITEMS = 60, MAX_TEXT = 600;
  var TYPES = { video: 1, image: 1, text: 1 };
  function okType(t) { return typeof t === 'string' && Object.prototype.hasOwnProperty.call(TYPES, t); }
  var busy = false;

  function str(v, n) { return typeof v === 'string' ? v.slice(0, n || MAX_TEXT) : ''; }
  /* https only. Relative paths resolve against the site, so the owner can
     write "media/clip.mp4" in feed.json. Anything else is dropped. */
  function safeUrl(v) {
    if (typeof v !== 'string' || !v) return '';
    try {
      var u = new URL(v, location.href);
      return u.protocol === 'https:' || (u.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(u.hostname)) ? u.href : '';
    } catch (e) { return ''; }
  }
  function clean(raw) {
    var list = raw && Array.isArray(raw.items) ? raw.items : [];
    var out = [];
    for (var i = 0; i < list.length && out.length < MAX_ITEMS; i++) {
      var it = list[i];
      if (!it || typeof it !== 'object' || it.type !== 'video') continue; /* feed shows published videos only */
      var src = safeUrl(it.src);
      if (it.type !== 'text' && !src && !safeUrl(it.url)) continue;
      out.push({
        id: str(it.id, 80) || ('i' + i),
        type: it.type,
        title: str(it.title, 140),
        body: str(it.body),
        date: str(it.date, 40),
        thumb: safeUrl(it.thumb),
        src: src,
        url: safeUrl(it.url) || src,
        duration: typeof it.duration === 'number' ? it.duration : (str(it.duration, 12) || '')
      });
    }
    return out;
  }
  function readCache() {
    try { var c = JSON.parse(localStorage.getItem(KEY)); return c && Array.isArray(c.items) ? { items: clean({ items: c.items }), updatedAt: +c.updatedAt || 0 } : null; } catch (e) { return null; }
  }
  function writeCache(items, t) {
    try { localStorage.setItem(KEY, JSON.stringify({ items: items, updatedAt: t })); } catch (e) {}
  }
  function push(s) { try { if (window.AuraDiscover) window.AuraDiscover.setState(s); } catch (e) {} }

  function load() {
    if (busy) return;
    busy = true;
    var cached = readCache();
    if (cached) push({ status: 'loading', items: cached.items, updatedAt: cached.updatedAt, fromCache: true });
    else push({ status: 'loading', items: [] });
    var ctl = ('AbortController' in window) ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 12000);
    fetch('feed.json?t=' + Date.now(), { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
      .then(function (j) {
        var items = clean(j), t = Date.now();
        writeCache(items, t);
        push({ status: 'ready', items: items, updatedAt: t, fromCache: false });
      })
      .catch(function () {
        if (cached) push({ status: navigator.onLine === false ? 'offline' : 'ready', items: cached.items, updatedAt: cached.updatedAt, fromCache: true });
        else push({ status: navigator.onLine === false ? 'offline' : 'error', items: [] });
      })
      .then(function () { clearTimeout(timer); busy = false; });
  }

  function init() {
    if (!window.AuraDiscover) return;
    window.AuraDiscover.onRefresh(load);
    var idle = window.requestIdleCallback || function (f) { return setTimeout(f, 1500); };
    idle(load);
  }
  window.AuraFeed = { refresh: load, _clean: clean };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();

;
/* Aura - full screen extras
   1. Songs / Videos switch inside the full screen player.
   2. Video controls hide while playing (tap the picture to bring them back).
   3. Lyrics controls are hidden in video mode.
   4. "Find lyrics": free public lookup (lrclib.net) by the title and artist
      the user can edit. Nothing is recognised from the audio itself: that
      needs a server or a paid service, so it is not offered. */
(function () {
  'use strict';
  var root = document.documentElement;
  var card = document.getElementById('playerCard');
  if (!card) return;
  function el(tag, cls, html) { var n = document.createElement(tag); if (cls) n.className = cls; if (html) n.innerHTML = html; return n; }
  function say(t) { try { window.toast(t); } catch (e) {} }


  /* ---------- 0. one media element at a time ---------- */
  document.addEventListener('play', function (e) {
    var t = e.target;
    if (!t || (t.tagName !== 'VIDEO' && t.tagName !== 'AUDIO')) return;
    [].forEach.call(document.querySelectorAll('video,audio'), function (m) {
      if (m !== t && !m.paused && !m.ended) { try { m.pause(); } catch (x) {} }
    });
  }, true);

  /* ---------- 1. mode switch ---------- */
  var last = { audio: -1, video: -1 };
  document.addEventListener('play', function () {
    if (currentIndex >= 0 && playlist[currentIndex]) last[playlist[currentIndex].isVideo ? 'video' : 'audio'] = currentIndex;
  }, true);

  var seg = el('div', 'au-seg');
  seg.setAttribute('role', 'group');
  seg.setAttribute('aria-label', 'نوع المحتوى');
  seg.innerHTML = '<button type="button" data-m="audio"><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3z"/></svg><span>أغاني</span></button>' +
    '<button type="button" data-m="video"><svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M4 6h11a2 2 0 0 1 2 2v2.5l4-2.5v8l-4-2.5V16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/></svg><span>فيديو</span></button>';
  var slot = card.querySelector('.au-np-top-actions');
  var topRow = card.querySelector('.au-np-top');
  if (topRow) topRow.appendChild(seg); else if (slot) slot.insertBefore(seg, slot.firstChild);

  function pick(mode) {
    var want = mode === 'video';
    var i = last[mode];
    if (i >= 0 && playlist[i] && !!playlist[i].isVideo === want) return i;
    for (i = 0; i < playlist.length; i++) if (!!playlist[i].isVideo === want) return i;
    return -1;
  }
  function paintSeg() {
    [].forEach.call(seg.children, function (b) {
      var on = b.dataset.m === currentMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  seg.addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b || b.dataset.m === currentMode) return;
    var m = b.dataset.m, i = pick(m);
    if (i < 0) { try { setMode(m); } catch (x) {} paintSeg(); return; }   /* empty tab: switch anyway, the player shows how to add files */
    try { setMode(m); playIndex(i); } catch (x) {}
    paintSeg();
  });
  new MutationObserver(function () { paintSeg(); onModeChange(); }).observe(root, { attributes: true, attributeFilter: ['class'] });
  paintSeg();

  /* ---------- 3. lyrics hidden in video mode ---------- */
  var lyrBtn = null;
  function tagLyrics() {
    [].forEach.call(card.querySelectorAll('.au-np-chip'), function (b) {
      if (/كلمات/.test(b.textContent)) { b.classList.add('au-lyr-btn'); lyrBtn = b; }
    });
    var a = card.querySelector('[data-a="lyrics"]'); if (a) a.classList.add('au-lyr-btn');
  }
  tagLyrics();
  function onModeChange() {
    if (currentMode === 'video' && card.classList.contains('au-lyrics') && lyrBtn) lyrBtn.click();
    showBar();
  }

  /* ---------- 2. auto-hiding video controls ---------- */
  var hideT = 0;
  function inFsVideo() { return root.classList.contains('np-open') && currentMode === 'video'; }
  function showBar() {
    stageWrap.classList.remove('au-vb-hide');
    clearTimeout(hideT);
    if (inFsVideo() && !videoEl.paused) hideT = setTimeout(function () { if (inFsVideo() && !videoEl.paused) stageWrap.classList.add('au-vb-hide'); }, 3200);
  }
  ['pointerdown', 'touchstart', 'mousemove', 'keydown'].forEach(function (ev) {
    stageWrap.addEventListener(ev, showBar, { passive: true });
  });
  document.addEventListener('play', showBar, true);
  document.addEventListener('pause', showBar, true);

  /* ---------- 4. lyrics finder ---------- */
  var API = 'https://lrclib.net/api/search?q=';
  function guess(tg) {
    tg = tg || {};
    var it = playlist[currentIndex] || {};
    if (tg.title) it = { name: tg.title, artist: tg.artist || it.artist };
    var name = String(it.name || '').replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[_]+/g, ' ').trim();
    var artist = String(it.artist || '').trim();
    var numeric = /^[\d\s\-.]+$/.test(name);
    return { q: (numeric ? artist : (artist && name.toLowerCase().indexOf(artist.toLowerCase()) < 0 ? artist + ' ' + name : name)).trim(), numeric: numeric };
  }
  function mmss(s) { s = Math.round(+s || 0); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }

  /* reads title/artist from the file's own ID3 tags, on the device only */
  function decText(b, enc) {
    try {
      if (enc === 1 || enc === 2) {
        var le = !(b[0] === 0xFE && b[1] === 0xFF), st = (b[0] === 0xFF || b[0] === 0xFE) ? 2 : 0;
        if (enc === 2) { le = false; st = 0; }
        return new TextDecoder(le ? 'utf-16le' : 'utf-16be').decode(b.subarray(st)).replace(/\0+$/g, '');
      }
      return new TextDecoder(enc === 3 ? 'utf-8' : 'windows-1252').decode(b).replace(/\0+$/g, '');
    } catch (e) { return ''; }
  }
  function readTags(file) {
    if (!file || !file.slice || !window.TextDecoder) return Promise.resolve({});
    return file.slice(0, 10).arrayBuffer().then(function (hb) {
      var h = new Uint8Array(hb);
      if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
        var ver = h[3], size = (h[6] << 21) | (h[7] << 14) | (h[8] << 7) | h[9];
        return file.slice(10, 10 + Math.min(size, 3000000)).arrayBuffer().then(function (ab) {
          var b = new Uint8Array(ab), o = 0, out = {};
          while (o + 10 < b.length) {
            var id = String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
            if (!/^[A-Z0-9]{4}$/.test(id)) break;
            var n = ver === 4 ? ((b[o + 4] << 21) | (b[o + 5] << 14) | (b[o + 6] << 7) | b[o + 7]) : ((b[o + 4] * 16777216) + (b[o + 5] << 16) + (b[o + 6] << 8) + b[o + 7]);
            if (n <= 0 || o + 10 + n > b.length) break;
            if (id === 'TIT2' || id === 'TPE1' || id === 'TALB') out[id === 'TIT2' ? 'title' : id === 'TPE1' ? 'artist' : 'album'] = decText(b.subarray(o + 11, o + 10 + n), b[o + 10]).trim();
            else if (id === 'APIC' && !out.pic && n < 4000000) {
              var enc = b[o + 10], q = o + 11, mime = '';
              while (q < o + 10 + n && b[q] !== 0) mime += String.fromCharCode(b[q++]);
              q += 2;                                           /* null + picture type */
              if (enc === 1 || enc === 2) { while (q + 1 < o + 10 + n && !(b[q] === 0 && b[q + 1] === 0)) q += 2; q += 2; }
              else { while (q < o + 10 + n && b[q] !== 0) q++; q += 1; }
              if (q < o + 10 + n && /^image\/(jpeg|jpg|png|webp)$/i.test(mime)) out.pic = { mime: mime.toLowerCase().replace('jpg', 'jpeg'), data: b.slice(q, o + 10 + n) };
            }
            o += 10 + n;
          }
          return out;
        });
      }
      return file.slice(Math.max(0, file.size - 128)).arrayBuffer().then(function (ab) {
        var b = new Uint8Array(ab);
        if (b.length === 128 && b[0] === 0x54 && b[1] === 0x41 && b[2] === 0x47) {
          return { title: decText(b.subarray(3, 33), 0).trim(), artist: decText(b.subarray(33, 63), 0).trim() };
        }
        return {};
      });
    }).catch(function () { return {}; });
  }

  function openFinder() {
    if (currentIndex < 0 || !playlist[currentIndex]) { say('شغّل أغنية الأول'); return; }
    if (currentMode !== 'audio') return;
    var de = document.documentElement;
    if (de.classList.contains('cur-remote') && !de.classList.contains('is-admin') && !de.classList.contains('owner-mode')) { say('الكلمات للمالك فقط'); return; }
    var forIdx = currentIndex;
    readTags(playlist[forIdx] && playlist[forIdx].file).then(function (tg) { if (currentIndex === forIdx) showFinder(forIdx, guess(tg)); });
  }
  function showFinder(forIdx, g) {
    AuraSheet.open({
      title: 'دوّر على الكلمات', wide: false,
      html: '<div class="au-lf"><p class="au-lf-note"></p>' +
        '<div class="au-lf-row"><input class="up-input au-lf-q" type="search" dir="auto" autocomplete="off" enterkeyhint="search" placeholder="اسم الأغنية والمطرب"/>' +
        '<button type="button" class="au-about-btn au-lf-go">دوّر</button></div>' +
        '<ul class="au-lf-list" aria-live="polite"></ul>' +
        '<p class="au-lf-foot">عند فتح البحث، اسم الأغنية والفنان (من اسم الملف أو بياناته، ظاهرين في الخانة) بيتبعتوا لـ lrclib.net عشان يدوّر على الكلمات. مفيش حاجة تانية من ملفاتك بتتبعت.</p></div>',
      onMount: function (api) {
        var q = api.el.querySelector('.au-lf-q'), go = api.el.querySelector('.au-lf-go');
        var list = api.el.querySelector('.au-lf-list'), note = api.el.querySelector('.au-lf-note');
        q.value = g.q;
        note.textContent = g.numeric && !g.q ? 'اسم الملف أرقام بس، اكتب اسم الأغنية والمطرب.' : 'عدّل الاسم لو النتيجة مش مظبوطة.';
        var busy = 0;
        function msg(t) { list.textContent = ''; var li = el('li', 'au-lf-msg'); li.textContent = t; list.appendChild(li); }
        function search() {
          var term = q.value.trim();
          if (term.length < 2) { msg('اكتب اسم الأغنية.'); return; }
          if (busy) return; busy = 1; go.disabled = true; msg('بدوّر…');
          var ctl = window.AbortController ? new AbortController() : null;
          var to = setTimeout(function () { if (ctl) ctl.abort(); }, 10000);
          fetch(API + encodeURIComponent(term), { signal: ctl ? ctl.signal : undefined })
            .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
            .then(function (res) {
              res = (Array.isArray(res) ? res : []).filter(function (x) { return x && (x.syncedLyrics || x.plainLyrics); }).slice(0, 10);
              if (!res.length) { msg('مفيش نتيجة. جرّب اسم تاني أو اكتب المطرب مع الأغنية.'); return; }
              list.textContent = '';
              res.forEach(function (x) {
                var li = el('li', 'au-lf-item');
                var b = el('button', 'au-lf-pick'); b.type = 'button';
                var t = el('b'); t.textContent = String(x.trackName || '').slice(0, 80);
                var s = el('span'); s.textContent = String(x.artistName || '').slice(0, 60) + (x.duration ? ' · ' + mmss(x.duration) : '');
                var tag = el('i', x.syncedLyrics ? 'sync' : ''); tag.textContent = x.syncedLyrics ? 'متزامنة' : 'نص بس';
                b.appendChild(t); b.appendChild(s); b.appendChild(tag);
                b.addEventListener('click', function () {
                  if (currentIndex !== forIdx) { say('الأغنية اتغيّرت'); return; }
                  setLyrics(String(x.syncedLyrics || x.plainLyrics).slice(0, 100000));
                  try { document.getElementById('lyricsTA').value = String(x.syncedLyrics || x.plainLyrics); } catch (e) {}
                  AuraSheet.close();
                  say(x.syncedLyrics ? 'تم تحميل الكلمات' : 'تم تحميل الكلمات (من غير توقيت)');
                });
                li.appendChild(b); list.appendChild(li);
              });
            })
            .catch(function () { msg(navigator.onLine === false ? 'مفيش نت دلوقتي.' : 'الخدمة مش بترد دلوقتي. جرّب كمان شوية.'); })
            .then(function () { clearTimeout(to); busy = 0; go.disabled = false; });
        }
        go.addEventListener('click', search);
        q.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); search(); } });
        if (g.q) search();
      }
    });
  }
  window.openLyricsFinder = openFinder;

  function addFinderButtons() {
    var targets = [
      [document.querySelector('#lvEmpty .row'), 'add-btn'],
      [card.querySelector('.au-np-lyrics'), 'au-about-btn']
    ];
    targets.forEach(function (t) {
      if (!t[0] || t[0].querySelector('.au-lf-open')) return;
      var b = el('button', t[1] + ' au-lf-open'); b.type = 'button'; b.textContent = 'دوّر على الكلمات أونلاين';
      b.addEventListener('click', openFinder);
      t[0].appendChild(b);
    });
  }
  addFinderButtons();

  /* ---------- 5. tags and cover art from the files, on the device ---------- */
  function applyNow(it) {
    if (playlist[currentIndex] !== it) return;
    try {
      if (it.cover) {
        var ci = document.getElementById('coverImg'); if (ci) ci.src = it.cover;
        var bi = card.querySelector('.au-np-bg-img'); if (bi) bi.setAttribute('src', it.cover);
        var bg = card.querySelector('.au-np-bg'); if (bg) bg.classList.add('has'); card.classList.add('has-cover');
      }
      var sub = it.artist || 'صوت';
      var tm = document.getElementById('trackMeta'); if (tm) tm.textContent = sub;
      var ms = document.getElementById('miniSub'); if (ms) ms.textContent = sub;
      if (it.name) { var tt = document.getElementById('trackTitle'); if (tt) tt.textContent = it.name; var mt = document.getElementById('miniTitle'); if (mt) mt.textContent = it.name; }
    } catch (e) {}
  }
  function enrich(it) {
    if (!it || it.isVideo || it._tags || !it.file) return Promise.resolve();
    it._tags = 1;
    return readTags(it.file).then(function (tg) {
      if (tg.artist && !it.artist) it.artist = tg.artist;
      if (tg.album && !it.album) it.album = tg.album;
      if (tg.title && /^[\d\s\-.]+$/.test(it.name || '')) it.name = tg.title;
      if (tg.pic && !it.cover) { try { it.cover = URL.createObjectURL(new Blob([tg.pic.data], { type: tg.pic.mime })); } catch (e) {} }
      applyNow(it);
    });
  }
  var queue = Promise.resolve();
  function enrichAll() {
    playlist.forEach(function (it) { if (it && !it.isVideo && !it._tags && it.file) queue = queue.then(function () { return enrich(it); }).then(function () { try { renderPlaylist(); } catch (e) {} }); });
  }
  if (typeof window.addFiles === 'function') {
    var _add = window.addFiles;
    window.addFiles = function (f) { var r = _add.apply(this, arguments); setTimeout(enrichAll, 300); return r; };
  }
  document.addEventListener('play', function () { var it = playlist[currentIndex]; if (it && !it.isVideo && !it._tags) enrich(it); }, true);
  setTimeout(enrichAll, 1500);
})();

;
/* Aura - Home.
   Everything here comes from the user's own library on the device and the cached
   developer feed. Nothing is invented and nothing leaves the phone. */
(function () {
  'use strict';
  var FEED_KEY = 'aura_feed_cache_v1';
  var HIST = 'searchHist';

  function esc(s) { return window.escapeHtml ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function hue(s) { var h = 0; s = String(s || ''); for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360; return h; }
  function greet() {
    var h = new Date().getHours();
    return h < 5 ? 'سهران؟' : h < 12 ? 'صباح الخير' : h < 17 ? 'أهلاً بيك' : h < 21 ? 'مساء الخير' : 'ليلة هادية';
  }
  function cover(it) {
    var src = it.thumb || it.cover; src = src ? (window.safeImgSrc ? safeImgSrc(src) : src) : '';
    if (src) return '<img src="' + src + '" alt="" loading="lazy" decoding="async"/>';
    var h = hue(it.name);
    return '<span class="hm-ph" style="background:linear-gradient(145deg,hsl(' + h + ' 65% 45%),hsl(' + ((h + 50) % 360) + ' 60% 28%))">' +
      (it.isVideo ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3z"/></svg>') + '</span>';
  }
  function card(it) {
    var i = playlist.indexOf(it);
    return '<button type="button" class="hm-card" data-i="' + i + '" aria-label="' + esc('تشغيل ' + it.name) + '">' +
      '<span class="hm-art">' + cover(it) + '</span><b>' + esc(it.name) + '</b><small>' + esc(it.artist || (it.isVideo ? 'فيديو' : 'صوت')) + '</small></button>';
  }
  function rail(title, cards, extra) {
    if (!cards.length) return '';
    return '<section class="hm-sec"><h3>' + title + '</h3><div class="hm-rail" role="list">' + cards.join('') + '</div>' + (extra || '') + '</section>';
  }
  function row(it) {
    var i = playlist.indexOf(it);
    return '<li class="lib-row' + (i === currentIndex ? ' active' : '') + '" data-i="' + i + '" tabindex="0" role="option"><span class="lib-thumb">' + cover(it) + '</span>' +
      '<span class="lib-meta"><b>' + esc(it.name) + '</b><small>' + esc(it.artist || (it.isVideo ? 'فيديو' : 'صوت')) + '</small></span></li>';
  }
  function feedItems() {
    try {
      var c = JSON.parse(localStorage.getItem(FEED_KEY));
      return (c && Array.isArray(c.items) ? c.items : []).filter(function (x) { return x && x.type === 'video' && (x.src || x.url); }).slice(0, 12);
    } catch (e) { return []; }
  }
  function feedCover(x) {
    var src = x && x.thumb ? (window.safeImgSrc ? safeImgSrc(x.thumb) : x.thumb) : '';
    return src ? '<img src="' + esc(src) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"/>' : '<span class="hm-ph" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span>';
  }
  function byKeys(keys) {
    var m = {}; playlist.forEach(function (it) { m[AuraData.key(it)] = it; });
    return keys.map(function (k) { return m[k]; }).filter(Boolean);
  }

  function sections() {
    var d = AuraData, out = '';
    var recent = byKeys(d.recentKeys()).slice(0, 12);
    var favs = playlist.filter(function (it) { return d.isFav(it); }).slice(0, 12);
    var counts = {}; d.stats().top.forEach(function (t) { counts[t.key] = t.count; });
    var top = playlist.filter(function (it) { return counts[d.key(it)]; }).sort(function (a, b) { return counts[d.key(b)] - counts[d.key(a)]; }).slice(0, 12);
    var songs = playlist.filter(function (it) { return !it.isVideo; }).slice(0, 20);
    var vids = playlist.filter(function (it) { return it.isVideo; }).slice(0, 20);
    out += rail('كمّل من هنا', recent.map(card));
    out += rail('المفضلة', favs.map(card));
    out += rail('الأكثر تشغيلاً', top.map(card));
    out += rail('أغانيك', songs.map(card));
    out += rail('فيديوهاتك', vids.map(card));
    var fd = feedItems();
    if (fd.length) {
      out += '<section class="hm-sec"><h3>جديد من المطوّر</h3><div class="hm-rail">' + fd.map(function (x) {
        return '<button type="button" class="hm-card hm-feed" data-feed="1" aria-label="' + esc('فتح ' + (x.title || 'فيديو')) + '"><span class="hm-art">' + feedCover(x) + '</span><b>' + esc(x.title || 'فيديو') + '</b><small>فيديو</small></button>';
      }).join('') + '</div></section>';
    }
    if (!playlist.length) {
      out = '<div class="hm-empty"><b>مكتبتك فاضية لسه</b><p>ضيف أغاني أو فيديوهات من موبايلك وهتظهر هنا. كل حاجة بتفضل على جهازك.</p>' +
        '<button type="button" class="au-about-btn" data-add="1">ضيف ملفات</button></div>' + out;
    }
    return out;
  }

  function open() {
    var hist = AuraData.setting(HIST, []); if (!Array.isArray(hist)) hist = [];
    var last = byKeys(AuraData.recentKeys())[0];
    AuraSheet.open({
      title: 'الرئيسية', wide: true,
      html: '<div class="hm"><div class="hm-hero"><p>' + greet() + '</p><h2>مساحتك الصوتية تبدأ من هنا</h2>' +
        '<button type="button" class="hm-prof" data-profile="1">إحصائياتي</button>' + (last ? '<button type="button" class="hm-resume" data-i="' + playlist.indexOf(last) + '">كمّل: ' + esc(last.name) + '</button>' : '') + '</div>' +
        '<div class="lib-search hm-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
        '<input type="search" placeholder="دوّر في أغانيك وفيديوهاتك" aria-label="بحث" dir="auto" enterkeyhint="search"/></div>' +
        '<div class="hm-hist chips" hidden></div><div class="hm-chips chips" role="tablist" hidden>' +
        '<button class="chip on" data-f="all" type="button">الكل</button><button class="chip" data-f="audio" type="button">أغاني</button><button class="chip" data-f="video" type="button">فيديوهات</button></div>' +
        '<div class="hm-body"></div></div>',
      onMount: function (api) {
        var body = api.body.querySelector('.hm-body'), input = api.body.querySelector('.hm-search input');
        var chipsEl = api.body.querySelector('.hm-chips'), histEl = api.body.querySelector('.hm-hist');
        var f = 'all', q = '';
        function paintHist() {
          var h = AuraData.setting(HIST, []); if (!Array.isArray(h)) h = [];
          histEl.hidden = !h.length || !!q;
          histEl.innerHTML = h.length ? h.map(function (t) { return '<button class="chip" type="button" data-h="' + esc(t) + '">' + esc(t) + '</button>'; }).join('') + '<button class="chip" type="button" data-clear="1">مسح</button>' : '';
        }
        function paint() {
          chipsEl.hidden = !q;
          if (!q) { body.innerHTML = sections(); paintHist(); return; }
          histEl.hidden = true;
          var res = playlist.filter(function (it) {
            if (f === 'audio' && it.isVideo) return false; if (f === 'video' && !it.isVideo) return false;
            return ((it.name || '') + ' ' + (it.artist || '') + ' ' + (it.album || '')).toLowerCase().indexOf(q) >= 0;
          });
          body.innerHTML = res.length ? '<ul class="lib-list" role="listbox">' + res.map(row).join('') + '</ul>' : '<p class="lib-empty">مفيش نتائج للبحث. جرّب اسم تاني.</p>';
        }
        function remember() {
          if (q.length < 2) return;
          var h = AuraData.setting(HIST, []); if (!Array.isArray(h)) h = [];
          h = [q].concat(h.filter(function (x) { return x !== q; })).slice(0, 8);
          AuraData.setSetting(HIST, h);
        }
        var t = 0;
        input.addEventListener('input', function () { clearTimeout(t); t = setTimeout(function () { q = input.value.trim().toLowerCase(); paint(); }, 120); });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); q = input.value.trim().toLowerCase(); remember(); paint(); } });
        api.body.addEventListener('click', function (e) {
          var c = e.target.closest('[data-f]');
          if (c) { f = c.getAttribute('data-f'); [].forEach.call(chipsEl.children, function (x) { x.classList.toggle('on', x === c); }); paint(); return; }
          var h = e.target.closest('[data-h]');
          if (h) { input.value = h.getAttribute('data-h'); q = input.value.toLowerCase(); paint(); return; }
          if (e.target.closest('[data-clear]')) { AuraData.setSetting(HIST, []); paintHist(); return; }
          if (e.target.closest('[data-add]')) { api.close(); var fi = document.getElementById('fileInput'); if (fi) fi.click(); return; }
          if (e.target.closest('[data-feed]')) { api.close(); if (window.openDiscover) openDiscover(); return; }
          var r = e.target.closest('[data-i]');
          if (r) { var i = +r.getAttribute('data-i'); if (i >= 0 && playlist[i]) { remember(); api.close(); playIndex(i); } }
        });
        paint();
      }
    });
  }
  window.openHome = open;
})();

;
/* Broken remote thumbnails should never leave a black/empty media box. */
(function () {
  'use strict';
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.closest('.hm-art,.au-dc-media,.plist-thumb,.lib-thumb')) return;
    var holder = img.parentNode;
    if (!holder || holder.querySelector('.hm-ph,.au-dc-ph')) return;
    var ph = document.createElement('span');
    ph.className = holder.closest('.au-dc-media') ? 'au-dc-ph' : 'hm-ph';
    ph.setAttribute('aria-hidden', 'true');
    ph.innerHTML = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
    img.replaceWith(ph);
  }, true);
})();

;
/* Aura - Now Playing colours from the cover, and swipe gestures on the mini player.
   All on the device: a 24x24 canvas sample, no network. */
(function () {
  'use strict';
  var card = document.getElementById('playerCard') || document.querySelector('.player-card');
  var img = card && card.querySelector('.au-np-bg-img');
  if (!card || !img) return;

  function clear() { card.style.removeProperty('--primary'); card.style.removeProperty('--secondary'); }
  function hsl2rgb(h, s, l) {
    var a = s * Math.min(l, 1 - l);
    function f(n) { var k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); }
    return [f(0), f(8), f(4)];
  }
  function extract() {
    try {
      if (!img.complete || !img.naturalWidth) return clear();
      var c = document.createElement('canvas'); c.width = c.height = 24;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 24, 24);
      var d = x.getImageData(0, 0, 24, 24).data, r = 0, g = 0, b = 0, w = 0;
      for (var i = 0; i < d.length; i += 4) {
        var mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        var sat = mx ? (mx - mn) / mx : 0, wt = sat * sat * (0.3 + mx / 255);
        r += d[i] * wt; g += d[i + 1] * wt; b += d[i + 2] * wt; w += wt;
      }
      if (w < 0.5) return clear();                    /* grey cover: keep the brand colours */
      r /= w; g /= w; b /= w;
      var mx2 = Math.max(r, g, b) / 255, mn2 = Math.min(r, g, b) / 255, l = (mx2 + mn2) / 2, dd = mx2 - mn2, h = 0;
      if (dd) { h = mx2 === r / 255 ? ((g - b) / 255 / dd) % 6 : mx2 === g / 255 ? (b - r) / 255 / dd + 2 : (r - g) / 255 / dd + 4; h = (h * 60 + 360) % 360; }
      var p = hsl2rgb(h, 0.72, 0.62), s2 = hsl2rgb((h + 40) % 360, 0.66, 0.5);   /* readable on dark and light */
      card.style.setProperty('--primary', p.join(','));
      card.style.setProperty('--secondary', s2.join(','));
    } catch (e) { clear(); }                          /* cross-origin cover: no colours, no error */
  }
  img.addEventListener('load', extract);
  new MutationObserver(function () { if (!img.getAttribute('src')) clear(); }).observe(img, { attributes: true, attributeFilter: ['src'] });
  if (img.getAttribute('src')) extract();

  /* ---- mini player: swipe up opens Now Playing, swipe sideways changes track ---- */
  var mini = document.getElementById('miniPlayer');
  if (!mini) return;
  var sx = 0, sy = 0, on = false, moved = false;
  mini.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; on = true; moved = false;
  }, { passive: true });
  mini.addEventListener('touchend', function (e) {
    if (!on) return; on = false;
    var dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (dy < -36 && Math.abs(dy) > Math.abs(dx)) { moved = true; if (window.openNowPlaying) openNowPlaying(); }
    else if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      moved = true;
      var b = document.getElementById(dx < 0 ? 'miniNext' : 'miniPrev'); moved = false; if (b) b.click();
    }
  }, { passive: true });
  mini.addEventListener('click', function (e) { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
})();

;
/* Aura - Profile. Listening stats from the numbers already kept on this device.
   Nothing is invented, nothing is uploaded. */
(function () {
  'use strict';
  function esc(s) { return window.escapeHtml ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function dur(s) {
    s = Math.round(s || 0);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? (h + ' س ' + m + ' د') : (m + ' د');
  }
  function open() {
    var d = AuraData, st = d.stats();
    var songs = playlist.filter(function (i) { return !i.isVideo; }).length;
    var vids = playlist.length - songs;
    var favs = playlist.filter(function (i) { return d.isFav(i); }).length;
    var max = st.top.length ? Math.max.apply(null, st.top.map(function (t) { return Number(t.count) || 0; })) || 1 : 1;
    var top = st.top.slice(0, 5).map(function (t, n) {
      var c = Number(t.count) || 0;
      return '<li class="pf-top"><span class="pf-n">' + (n + 1) + '</span><span class="pf-name">' + esc(t.name || '') + '</span>' +
        '<span class="pf-bar"><i style="width:' + Math.max(8, Math.round(c / max * 100)) + '%"></i></span><b>' + c + '</b></li>';
    }).join('') || '<li class="muted">لسه مفيش تشغيل. أول ما تسمع حاجة هتظهر هنا.</li>';
    AuraSheet.open({
      title: 'ملفّي', wide: true,
      html: '<div class="pf"><div class="pf-hero"><span class="pf-av" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/></svg></span>' +
        '<div><h2>إحصائيات سماعك</h2><p>محسوبة من تشغيلك على موبايلك بس. مفيش حاجة بتتبعت لأي مكان.</p></div></div>' +
        '<div class="pf-grid">' +
        '<div class="pf-card"><b>' + dur(st.seconds) + '</b><small>وقت السماع</small></div>' +
        '<div class="pf-card"><b>' + st.plays + '</b><small>مقاطع اتشغلت</small></div>' +
        '<div class="pf-card"><b>' + songs + '</b><small>أغاني في مكتبتك</small></div>' +
        '<div class="pf-card"><b>' + vids + '</b><small>فيديوهات في مكتبتك</small></div>' +
        '<div class="pf-card"><b>' + favs + '</b><small>في المفضلة</small></div></div>' +
        '<h3 class="pf-h">الأكثر تشغيلاً</h3><ol class="pf-list">' + top + '</ol></div>'
    });
  }
  window.openProfile = open;
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('[data-profile]')) { e.preventDefault(); if (window.AuraSheet && AuraSheet.close) AuraSheet.close(); setTimeout(open, 60); }
  });
})();

;
/* Aura - video posters. Videos picked from the phone get a thumbnail made from
   one of their own frames, on the device. Runs one video at a time, in idle time. */
(function () {
  'use strict';
  var busy = false;
  function make(it) {
    return new Promise(function (res) {
      var v = document.createElement('video'), done = false;
      v.muted = true; v.preload = 'metadata'; v.playsInline = true; v.setAttribute('playsinline', '');
      function fin(ok) {
        if (done) return; done = true;
        try { v.removeAttribute('src'); v.load(); } catch (e) {}
        res(ok);
      }
      var to = setTimeout(function () { fin(false); }, 8000);
      v.onerror = function () { clearTimeout(to); fin(false); };
      v.onloadedmetadata = function () {
        try { v.currentTime = Math.min(1, (v.duration || 2) / 3); } catch (e) { clearTimeout(to); fin(false); }
      };
      v.onseeked = function () {
        try {
          var w = 320, h = Math.max(1, Math.round(w * (v.videoHeight || 9) / (v.videoWidth || 16)));
          if (h > 480) { h = 480; w = Math.round(h * (v.videoWidth || 16) / (v.videoHeight || 9)); }
          var c = document.createElement('canvas'); c.width = w; c.height = h;
          c.getContext('2d').drawImage(v, 0, 0, w, h);
          c.toBlob(function (b) {
            clearTimeout(to);
            if (b) { it.thumb = URL.createObjectURL(b); it.poster = it.thumb; }
            fin(!!b);
          }, 'image/jpeg', 0.72);
        } catch (e) { clearTimeout(to); fin(false); }
      };
      v.src = it.url;
    });
  }
  function scan() {
    if (busy || !Array.isArray(playlist)) return;
    var it = playlist.filter(function (x) { return x && x.isVideo && !x.thumb && !x.cover && !x._pt && x.url; })[0];
    if (!it) return;
    busy = true; it._pt = 1;
    make(it).then(function (ok) {
      busy = false;
      if (ok) { try { renderPlaylist(); } catch (e) {} }
      setTimeout(scan, 200);
    });
  }
  var idle = window.requestIdleCallback || function (f) { return setTimeout(f, 400); };
  function kick() { idle(scan); }
  if (typeof window.addFiles === 'function') {
    var _a = window.addFiles;
    window.addFiles = function () { var r = _a.apply(this, arguments); setTimeout(kick, 600); return r; };
  }
  setInterval(function () { if (!document.hidden) kick(); }, 4000);
  setTimeout(kick, 1500);
})();

;
/* Aura - on a phone the full-screen player is the only screen.
   Everything else (home, library, search, queue, videos, discover, profile,
   settings) opens as a sheet from the menu button on that screen. */
(function () {
  'use strict';
  var mq = window.matchMedia ? matchMedia('(max-width: 700px)') : { matches: false };
  var card = document.getElementById('playerCard') || document.querySelector('.player-card');
  if (!card) return;
  var root = document.documentElement;
  function single() { return mq.matches; }
  function sync() { root.classList.toggle('single', single()); }
  sync(); if (mq.addEventListener) mq.addEventListener('change', sync);

  function isFs() { return card.classList.contains('fs'); }
  function ensureOpen() {
    if (!single() || !window.openNowPlaying || isFs()) return;
    window.openNowPlaying();
  }
  /* keep it open: any route that closes it brings it straight back */
  new MutationObserver(function () { if (single() && !isFs()) setTimeout(ensureOpen, 60); })
    .observe(card, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('load', function () { setTimeout(ensureOpen, 300); });
  setTimeout(ensureOpen, 800);

  /* menu button, top corner of the player */
  var MENU = [
    ['home', 'الرئيسية', 'openHome', '<path d="M4 11l8-7 8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z"/>'],
    ['lib', 'مكتبتي وبحث', 'openLibrary', '<path d="M4 5v14M9 5v14M14 5l5 14"/>'],
    ['add', 'ضيف ملفات', 'pickFiles', '<path d="M12 5v14M5 12h14"/>'],
    ['disc', 'فيديوهات المطوّر', 'openDiscover', '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.5l5 2.5-5 2.5z"/>'],
    ['prof', 'إحصائياتي', 'openProfile', '<path d="M5 20V10M12 20V4M19 20v-7"/>'],
    ['dev', 'وضع المطوّر', 'openDevMode', '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14"/>'],
    ['set', 'الإعدادات', 'openSettings', '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9L17 7M7 17l-2.1 2.1"/>'],
    ['about', 'عن Aura', 'openAbout', '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>']
  ];
  function openMenu() {
    AuraSheet.open({
      title: 'القايمة', wide: true,
      html: '<div class="sg-menu">' + MENU.map(function (m) {
        return '<button type="button" class="sg-it" data-f="' + m[2] + '"><svg viewBox="0 0 24 24" aria-hidden="true">' + m[3] + '</svg><span>' + m[1] + '</span></button>';
      }).join('') + '</div>',
      onMount: function (api) {
        api.body.addEventListener('click', function (e) {
          var b = e.target.closest('[data-f]'); if (!b) return;
          var fn = window[b.getAttribute('data-f')];
          if (b.getAttribute('data-f') === 'pickFiles') { api.close(); fn(); return; }
          api.close();
          if (typeof fn === 'function') setTimeout(function () { fn(); }, 140);
        });
      }
    });
  }
  window.pickFiles = function () { var f = document.getElementById('fileInput'); if (f) f.click(); };
  /* Developer mode is a public diagnostics/help screen. Actual local upload
     still asks for the owner code when the user taps the upload action. */
  window.openDevMode = function () {
    var feedCache = false, swReady = false;
    try { feedCache = !!localStorage.getItem('aura_feed_cache_v1'); } catch (e) {}
    try { swReady = !!(navigator.serviceWorker && navigator.serviceWorker.controller); } catch (e) {}
    var version = window.AURA_VERSION || '—';
    AuraSheet.open({
      title: 'وضع المطوّر',
      wide: true,
      html: '<section class="dev-panel" dir="rtl">' +
        '<div class="dev-hero"><b>لوحة Aura</b><p>تشخيص سريع، تحديث المحتوى، وطريقة نشر فيديوهات المطوّر.</p></div>' +
        '<div class="dev-stats" role="list" aria-label="حالة التطبيق">' +
        '<div><span>الإصدار</span><b dir="ltr">' + escapeHtml(version) + '</b></div>' +
        '<div><span>الاتصال</span><b>' + (navigator.onLine ? 'متصل' : 'بدون نت') + '</b></div>' +
        '<div><span>كاش الفيديوهات</span><b>' + (feedCache ? 'متاح' : 'غير موجود') + '</b></div>' +
        '<div><span>التطبيق المثبّت</span><b>' + (swReady ? 'جاهز' : 'غير مفعل بعد') + '</b></div></div>' +
        '<div class="dev-actions"><button type="button" class="au-about-btn" data-dev="upload">رفع ملف على هذا الجهاز</button>' +
        '<button type="button" class="sg-link" data-dev="refresh">تحديث فيديوهات المطوّر</button></div>' +
        '<details class="dev-help" open><summary>أرفع فيديوهات المطوّر إزاي؟</summary>' +
        '<ol><li>ضع ملف الفيديو داخل مجلد <code>media/</code> في مستودع Aura.</li>' +
        '<li>خذ صورة JPG من الفيديو وضعها أيضاً داخل <code>media/</code>.</li>' +
        '<li>أضف عنصراً في <code>feed.json</code> يحتوي <code>type: "video"</code> وحقلي <code>src</code> و<code>thumb</code>.</li>' +
        '<li>اعمل commit وpush إلى <code>main</code> وانتظر GitHub Pages حتى ينشر التغيير.</li></ol>' +
        '<p class="dev-note">زر الرفع هنا يضيف الفيديو لجهازك فقط. النشر العام يحتاج رفع الملف للمستودع، لأن المتصفح لا يملك صلاحية الكتابة إلى GitHub.</p></details></section>',
      onMount: function (api) {
        api.body.addEventListener('click', function (e) {
          var b = e.target.closest('[data-dev]'); if (!b) return;
          var act = b.getAttribute('data-dev');
          if (act === 'upload') { api.close(); setTimeout(function () { if (window.openUploadSheet) window.openUploadSheet(); }, 180); }
          if (act === 'refresh') { if (window.AuraFeed) window.AuraFeed.refresh(); try { if (window.toast) window.toast('بنحدّث فيديوهات المطوّر'); } catch (x) {} }
        });
      }
    });
  };
  window.openMenu = openMenu;
  var slot = card.querySelector('.au-np-top-actions') || card.querySelector('.au-np-top');
  if (slot) {
    var mb = document.createElement('button');
    mb.type = 'button'; mb.className = 'au-np-ic sg-menu-btn'; mb.setAttribute('aria-label', 'القايمة');
    mb.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
    mb.addEventListener('click', openMenu);
    slot.appendChild(mb);
  }

  /* empty library: say what to do */
  var empty = document.createElement('div');
  empty.className = 'sg-empty'; empty.hidden = true;
  empty.innerHTML = '<b>مفيش حاجة بتشتغل لسه</b><p>ضيف أغاني أو فيديوهات من موبايلك. كل حاجة بتفضل على جهازك.</p>' +
    '<button type="button" class="au-about-btn" data-a="add">ضيف ملفات</button><button type="button" class="sg-link" data-a="menu">القايمة</button>';
  empty.addEventListener('click', function (e) {
    var a = e.target.closest('[data-a]'); if (!a) return;
    if (a.getAttribute('data-a') === 'add') window.pickFiles(); else openMenu();
  });
  card.appendChild(empty);
  function paintEmpty() {
    if (!single() || !Array.isArray(playlist)) return;
    var vm = currentMode === 'video';
    var has = playlist.some(function (x) { return !!x.isVideo === vm; });
    empty.hidden = has;
    var b = empty.querySelector('b'), p = empty.querySelector('p');
    if (playlist.length) { b.textContent = vm ? 'مفيش فيديوهات لسه' : 'مفيش أغاني لسه'; p.textContent = 'ضيف ملفات من موبايلك أو بدّل للتاب التاني.'; }
    else { b.textContent = 'مفيش حاجة بتشتغل لسه'; p.textContent = 'ضيف أغاني أو فيديوهات من موبايلك. كل حاجة بتفضل على جهازك.'; }
  }
  setInterval(paintEmpty, 800);
  new MutationObserver(paintEmpty).observe(root, { attributes: true, attributeFilter: ['class'] });

  /* video: the box takes the video's shape */
  var vid = document.getElementById('videoEl') || (document.getElementById('stageWrap') && document.getElementById('stageWrap').querySelector('video'));
  function shape() {
    var st = document.getElementById('stageWrap'); if (!st || !vid) return;
    if (vid.videoWidth && vid.videoHeight) st.style.setProperty('--ar', (vid.videoWidth / vid.videoHeight).toFixed(4));
  }
  if (vid) { vid.addEventListener('loadedmetadata', shape); vid.addEventListener('resize', shape); }

})();

;
/* Aura - video overlay for the phone: double-tap to skip, a seek line on the
   picture, a centre play button, and controls that hide on their own.
   Free and on the device: it only drives the page's own <video>. */
(function () {
  'use strict';
  var stage = document.getElementById('stageWrap'), vid = document.getElementById('videoEl');
  if (!stage || !vid) return;
  var mq = window.matchMedia ? matchMedia('(max-width: 700px)') : { matches: false };
  var SKIP = 10, hideT = 0, tapT = 0, lastTap = 0, lastX = 0, seeking = false;

  function mk(tag, cls, html) { var e = document.createElement(tag); e.className = cls; if (html) e.innerHTML = html; return e; }
  var seek = mk('div', 'vp-seek', '<span class="vp-fill"></span><span class="vp-thumb"></span>');
  var big = mk('button', 'vp-big', '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="vp-ic-play" d="M8 5v14l11-7z"/><path class="vp-ic-pause" d="M7 5h4v14H7zm6 0h4v14h-4z"/></svg>');
  big.type = 'button'; big.setAttribute('aria-label', 'تشغيل أو إيقاف');
  var tl = mk('div', 'vp-time', '<b class="vp-cur">0:00</b><i>/</i><span class="vp-dur">0:00</span>');
  tl.setAttribute('dir', 'ltr');
  var fsb = mk('button', 'vp-fs', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>');
  fsb.type = 'button'; fsb.setAttribute('aria-label', 'ملء الشاشة');
  fsb.addEventListener('click', function (e) {
    e.stopPropagation();
    var d = document, f = d.fullscreenElement || d.webkitFullscreenElement;
    if (f) { (d.exitFullscreen || d.webkitExitFullscreen || function () {}).call(d); return; }
    var r = stage.requestFullscreen || stage.webkitRequestFullscreen || vid.webkitEnterFullscreen;
    try { if (r) r.call(r === vid.webkitEnterFullscreen ? vid : stage); else if (window.toast) window.toast('المتصفح مش بيدعم ملء الشاشة'); } catch (x) {}
  });
  var rip = mk('div', 'vp-rip', '');
  stage.appendChild(seek); stage.appendChild(big); stage.appendChild(tl); stage.appendChild(fsb); stage.appendChild(rip);

  function fmt(s) { s = Math.max(0, Math.floor(s || 0)); var m = Math.floor(s / 60), x = s % 60; return m + ':' + (x < 10 ? '0' : '') + x; }
  function on() { return mq.matches && stage.classList.contains('cinema'); }
  function show() {
    stage.classList.add('bar-on'); clearTimeout(hideT);
    if (!vid.paused) hideT = setTimeout(function () { if (!seeking) stage.classList.remove('bar-on'); }, 3000);
  }
  function hide() { clearTimeout(hideT); stage.classList.remove('bar-on'); }
  function paint() {
    var d = vid.duration || 0, p = d ? Math.min(1, vid.currentTime / d) : 0;
    seek.style.setProperty('--p', (p * 100).toFixed(2) + '%');
    tl.querySelector('.vp-cur').textContent = fmt(vid.currentTime);
    tl.querySelector('.vp-dur').textContent = fmt(d);
    stage.classList.toggle('vp-paused', vid.paused);
  }
  ['timeupdate', 'loadedmetadata', 'play', 'pause', 'seeked'].forEach(function (t) { vid.addEventListener(t, paint); });
  vid.addEventListener('pause', function () { if (on()) show(); });
  vid.addEventListener('play', function () { if (on()) show(); });

  function toggle() { if (vid.paused) { var r = vid.play(); if (r && r.catch) r.catch(function () {}); } else vid.pause(); }
  function skip(dir, x) {
    var d = vid.duration || 0;
    try { vid.currentTime = Math.max(0, Math.min(d || 1e9, vid.currentTime + dir * SKIP)); } catch (e) {}
    rip.textContent = (dir > 0 ? '+' : '-') + SKIP + ' ث';
    rip.className = 'vp-rip go ' + (dir > 0 ? 'r' : 'l');
    void rip.offsetWidth; rip.classList.add('go');
    clearTimeout(rip._t); rip._t = setTimeout(function () { rip.className = 'vp-rip'; }, 600);
    paint();
  }

  /* taps on the picture: one tap shows or hides the controls, two taps skip */
  stage.addEventListener('click', function (e) {
    if (!on()) return;
    if (e.target.closest('.video-bar') || e.target.closest('.vp-seek') || e.target.closest('.vp-big')) { if (e.target.closest('.video-bar')) show(); return; }
    var now = Date.now(), r = stage.getBoundingClientRect(), x = e.clientX - r.left;
    if (now - lastTap < 320 && Math.abs(x - lastX) < 90) {
      clearTimeout(tapT); lastTap = 0;
      skip(x > r.width / 2 ? 1 : -1); show(); return;
    }
    lastTap = now; lastX = x;
    clearTimeout(tapT);
    tapT = setTimeout(function () { if (stage.classList.contains('bar-on')) hide(); else show(); }, 300);
  }, true);
  big.addEventListener('click', function (e) { e.stopPropagation(); toggle(); show(); });

  /* seek line: drag or tap */
  function at(e) {
    var r = seek.getBoundingClientRect(), p = Math.max(0, Math.min(1, (r.right - e.clientX) / (r.width || 1)));   /* right to left, like the page's own seek bar */
    if (vid.duration) { try { vid.currentTime = p * vid.duration; } catch (x) {} }
    paint();
  }
  seek.addEventListener('pointerdown', function (e) { e.stopPropagation(); seeking = true; stage.classList.add('bar-on'); clearTimeout(hideT); try { seek.setPointerCapture(e.pointerId); } catch (x) {} at(e); });
  seek.addEventListener('pointermove', function (e) { if (seeking) at(e); });
  function end() { if (!seeking) return; seeking = false; show(); }
  seek.addEventListener('pointerup', end); seek.addEventListener('pointercancel', end);
  seek.addEventListener('click', function (e) { e.stopPropagation(); });
  paint();
})();
