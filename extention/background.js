// BrowserPort - Service Worker (background.js)
// Multi-player assignment management (full feature).

const SETTINGS_STORAGE_KEY = 'browserPortSettings';
let pendingAssignment = null;
let assignmentRevision = 0;
const controlsInFlight = new WeakSet();

const DEFAULT_SETTINGS = {
  wsUrl: 'ws://127.0.0.1:1844',
  bitrate: 30_000_000,
  targetFps: 60,
  maxWidth: 1920,
  maxHeight: 1080,
  latencyMode: 'realtime',
  hardwareAcceleration: 'prefer-hardware',
  keyframeInterval: 120,
};

function createIdleAssignment() {
  return {
    tabId: null,
    status: 'idle',
    stats: null,
  };
}

const state = {
  assignments: {
    1: createIdleAssignment(),
    2: createIdleAssignment(),
    3: createIdleAssignment(),
    4: createIdleAssignment(),
  },
  browserPortConnected: false,
  settings: { ...DEFAULT_SETTINGS },
};

const BROWSER_PORT_CHECK_INTERVAL_MS = 1000;
const HEALTH_PING_INTERVAL_MS = 1000;
const HEALTH_HANDSHAKE_TIMEOUT_MS = 5000;
const HEALTH_PONG_TIMEOUT_MS = 5000;
let healthSocket = null;
let healthHelloAcked = false;
let healthHelloSentAt = 0;
let healthLastPingAt = 0;
let healthLastPongAt = 0;

function clampInt(value, fallback, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const floored = Math.floor(numeric);
  return Math.min(Math.max(floored, min), max);
}

function normalizeSettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  const wsUrl = typeof source.wsUrl === 'string' ? source.wsUrl.trim() : '';
  const latencyModes = ['realtime', 'quality'];
  const hardwareModes = ['prefer-hardware', 'prefer-software', 'no-preference'];

  return {
    wsUrl: wsUrl || DEFAULT_SETTINGS.wsUrl,
    bitrate: clampInt(source.bitrate, DEFAULT_SETTINGS.bitrate, 100_000, 200_000_000),
    targetFps: clampInt(source.targetFps, DEFAULT_SETTINGS.targetFps, 1, 240),
    maxWidth: clampInt(source.maxWidth, DEFAULT_SETTINGS.maxWidth, 16, 7680),
    maxHeight: clampInt(source.maxHeight, DEFAULT_SETTINGS.maxHeight, 16, 4320),
    latencyMode: latencyModes.includes(source.latencyMode)
      ? source.latencyMode
      : DEFAULT_SETTINGS.latencyMode,
    hardwareAcceleration: hardwareModes.includes(source.hardwareAcceleration)
      ? source.hardwareAcceleration
      : DEFAULT_SETTINGS.hardwareAcceleration,
    keyframeInterval: clampInt(
      source.keyframeInterval,
      DEFAULT_SETTINGS.keyframeInterval,
      1,
      600,
    ),
  };
}

function normalizeText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function normalizeNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeResolution(value) {
  if (!value || typeof value !== 'object') return null;
  const width = clampInt(value.width, 0, 0, 16384);
  const height = clampInt(value.height, 0, 0, 16384);
  if (!width || !height) return null;
  return { width, height };
}

function normalizeStats(stats) {
  if (!stats || typeof stats !== 'object') return null;
  return {
    codec: normalizeText(stats.codec),
    resolution: normalizeResolution(stats.resolution),
    fps: normalizeNumber(stats.fps),
    bitrate: normalizeNumber(stats.bitrate),
    encoder: normalizeText(stats.encoder),
    tabTitle: normalizeText(stats.tabTitle),
  };
}

async function loadSettings() {
  try {
    const loaded = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    state.settings = normalizeSettings(loaded[SETTINGS_STORAGE_KEY]);
  } catch (err) {
    console.warn('[BrowserPort] Failed to load settings:', err);
    state.settings = { ...DEFAULT_SETTINGS };
  }
}

const settingsReady = loadSettings();

function getBrowserPortAddress() {
  return state.settings.wsUrl || DEFAULT_SETTINGS.wsUrl;
}

