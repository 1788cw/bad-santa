const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Engine = require('../engine');
const CastSender = require('../cast-sender');
const CastReceiver = require('../cast-receiver');

test('Cast constants match registered Bad Santa App ID and custom namespace', () => {
  assert.equal(CastSender.CAST_APP_ID, '86360F81');
  assert.equal(CastSender.CAST_NAMESPACE, 'urn:x-cast:com.badsanta.sync');
  assert.equal(CastReceiver.CAST_NAMESPACE, CastSender.CAST_NAMESPACE);
});

test('buildCastPayload strips undoStack and preserves all active game fields', () => {
  let state = Engine.startGame(Engine.createInitialState(), {
    playerCount: 6,
    settings: { maxStealsPerGift: 3, allowStealBack: false, firstPlayerBonusTurn: true }
  });
  const { gift: g1 } = Engine.unwrapGift(state, { title: 'Pour-Over Kettle', icon: 'coffee' });
  const { event: stealEvt } = Engine.stealGift(state, { giftId: g1.id });
  Engine.unwrapGift(state, { title: 'Bluetooth Speaker', icon: 'headphones' });

  assert.ok(state.undoStack.length >= 3, 'Source state should have undoStack entries');

  const payload = CastSender.buildCastPayload(state, {
    theme: 'winter-noir',
    highlightEvent: stealEvt,
    sfx: 'steal',
    soundEnabled: true
  });

  assert.equal(payload.type, 'sync_state');
  assert.equal(payload.theme, 'winter-noir');
  assert.equal(payload.sfx, 'steal');
  assert.equal(payload.soundEnabled, true);
  assert.equal(payload.highlightEvent.id, stealEvt.id);
  assert.equal('undoStack' in payload.rawState, false, 'undoStack must be stripped from Cast payload');
  assert.equal(payload.rawState.phase, 'playing');
  assert.equal(payload.rawState.playerCount, 6);
  assert.equal(payload.rawState.players.length, 6);
  assert.equal(payload.rawState.gifts.length, 2);
  assert.deepEqual(payload.rawState.settings, state.settings);
  assert.equal(payload.rawState.activePlayerNumber, state.activePlayerNumber);
  assert.equal(payload.rawState.currentTurnNumber, state.currentTurnNumber);

  // Original state must not be mutated
  assert.ok(state.undoStack.length >= 3);

  // Serializing sanitized state directly via Engine must not throw
  const view = Engine.serializeState(payload.rawState);
  assert.equal(view.stats.canUndo, false);
  assert.equal(view.gifts.length, 2);
  assert.equal(view.players.length, 6);
});

test('buildCastPayload enforces < 60 KB cap even with 60 players, long gift titles, and 200 log entries', () => {
  let state = Engine.startGame(Engine.createInitialState(), {
    playerCount: 60,
    settings: { maxStealsPerGift: 10, allowStealBack: true, firstPlayerBonusTurn: true }
  });

  for (let i = 1; i <= 60; i += 1) {
    const title = `Deluxe Artisanal Holiday Surprise Gift Box Edition Number ${String(i).padStart(2, '0')} Extra Long`;
    const { gift } = Engine.unwrapGift(state, { title, icon: 'gift' });
    // Add steal chains on earlier gifts while game is still in playing phase
    if (state.phase === 'playing' && i > 1 && i <= 25) {
      const target = state.gifts[i - 2];
      if (target && !target.frozen && target.ownerNumber !== state.activePlayerNumber) {
        Engine.stealGift(state, { giftId: target.id });
        // Give the robbed player a steal or keep moving
        const nextTitle = `Backup Luxury Gift ${i}`;
        if (state.gifts.length < state.playerCount) {
          Engine.unwrapGift(state, { title: nextTitle, icon: 'gem' });
          i += 1;
        }
      }
    }
    if (state.phase !== 'playing') break;
    assert.ok(gift.id);
  }

  // Artificially pad eventLog to 200 long entries to simulate a chaotic 60-player party
  state.eventLog = Array.from({ length: 200 }, (_, idx) => ({
    id: `evt_stress_${idx}`,
    type: 'gift_stolen',
    message: `Player ${(idx % 60) + 1} dramatically stole "Deluxe Artisanal Holiday Surprise Gift Box Edition" from Player ${((idx + 1) % 60) + 1} in an epic round #${idx}!`,
    meta: { giftId: state.gifts[0]?.id, icon: 'steal', note: 'x'.repeat(120) },
    timestamp: Date.now() + idx
  }));

  const rawBytes = CastSender.utf8ByteLength(JSON.stringify(state));
  assert.ok(rawBytes > 64000, `Expected unstripped state to exceed 64 KB, got ${rawBytes} bytes`);

  const payload = CastSender.buildCastPayload(state, {
    theme: 'retro-arcade',
    highlightEvent: state.eventLog[state.eventLog.length - 1],
    sfx: 'steal',
    soundEnabled: true
  });

  const payloadBytes = CastSender.utf8ByteLength(JSON.stringify(payload));
  assert.ok(
    payloadBytes < 60000,
    `Expected sanitized Cast payload < 60,000 bytes, got ${payloadBytes} bytes`
  );
  assert.equal('undoStack' in payload.rawState, false);
  assert.equal(payload.rawState.players.length, 60, 'All 60 players must remain intact');
  assert.equal(payload.rawState.gifts.length, state.gifts.length, 'All active gifts must remain intact');
});

