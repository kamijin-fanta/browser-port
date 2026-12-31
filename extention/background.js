// BrowserPort - Service Worker (background.js)
// Multi-player assignment management (full feature).

const SETTINGS_STORAGE_KEY = 'browserPortSettings';
let pendingAssignment = null;
let assignmentRevision = 0;
const controlsInFlight = new WeakSet();

const DEFAULT_SETTINGS = {
  wsUrl: 'ws://127.0.0.1:1844',
  extensionRelay: false,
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
    extensionRelay: source.extensionRelay === true,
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
  if (value == null || typeof value === 'boolean' || (typeof value === 'string' && value.trim() === '')) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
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
    targetFps: normalizeNumber(stats.targetFps),
    targetBitrate: normalizeNumber(stats.targetBitrate),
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
    if (state.settings.extensionRelay && !localRelayAddress(state.settings.wsUrl)) {
      state.browserPortConnected = false;
      closeHealthSocket();
      return;
    }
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
        .then(() => handleAssignPlayer(message.tabId, message.playerId, message.pageUrl, message.allowLocalPlayback))
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'UNASSIGN_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      handleUnassignPlayer(message.playerId)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'FOCUS_ASSIGNED_PLAYER':
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
      focusAssignedPlayer(message).then(sendResponse, () => sendResponse({
        success: false, error: '配信中のタブを表示できませんでした。',
      }));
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
      if (sender.url !== chrome.runtime.getURL('popup.html')) return false;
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

// Returning to a selected capture must not reassign it, activate new
// capture/host permission, or grant any video controls. Only the toolbar
// can request the exact assignment it displayed, not an arbitrary tab ID.
async function focusAssignedPlayer({ playerId, tabId, captureId, documentId }) {
  const fail = { success: false, error: '割り当てが変わったか、タブを表示できませんでした。' };
  if (!knownPlayer(playerId) || !Number.isInteger(tabId) || tabId < 0
    || typeof captureId !== 'string' || !captureId
    || typeof documentId !== 'string' || !documentId) return fail;
  const assignment = state.assignments[playerId];
  const current = () => !pendingAssignment && state.assignments[playerId] === assignment
    && assignment.tabId === tabId && assignment.captureId === captureId
    && assignment.documentId === documentId
    && ['capturing', 'waiting-ad'].includes(assignment.status);
  if (!current()) return fail;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!current() || tab?.id !== tabId || tab.status === 'loading'
      || !Number.isInteger(tab.windowId) || tab.windowId < 0) return fail;
    const activated = await chrome.tabs.update(tabId, { active: true });
    if (!current() || activated?.id !== tabId || activated.active !== true
      || !Number.isInteger(activated.windowId) || activated.windowId < 0) return fail;
    // The tab may have moved to a different window; use the actual result.
    const window = await chrome.windows.update(activated.windowId, { focused: true });
    return current() && window?.id === activated.windowId && window.focused === true
      ? { success: true } : fail;
  } catch { return fail; }
}

// A combined assignment is a single explicit ordinary-playback consent.
// Wait for the *initial* capture/media only; never carry the consent over
// an ad, reconnect with a new media ID, or a tab/document change.
const ASSIGN_CAPTURE_WAIT_MS = 8000;
const ASSIGN_STOP_WAIT_MS = 1200;
const ASSIGN_GRANT_WAIT_MS = 5000;
const ASSIGN_GRANT_POLL_MS = 100;

// A content script or tab API may never settle (suspended renderer,
// crashed tab, lost reply). Racing an absolute deadline releases the worker
// lock, but does not cancel a delivered message. Capture start therefore
// carries a separately enforced deadline and exact single-use prepare token.
async function boundedOperation(call, deadline, monotonicDeadline = performance.now() + ASSIGN_CAPTURE_WAIT_MS) {
  const remaining = Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
  if (remaining <= 0 || remaining > ASSIGN_CAPTURE_WAIT_MS) return null;
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(call).catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining); }),
    ]);
    return Date.now() < deadline && performance.now() < monotonicDeadline ? result : null;
  } finally { clearTimeout(timer); }
}

function boundedTabMessage(tabId, message, options, deadline, monotonicDeadline) {
  return boundedOperation(() => chrome.tabs.sendMessage(tabId, message, options), deadline, monotonicDeadline);
}