function closeHealthSocket() {
  if (!healthSocket) return;
  try {
    healthSocket.onopen = null;
    healthSocket.onmessage = null;
    healthSocket.onclose = null;
    healthSocket.onerror = null;
    healthSocket.close();
  } catch {
    // ignore
  }
  healthSocket = null;
  healthHelloAcked = false;
  healthHelloSentAt = 0;
  healthLastPingAt = 0;
  healthLastPongAt = 0;
}

function handleHealthMessage(rawMessage) {
  if (typeof rawMessage !== 'string') return;
  let message = null;
  try {
    message = JSON.parse(rawMessage);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;
  if (message.type === 'hello-ack') {
    healthHelloAcked = true;
    healthLastPongAt = Date.now();
    state.browserPortConnected = true;
    return;
  }
  if (message.type === 'pong') {
    healthLastPongAt = Date.now();
    state.browserPortConnected = true;
  }
}

function openHealthSocket() {
  const socket = new WebSocket(getBrowserPortAddress());
  healthSocket = socket;
  healthHelloAcked = false;
  healthHelloSentAt = 0;
  healthLastPingAt = 0;
  healthLastPongAt = 0;

  socket.onopen = () => {
    if (healthSocket !== socket) return;
    try {
      socket.send(JSON.stringify({
        type: 'hello',
        role: 'client',
        protocolVersion: 1,
        capabilities: {
          source: 'browser-port-extension-healthcheck',
        },
      }));
      healthHelloSentAt = Date.now();
    } catch {
      state.browserPortConnected = false;
      closeHealthSocket();
    }
  };

  socket.onmessage = (event) => {
    if (healthSocket !== socket) return;
    handleHealthMessage(event.data);
  };

  socket.onerror = () => {
    if (healthSocket !== socket) return;
    state.browserPortConnected = false;
  };

  socket.onclose = () => {
    if (healthSocket !== socket) return;
    state.browserPortConnected = false;
    closeHealthSocket();
  };
}

function checkBrowserPortConnection() {
  try {
    const now = Date.now();
    if (healthSocket && healthSocket.readyState === WebSocket.OPEN) {
      if (!healthHelloAcked) {
        if (healthHelloSentAt > 0 && now - healthHelloSentAt > HEALTH_HANDSHAKE_TIMEOUT_MS) {
          state.browserPortConnected = false;
          closeHealthSocket();
        }
        return;
      }

      if (healthLastPongAt > 0 && now - healthLastPongAt > HEALTH_PONG_TIMEOUT_MS) {
        state.browserPortConnected = false;
        closeHealthSocket();
        return;
      }

      if (now - healthLastPingAt >= HEALTH_PING_INTERVAL_MS) {
        healthSocket.send(JSON.stringify({ type: 'ping' }));
        healthLastPingAt = now;
      }
      return;
    }

    if (healthSocket && healthSocket.readyState === WebSocket.CONNECTING) {
      return;
    }

    openHealthSocket();
  } catch {
    state.browserPortConnected = false;
    closeHealthSocket();
  }
}

setInterval(checkBrowserPortConnection, BROWSER_PORT_CHECK_INTERVAL_MS);
settingsReady.finally(() => {
  closeHealthSocket();
  checkBrowserPortConnection();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'GET_STATUS':
      settingsReady
        .catch(() => {})
        .finally(() => {
          sendResponse({
            assignments: state.assignments,
            browserPortConnected: state.browserPortConnected,
            settings: state.settings,
          });
        });
      return true;

    case 'ASSIGN_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      settingsReady
        .then(() => handleAssignPlayer(message.tabId, message.playerId, message.pageUrl))
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'UNASSIGN_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      handleUnassignPlayer(message.playerId)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'GRANT_NATIVE_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      controlPlayer(message).then(sendResponse, () => sendResponse({ success: false }));
      return true;

    case 'CONTROL_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      controlPlayer(message).then(sendResponse, () => sendResponse({
        success: false, error: '選択したタブを操作できませんでした。',
      }));
      return true;

    case 'SAVE_SETTINGS':
      settingsReady
        .then(() => handleSaveSettings(message.settings))
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'STREAM_STATUS':
      handleStreamStatus(message, sender);
      return false;

    default:
      return false;
  }
});

const TAB_CHANGED = 'The selected tab changed or is still loading. Reopen BrowserPort on the playing tab.';
const TAB_UNAVAILABLE = 'Cannot prepare this tab. Wait for playback, then reopen BrowserPort on that tab.';

