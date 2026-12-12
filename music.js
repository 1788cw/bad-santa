// Self-contained Holiday Jazz Trio music controller (live Web Audio synthesis + SFX ducking)
(function initBadSantaMusic(globalScope) {
  const VOLUME_KEY = 'badsanta_music_volume_v1';
  const SHUFFLE_KEY = 'badsanta_music_shuffle_v1';

  function getJazzCharts() {
    if (globalScope.BadSantaJazzCharts && Array.isArray(globalScope.BadSantaJazzCharts.JAZZ_CHARTS)) {
      return globalScope.BadSantaJazzCharts.JAZZ_CHARTS;
    }
    if (typeof require === 'function') {
      try {
        const mod = require('./jazz-charts');
        if (mod && Array.isArray(mod.JAZZ_CHARTS)) return mod.JAZZ_CHARTS;
      } catch {
        // ignore in browser
      }
    }
    return [];
  }

  function getJazzEngine() {
    return globalScope.BadSantaJazzEngine || null;
  }

  let currentIndex = 0;
  let playing = false;
  let shuffle = false;
  let baseVolume = 0.35; // gentle meeting-room background level
  let duckTimer = null;
  let isDucking = false;
  let remoteMode = false;
  let remoteCommandHandler = null;
  const listeners = new Set();

  try {
    const rawVol = localStorage.getItem(VOLUME_KEY);
    if (rawVol !== null && rawVol !== '') {
      const savedVol = Number(rawVol);
      if (!Number.isNaN(savedVol) && savedVol >= 0 && savedVol <= 1) {
        baseVolume = savedVol;
      }
    }
    shuffle = localStorage.getItem(SHUFFLE_KEY) === 'on';
  } catch {
    // ignore storage errors
  }

  function getSyncState() {
    const list = getJazzCharts();
    const idx = list.length ? ((currentIndex % list.length) + list.length) % list.length : 0;
    return {
      playing: Boolean(playing),
      trackIndex: idx,
      volume: Number(baseVolume.toFixed(3)),
      shuffle: Boolean(shuffle)
    };
  }

  function emitRemoteCommand() {
    if (!remoteMode || typeof remoteCommandHandler !== 'function') return;
    try {
      remoteCommandHandler(getSyncState());
    } catch {
      // ignore remote handler errors
    }
  }

  function notify(reason = 'state') {
    const snap = getState();
    for (const fn of listeners) {
      try {
        fn(snap, reason);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  function applyEffectiveVolume() {
    const jazz = getJazzEngine();
    if (jazz) {
      jazz.setVolume(baseVolume);
      jazz.setDucking(isDucking);
    }
  }

  const jazzInit = getJazzEngine();
  if (jazzInit) {
    jazzInit.setVolume(baseVolume);
    jazzInit.setCallbacks({
      onChange: (reason) => {
        if (remoteMode) return;
        playing = jazzInit.isPlaying();
        notify(reason);
      },
      onEnded: () => {
        if (remoteMode) return;
        next(true, { reason: 'track_ended' });
      }
    });
    const charts = getJazzCharts();
    if (charts.length > 0) {
      jazzInit.loadChart(charts[0], false);
    }
  }

  function loadTrack(index, autoplay = false, { reason = 'state', emitRemote = true } = {}) {
    const list = getJazzCharts();
    if (!list.length) return;
    currentIndex = ((index % list.length) + list.length) % list.length;
    if (remoteMode) {
      playing = Boolean(autoplay);
      notify(reason);
      if (emitRemote) emitRemoteCommand();
      return;
    }
    const jazz = getJazzEngine();
    if (jazz) {
      applyEffectiveVolume();
      try {
        jazz.loadChart(list[currentIndex], autoplay);
        playing = jazz.isPlaying();
      } catch {
        playing = false;
      }
    }
    notify(reason);
  }

  function play() {
    const list = getJazzCharts();
    if (!list.length) return Promise.resolve();
    if (remoteMode) {
      playing = true;
      notify('state');
      emitRemoteCommand();
      return Promise.resolve();
    }
    const jazz = getJazzEngine();
    if (!jazz) return Promise.resolve();
    try {
      if (!jazz.isPlaying() && jazz.getProgress().duration === 0) {
        jazz.loadChart(list[currentIndex], false);
      }
      applyEffectiveVolume();
      jazz.play();
      playing = jazz.isPlaying();
    } catch {
      playing = false;
    }
    notify('state');
    return Promise.resolve();
  }

  function pause() {
    if (remoteMode) {
      playing = false;
      notify('state');
      emitRemoteCommand();
      return;
    }
    const jazz = getJazzEngine();
    if (jazz) {
      try {
        jazz.pause();
      } catch {
        // ignore
      }
    }
    playing = false;
    notify('state');
  }

  function togglePlay() {
    if (playing) pause();
    else play();
  }

  function next(forcePlay = playing, opts = {}) {
    const list = getJazzCharts();
    if (!list.length) return;
    if (shuffle && list.length > 1) {
      let pick = currentIndex;
      while (pick === currentIndex) {
        pick = Math.floor(Math.random() * list.length);
      }
      loadTrack(pick, forcePlay, opts);
    } else {
      loadTrack(currentIndex + 1, forcePlay, opts);
    }
  }

  function prev(forcePlay = playing) {
    if (!remoteMode) {
      const jazz = getJazzEngine();
      if (jazz && jazz.getProgress().currentTime > 3) {
        jazz.seek(0);
        return;
      }
    }
    loadTrack(currentIndex - 1, forcePlay);
  }

  function selectTrack(id, autoplay = true) {
    const list = getJazzCharts();
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) return;
    loadTrack(idx, autoplay);
  }

  function setVolume(val, { persist = true, emitRemote = true } = {}) {
    const clamped = Math.max(0, Math.min(1, Number(val)));
    if (Number.isNaN(clamped)) return;
    baseVolume = clamped;
    if (!remoteMode) {
      applyEffectiveVolume();
    }
    if (persist) {
      try {
        localStorage.setItem(VOLUME_KEY, String(baseVolume));
      } catch {
        // ignore
      }
    }
    notify('volume');
    if (emitRemote) emitRemoteCommand();
  }

  function toggleShuffle() {
    shuffle = !shuffle;
    try {
      localStorage.setItem(SHUFFLE_KEY, shuffle ? 'on' : 'off');
    } catch {
      // ignore
    }
    notify('state');
    emitRemoteCommand();
    return shuffle;
  }

  function seek(fraction) {
    if (remoteMode) return;
    const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
    const jazz = getJazzEngine();
    if (jazz) jazz.seek(clamped);
  }

  // Switch host between local synthesis and remote Chromecast TV control
  function setRemoteMode(enabled, { onCommand = null } = {}) {
    const nextRemote = Boolean(enabled);
    if (nextRemote) {
      const wasPlaying = playing;
      remoteMode = true;
      remoteCommandHandler = typeof onCommand === 'function' ? onCommand : null;
      const jazz = getJazzEngine();
      if (jazz) {
        try {
          jazz.pause();
        } catch {
          // ignore
        }
      }
      // Preserve logical playing state so TV starts seamlessly while host stays silent
      playing = wasPlaying;
      notify('state');
      return getSyncState();
    }

    remoteMode = false;
    remoteCommandHandler = null;
    playing = false;
    const jazz = getJazzEngine();
    const list = getJazzCharts();
    if (jazz) {
      try {
        jazz.pause();
        if (list.length) {
          const idx = ((currentIndex % list.length) + list.length) % list.length;
          jazz.loadChart(list[idx], false);
        }
      } catch {
        // ignore
      }
    }
    notify('state');
    return getSyncState();
  }

  // Apply TV -> Host music_status update without re-broadcasting a command
  function applyRemoteStatus(status = {}) {
    if (!status || typeof status !== 'object') return false;
    const list = getJazzCharts();
    if (typeof status.trackIndex === 'number' && Number.isFinite(status.trackIndex) && list.length) {
      const idx = Math.trunc(status.trackIndex);
      currentIndex = ((idx % list.length) + list.length) % list.length;
    }
    if (typeof status.playing === 'boolean') {
      playing = status.playing;
    }
    notify('state');
    return true;
  }

  // Apply Host -> TV music command on receiver safely without restarting current track unnecessarily
  function applyRemoteCommand(cmd = {}) {
    if (!cmd || typeof cmd !== 'object') return false;
    const list = getJazzCharts();
    if (!list.length) return false;

    if (typeof cmd.shuffle === 'boolean') {
      shuffle = cmd.shuffle;
    }
    if (typeof cmd.volume === 'number' && Number.isFinite(cmd.volume)) {
      const clamped = Math.max(0, Math.min(1, cmd.volume));
      baseVolume = clamped;
      applyEffectiveVolume();
    }

    const desiredPlaying = typeof cmd.playing === 'boolean' ? cmd.playing : playing;
    let desiredIndex = currentIndex;
    if (typeof cmd.trackIndex === 'number' && Number.isFinite(cmd.trackIndex)) {
      const idx = Math.trunc(cmd.trackIndex);
      desiredIndex = ((idx % list.length) + list.length) % list.length;
    }

    const jazz = getJazzEngine();
    const needsLoad =
      desiredIndex !== currentIndex ||
      !jazz ||
      (typeof jazz.getProgress === 'function' && jazz.getProgress().duration === 0);

    if (needsLoad) {
      loadTrack(desiredIndex, desiredPlaying, { reason: 'state', emitRemote: false });
    } else if (desiredPlaying && !playing) {
      play();
    } else if (!desiredPlaying && playing) {
      pause();
    } else {
      notify('state');
    }
    return true;
  }

  // Briefly lower background jazz when a Bad Santa SFX plays
  function duck(ms = 650) {
    if (!playing || remoteMode) return;
    isDucking = true;
    applyEffectiveVolume();
    if (duckTimer) clearTimeout(duckTimer);
    duckTimer = setTimeout(() => {
      isDucking = false;
      applyEffectiveVolume();
      duckTimer = null;
    }, ms);
  }

  function getState() {
    const list = getJazzCharts();
    const idx = list.length ? ((currentIndex % list.length) + list.length) % list.length : 0;
    const jazz = getJazzEngine();
    const prog =
      !remoteMode && jazz
        ? jazz.getProgress()
        : { currentTime: 0, duration: 0, chordSymbol: '', chorusLabel: '' };

    return {
      tracks: list,
      currentIndex: idx,
      currentTrack: list[idx] || { id: '', title: 'Holiday Jazz Trio', vibe: '', key: '', bpm: 120 },
      playing,
      shuffle,
      volume: baseVolume,
      remoteMode,
      currentTime: prog.currentTime,
      duration: prog.duration,
      chordSymbol: prog.chordSymbol,
      chorusLabel: prog.chorusLabel
    };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  const BadSantaMusic = {
    get TRACKS() {
      return getJazzCharts();
    },
    play,
    pause,
    togglePlay,
    next,
    prev,
    selectTrack,
    setVolume,
    toggleShuffle,
    seek,
    duck,
    setRemoteMode,
    applyRemoteStatus,
    applyRemoteCommand,
    getSyncState,
    getState,
    subscribe
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BadSantaMusic;
  } else {
    globalScope.BadSantaMusic = BadSantaMusic;
  }
})(typeof window !== 'undefined' ? window : globalThis);