async function grantInitialAssignment(playerId, assignment, pageUrl, isSelected) {
  const { tabId, documentId, captureId, mediaId } = assignment;
  const current = () => state.assignments[playerId] === assignment
    && assignment.status === 'capturing' && assignment.mediaId === mediaId && !!mediaId;
  if (!current()) return 'not-granted';
  const deadline = Date.now() + ASSIGN_GRANT_WAIT_MS;
  const options = { documentId };
  const pin = { captureId, mediaId, pageUrl, initialAssignmentDeadlineMs: deadline };
  while (Date.now() < deadline && current() && await isSelected(deadline)) {
    const ready = await boundedTabMessage(tabId, {
      type: 'NATIVE_PLAYBACK_READY', ...pin,
    }, options, deadline);
    if (!current() || !ready?.current || Date.now() >= deadline) return 'not-granted';
    if (ready.ready) {
      if (!await isSelected(deadline) || !current() || Date.now() >= deadline) return 'not-granted';
      const assignmentGrantRequest = crypto.randomUUID();
      // Exactly one grant request. A lost reply is not permission to retry.
      const result = await boundedTabMessage(tabId, {
        type: 'GRANT_NATIVE_PLAYBACK', ...pin, assignmentGrantRequest,
        allow: true, allowRate: false, allowLoop: false,
      }, options, deadline);
      if (result?.ok && current() && await isSelected(deadline) && current()) return 'allowed';
      // A late revoke must not clear a different, separately reviewed
      // grant. The content script matches this attempt identifier.
      const revoke = await boundedTabMessage(tabId, {
        type: 'GRANT_NATIVE_PLAYBACK', captureId, mediaId, pageUrl,
        assignmentGrantRequest, allow: false,
      }, options, Date.now() + 500);
      return result?.ok === false || revoke?.ok ? 'not-granted' : 'unconfirmed';
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(ASSIGN_GRANT_POLL_MS, Math.max(0, deadline-Date.now()))));
  }
  return 'not-granted';
}