function knownPlayer(playerId) {
  return Number.isInteger(playerId) && Object.hasOwn(state.assignments, playerId);
}

async function handleAssignPlayer(tabId, playerId, pageUrl) {
  if (!knownPlayer(playerId) || !Number.isInteger(tabId) || tabId < 0 || !pageUrl) {
    return { success: false, error: TAB_CHANGED };
  }
  if (pendingAssignment) return { success: false, error: 'Another assignment is being prepared.' };

  const attempt = { tabId, playerId, revision: assignmentRevision };
  pendingAssignment = attempt;
  let candidate;
  const isCurrent = () => attempt.revision === assignmentRevision;
  const isSelected = async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return isCurrent() && tab?.id === tabId && tab.url === pageUrl && tab.status === 'complete';
  };

  try {
    if (!await isSelected()) return { success: false, error: TAB_CHANGED };
    // Preparing a replacement must never start capture or stop another tab.
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['content.js'],
    });
    if (!injection?.documentId || injection.frameId !== 0 || !await isSelected()) {
      return { success: false, error: TAB_CHANGED };
    }
    const documentId = injection.documentId;
    const options = { documentId };
    const captureId = crypto.randomUUID();
    const ready = await chrome.tabs.sendMessage(tabId, { type: 'PREPARE_CAPTURE', captureId }, options);
    if (!ready?.ok) return { success: false, error: TAB_UNAVAILABLE };
    if (!await isSelected()) return { success: false, error: TAB_CHANGED };

    candidate = { tabId, documentId, captureId, status: 'capturing', stats: null };
    attempt.candidate = { playerId, tabId, documentId, captureId };
    const started = await chrome.tabs.sendMessage(tabId, {
      type: 'START_CAPTURE',
      playerId,
      settings: state.settings,
      captureId,
    }, options);
    if (!started?.ok || !isCurrent()) {
      await stopAssignment(candidate);
      return { success: false, error: isCurrent() ? TAB_UNAVAILABLE : TAB_CHANGED };
    }

    candidate.mediaId = typeof started.mediaId === 'string' ? started.mediaId : null;
    const displaced = [];
    for (const [id, assignment] of Object.entries(state.assignments)) {
      if (assignment.tabId === null || (Number(id) !== playerId && assignment.tabId !== tabId)) continue;
      state.assignments[id] = createIdleAssignment();
      // Capture in the same document was replaced by START_CAPTURE. The
      // old grant must not stop the new capture in that same tab.
      if (assignment.tabId !== tabId || assignment.documentId !== documentId) {
        displaced.push(assignment);
      }
    }
    state.assignments[playerId] = candidate;
    await Promise.all(displaced.map(stopAssignment));
    return { success: true };
  } catch {
    if (candidate) await stopAssignment(candidate);
    return { success: false, error: isCurrent() ? TAB_UNAVAILABLE : TAB_CHANGED };
  } finally {
    pendingAssignment = null;
  }
}

// A pending handoff can replace the destination player or take over
// its source tab. Other assigned tabs keep their own lifecycle.
function handoffTouches(playerId, tabId) {
  return pendingAssignment
    && (pendingAssignment.playerId === playerId || pendingAssignment.tabId === tabId);
}

async function controlPlayer({ playerId, tabId, pageUrl, captureId, mediaId, action, time, type, allow }) {
  const invalid = { success: false, error: 'プレイヤーまたは動画が変わりました。対象タブで開き直してください。' };
  const grant = type === 'GRANT_NATIVE_PLAYER';
  if (!knownPlayer(playerId) || (grant ? typeof allow !== 'boolean'
    : !['play', 'pause', 'seek'].includes(action))) return invalid;
  if (action === 'seek' && (!Number.isFinite(time) || time < 0 || time > 604800)) {
    return { success: false, error: '有効な再生位置を入力してください。' };
  }
  const assignment = state.assignments[playerId];
  const current = () => !handoffTouches(playerId, tabId) && state.assignments[playerId] === assignment
    && assignment.tabId === tabId && assignment.documentId && assignment.status === 'capturing'
    && captureId === assignment.captureId && mediaId && mediaId === assignment.mediaId;
  if (!current() || controlsInFlight.has(assignment)) return invalid;

  controlsInFlight.add(assignment);
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== tabId || active.url !== pageUrl || active.status !== 'complete' || !current()) {
      return invalid;
    }
    const result = await chrome.tabs.sendMessage(tabId, {
      type: grant ? 'GRANT_NATIVE_PLAYBACK' : 'CONTROL_CAPTURE', captureId, mediaId, pageUrl, action, time, allow,
    }, { documentId: assignment.documentId });
    if (!current()) return invalid;
    return result?.ok ? { success: true } : {
      success: false,
      error: grant ? 'この動画で許可を変更できません。対応するローカルAgentと配信状態を確認してください。'
        : result?.notSeekable ? 'その位置には移動できません。' : invalid.error,
    };
  } finally {
    controlsInFlight.delete(assignment);
  }
}

