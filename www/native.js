/*
 * SpeakUp – Android bridge.
 * The web app talks to "capabilities" through window.claude.use(name).
 * Inside the Android app this file provides the phone's voice features
 * (platform.js adds sign-in, cloud data and AI on top):
 *   tts        -> @capacitor-community/text-to-speech (Android voices, works offline)
 *   dictation  -> @capacitor-community/speech-recognition (Android speech-to-text)
 * Plus phone-only extras on window.SpeakupNative: daily reminder notifications,
 * opening WhatsApp / mail / SMS apps, and the Android back button.
 */
(function () {
  var C = window.Capacitor;
  var native = !!(C && C.isNativePlatform && C.isNativePlatform());
  window.SPEAKUP_NATIVE = native;
  if (!native) return;

  var reg = function (n) { return C.registerPlugin(n); };
  var TTS = reg('TextToSpeech');
  var SR = reg('SpeechRecognition');
  var LN = reg('LocalNotifications');
  var App = reg('App');

  /* ---------- Text to speech (with voice changer + pause/resume/stop) ---------- */
  var cachedVoices = null;
  var ttsState = { text: '', opts: {}, offset: 0, baseOffset: 0, paused: false, speaking: false, handle: null };

  async function runNativeSpeak(chunk, o) {
    if (ttsState.handle) { try { await ttsState.handle.remove(); } catch (e) {} ttsState.handle = null; }
    try {
      ttsState.handle = await TTS.addListener('onRangeStart', function (info) {
        if (info && typeof info.start === 'number') {
          ttsState.offset = ttsState.baseOffset + info.start;
        }
      });
    } catch (e) {}
    var opts = {
      text: String(chunk),
      lang: o.lang || 'en-US',
      rate: o.rate != null ? Number(o.rate) : 1,
      pitch: o.pitch != null ? Number(o.pitch) : 1,
      volume: 1,
      category: 'playback'
    };
    if (o.voiceIndex != null && o.voiceIndex !== '' && !isNaN(Number(o.voiceIndex))) {
      opts.voice = Number(o.voiceIndex);
    }
    ttsState.speaking = true;
    try {
      await TTS.speak(opts);
    } finally {
      if (!ttsState.paused) ttsState.speaking = false;
      if (ttsState.handle) { try { await ttsState.handle.remove(); } catch (e) {} ttsState.handle = null; }
    }
  }

  var tts = {
    getVoices: async function () {
      try {
        var r = await TTS.getSupportedVoices();
        var list = (r && r.voices) || [];
        cachedVoices = list.map(function (v, idx) {
          return {
            index: idx,
            name: v.name || ('Voice ' + (idx + 1)),
            lang: v.lang || 'en-US',
            voiceURI: v.voiceURI || '',
            localService: !!v.localService
          };
        });
        return cachedVoices;
      } catch (e) {
        return cachedVoices || [];
      }
    },
    speak: async function (text, o) {
      o = o || {};
      ttsState.paused = false;
      ttsState.text = String(text);
      ttsState.opts = o;
      ttsState.offset = 0;
      ttsState.baseOffset = 0;
      await runNativeSpeak(ttsState.text, o);
    },
    pause: async function () {
      if (!ttsState.speaking) return;
      ttsState.paused = true;
      ttsState.speaking = false;
      try { await TTS.stop(); } catch (e) {}
    },
    resume: async function () {
      if (!ttsState.paused || !ttsState.text) return;
      ttsState.paused = false;
      var start = Math.max(0, Math.min(ttsState.offset, ttsState.text.length));
      // Step back to word start so resuming doesn't cut mid-word
      while (start > 0 && !/\s/.test(ttsState.text.charAt(start - 1))) start--;
      ttsState.baseOffset = start;
      var rem = ttsState.text.slice(start).trim();
      if (!rem) return;
      await runNativeSpeak(rem, ttsState.opts);
    },
    stop: async function () {
      ttsState.paused = false;
      ttsState.speaking = false;
      ttsState.text = '';
      ttsState.offset = 0;
      ttsState.baseOffset = 0;
      if (ttsState.handle) { try { await ttsState.handle.remove(); } catch (e) {} ttsState.handle = null; }
      return TTS.stop().catch(function () {});
    }
  };

  /* ---------- Continuous Speech to text (dictation) ---------- */
  var onP = null, onF = null, onS = null, onE = null;
  var last = '', listening = false, wantListening = false;
  var restartTimer = null, flushTimer = null, watchdogTimer = null;
  var sessionToken = 0, errStreak = 0, currentLang = 'en-US', lastLaunchAt = 0;
  var startPromise = null;

  function clearTimers() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  }
  function stopWatchdog() {
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
  }

  function flushPending() {
    var t = (last || '').trim();
    last = '';
    if (t && onF) onF({ text: t });
    return t;
  }

  function emitIdle(reason) {
    clearTimers();
    stopWatchdog();
    wantListening = false;
    listening = false;
    flushPending();
    if (onS) onS({ state: 'idle', reason: reason || 'stopped' });
  }

  function scheduleRestart(token, delayMs) {
    if (!wantListening || token !== sessionToken || restartTimer) return;
    restartTimer = setTimeout(function () {
      restartTimer = null;
      launchRecognition(token);
    }, delayMs != null ? delayMs : 220);
  }

  function startWatchdog(token) {
    stopWatchdog();
    watchdogTimer = setInterval(async function () {
      if (!wantListening || token !== sessionToken) { stopWatchdog(); return; }
      if (restartTimer || flushTimer) return;
      if (Date.now() - lastLaunchAt < 1200) return;
      try {
        var st = await SR.isListening();
        if (!wantListening || token !== sessionToken || restartTimer || flushTimer) return;
        if (!st || !st.listening) {
          // Android SpeechRecognizer stopped silently (e.g. onError / no-match / timeout)
          var seg = flushPending();
          if (!seg) errStreak++; else errStreak = 0;
          if (errStreak >= 10) {
            if (onE) onE({ code: 'silence_timeout', message: 'No speech detected for a while — mic paused.' });
            emitIdle('timeout');
            return;
          }
          scheduleRestart(token, 220);
        }
      } catch (e) {}
    }, 650);
  }

  async function launchRecognition(token) {
    if (!wantListening || token !== sessionToken) return;
    last = '';
    lastLaunchAt = Date.now();
    // Never await SR.stop() here: @capacitor-community/speech-recognition v8 stop() never calls call.resolve()
    // and Android beginListening() already cancels/destroys the prior recognizer before startListening().
    try {
      await SR.start({
        language: currentLang || 'en-US',
        maxResults: 1,
        partialResults: true,
        popup: false
      });
    } catch (e) {
      if (!wantListening || token !== sessionToken) return;
      errStreak++;
      if (errStreak >= 4) {
        if (onE) onE({ code: 'mic_error', message: (e && e.message) || 'Speech recognition stopped unexpectedly.' });
        emitIdle('error');
        return;
      }
      scheduleRestart(token, 380);
    }
  }

  var dictation = {
    onPartial: function (f) { onP = f; },
    onFinal: function (f) { onF = f; },
    onState: function (f) { onS = f; },
    onError: function (f) { onE = f; },
    isListening: function () { return wantListening || listening; },
    start: async function (opts) {
      if (startPromise) return startPromise;
      startPromise = (async function () {
        opts = opts || {};
        currentLang = opts.lang || 'en-US';
        try { await TTS.stop(); } catch (e) {}

        var a = await SR.available().catch(function () { return { available: false }; });
        if (!a.available) {
          throw { code: 'unavailable', message: 'Speech recognition is not available. Enable the Google app / Speech Services.' };
        }
        var p = await SR.checkPermissions().catch(function () { return { speechRecognition: 'prompt' }; });
        if (p.speechRecognition !== 'granted') {
          p = await SR.requestPermissions();
          if (p.speechRecognition !== 'granted') throw { code: 'not_granted' };
        }

        clearTimers();
        stopWatchdog();
        sessionToken++;
        var token = sessionToken;
        errStreak = 0;
        last = '';
        wantListening = true;
        listening = true;

        await SR.removeAllListeners().catch(function () {});
        await SR.addListener('partialResults', function (d) {
          if (token !== sessionToken) return;
          var t = (d && d.matches && d.matches[0]) || '';
          if (!t) return;
          errStreak = 0;
          last = t;
          if (onP) onP({ text: t });
        });
        await SR.addListener('listeningState', function (d) {
          if (token !== sessionToken) return;
          if (d && d.status === 'started') {
            listening = true;
            if (onS) onS({ state: 'listening' });
            return;
          }
          if (d && d.status === 'stopped') {
            listening = false;
            if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
            // Wait briefly after onEndOfSpeech so Android's delayed onResults() final words arrive before restart
            flushTimer = setTimeout(function () {
              flushTimer = null;
              if (token !== sessionToken) return;
              var seg = flushPending();
              if (wantListening) {
                if (!seg) errStreak++; else errStreak = 0;
                if (errStreak >= 10) {
                  if (onE) onE({ code: 'silence_timeout', message: 'No speech detected for a while — mic paused.' });
                  emitIdle('timeout');
                  return;
                }
                scheduleRestart(token, 140);
              } else {
                emitIdle('stopped');
              }
            }, 260);
          }
        });

        if (onS) onS({ state: 'listening' });
        startWatchdog(token);
        await launchRecognition(token);
      })();
      try {
        return await startPromise;
      } finally {
        startPromise = null;
      }
    },
    stop: async function () {
      var wasActive = wantListening || listening;
      clearTimers();
      stopWatchdog();
      wantListening = false;
      listening = false;
      sessionToken++;
      // Fire-and-forget SR.stop() when active because v8 plugin stop() does not resolve its Promise on Android
      if (wasActive) {
        try { SR.stop().catch(function () {}); } catch (e) {}
      }
      emitIdle('manual');
    }
  };

  /* ---------- Phone extras & 20-min-before reminders ---------- */
  var NUDGES = [
    'Five minutes of speaking today keeps your streak alive.',
    'Your next interview could be in English — practise one answer now.',
    'Quick stand-up practice? Tell the AI what you did yesterday.',
    'Review your vocabulary cards — it takes 2 minutes.',
    'Speak, don\'t just read. Open SpeakUp and talk for 5 minutes.'
  ];
  function shiftTime(hm, deltaMin) {
    var total = (hm[0] * 60 + hm[1] + deltaMin) % 1440;
    if (total < 0) total += 1440;
    return [Math.floor(total / 60), total % 60];
  }
  window.SpeakupNative = {
    syncReminders: async function (times, opts) {
      opts = opts || {};
      var lead = Math.max(1, Math.min(180, Number(opts.leadMinutes != null ? opts.leadMinutes : 20)));
      try {
        var p = await LN.checkPermissions();
        if (p.display !== 'granted') {
          p = await LN.requestPermissions();
          if (p.display !== 'granted') return 'denied';
        }
        var pend = await LN.getPending();
        if (pend.notifications && pend.notifications.length) {
          await LN.cancel({ notifications: pend.notifications.map(function (n) { return { id: n.id }; }) });
        }
        if (!times || !times.length) return 'ok';
        var list = [];
        times.forEach(function (t, i) {
          var hm = t.split(':').map(Number);
          var pre = shiftTime(hm, -lead);
          // 1) Pre-reminder (e.g. 20 minutes before)
          list.push({
            id: 200 + i,
            title: lead + ' min until your English practice (' + t + ')',
            body: 'Get ready for SpeakUp! Tap to start early or send your reminder.',
            schedule: { on: { hour: pre[0], minute: pre[1] }, allowWhileIdle: true },
            extra: { route: 'reminders', kind: 'pre', time: t }
          });
          // 2) On-time practice reminder
          list.push({
            id: 100 + i,
            title: 'Time to speak English',
            body: NUDGES[i % NUDGES.length],
            schedule: { on: { hour: hm[0], minute: hm[1] }, allowWhileIdle: true },
            extra: { route: 'talk', kind: 'due', time: t }
          });
        });
        await LN.schedule({ notifications: list });
        return 'ok';
      } catch (e) { console.warn('reminders', e); return 'error'; }
    },
    open: function (url) { window.location.href = url; }
  };

  LN.addListener('localNotificationActionPerformed', function (ev) {
    var route = (ev && ev.notification && ev.notification.extra && ev.notification.extra.route) || 'talk';
    location.hash = route;
  }).catch(function () {});

  App.addListener('backButton', function (ev) {
    var h = (location.hash || '#home').slice(1);
    if (h && h !== 'home') {
      if (ev && ev.canGoBack) history.back(); else location.hash = 'home';
    } else {
      App.exitApp();
    }
  }).catch(function () {});

  // Links that would open a new tab: hand them to Android (browser, WhatsApp, Calendar…)
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a[target="_blank"]');
    if (!a) return;
    e.preventDefault();
    window.location.href = a.href;
  }, true);

  // Picked up by platform.js, which provides window.claude for the app.
  window.SpeakupNativeCaps = { tts: tts, dictation: dictation };
})();
