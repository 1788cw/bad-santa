(function initBadSantaCastSender(globalScope) {
  const CAST_APP_ID = '86360F81';
  const CAST_NAMESPACE = 'urn:x-cast:com.badsanta.sync';
  const CAST_PAYLOAD_MAX_BYTES = 58000;
  const CAST_SENDER_SDK_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

  function utf8ByteLength(str) {
    if (typeof str !== 'string') return 0;
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
      return Buffer.byteLength(str, 'utf8');
    }
    let bytes = 0;
    for (let i = 0; i < str.length; i += 1) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  function cloneEvent(evt) {
    if (!evt || typeof evt !== 'object') return null;
    const out = {
      id: evt.id,
      type: evt.type,
      message: evt.message,
      timestamp: evt.timestamp
    };
    if (evt.meta && typeof evt.meta === 'object') {
      out.meta = { ...evt.meta };
    }
    return out;
  }

  function cloneGift(g) {
    return {
      id: g.id,
      title: g.title,
      icon: g.icon,
      ownerNumber: g.ownerNumber,
      stealCount: g.stealCount,
      frozen: Boolean(g.frozen),
      history: Array.isArray(g.history) ? g.history.map((h) => ({ ...h })) : []
    };
  }

  function sanitizeRawState(rawState) {
    if (!rawState || typeof rawState !== 'object') return null;
    return {
      phase: typeof rawState.phase === 'string' ? rawState.phase : 'setup',
      playerCount: Number(rawState.playerCount) || 8,
      settings: rawState.settings && typeof rawState.settings === 'object' ? { ...rawState.settings } : {},
      players: Array.isArray(rawState.players) ? rawState.players.map((p) => ({ ...p })) : [],
      gifts: Array.isArray(rawState.gifts) ? rawState.gifts.map(cloneGift) : [],
      currentTurnNumber: Number(rawState.currentTurnNumber) || 1,
      activePlayerNumber: rawState.activePlayerNumber ?? null,
      chainStolenGiftIds: Array.isArray(rawState.chainStolenGiftIds) ? [...rawState.chainStolenGiftIds] : [],
      currentChainLength: Number(rawState.currentChainLength) || 0,
      currentChainNumbers: Array.isArray(rawState.currentChainNumbers) ? [...rawState.currentChainNumbers] : [],
      longestStealChain:
        rawState.longestStealChain && typeof rawState.longestStealChain === 'object'
          ? {
              length: Number(rawState.longestStealChain.length) || 0,
              playerNumbers: Array.isArray(rawState.longestStealChain.playerNumbers)
                ? [...rawState.longestStealChain.playerNumbers]
                : []
            }
          : { length: 0, playerNumbers: [] },
      eventLog: Array.isArray(rawState.eventLog) ? rawState.eventLog.map(cloneEvent).filter(Boolean) : [],
      lastEvent: cloneEvent(rawState.lastEvent),
      updatedAt: Number(rawState.updatedAt) || Date.now()
    };
  }

  function normalizeMusicState(music) {
    if (!music || typeof music !== 'object') return null;
    const rawVol = Number(music.volume);
    const volume = Number.isFinite(rawVol) ? Math.max(0, Math.min(1, rawVol)) : 0.35;
    const rawIdx = Number(music.trackIndex);
    const trackIndex = Number.isFinite(rawIdx) ? Math.max(0, Math.trunc(rawIdx)) : 0;
    return {
      playing: Boolean(music.playing),
      trackIndex,
      volume: Number(volume.toFixed(3)),
      shuffle: Boolean(music.shuffle)
    };
  }

  function buildMusicMessage(music) {
    const normalized = normalizeMusicState(music || {}) || {
      playing: false,
      trackIndex: 0,
      volume: 0.35,
      shuffle: false
    };
    return {
      type: 'music',
      ...normalized
    };
  }

  /**
   * Build a Chromecast-safe sync_state payload strictly under maxBytes (default 58,000 bytes,
   * safely below Chromecast's 64 KB custom message cap).
   * Always strips undoStack and trims oldest log entries (and history if still oversized)
   * while preserving all active gifts, players, and recent history intact.
   */
  function buildCastPayload(rawState, opts = {}) {
    const maxBytes =
      Number.isFinite(opts.maxBytes) && opts.maxBytes > 1024 ? opts.maxBytes : CAST_PAYLOAD_MAX_BYTES;
    const sanitized = sanitizeRawState(rawState);

    const payload = {
      type: 'sync_state',
      rawState: sanitized,
      theme: typeof opts.theme === 'string' ? opts.theme : 'evergreen',
      highlightEvent: cloneEvent(opts.highlightEvent),
      sfx: typeof opts.sfx === 'string' ? opts.sfx : null,
      soundEnabled: opts.soundEnabled !== undefined ? Boolean(opts.soundEnabled) : true,
      sentAt: Number.isFinite(opts.sentAt) ? opts.sentAt : Date.now()
    };

    const normalizedMusic = normalizeMusicState(opts.music);
    if (normalizedMusic) {
      payload.music = normalizedMusic;
    }

    if (!sanitized) return payload;

    const getSize = () => utf8ByteLength(JSON.stringify(payload));
    if (getSize() <= maxBytes) return payload;

    // 1. Trim oldest eventLog entries while keeping the newest ones
    const logBudgets = [40, 20, 10, 5, 1, 0];
    for (const keep of logBudgets) {
      if (sanitized.eventLog.length > keep) {
        sanitized.eventLog = keep === 0 ? [] : sanitized.eventLog.slice(-keep);
        if (getSize() <= maxBytes) return payload;
      }
    }

    // 2. If still oversized (e.g., 60 players with massive steal histories), trim per-gift history
    const historyBudgets = [5, 2, 1, 0];
    for (const keep of historyBudgets) {
      let changed = false;
      for (const g of sanitized.gifts) {
        if (Array.isArray(g.history) && g.history.length > keep) {
          g.history = keep === 0 ? [] : g.history.slice(-keep);
          changed = true;
        }
      }
      if (changed && getSize() <= maxBytes) return payload;
    }

    // 3. Final safeguard: drop verbose event meta if still somehow over budget
    if (getSize() > maxBytes && payload.highlightEvent && payload.highlightEvent.meta) {
      delete payload.highlightEvent.meta;
    }

    return payload;
  }

  // ==================== BROWSER CAST SENDER RUNTIME ====================
  let sdkAvailable = false;
  let sdkState = 'idle'; // 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
  let errorReason = null;
  let casting = false;
  let castState = 'NO_DEVICES_AVAILABLE';
  let deviceName = '';
  let activeSession = null;
  let boundSessionId = null;
  let boundContext = null;
  let stateProvider = null;
  const listeners = new Set();
  const musicStatusListeners = new Set();

  function getDiagnostics() {
    return {
      sdkState,
      castState,
      deviceName,
      appId: CAST_APP_ID,
      errorReason,
      available: sdkAvailable,
      casting
    };
  }

  function getStatus() {
    return {
      available: sdkAvailable,
      sdkState,
      casting,
      castState,
      deviceName,
      appId: CAST_APP_ID,
      errorReason
    };
  }

  function notifyListeners() {
    const status = getStatus();
    for (const fn of listeners) {
      try {
        fn(status);
      } catch {
        // ignore listener errors
      }
    }
  }

  function sendRawMessage(message) {
    if (!casting || !activeSession) return Promise.resolve(false);
    try {
      const result = activeSession.sendMessage(CAST_NAMESPACE, message);
      if (result && typeof result.then === 'function') {
        return result.then(
          () => true,
          () => false
        );
      }
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }

  function pushCurrentState({ sfx = null, highlightEvent = null } = {}) {
    if (!casting || !activeSession || typeof stateProvider !== 'function') {
      return Promise.resolve(false);
    }
    try {
      const snapshot = stateProvider();
      if (!snapshot || !snapshot.rawState) return Promise.resolve(false);
      const payload = buildCastPayload(snapshot.rawState, {
        theme: snapshot.theme,
        soundEnabled: snapshot.soundEnabled,
        music: snapshot.music || null,
        highlightEvent: highlightEvent !== undefined ? highlightEvent : null,
        sfx
      });
      return sendRawMessage(payload);
    } catch {
      return Promise.resolve(false);
    }
  }

  function handleReceiverMessage(_namespace, rawMessage) {
    let msg = rawMessage;
    if (typeof rawMessage === 'string') {
      try {
        msg = JSON.parse(rawMessage);
      } catch {
        return;
      }
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'request_state') {
      pushCurrentState({ sfx: null, highlightEvent: null });
    } else if (msg.type === 'music_status') {
      const status = {
        playing: Boolean(msg.playing),
        trackIndex: Number.isFinite(Number(msg.trackIndex)) ? Math.max(0, Math.trunc(Number(msg.trackIndex))) : 0,
        title: typeof msg.title === 'string' ? msg.title : ''
      };
      for (const fn of musicStatusListeners) {
        try {
          fn(status);
        } catch {
          // ignore listener errors
        }
      }
    }
  }

  function attachSession(session) {
    activeSession = session || null;
    if (!session) {
      casting = false;
      deviceName = '';
      boundSessionId = null;
      notifyListeners();
      return;
    }

    casting = true;
    errorReason = null;
    try {
      const dev = typeof session.getCastDevice === 'function' ? session.getCastDevice() : null;
      deviceName = dev && dev.friendlyName ? String(dev.friendlyName) : 'TV';
    } catch {
      deviceName = 'TV';
    }

    const sessionId = typeof session.getSessionId === 'function' ? session.getSessionId() : 'default';
    if (boundSessionId !== sessionId && typeof session.addMessageListener === 'function') {
      try {
        session.addMessageListener(CAST_NAMESPACE, handleReceiverMessage);
        boundSessionId = sessionId;
      } catch {
        // ignore duplicate listener errors
      }
    }

    notifyListeners();
    pushCurrentState({ sfx: null, highlightEvent: null });
  }

  function initCastFramework() {
    if (typeof window === 'undefined' || !window.cast || !window.cast.framework || !window.chrome?.cast) {
      sdkAvailable = false;
      sdkState = 'unavailable';
      errorReason = 'cast_framework_missing';
      notifyListeners();
      return false;
    }
    try {
      const CastContext = window.cast.framework.CastContext;
      const context = CastContext.getInstance();
      const EventType = window.cast.framework.CastContextEventType || {};
      const SessionState = window.cast.framework.SessionState || {};

      // Attach listeners BEFORE setOptions so synchronous initial state transitions are never missed
      if (boundContext !== context && typeof context.addEventListener === 'function') {
        if (EventType.CAST_STATE_CHANGED) {
          context.addEventListener(EventType.CAST_STATE_CHANGED, (event) => {
            castState = (event && event.castState) || castState;
            if (castState === 'CONNECTED') {
              const cur = context.getCurrentSession ? context.getCurrentSession() : null;
              if (cur && !casting) {
                attachSession(cur);
                return;
              }
            }
            notifyListeners();
          });
        }

        if (EventType.SESSION_STATE_CHANGED) {
          context.addEventListener(EventType.SESSION_STATE_CHANGED, (event) => {
            const state = event && event.sessionState;
            if (state === SessionState.SESSION_STARTED || state === SessionState.SESSION_RESUMED) {
              attachSession((event && event.session) || (context.getCurrentSession ? context.getCurrentSession() : null));
            } else if (state === SessionState.SESSION_ENDED) {
              attachSession(null);
            }
          });
        }
        boundContext = context;
      }

      const autoJoinPolicy =
        window.chrome.cast.AutoJoinPolicy && window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
          ? window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
          : 'origin_scoped';

      context.setOptions({
        receiverApplicationId: CAST_APP_ID,
        autoJoinPolicy
      });

      sdkAvailable = true;
      sdkState = 'ready';
      errorReason = null;
      castState = context.getCastState ? context.getCastState() : 'NOT_CONNECTED';

      const existing = context.getCurrentSession ? context.getCurrentSession() : null;
      if (existing) {
        attachSession(existing);
      } else {
        notifyListeners();
      }
      return true;
    } catch (err) {
      sdkAvailable = false;
      sdkState = 'error';
      errorReason = err && err.message ? String(err.message) : 'init_failed';
      notifyListeners();
      return false;
    }
  }

  function requestSession() {
    if (typeof window === 'undefined' || !sdkAvailable || !window.cast?.framework?.CastContext) {
      return Promise.resolve({
        ok: false,
        cancelled: false,
        errorCode: errorReason || 'cast_unavailable'
      });
    }
    try {
      const context = window.cast.framework.CastContext.getInstance();
      if (typeof context.requestSession !== 'function') {
        return Promise.resolve({
          ok: false,
          cancelled: false,
          errorCode: 'request_session_unsupported'
        });
      }
      const p = context.requestSession();
      return Promise.resolve(p).then(
        () => {
          errorReason = null;
          const cur = context.getCurrentSession ? context.getCurrentSession() : null;
          if (cur && !casting) {
            attachSession(cur);
          } else {
            castState = context.getCastState ? context.getCastState() : castState;
            notifyListeners();
          }
          return { ok: true, cancelled: false, errorCode: null };
        },
        (err) => {
          const code =
            typeof err === 'string'
              ? err
              : err && typeof err.code === 'string'
              ? err.code
              : err && typeof err.message === 'string'
              ? err.message
              : 'session_request_failed';
          const cancelled = code.toLowerCase() === 'cancel';
          if (!cancelled) {
            errorReason = code;
          }
          castState = context.getCastState ? context.getCastState() : castState;
          notifyListeners();
          return { ok: false, cancelled, errorCode: code };
        }
      );
    } catch (err) {
      const code = err && err.message ? String(err.message) : 'session_request_error';
      errorReason = code;
      notifyListeners();
      return Promise.resolve({ ok: false, cancelled: false, errorCode: code });
    }
  }

  function refreshDiscovery() {
    if (typeof window !== 'undefined' && window.cast?.framework?.CastContext && window.chrome?.cast) {
      try {
        const context = window.cast.framework.CastContext.getInstance();
        const autoJoinPolicy =
          window.chrome.cast.AutoJoinPolicy && window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
            ? window.chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
            : 'origin_scoped';
        context.setOptions({
          receiverApplicationId: CAST_APP_ID,
          autoJoinPolicy
        });
        castState = context.getCastState ? context.getCastState() : castState;
        sdkAvailable = true;
        sdkState = 'ready';
        notifyListeners();
      } catch (err) {
        errorReason = err && err.message ? String(err.message) : 'refresh_failed';
        notifyListeners();
      }
      return getDiagnostics();
    }
    if (sdkState !== 'loading') {
      loadCastSenderSdk();
    }
    return getDiagnostics();
  }

  function shouldLoadCastSenderSdk() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    if (window.BAD_SANTA_TV_MODE || window.BAD_SANTA_CAST_RECEIVER) return false;
    try {
      const params = new URLSearchParams(window.location.search || '');
      if (params.get('view') === 'tv') return false;
      const proto = window.location && window.location.protocol;
      return proto === 'http:' || proto === 'https:';
    } catch {
      return false;
    }
  }

  function loadCastSenderSdk() {
    if (!shouldLoadCastSenderSdk()) {
      sdkAvailable = false;
      sdkState = 'unavailable';
      errorReason = 'unsupported_environment';
      notifyListeners();
      return false;
    }

    sdkState = 'loading';
    errorReason = null;

    // Register __onGCastApiAvailable BEFORE injecting cast_sender.js
    const prevCallback = window.__onGCastApiAvailable;
    window.__onGCastApiAvailable = function onGCastApiAvailable(isAvailable, reason) {
      if (typeof prevCallback === 'function') {
        try {
          prevCallback(isAvailable, reason);
        } catch {
          // ignore
        }
      }
      if (isAvailable) {
        initCastFramework();
      } else {
        sdkAvailable = false;
        sdkState = 'unavailable';
        errorReason = reason ? String(reason) : 'cast_api_unavailable';
        notifyListeners();
      }
    };

    if (window.cast && window.cast.framework) {
      initCastFramework();
      return true;
    }

    const existingScript = document.querySelector(`script[src^="${CAST_SENDER_SDK_URL.split('?')[0]}"]`);
    if (existingScript) return true;

    const script = document.createElement('script');
    script.src = CAST_SENDER_SDK_URL;
    script.async = true;
    script.defer = true;
    script.onerror = () => {
      sdkAvailable = false;
      sdkState = 'error';
      errorReason = 'sdk_script_load_failed';
      notifyListeners();
    };
    document.head.appendChild(script);
    return true;
  }

  const BadSantaCast = {
    CAST_APP_ID,
    CAST_NAMESPACE,
    CAST_PAYLOAD_MAX_BYTES,
    utf8ByteLength,
    normalizeMusicState,
    buildMusicMessage,
    buildCastPayload,
    setStateProvider(fn) {
      stateProvider = typeof fn === 'function' ? fn : null;
      if (casting && activeSession) {
        pushCurrentState({ sfx: null, highlightEvent: null });
      }
    },
    isCasting() {
      return casting && Boolean(activeSession);
    },
    getStatus,
    getDiagnostics,
    requestSession,
    refreshDiscovery,
    initCastFramework,
    subscribe(fn) {
      if (typeof fn !== 'function') return () => {};
      listeners.add(fn);
      fn(getStatus());
      return () => listeners.delete(fn);
    },
    subscribeMusicStatus(fn) {
      if (typeof fn !== 'function') return () => {};
      musicStatusListeners.add(fn);
      return () => musicStatusListeners.delete(fn);
    },
    syncState(rawState, opts = {}) {
      if (!this.isCasting()) return Promise.resolve(false);
      const payload = buildCastPayload(rawState, opts);
      return sendRawMessage(payload);
    },
    sendMusicState(musicState) {
      if (!this.isCasting()) return Promise.resolve(false);
      return sendRawMessage(buildMusicMessage(musicState));
    },
    sendTheme(theme) {
      if (!this.isCasting() || typeof theme !== 'string') return Promise.resolve(false);
      return sendRawMessage({ type: 'theme', theme });
    },
    sendSfx(cue, soundEnabled = true) {
      if (!this.isCasting() || typeof cue !== 'string') return Promise.resolve(false);
      return sendRawMessage({ type: 'sfx', cue, soundEnabled: Boolean(soundEnabled) });
    },
    ping() {
      if (!this.isCasting()) return Promise.resolve(false);
      return sendRawMessage({ type: 'ping', ts: Date.now() });
    },
    loadCastSenderSdk
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BadSantaCast;
  } else {
    globalScope.BadSantaCast = BadSantaCast;
    loadCastSenderSdk();
  }
})(typeof window !== 'undefined' ? window : globalThis);