async function handleAssignPlayer(tabId, playerId, pageUrl, allowLocalPlayback = false) {
  if (typeof allowLocalPlayback !== 'boolean' || !knownPlayer(playerId) || !Number.isInteger(tabId) || tabId < 0 || !pageUrl) {
    return { success: false, error: TAB_CHANGED };
  }
  if (pendingAssignment) return { success: false, error: 'Another assignment is being prepared.' };

  const captureDeadlineMs = Date.now() + ASSIGN_CAPTURE_WAIT_MS;
  const captureMonotonicDeadline = performance.now() + ASSIGN_CAPTURE_WAIT_MS;
  const attempt = { tabId, playerId, revision: assignmentRevision, captureDeadlineMs, captureMonotonicDeadline };
  pendingAssignment = attempt;
  let candidate;
  const isCurrent = () => attempt.revision === assignmentRevision;
  const isSelected = async (deadline, monotonicDeadline) => {
    const tabs = await boundedOperation(() => chrome.tabs.query({ active: true, currentWindow: true }), deadline, monotonicDeadline);
    const tab = tabs?.[0];
    return isCurrent() && Date.now() < deadline && tab?.id === tabId && tab.url === pageUrl && tab.status === 'complete';
  };

  try {
    if (!await isSelected(captureDeadlineMs, captureMonotonicDeadline)) return { success: false, error: TAB_CHANGED };
    // Preparing a replacement must never start capture or stop another tab.
    const injected = await boundedOperation(() => chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: ['content.js'],
    }), captureDeadlineMs, captureMonotonicDeadline);
    const injection = injected?.[0];
    if (!injection?.documentId || injection.frameId !== 0 || !await isSelected(captureDeadlineMs, captureMonotonicDeadline)) {
      return { success: false, error: TAB_CHANGED };
    }
    const documentId = injection.documentId;
    const options = { documentId };
    const captureId = crypto.randomUUID();
    const ready = await boundedTabMessage(tabId, { type: 'PREPARE_CAPTURE', captureId, captureDeadlineMs }, options, captureDeadlineMs, captureMonotonicDeadline);
    // A stale content script without deadline support must not receive START.
    if (!ready?.ok || ready.captureDeadlineMs !== captureDeadlineMs) return { success: false, error: TAB_UNAVAILABLE };
    if (!await isSelected(captureDeadlineMs, captureMonotonicDeadline)) return { success: false, error: TAB_CHANGED };

    candidate = { tabId, documentId, captureId, status: 'capturing', stats: null };
    attempt.candidate = { playerId, tabId, documentId, captureId };
    const started = await boundedTabMessage(tabId, {
      type: 'START_CAPTURE',
      playerId,
      settings: state.settings,
      captureId,
      captureDeadlineMs,
    }, options, captureDeadlineMs, captureMonotonicDeadline);
    if (!started?.ok || !isCurrent()) {
      // If START may have run in the same document, its previous capture
      // cannot be assumed alive. Retire only that exact involved document,
      // never another tab's deck, and never retry the ambiguous START.
      const uncertain = [];
      for (const [id, assignment] of Object.entries(state.assignments)) {
        if (assignment.tabId === tabId && assignment.documentId === documentId
          && (started === null || started?.ok || started?.replacedCaptureId === assignment.captureId)) {
          state.assignments[id] = createIdleAssignment();
          uncertain.push(assignment);
        }
      }
      // Close the pending identity before waiting for its exact STOP reply;
      // a reconnect cannot reopen the candidate relay during that wait.
      attempt.candidate = null;
      const stopped = await Promise.all([candidate, ...uncertain].map(stopAssignment));
      return {
        success: false,
        error: stopped.every(Boolean) ? (isCurrent() ? TAB_UNAVAILABLE : TAB_CHANGED)
          : 'Capture start could not be confirmed. Reload the affected tab before assigning it again.',
      };
    }

    candidate.mediaId = typeof started.mediaId === 'string' ? started.mediaId : null;
    if (started.waitingForAd === true) candidate.status = 'waiting-ad';
    const displaced = [];
    for (const [id, assignment] of Object.entries(state.assignments)) {
      if (assignment.tabId === null || (Number(id) !== playerId && assignment.tabId !== tabId)) continue;
      state.assignments[id] = createIdleAssignment();
      closeLocalRelay(assignment.captureId);
      // Capture in the same document was replaced by START_CAPTURE. The
      // old grant must not stop the new capture in that same tab.
      if (assignment.tabId !== tabId || assignment.documentId !== documentId) {
        displaced.push(assignment);
      }
    }
    state.assignments[playerId] = candidate;
    localRelays.get(candidate.captureId)?.activate();
    const displacedStopped = await Promise.all(displaced.map(stopAssignment));
    const stopWarning = displacedStopped.every(Boolean) ? null : '以前の配信停止を確認できません。必要に応じて以前のタブを再読み込みしてください。';
    // Assignment is complete even if the optional local control grant
    // can't be issued. Report partial success without replacing/renewing
    // the capture, and never retry after the single grant request.
    if (allowLocalPlayback) {
      let localPlayback = 'not-granted';
      try { localPlayback = await grantInitialAssignment(playerId, candidate, pageUrl, isSelected); }
      catch { localPlayback = 'unconfirmed'; }
      return { success: true, localPlayback, ...(stopWarning ? { warning: stopWarning } : {}) };
    }
    return { success: true, ...(stopWarning ? { warning: stopWarning } : {}) };
  } catch {
    attempt.candidate = null;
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

async function controlPlayer({ playerId, tabId, pageUrl, captureId, mediaId, action, time, type, allow, allowRate, allowLoop }) {
  const invalid = { success: false, error: 'プレイヤーまたは動画が変わりました。対象タブで開き直してください。' };
  const grant = type === 'GRANT_NATIVE_PLAYER';
  if (!knownPlayer(playerId) || (grant ? typeof allow !== 'boolean'
    : !['play', 'pause', 'seek'].includes(action))) return invalid;
  if (allowRate !== undefined && (!grant || typeof allowRate !== 'boolean' || (allowRate && allow !== true))) return invalid;
  if (allowLoop !== undefined && (!grant || typeof allowLoop !== 'boolean' || (allowLoop && allow !== true))) return invalid;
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
      type: grant ? 'GRANT_NATIVE_PLAYBACK' : 'CONTROL_CAPTURE', captureId, mediaId, pageUrl, action, time, allow, allowRate,
      ...(allowLoop !== undefined ? {allowLoop} : {}),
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
  closeLocalRelay(assignment.captureId);
  // A stopped or navigated-away document may no longer exist. Never
  // send the stop to a different page that happens to reuse its tab ID.
  const result = await boundedTabMessage(assignment.tabId, {
    type: 'STOP_CAPTURE', captureId: assignment.captureId,
  }, { documentId: assignment.documentId }, Date.now() + ASSIGN_STOP_WAIT_MS);
  return result?.ok === true;
}

async function handleUnassignPlayer(playerId) {
  if (!knownPlayer(playerId)) return { success: false };
  const assignment = state.assignments[playerId];
  if (handoffTouches(playerId, assignment.tabId)) {
    assignmentRevision++;
    closeLocalRelay(pendingAssignment?.candidate?.captureId);
  }
  state.assignments[playerId] = createIdleAssignment();
  const confirmed = assignment.tabId === null || await stopAssignment(assignment);
  return { success: true, ...(confirmed ? {} : { warning: '割り当ては解除しましたが、配信停止を確認できません。対象タブを再読み込みしてください。' }) };
}

async function handleSaveSettings(rawSettings) {
  const normalized = normalizeSettings(rawSettings);
  if (normalized.extensionRelay && !localRelayAddress(normalized.wsUrl)) {
    return { success: false, error: 'Extension relay requires a numeric loopback ws:// address.' };
  }
  if (pendingAssignment) {
    return { success: false, error: 'Wait for the current assignment to finish before saving settings.' };
  }
  // Never let a content-script port keep an endpoint from old settings.
  for (const captureId of localRelays.keys()) closeLocalRelay(captureId);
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
    if (fromCapture(assignment)) {
      closeLocalRelay(captureId);
      state.assignments[playerId] = createIdleAssignment();
    }
    if (candidate?.playerId === playerId && fromCapture(candidate)) closeLocalRelay(captureId);
    return;
  }
  if (!fromCapture(assignment)) return;

  assignment.mediaId = typeof mediaId === 'string' ? mediaId : null;
  if (stats) {
    assignment.stats = normalizeStats(stats);
  }

  if (status === 'waiting-ad') {
    assignment.stats = null;
    assignment.status = 'waiting-ad';
  } else if (status === 'error' || status === 'ended') {
    console.log(`Player ${playerId} stream ${status}:`, error || '');
    state.assignments[playerId].status = status === 'error' ? 'error' : 'idle';
  } else if (status === 'capturing') {
    state.assignments[playerId].status = 'capturing';
  }
}

