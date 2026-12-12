(function initBadSantaCastReceiver(globalScope) {
  const CAST_NAMESPACE = 'urn:x-cast:com.badsanta.sync';
  const VALID_SFX = ['chime', 'unwrap', 'steal', 'freeze', 'fanfare'];

  function parsePayload(rawData) {
    if (rawData === null || rawData === undefined) return null;
    if (typeof rawData === 'string') {
      try {
        const parsed = JSON.parse(rawData);
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    if (typeof rawData === 'object') return rawData;
    return null;
  }

  function safePlaySfx(cue, deps) {
    if (typeof cue !== 'string' || !VALID_SFX.includes(cue)) return false;
    if (typeof deps.isSoundEnabled === 'function' && !deps.isSoundEnabled()) return false;
    if (typeof deps.playSfx !== 'function') return false;
    try {
      deps.playSfx(cue);
      return true;
    } catch {
      return false;
    }
  }

  function safeApplyMusic(musicPayload, deps) {
    if (!musicPayload || typeof musicPayload !== 'object') return false;
    if (typeof deps.applyMusic !== 'function') return false;
    try {
      const normalized = {};
      if (typeof musicPayload.playing === 'boolean') normalized.playing = musicPayload.playing;
      if (typeof musicPayload.trackIndex === 'number' && Number.isFinite(musicPayload.trackIndex)) {
        normalized.trackIndex = Math.max(0, Math.trunc(musicPayload.trackIndex));
      }
      if (typeof musicPayload.volume === 'number' && Number.isFinite(musicPayload.volume)) {
        normalized.volume = Math.max(0, Math.min(1, musicPayload.volume));
      }
      if (typeof musicPayload.shuffle === 'boolean') normalized.shuffle = musicPayload.shuffle;
      deps.applyMusic(normalized);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Pure, unit-testable receiver message dispatcher for urn:x-cast:com.badsanta.sync.
   * Handles sync_state, theme, sfx, music, and ping payloads safely without ever throwing.
   */
  function handleReceiverMessage(rawData, deps = {}) {
    const msg = parsePayload(rawData);
    if (!msg || typeof msg.type !== 'string') {
      return { handled: false, reason: 'invalid_payload' };
    }

    if (msg.type === 'sync_state') {
      const state = msg.rawState;
      if (!state || typeof state !== 'object' || typeof state.phase !== 'string') {
        return { handled: false, reason: 'invalid_state' };
      }

      if (typeof msg.theme === 'string' && typeof deps.applyTheme === 'function') {
        try {
          deps.applyTheme(msg.theme);
        } catch {
          // ignore
        }
      }

      if (typeof msg.soundEnabled === 'boolean' && typeof deps.setSoundEnabled === 'function') {
        try {
          deps.setSoundEnabled(msg.soundEnabled);
        } catch {
          // ignore
        }
      }

      const normalizedState = {
        ...state,
        undoStack: Array.isArray(state.undoStack) ? state.undoStack : []
      };

      if (typeof deps.applyState === 'function') {
        try {
          deps.applyState(normalizedState, msg.highlightEvent || null, { silentSfx: true });
        } catch {
          return { handled: false, reason: 'apply_state_error' };
        }
      }

      let musicApplied = false;
      if (msg.music && typeof msg.music === 'object') {
        musicApplied = safeApplyMusic(msg.music, deps);
      }

      if (typeof deps.setStatus === 'function') {
        try {
          const label = normalizedState.phase === 'setup' ? 'Connected — Waiting for host…' : 'Live on TV';
          deps.setStatus('live', label);
        } catch {
          // ignore
        }
      }

      let sfxPlayed = false;
      if (typeof msg.sfx === 'string' && msg.soundEnabled !== false) {
        sfxPlayed = safePlaySfx(msg.sfx, deps);
      }

      return { handled: true, type: 'sync_state', sfxPlayed, musicApplied };
    }

    if (msg.type === 'music') {
      const musicApplied = safeApplyMusic(msg, deps);
      return { handled: true, type: 'music', musicApplied };
    }

    if (msg.type === 'theme') {
      if (typeof msg.theme !== 'string') {
        return { handled: false, reason: 'invalid_theme' };
      }
      if (typeof deps.applyTheme === 'function') {
        try {
          deps.applyTheme(msg.theme);
        } catch {
          // ignore
        }
      }
      return { handled: true, type: 'theme', theme: msg.theme };
    }

    if (msg.type === 'sfx') {
      const cue = msg.cue || msg.sfx || msg.name;
      if (typeof msg.soundEnabled === 'boolean' && typeof deps.setSoundEnabled === 'function') {
        try {
          deps.setSoundEnabled(msg.soundEnabled);
        } catch {
          // ignore
        }
      }
      const sfxPlayed = msg.soundEnabled === false ? false : safePlaySfx(cue, deps);
      return { handled: true, type: 'sfx', cue: typeof cue === 'string' ? cue : null, sfxPlayed };
    }

    if (msg.type === 'ping') {
      const reply = { type: 'pong', ts: Date.now(), echo: msg.ts ?? null };
      if (typeof deps.sendReply === 'function') {
        try {
          deps.sendReply(reply);
        } catch {
          // ignore
        }
      }
      return { handled: true, type: 'ping', reply };
    }

    return { handled: false, reason: 'unknown_type' };
  }

  function isCastDeviceEnvironment(ua) {
    if (typeof window !== 'undefined' && window.BAD_SANTA_FORCE_CAF === true) return true;
    try {
      if (typeof window !== 'undefined' && new URLSearchParams(window.location.search || '').get('caf') === '1') {
        return true;
      }
    } catch {
      // ignore
    }
    const agent = typeof ua === 'string' ? ua : typeof navigator !== 'undefined' ? navigator.userAgent : '';
    return /\b(CrKey|GoogleTV|AndroidTV)\b/i.test(String(agent || ''));
  }

  function startCastReceiver(customDeps = null, opts = {}) {
    if (typeof window === 'undefined') return { started: false, reason: 'no_window' };
    const castFramework = window.cast && window.cast.framework;
    if (!castFramework || !castFramework.CastReceiverContext) {
      return { started: false, reason: 'caf_unavailable' };
    }
    if (!opts.force && !isCastDeviceEnvironment()) {
      return { started: false, reason: 'not_cast_device' };
    }

    const appBridge = window.BadSantaApp || {};
    const sound = window.BadSantaSound || {};
    const music = window.BadSantaMusic || {};
    const context = castFramework.CastReceiverContext.getInstance();

    const baseDeps = customDeps || {
      applyState(rawState, highlightEvent, opts) {
        if (typeof appBridge.applyRemoteState === 'function') {
          appBridge.applyRemoteState(rawState, highlightEvent, opts);
        }
      },
      applyTheme(themeId) {
        if (typeof appBridge.applyTheme === 'function') {
          appBridge.applyTheme(themeId, { broadcast: false });
        }
      },
      applyMusic(musicCmd) {
        if (typeof music.applyRemoteCommand === 'function') {
          music.applyRemoteCommand(musicCmd);
        }
      },
      setStatus(kind, label) {
        if (typeof appBridge.setTvStatus === 'function') {
          appBridge.setTvStatus(kind, label);
        }
      },
      isSoundEnabled() {
        return typeof sound.isEnabled === 'function' ? sound.isEnabled() : true;
      },
      setSoundEnabled(val) {
        if (typeof sound.setEnabled === 'function') {
          sound.setEnabled(val, { persist: false });
        }
      },
      playSfx(cue) {
        if (typeof sound.play === 'function') {
          sound.play(cue);
        }
      }
    };

    if (typeof music.subscribe === 'function') {
      music.subscribe((ms, reason) => {
        if (reason !== 'track_ended') return;
        const statusPayload = {
          type: 'music_status',
          playing: Boolean(ms.playing),
          trackIndex: Number(ms.currentIndex) || 0,
          title: ms.currentTrack?.title ? String(ms.currentTrack.title) : ''
        };
        try {
          context.sendCustomMessage(CAST_NAMESPACE, undefined, statusPayload);
        } catch {
          // ignore send errors
        }
      });
    }

    context.addCustomMessageListener(CAST_NAMESPACE, (event) => {
      const senderId = event && event.senderId;
      handleReceiverMessage(event ? event.data : null, {
        ...baseDeps,
        sendReply(payload) {
          try {
            context.sendCustomMessage(CAST_NAMESPACE, senderId, payload);
          } catch {
            // ignore send failure
          }
        }
      });
    });

    const EventType = castFramework.system && castFramework.system.EventType;
    const DisconnectReason = castFramework.system && castFramework.system.DisconnectReason;

    if (EventType && EventType.SENDER_CONNECTED) {
      context.addEventListener(EventType.SENDER_CONNECTED, (event) => {
        if (typeof baseDeps.setStatus === 'function') {
          baseDeps.setStatus('live', 'Connected — syncing…');
        }
        try {
          context.sendCustomMessage(CAST_NAMESPACE, event?.senderId, { type: 'request_state' });
        } catch {
          // ignore
        }
      });
    }

    if (EventType && EventType.SENDER_DISCONNECTED) {
      context.addEventListener(EventType.SENDER_DISCONNECTED, (event) => {
        const senders = typeof context.getSenders === 'function' ? context.getSenders() : [];
        if (senders.length === 0) {
          const explicitStop =
            DisconnectReason &&
            event &&
            event.reason === DisconnectReason.REQUESTED_BY_SENDER;
          if (explicitStop && typeof context.stop === 'function') {
            context.stop();
            return;
          }
          if (typeof baseDeps.setStatus === 'function') {
            baseDeps.setStatus('disconnected', 'Host disconnected — waiting to reconnect…');
          }
        }
      });
    }

    const MessageType = castFramework.system && castFramework.system.MessageType;
    const jsonMessageType = MessageType ? MessageType.JSON : 'JSON';

    context.start({
      disableIdleTimeout: true,
      customNamespaces: {
        [CAST_NAMESPACE]: jsonMessageType
      }
    });

    return { started: true };
  }

  const BadSantaCastReceiver = {
    CAST_NAMESPACE,
    VALID_SFX,
    isCastDeviceEnvironment,
    handleReceiverMessage,
    startCastReceiver
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = BadSantaCastReceiver;
  } else {
    globalScope.BadSantaCastReceiver = BadSantaCastReceiver;
    if (globalScope.BAD_SANTA_CAST_RECEIVER) {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => startCastReceiver());
      } else {
        startCastReceiver();
      }
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