test('receiver message dispatcher handles sync_state, theme, sfx, ping, and malformed payloads safely', () => {
  const calls = {
    states: [],
    themes: [],
    sfx: [],
    statuses: [],
    replies: [],
    soundEnabled: true
  };

  const deps = {
    applyState(rawState, highlightEvent, opts) {
      calls.states.push({ rawState, highlightEvent, opts });
    },
    applyTheme(theme) {
      calls.themes.push(theme);
    },
    setStatus(kind, label) {
      calls.statuses.push({ kind, label });
    },
    isSoundEnabled() {
      return calls.soundEnabled;
    },
    setSoundEnabled(val) {
      calls.soundEnabled = Boolean(val);
    },
    playSfx(cue) {
      calls.sfx.push(cue);
    },
    sendReply(msg) {
      calls.replies.push(msg);
    }
  };

  // 1. sync_state with theme & sfx
  const gameState = Engine.startGame(Engine.createInitialState(), { playerCount: 4 });
  const syncPayload = CastSender.buildCastPayload(gameState, {
    theme: 'nordic-paper',
    highlightEvent: gameState.lastEvent,
    sfx: 'chime',
    soundEnabled: true
  });

  const r1 = CastReceiver.handleReceiverMessage(syncPayload, deps);
  assert.equal(r1.handled, true);
  assert.equal(r1.type, 'sync_state');
  assert.equal(r1.sfxPlayed, true);
  assert.equal(calls.themes.at(-1), 'nordic-paper');
  assert.equal(calls.states.length, 1);
  assert.deepEqual(calls.states[0].rawState.undoStack, []);
  assert.equal(calls.states[0].opts.silentSfx, true);
  assert.deepEqual(calls.sfx, ['chime']);
  assert.equal(calls.statuses.at(-1).kind, 'live');

  // 2. sync_state with soundEnabled: false should NOT play sfx
  const r2 = CastReceiver.handleReceiverMessage(
    JSON.stringify({ ...syncPayload, sfx: 'steal', soundEnabled: false }),
    deps
  );
  assert.equal(r2.handled, true);
  assert.equal(r2.sfxPlayed, false);
  assert.equal(calls.soundEnabled, false);
  assert.deepEqual(calls.sfx, ['chime']);

  // 3. theme message
  const r3 = CastReceiver.handleReceiverMessage({ type: 'theme', theme: 'retro-arcade' }, deps);
  assert.equal(r3.handled, true);
  assert.equal(calls.themes.at(-1), 'retro-arcade');

  // 4. sfx message (re-enabling sound + invalid cue ignored)
  const r4 = CastReceiver.handleReceiverMessage({ type: 'sfx', cue: 'freeze', soundEnabled: true }, deps);
  assert.equal(r4.handled, true);
  assert.equal(r4.sfxPlayed, true);
  assert.deepEqual(calls.sfx, ['chime', 'freeze']);

  const r4Bad = CastReceiver.handleReceiverMessage({ type: 'sfx', cue: 'airhorn' }, deps);
  assert.equal(r4Bad.handled, true);
  assert.equal(r4Bad.sfxPlayed, false);

  // 5. ping -> pong reply
  const r5 = CastReceiver.handleReceiverMessage({ type: 'ping', ts: 12345 }, deps);
  assert.equal(r5.handled, true);
  assert.equal(calls.replies.length, 1);
  assert.equal(calls.replies[0].type, 'pong');
  assert.equal(calls.replies[0].echo, 12345);

  // 6. Malformed / hostile payloads never throw
  for (const bad of [null, undefined, '', '{broken json', 42, {}, { type: 'sync_state' }, { type: 'sync_state', rawState: { noPhase: true } }, { type: 'unknown_cmd' }]) {
    const res = CastReceiver.handleReceiverMessage(bad, deps);
    assert.equal(res.handled, false);
  }

  // 7. AudioContext throw inside playSfx is caught safely
  const throwingRes = CastReceiver.handleReceiverMessage(
    { type: 'sfx', cue: 'unwrap', soundEnabled: true },
    {
      ...deps,
      playSfx() {
        throw new Error('AudioContext suspended');
      }
    }
  );
  assert.equal(throwingRes.handled, true);
  assert.equal(throwingRes.sfxPlayed, false);
});