function retireTab(tabId) {
  if (pendingAssignment?.tabId === tabId) {
    assignmentRevision++;
    closeLocalRelay(pendingAssignment.candidate?.captureId);
  }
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


// Experimental opt-in, extension-owned transport. No host permissions or
// site-origin requests are added. A port is bound to the same exact approved
// document/capture as the toolbar assignment; the endpoint is never supplied
// by the content script. On worker restart assignments are lost, so ports
// fail closed and a fresh toolbar assignment is required.
const LOCAL_RELAY_PREFIX = 'browserport-local-relay-v1:';
const LOCAL_RELAY_MAX = 8 * 1024 * 1024;
const localRelays = new Map();

function localRelayAddress(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.hash && !url.search && url.pathname === '/';
  } catch { return false; }
}

function relayPlayer(port, captureId) {
  if (!state.settings.extensionRelay || !localRelayAddress(state.settings.wsUrl)
    || port.sender?.id !== chrome.runtime.id || port.sender?.frameId !== 0
    || !port.sender?.documentId || !Number.isInteger(port.sender.tab?.id)) return null;
  const matches = row => row?.captureId === captureId
    && row.tabId === port.sender.tab.id && row.documentId === port.sender.documentId;
  const pending = pendingAssignment?.candidate;
  if (pendingAssignment?.revision === assignmentRevision
    && Date.now() < pendingAssignment.captureDeadlineMs
    && performance.now() < pendingAssignment.captureMonotonicDeadline && matches(pending)) return pending.playerId;
  for (const [player, row] of Object.entries(state.assignments)) {
    if (matches(row)) return Number(player);
  }
  return null;
}

function closeLocalRelay(captureId) {
  localRelays.get(captureId)?.close();
}