async function stopAssignment(assignment) {
  try {
    await chrome.tabs.sendMessage(assignment.tabId, {
      type: 'STOP_CAPTURE', captureId: assignment.captureId,
    }, { documentId: assignment.documentId });
  } catch {
    // A stopped or navigated-away document may no longer exist. Never
    // send the stop to a different page that happens to reuse its tab ID.
  }
}

async function handleUnassignPlayer(playerId) {
  if (!knownPlayer(playerId)) return { success: false };
  const assignment = state.assignments[playerId];
  if (handoffTouches(playerId, assignment.tabId)) assignmentRevision++;
  state.assignments[playerId] = createIdleAssignment();
  if (assignment.tabId !== null) await stopAssignment(assignment);
  return { success: true };
}

async function handleSaveSettings(rawSettings) {
  const normalized = normalizeSettings(rawSettings);
  state.settings = normalized;

  await chrome.storage.local.set({
    [SETTINGS_STORAGE_KEY]: normalized,
  });

  closeHealthSocket();
  state.browserPortConnected = false;
  checkBrowserPortConnection();

  await Promise.all(
    Object.values(state.assignments)
      .filter(assignment => assignment.tabId !== null)
      .map(async (assignment) => {
        try {
          await chrome.tabs.sendMessage(assignment.tabId, {
            type: 'UPDATE_SETTINGS',
            settings: normalized,
            captureId: assignment.captureId,
          }, { documentId: assignment.documentId });
        } catch (err) {
          console.warn('[BrowserPort] Failed to push settings to tab:', assignment.tabId, err);
        }
      }),
  );

  return { success: true, settings: normalized };
}

function handleStreamStatus(message, sender) {
  const { playerId, status, error, stats, captureId, mediaId } = message;
  if (!knownPlayer(playerId)) return;
  const assignment = state.assignments[playerId];
  const fromCapture = row => row?.tabId === sender.tab?.id && row?.documentId
    && row.documentId === sender.documentId && row.captureId === captureId;
  if (status === 'document-hidden') {
    const candidate = pendingAssignment?.candidate;
    if (candidate?.playerId === playerId && fromCapture(candidate)) assignmentRevision++;
    if (fromCapture(assignment)) state.assignments[playerId] = createIdleAssignment();
    return;
  }
  if (!fromCapture(assignment)) return;

  assignment.mediaId = typeof mediaId === 'string' ? mediaId : null;
  if (stats) {
    assignment.stats = normalizeStats(stats);
  }

  if (status === 'error' || status === 'ended') {
    console.log(`Player ${playerId} stream ${status}:`, error || '');
    state.assignments[playerId].status = status === 'error' ? 'error' : 'idle';
  } else if (status === 'capturing') {
    state.assignments[playerId].status = 'capturing';
  }
}

function retireTab(tabId) {
  if (pendingAssignment?.tabId === tabId) assignmentRevision++;
  for (const [id, assignment] of Object.entries(state.assignments)) {
    if (assignment.tabId === tabId) {
      state.assignments[id] = createIdleAssignment();
      void stopAssignment(assignment);
    }
  }
}

chrome.tabs.onRemoved.addListener(retireTab);
chrome.tabs.onReplaced.addListener((_added, removed) => retireTab(removed));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Reload/navigation ends the document's selection. Same-document
  // player changes are handled by the content script as before.
  if (changeInfo.status === 'loading') retireTab(tabId);
});
