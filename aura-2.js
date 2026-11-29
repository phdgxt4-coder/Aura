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

  var builtFor = null, lineEls = [], lyrIdx = -2, userScrollUntil = 0;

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
    /* a deliberate scroll pauses auto-centering for a few seconds */
    userScrollUntil = Date.now() + 4000;
  }, { passive: true });

  function paintLyrics() {
    if (!lyrics.classList.contains('on')) return;
    var data = lyricsData || [];
    if (data !== builtFor || !lineEls.length) buildLyrics();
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
    try { videoEl.defaultPlaybackRate = v; videoEl.playbackRate = v; } catch (e) {}
    AuraData.setSetting('speed', v);
    paintSpeed();
    try { if (window.toast) window.toast('السرعة: ' + String(v).replace('.', '٫') + '×'); } catch (e) {}
  }
  function reapplySpeed() {
    var v = +AuraData.setting('speed', 1) || 1;
    try { videoEl.defaultPlaybackRate = v; videoEl.playbackRate = v; } catch (e) {}
  }
  listenMedia('loadedmetadata', reapplySpeed);
  listenMedia('ratechange', function () {
    paintSpeed();
  });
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

  function requestPeaks(item) {
    peaks = null;
    wave.classList.remove('ready');
    if (!item || item.isVideo || !item.file) return;
    if (AuraPerf.tier === 'low') return;            /* slow phone: keep the plain bar */
    if (item.file.size > 25 * 1024 * 1024) return;  /* decoding a huge file would stall the page */
    var key = (AuraData.key(item) || '') + '|' + (item.url || '');
    peaksKey = key;
    if (peaksCache[key]) { peaks = peaksCache[key]; wave.classList.add('ready'); drawWave(); return; }
    var Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return;
    var token = ++decodeToken;
    var idle = window.requestIdleCallback || function (f) { return setTimeout(f, 200); };
    idle(function () { readBlob(item.file, function (buf) {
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
    }); });
  }

  function sizeWave() {
    if (!wave.clientWidth) return false;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = wave.clientWidth, h = wave.clientHeight || 26;
    var cx = wave.getContext('2d');
    if (!cx) return false;
    if (w !== waveW || h !== waveH || wave._dpr !== dpr) {   /* resizing clears the canvas, so only when needed */
      waveW = w; waveH = h; wave._dpr = dpr;
      wave.width = Math.round(w * dpr);
      wave.height = Math.round(h * dpr);
    }
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  function drawWave() {
    if (!peaks || !wave.classList.contains('ready')) return;
    if (!sizeWave()) return;
    var cx = wave.getContext('2d');
    if (!cx) return;
    cx.clearRect(0, 0, waveW, waveH);
    var ratio = videoEl.duration ? Math.min(1, (videoEl.currentTime || 0) / videoEl.duration) : 0;
    if (!wave._col || wave._colKey !== peaksKey) {
      var css = getComputedStyle(document.documentElement);
      wave._col = [(css.getPropertyValue('--primary') || '122,162,255').trim(),
                   (css.getPropertyValue('--secondary') || '177,127,255').trim()];
      wave._colKey = peaksKey;
    }
    var prim = wave._col[0], sec = wave._col[1];
    var rtl = document.documentElement.dir === 'rtl' || getComputedStyle(wave).direction === 'rtl';
    var n = peaks.length, gap = 1.6, bw = Math.max(1.2, (waveW - gap * (n - 1)) / n), mid = waveH / 2;
    for (var i = 0; i < n; i++) {
      var x = rtl ? waveW - bw - i * (bw + gap) : i * (bw + gap);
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

  /* nowplaying.js opens and closes through its own setOpen(), so the only
     reliable signal is the class on the card itself */
  var wasOpen = false;
  new MutationObserver(function () {
    var now = fsOpen();
    if (now === wasOpen) return;
    wasOpen = now;
    if (now) onOpen(); else onClose();
  }).observe(card, { attributes: true, attributeFilter: ['class'] });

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
  var lastPaint = 0;
  listenMedia('timeupdate', function () {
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
  listenMedia('seeked', function () { if (peaks && fsOpen()) drawWave(); });
  listenMedia('play', function () { if (peaks && fsOpen()) drawWave(); });
  listenMedia('loadedmetadata', function () { if (peaks && fsOpen()) drawWave(); });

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
      var art = src ? '<img src="' + src + '" alt="" loading="lazy" decoding="async"/>' : ICON.note;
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
      body: 'ضيف ملفاتك من التليفون. كل حاجة بتتخزن على الجهاز — مفيش حساب، وملفاتك مبتتبعتش لأي سيرفر.',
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

  function bindSwipe() {
    var view = overlay.querySelector('.au-onb-view');
    var x0 = 0, y0 = 0, dragging = false, dx = 0, w = 0;
    view.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button > 0) return;
      dragging = true; dx = 0; x0 = e.clientX; y0 = e.clientY;
      w = view.clientWidth;
      try { view.setPointerCapture(e.pointerId); } catch (err) {}
      track.style.transition = 'none';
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
    view.addEventListener('pointerleave', end);
  }

  function show() {
    if (!overlay) build();
    lastFocus = document.activeElement;
    open = true;
    idx = 0;
    overlay.classList.add('show');
    root.classList.add('au-onb-open');
    paint();
    setTimeout(function () {
      var b = overlay.querySelector('[data-act="next"]');
      if (b && b.focus) try { b.focus({ preventScroll: true }); } catch (e) {}
    }, 260);
    document.addEventListener('keydown', keys);
  }

  function keys(e) {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); dismiss(); return; }
    if (e.key === 'Tab' && overlay) {
      var f = [].filter.call(overlay.querySelectorAll('button,a[href],input,[tabindex]:not([tabindex="-1"])'), function (n) { return !n.disabled && n.offsetParent !== null; });
      if (f.length) {
        var first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        else if (!overlay.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      }
    }

    else if (e.key === 'ArrowLeft') go(idx + 1);
    else if (e.key === 'ArrowRight') go(idx - 1);
  }

  function hide() {
    if (!overlay) return;
    open = false;
    overlay.classList.remove('show');
    root.classList.remove('au-onb-open');
    document.removeEventListener('keydown', keys);
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  function removeLater() {
    var gone = overlay;
    setTimeout(function () {
      if (gone && gone.parentNode && gone !== overlay) gone.parentNode.removeChild(gone);
      else if (gone && gone === overlay && !open) { if (gone.parentNode) gone.parentNode.removeChild(gone); overlay = null; }
    }, 420);
  }
  /* Escape closes it for now; only Skip or Finish remember that it was seen */
  function dismiss() { hide(); removeLater(); }
  function finish() {
    try { AuraData.setSetting(SEEN, true); } catch (e) {}
    hide();
    removeLater();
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

  var VERSION = '2.1.0';
  var REPO = 'https://github.com/phdgxt4-coder/Aura';
  var root = document.documentElement;
  var page = null, open = false, lastFocus = null;

  var SECTIONS = [
    {
      h: 'إيه هو Aura',
      p: 'مشغّل أغاني وفيديوهات عربي للهواتف. بيشتغل من غير حساب، ومن غير ما يرفع أي ملف بتاعك، وبعد أول فتح بيشتغل أوف لاين.'
    },
    {
      h: 'المطوّر',
      p: 'عمرو — المشروع مفتوح على GitHub.',
      link: { href: REPO, label: 'المستودع على GitHub' }
    },
    {
      h: 'الإصدار',
      rows: [
        ['إصدار التطبيق', VERSION],
        ['الواجهة', 'عربي (RTL)'],
        ['التشغيل', 'على الجهاز — بدون سيرفر']
      ]
    },
    {
      h: 'مكتبات ومكوّنات',
      p: 'مفيش أُطر عمل ولا مكتبات واجهة: كل الكود JavaScript عادي و SVG مكتوب للمشروع.',
      rows: [
        ['أيقونات الواجهة', 'SVG مرسومة لمشروع Aura'],
        ['خط الواجهة', 'Cairo — رخصة SIL Open Font License'],
        ['خلفية الأرض', 'صور من أمثلة three.js — رخصة MIT'],
        ['بثّ الروابط (HLS)', 'hls.js — رخصة Apache 2.0']
      ]
    },
    {
      h: 'الخصوصية',
      p: 'ملفاتك وإعداداتك بتفضل على جهازك (IndexedDB و localStorage). مفيش تتبّع ومفيش تحليلات ومفيش رفع لملفاتك. الخطوط من Google Fonts وبعض الإضافات (زي مشغل يوتيوب أو فيمو لو شغّلت رابط) بتتحمّل من الإنترنت.',
      p2: 'الإنترنت بيتستخدم بس في حاجات اختيارية: الخط، وخلفية الأرض، وبثّ الروابط لو استخدمتها.'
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
      '<h2>Aura</h2><p>مشغّل أغاني وفيديوهات — عربي، أوفلاين، على جهازك.</p>' +
      '</section>';

    SECTIONS.forEach(function (s) {
      html += '<section class="au-about-sec au-reveal"><h3>' + esc(s.h) + '</h3>';
      if (s.p) html += '<p>' + esc(s.p) + '</p>';
      if (s.p2) html += '<p>' + esc(s.p2) + '</p>';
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

  function show() {
    if (!page) build();
    lastFocus = document.activeElement;
    open = true;
    page.classList.add('show');
    root.classList.add('au-about-open');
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
    document.removeEventListener('keydown', keys);
    if (lastFocus && lastFocus.focus) try { lastFocus.focus({ preventScroll: true }); } catch (e) {}
  }

  function keys(e) {
    if (e.key === 'Escape') { e.preventDefault(); hide(); return; }
    if (e.key === 'Tab' && page) {
      var f = [].filter.call(page.querySelectorAll('button,a[href],input,[tabindex]:not([tabindex="-1"])'), function (n) { return !n.disabled && n.offsetParent !== null; });
      if (f.length) {
        var first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        else if (!page.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
      }
    }
  }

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

;
/* Aura - Android back button
   Open sheets and the full screen player take one history entry each, so the
   system back gesture closes them instead of leaving the app. */
(function () {
  'use strict';
  var depth = 0, closing = false;

  function topLayer() {
    if (document.querySelector('.sheet-bg')) return 'sheet';
    if (document.documentElement.classList.contains('np-open')) return 'player';
    return '';
  }
  function push() { try { history.pushState({ aura: ++depth }, ''); } catch (e) {} }

  new MutationObserver(function (muts) {
    muts.forEach(function (m) {
      [].forEach.call(m.addedNodes, function (n) {
        if (n.nodeType === 1 && n.classList.contains('sheet-bg')) push();
      });
      [].forEach.call(m.removedNodes, function (n) {
        if (n.nodeType === 1 && n.classList.contains('sheet-bg') && !closing && depth > 0) { depth--; try { history.back(); } catch (e) {} }
      });
    });
  }).observe(document.body, { childList: true });

  new MutationObserver(function () {
    var open = document.documentElement.classList.contains('np-open');
    if (open && !back.was) { back.was = true; push(); }
    else if (!open && back.was) { back.was = false; if (!closing && depth > 0) { depth--; try { history.back(); } catch (e) {} } }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  var back = { was: false };

  window.addEventListener('popstate', function () {
    if (depth <= 0) return;
    depth--;
    closing = true;
    var l = topLayer();
    if (l === 'sheet' && window.AuraSheet) AuraSheet.close();
    else if (l === 'player' && window.closeNowPlaying) window.closeNowPlaying();
    setTimeout(function () { closing = false; }, 500);
  });
})();