function relayPacket(message, playerId) {
  if (!Number.isSafeInteger(message?.seq) || message.seq < 1
    || typeof message.data !== 'string' || message.data.length > LOCAL_RELAY_MAX) return null;
  if (message.kind === 'text') {
    let packet;
    try { packet = JSON.parse(message.data); } catch { return null; }
    if (!packet || typeof packet !== 'object') return null;
    if (packet.type === 'hello') {
      if (packet.role !== 'browser-port-extension' || packet.protocolVersion !== 1) return null;
    } else if (packet.playerId !== playerId || ![
      'register', 'config', 'video-source-v1', 'audio-source-v1',
      'video-control-grant-v1', 'video-control-result-v1', 'video-control-state-v1', 'status', 'playback',
      'search-results', 'search-selected',
    ].includes(packet.type)) return null;
    return message.data;
  }
  if (message.kind !== 'binary') return null;
  try {
    let bytes;
    if (typeof Uint8Array.fromBase64 === 'function') {
      // Our content port emits canonical padded base64. Strict decoding
      // rejects malformed final chunks; never retry malformed native input
      // through the older decoder.
      bytes = Uint8Array.fromBase64(message.data, { lastChunkHandling: 'strict' });
    } else {
      const binary = atob(message.data);
      if (binary.length < 20) return null;
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    }
    if (bytes.length < 20) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (![1, 2].includes(view.getUint8(0)) || view.getUint8(1) !== 1
      || view.getUint32(4, true) !== playerId
      || view.getUint32(16, true) !== bytes.length - 20) return null;
    return bytes;
  } catch { return null; }
}

function startLocalRelay(port) {
  if (!port.name.startsWith(LOCAL_RELAY_PREFIX)) return;
  const captureId = port.name.slice(LOCAL_RELAY_PREFIX.length);
  const playerId = relayPlayer(port, captureId);
  if (!playerId || localRelays.has(captureId)) {
    port.disconnect();
    return;
  }
  const address = state.settings.wsUrl;
  let socket = null;
  let closed = false;
  let lastSeq = 0;
  const relay = { close, activate };
  const current = () => !closed && localRelays.get(captureId) === relay
    && state.settings.wsUrl === address && relayPlayer(port, captureId) === playerId;
  function close(reason = 'assignment-retired') {
    if (closed) return;
    closed = true;
    // Closed categories only, without endpoint, packet or tab identity.
    // Keep one reason per relay; downstream closure never overwrites it.
    console.debug?.('[BrowserPort] Worker relay closed:', reason);
    if (localRelays.get(captureId) === relay) localRelays.delete(captureId);
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try { socket.close(); } catch {}
    }
    try { port.disconnect(); } catch {}
  }
  function post(message) {
    if (!current()) { close('assignment-retired'); return; }
    try { port.postMessage(message); } catch { close('port-send-failed'); }
  }
  localRelays.set(captureId, relay);
  port.onDisconnect.addListener(() => close('port-disconnected'));
  port.onMessage.addListener(message => {
    if (!current()) { close('assignment-retired'); return; }
    if (socket?.readyState !== WebSocket.OPEN) { close('socket-not-open'); return; }
    if (message?.seq !== lastSeq + 1) { close('unexpected-sequence'); return; }
    const packet = relayPacket(message, playerId);
    // text may require four UTF-8 bytes per code unit; account
    // conservatively. Never drop individual H.264 frames to catch up.
    const bytes = typeof packet === 'string' ? packet.length * 4 : packet?.byteLength;
    if (!packet || !Number.isFinite(bytes)) { close('invalid-packet'); return; }
    if (!Number.isFinite(socket.bufferedAmount)) { close('invalid-socket-buffer'); return; }
    if (socket.bufferedAmount + bytes > LOCAL_RELAY_MAX) {
      close('worker-queue-limit');
      return;
    }
    try {
      socket.send(packet);
      lastSeq = message.seq;
      post({ kind: 'ack', seq: lastSeq });
    } catch { close('socket-send-failed'); }
  });
  function activate() {
    if (socket || closed) return;
    if (!current() || state.assignments[playerId]?.captureId !== captureId) return;
    // START_CAPTURE may open the port before its acknowledgment. Do not
    // register a new socket with the Agent until the handoff is committed.
    try { socket = new WebSocket(address); } catch { close('socket-connect-failed'); return; }
    socket.onopen = () => post({ kind: 'open' });
    socket.onmessage = event => {
      // Agent-to-extension commands are JSON only. Bound message cost too.
      if (typeof event.data !== 'string' || event.data.length > LOCAL_RELAY_MAX / 4) {
        close('invalid-agent-message'); return;
      }
      post({ kind: 'message', data: event.data });
    };
    socket.onerror = () => close('socket-error');
    socket.onclose = () => close('socket-closed');
  }
  activate();
}

chrome.runtime.onConnect.addListener(startLocalRelay);