test('cast-receiver.html, index.html, and Dockerfile are wired consistently for Cast Receiver & Sender', () => {
  const root = path.resolve(__dirname, '..');
  const receiverHtml = fs.readFileSync(path.join(root, 'cast-receiver.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');

  assert.match(
    receiverHtml,
    /https:\/\/www\.gstatic\.com\/cast\/sdk\/libs\/caf_receiver\/v3\/cast_receiver_framework\.js/,
    'cast-receiver.html must load CAF v3 receiver SDK'
  );
  assert.match(receiverHtml, /cast-receiver\.js/, 'cast-receiver.html must load cast-receiver.js');
  assert.match(receiverHtml, /BAD_SANTA_CAST_RECEIVER\s*=\s*true/);
  assert.doesNotMatch(
    receiverHtml,
    /jazz-charts\.js|jazz-engine\.js|music\.js/,
    'cast-receiver.html must not load heavy Jazz Quartet music engine'
  );

  assert.match(indexHtml, /<google-cast-launcher\b/, 'index.html must include <google-cast-launcher>');
  assert.match(indexHtml, /cast-sender\.js/, 'index.html must load cast-sender.js');

  assert.match(dockerfile, /cast-receiver\.html/);
  assert.match(dockerfile, /cast-receiver\.js/);
  assert.match(dockerfile, /cast-sender\.js/);
});

test('isCastDeviceEnvironment detects Chromecast/Google TV user agents and guards desktop browsers', () => {
  assert.equal(
    CastReceiver.isCastDeviceEnvironment(
      'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Safari/537.36 CrKey/1.56.500000'
    ),
    true
  );
  assert.equal(
    CastReceiver.isCastDeviceEnvironment(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
    ),
    false
  );
});

test('startCastReceiver registers CAF namespace, disableIdleTimeout, and sender lifecycle handlers', () => {
  const customListeners = new Map();
  const eventListeners = new Map();
  const sentMessages = [];
  let startedOptions = null;
  let stopped = false;
  let currentSenders = [{ id: 'sender-1' }];

  const mockContext = {
    addCustomMessageListener(ns, fn) {
      customListeners.set(ns, fn);
    },
    addEventListener(type, fn) {
      eventListeners.set(type, fn);
    },
    sendCustomMessage(ns, senderId, payload) {
      sentMessages.push({ ns, senderId, payload });
    },
    getSenders() {
      return currentSenders;
    },
    start(options) {
      startedOptions = options;
    },
    stop() {
      stopped = true;
    }
  };

  const prevWindow = global.window;
  global.window = {
    cast: {
      framework: {
        CastReceiverContext: { getInstance: () => mockContext },
        system: {
          MessageType: { JSON: 'JSON' },
          EventType: {
            SENDER_CONNECTED: 'SENDER_CONNECTED',
            SENDER_DISCONNECTED: 'SENDER_DISCONNECTED'
          },
          DisconnectReason: {
            REQUESTED_BY_SENDER: 'REQUESTED_BY_SENDER',
            ERROR: 'ERROR'
          }
        }
      }
    }
  };

  const statuses = [];
  try {
    const res = CastReceiver.startCastReceiver(
      {
        setStatus(kind, label) {
          statuses.push({ kind, label });
        }
      },
      { force: true }
    );
    assert.equal(res.started, true);
    assert.equal(startedOptions.disableIdleTimeout, true);
    assert.equal(startedOptions.customNamespaces[CastReceiver.CAST_NAMESPACE], 'JSON');
    assert.ok(customListeners.has(CastReceiver.CAST_NAMESPACE));

    // SENDER_CONNECTED -> sends request_state to sender
    eventListeners.get('SENDER_CONNECTED')({ senderId: 'sender-1' });
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0], {
      ns: CastReceiver.CAST_NAMESPACE,
      senderId: 'sender-1',
      payload: { type: 'request_state' }
    });

    // Unexpected disconnect (ERROR) keeps receiver alive and updates status
    currentSenders = [];
    eventListeners.get('SENDER_DISCONNECTED')({ reason: 'ERROR' });
    assert.equal(stopped, false);
    assert.equal(statuses.at(-1).kind, 'disconnected');

    // Explicit disconnect by sender stops receiver cleanly
    eventListeners.get('SENDER_DISCONNECTED')({ reason: 'REQUESTED_BY_SENDER' });
    assert.equal(stopped, true);
  } finally {
    global.window = prevWindow;
  }
});
