// BrowserPort - Popup Script
// Multi-player assignment UI with compact status and overlay settings.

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

const browserPortStatusEl = document.getElementById('browser-port-status');
const browserPortDotEl = document.getElementById('browser-port-dot');
const browserPortTextEl = document.getElementById('browser-port-text');
const extensionVersionEl = document.getElementById('extension-version');
const deckListEl = document.getElementById('players');
const assignmentResult = document.getElementById('assignment-result');
let assignmentBusy = false;
const openSettingsEl = document.getElementById('open-settings');
const openLicensesEl = document.getElementById('open-licenses');
const closeSettingsEl = document.getElementById('close-settings');
const settingsOverlayEl = document.getElementById('settings-overlay');
const settingsFormEl = document.getElementById('settings-form');
const wsUrlEl = document.getElementById('ws-url');
const extensionRelayEl = document.getElementById('extension-relay');
const bitrateEl = document.getElementById('bitrate');
const targetFpsEl = document.getElementById('target-fps');
const maxWidthEl = document.getElementById('max-width');
const maxHeightEl = document.getElementById('max-height');
const latencyModeEl = document.getElementById('latency-mode');
const hardwareAccelerationEl = document.getElementById('hardware-acceleration');
const keyframeIntervalEl = document.getElementById('keyframe-interval');
const saveSettingsEl = document.getElementById('save-settings');
const settingsStatusEl = document.getElementById('settings-status');
const presetDefaultEl = document.getElementById('preset-default');
const presetButtons = Array.from(document.querySelectorAll('[data-preset]'));

const playbackControls = document.getElementById('playback-controls');
const playbackTarget = document.getElementById('playback-target');
const playbackForm = document.getElementById('playback-form');
const playTab = document.getElementById('play-tab');
const pauseTab = document.getElementById('pause-tab');
const seekTab = document.getElementById('seek-tab');
const seekPosition = document.getElementById('seek-position');
const allowNativePlayback = document.getElementById('allow-native-playback');
const allowNativeRate = document.getElementById('allow-native-rate');
const allowNativeLoop = document.getElementById('allow-native-loop');
const revokeNativePlayback = document.getElementById('revoke-native-playback');
const playbackResult = document.getElementById('playback-result');
let playbackBusy = false;
let playbackKey = '';

let currentTab = null;
let assignments = {};
let browserPortConnected = false;
let currentSettings = { ...DEFAULT_SETTINGS };
let pollTimer = null;
let isSettingsOpen = false;
const deckCards = new Map();

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;
  updateExtensionVersion();

  playTab.addEventListener('click', () => void controlCurrentTab('play'));
  pauseTab.addEventListener('click', () => void controlCurrentTab('pause'));
  playbackForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!event.isComposing) void controlCurrentTab('seek');
  });
  allowNativePlayback.addEventListener('click', () => void controlCurrentTab('allow-native'));
  allowNativeRate.addEventListener('click', () => void controlCurrentTab('allow-native-rate'));
  allowNativeLoop.addEventListener('click', () => void controlCurrentTab('allow-native-loop'));
  revokeNativePlayback.addEventListener('click', () => void controlCurrentTab('revoke-native'));
  seekPosition.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.isComposing || event.repeat || event.keyCode === 229)) {
      event.preventDefault();
    }
  });

  settingsFormEl.addEventListener('submit', onSettingsSubmit);
  settingsFormEl.addEventListener('input', () => {
    setSettingsStatus('');
  });
  openSettingsEl.addEventListener('click', openSettingsOverlay);
  openLicensesEl?.addEventListener('click', openLicensesPage);
  closeSettingsEl.addEventListener('click', closeSettingsOverlay);
  settingsOverlayEl.addEventListener('click', onOverlayClick);
  presetDefaultEl.addEventListener('click', applyDefaultPreset);
  presetButtons.forEach((button) => {
    button.addEventListener('click', onPresetButtonClick);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isSettingsOpen) {
      closeSettingsOverlay();
    }
  });

  await refreshState();
  pollTimer = setInterval(refreshState, 1000);
})();

function updateExtensionVersion() {
  if (!extensionVersionEl) return;
  const manifest = chrome.runtime.getManifest();
  const version = manifest.version_name || manifest.version || 'N/A';
  extensionVersionEl.textContent = `Extension v${version}`;
}

function openLicensesPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('licenses.html') });
}

function normalizeSettings(input) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    wsUrl: typeof source.wsUrl === 'string' && source.wsUrl.trim()
      ? source.wsUrl.trim()
      : DEFAULT_SETTINGS.wsUrl,
    extensionRelay: source.extensionRelay === true,
    bitrate: toIntInRange(source.bitrate, DEFAULT_SETTINGS.bitrate, 100_000, 200_000_000),
    targetFps: toIntInRange(source.targetFps, DEFAULT_SETTINGS.targetFps, 1, 240),
    maxWidth: toIntInRange(source.maxWidth, DEFAULT_SETTINGS.maxWidth, 16, 7680),
    maxHeight: toIntInRange(source.maxHeight, DEFAULT_SETTINGS.maxHeight, 16, 4320),
    latencyMode: source.latencyMode === 'quality' ? 'quality' : 'realtime',
    hardwareAcceleration: normalizeHardwareAcceleration(source.hardwareAcceleration),
    keyframeInterval: toIntInRange(
      source.keyframeInterval,
      DEFAULT_SETTINGS.keyframeInterval,
      1,
      600,
    ),
  };
}

function normalizeHardwareAcceleration(value) {
  if (value === 'prefer-software') return 'prefer-software';
  if (value === 'no-preference') return 'no-preference';
  return 'prefer-hardware';
}

function toIntInRange(value, fallback, min, max) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const integer = Math.floor(numeric);
  return Math.min(Math.max(integer, min), max);
}

function applySettingsToForm(settings) {
  wsUrlEl.value = settings.wsUrl;
  extensionRelayEl.checked = settings.extensionRelay;
  bitrateEl.value = String(settings.bitrate);
  targetFpsEl.value = String(settings.targetFps);
  maxWidthEl.value = String(settings.maxWidth);
  maxHeightEl.value = String(settings.maxHeight);
  latencyModeEl.value = settings.latencyMode;
  hardwareAccelerationEl.value = settings.hardwareAcceleration;
  keyframeIntervalEl.value = String(settings.keyframeInterval);
}

function updateBrowserPortStatus(connected) {
  browserPortTextEl.textContent = connected ? 'Agent 接続中' : 'Agent 未接続';
  browserPortStatusEl.className = `bp-connection ${connected ? 'is-connected' : 'is-disconnected'}`;
  browserPortDotEl.className = `bp-connection__dot ${connected ? 'is-connected' : 'is-disconnected'}`;
}

function createDeckCard(playerId) {
  const card = document.createElement('article');
  card.className = 'bp-deck-card';

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'bp-deck-card__header';

  const label = document.createElement('span');
  label.className = 'bp-deck-card__label';
  label.textContent = `プレイヤー ${playerId}`;

  const status = document.createElement('span');
  status.className = 'bp-deck-card__status';

  const dot = document.createElement('span');
  dot.className = 'bp-status-dot is-idle';

  const statusText = document.createElement('span');
  statusText.className = 'bp-deck-card__status-text';
  statusText.textContent = '待機中';

  status.appendChild(dot);
  status.appendChild(statusText);

  const details = document.createElement('div');
  details.className = 'bp-deck-card__details';

  const summary = document.createElement('div');
  summary.className = 'bp-deck-card__summary';
  summary.textContent = 'N/A';

  const title = document.createElement('div');
  title.className = 'bp-deck-card__title';
  title.textContent = 'N/A';

  const assignControls = document.createElement('button');
  assignControls.type = 'button';
  assignControls.className = 'bp-chip bp-deck-card__assign-controls';
  assignControls.textContent = '割当＋再生操作を許可';
  assignControls.title = 'このタブを割り当て、このPCのアプリに再生・一時停止・シークのみ許可。自動再生、速度・ループ変更は許可しません。';
  assignControls.addEventListener('click', () => {
    const assignment = assignments[playerId] || { tabId: null, status: 'idle' };
    if (assignment.tabId === currentTab?.id) return;
    void onPlayerClick(playerId, assignment.tabId !== null, false, true);
  });
  const focusTab = document.createElement('button');
  focusTab.type = 'button';
  focusTab.className = 'bp-chip bp-deck-card__focus-tab';
  focusTab.textContent = '配信タブへ移動';
  focusTab.title = '割り当てや再生操作の許可を変更せず、配信中のタブを表示します。';
  focusTab.hidden = true;
  focusTab.addEventListener('click', () => void focusAssignedTab(playerId));

  const actions = document.createElement('div');
  actions.className = 'bp-deck-card__actions';
  actions.appendChild(focusTab);
  actions.appendChild(assignControls);
  details.appendChild(summary);
  details.appendChild(title);
  details.appendChild(actions);

  header.appendChild(label);
  header.appendChild(status);
  card.appendChild(header);
  card.appendChild(details);

  header.addEventListener('click', () => {
    const assignment = assignments[playerId] || { tabId: null, status: 'idle', stats: null };
    const isActive = assignment.tabId !== null;
    const isCurrentTab = assignment.tabId === currentTab?.id;
    onPlayerClick(playerId, isActive, isCurrentTab);
  });

  return {
    card,
    header,
    assignControls,
    focusTab,
    status,
    dot,
    statusText,
    summary,
    title,
  };
}

function updateDeckCard(playerId, assignment) {
  const deck = deckCards.get(playerId) || createDeckCard(playerId);
  if (!deckCards.has(playerId)) {
    deckCards.set(playerId, deck);
    deckListEl.appendChild(deck.card);
  }

  const stats = assignment.stats || {};
  const isActive = assignment.tabId !== null;
  const isCurrentTab = assignment.tabId === currentTab?.id;
  const statusInfo = getPlayerStatusLabel(assignment.status, isActive, isCurrentTab);

  deck.card.classList.toggle('is-active', isActive);
  deck.header.disabled = assignmentBusy;
  deck.focusTab.hidden = !assignedTabTarget(playerId, assignment);
  deck.focusTab.disabled = assignmentBusy || playbackBusy;
  deck.assignControls.hidden = isCurrentTab;
  deck.assignControls.disabled = assignmentBusy || !currentTab?.url;
  deck.status.className = `bp-deck-card__status ${statusInfo.statusClass}`.trim();
  deck.dot.className = `bp-status-dot ${statusInfo.dotClass}`;
  deck.statusText.textContent = statusInfo.text;

  deck.summary.textContent = [
    stats.codec || 'N/A',
    formatResolution(stats.resolution),
    formatFps(stats.fps, stats.targetFps ?? currentSettings.targetFps),
    formatBitrate(stats.bitrate, stats.targetBitrate ?? currentSettings.bitrate),
  ].join(' ・ ');
  deck.title.textContent = stats.tabTitle || 'N/A';
}

function assignedTabTarget(playerId, assignment = assignments[playerId]) {
  if (!assignment || !Number.isInteger(assignment.tabId) || assignment.tabId < 0
    || assignment.tabId === currentTab?.id
    || !assignment.captureId || !assignment.documentId
    || !['capturing', 'waiting-ad'].includes(assignment.status)) return null;
  return { playerId, tabId: assignment.tabId, captureId: assignment.captureId,
    documentId: assignment.documentId };
}

async function focusAssignedTab(playerId) {
  if (assignmentBusy || playbackBusy) return;
  const target = assignedTabTarget(playerId);
  if (!target) return;
  assignmentBusy = true;
  renderPlayers();
  try {
    const result = await chrome.runtime.sendMessage({ type: 'FOCUS_ASSIGNED_PLAYER', ...target });
    if (assignmentResult) assignmentResult.textContent = result?.success
      ? '配信タブへ移動しました。' : result?.error || '配信中のタブを表示できませんでした。';
  } catch {
    if (assignmentResult) assignmentResult.textContent = '配信中のタブを表示できませんでした。';
  } finally {
    assignmentBusy = false;
    renderPlayers();
  }
}

function currentPlaybackTarget() {
  if (currentTab?.id == null || !currentTab.url) return null;
  const row = Object.entries(assignments).find(([, a]) =>
    a.tabId === currentTab.id && a.status === 'capturing' && a.captureId && a.mediaId);
  return row && { playerId: Number(row[0]), captureId: row[1].captureId, mediaId: row[1].mediaId };
}

function renderPlaybackControls() {
  const target = currentPlaybackTarget();
  const key = target ? `${target.playerId}:${target.captureId}:${target.mediaId}` : '';
  if (key !== playbackKey) {
    seekPosition.value = '';
    playbackResult.textContent = '';
    playbackKey = key;
  }
  playbackControls.hidden = !target;
  if (target) playbackTarget.textContent = `プレイヤー ${target.playerId} · このタブの再生操作`;
  for (const button of [playTab, pauseTab, seekTab, allowNativePlayback, allowNativeRate, allowNativeLoop, revokeNativePlayback]) button.disabled = !target || playbackBusy || assignmentBusy;
}

function parseSeekPosition(raw) {
  const input = raw.trim();
  if (!/^\d{1,6}(?::\d{2}){0,2}(?:\.\d{1,3})?$/.test(input)) return null;
  const parts = input.split(':').map(Number);
  if (parts.some((n, i) => i > 0 && n >= 60)) return null;
  const seconds = parts.reduce((total, n) => total * 60 + n, 0);
  return seconds <= 604800 ? seconds : null;
}

async function controlCurrentTab(action) {
  const target = currentPlaybackTarget();
  if (!target || playbackBusy) return;
  const time = action === 'seek' ? parseSeekPosition(seekPosition.value) : undefined;
  if (time === null) {
    playbackResult.textContent = '秒、分:秒、または時:分:秒を入力してください。';
    return;
  }
  const key = playbackKey;
  playbackBusy = true;
  renderPlayers();
  try {
    const grant = ['allow-native','allow-native-rate','allow-native-loop','revoke-native'].includes(action);
    const r = await chrome.runtime.sendMessage({
      type: grant ? 'GRANT_NATIVE_PLAYER' : 'CONTROL_PLAYER', ...target,
      tabId: currentTab.id, pageUrl: currentTab.url, action, time, allow: ['allow-native','allow-native-rate','allow-native-loop'].includes(action),
      ...(grant ? {allowRate:action === 'allow-native-rate' || action === 'allow-native-loop'} : {}),
      ...(action === 'allow-native-loop' ? {allowLoop:true} : {}),
    });
    if (key === playbackKey) playbackResult.textContent = r?.success
      ? { play: '再生しました。', pause: '一時停止しました。', seek: '移動を要求しました。',
          'allow-native': 'この動画の操作を、同じパソコンのアプリに許可しました。',
          'allow-native-rate': 'この動画の操作と速度変更を、同じパソコンのアプリに許可しました。',
          'allow-native-loop': 'この動画の操作と速度・ループ変更を、同じパソコンのアプリに許可しました。',
          'revoke-native': 'ローカル再生操作の許可を取り消しました。' }[action]
      : r?.error || '選択したタブを操作できませんでした。';
  } catch {
    if (key === playbackKey) playbackResult.textContent = '選択したタブを操作できませんでした。';
  } finally {
    playbackBusy = false;
    renderPlayers();
  }
}

function renderPlayers() {
  for (let pid = 1; pid <= 4; pid += 1) {
    const assignment = assignments[pid] || {
      tabId: null,
      status: 'idle',
      stats: null,
    };
    updateDeckCard(pid, assignment);
  }
  renderPlaybackControls();
}

function getPlayerStatusLabel(status, isActive, isCurrentTab) {
  if (!isActive) {
    return { dotClass: 'is-idle', statusClass: '', text: '待機中' };
  }
  if (status === 'waiting-ad') {
    return { dotClass: 'is-idle', statusClass: '', text: '広告終了待ち' };
  }
  if (status === 'error') {
    return { dotClass: 'is-error', statusClass: 'is-error', text: 'エラー' };
  }
  if (status === 'idle') {
    return { dotClass: 'is-idle', statusClass: '', text: '待機中' };
  }
  return {
    dotClass: 'is-capturing',
    statusClass: 'is-capturing',
    text: isCurrentTab ? 'このタブ' : '他のタブで配信中',
  };
}

function formatResolution(resolution) {
  if (!resolution || typeof resolution !== 'object') return 'N/A';
  const width = Number(resolution.width);
  const height = Number(resolution.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'N/A';
  }
  return `${Math.round(width)}x${Math.round(height)}`;
}

function formatFps(actualFps, targetFps) {
  if (typeof actualFps === 'number' && Number.isFinite(actualFps) && actualFps >= 0) {
    return `${actualFps.toFixed(1)} fps`;
  }
  return Number.isFinite(targetFps) && targetFps > 0 ? `目標 ${targetFps} fps` : '未計測';
}

function bitrateText(bps) {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(1)} kbps`;
  return `${Math.round(bps)} bps`;
}

function formatBitrate(actualBitrate, targetBitrate) {
  if (typeof actualBitrate === 'number' && Number.isFinite(actualBitrate) && actualBitrate >= 0) {
    return bitrateText(actualBitrate);
  }
  return Number.isFinite(targetBitrate) && targetBitrate > 0 ? `目標 ${bitrateText(targetBitrate)}` : '未計測';
}

function refreshState() {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (response) => {
      if (response) {
        assignments = response.assignments || {};
        browserPortConnected = response.browserPortConnected || false;
        currentSettings = normalizeSettings(response.settings || currentSettings);
        if (!isSettingsOpen) {
          applySettingsToForm(currentSettings);
        }
      }
      updateBrowserPortStatus(browserPortConnected);
      renderPlayers();
      resolve();
    });
  });
}

function collectSettingsFromForm() {
  const wsUrl = wsUrlEl.value.trim();
  if (!wsUrl) {
    throw new Error('WS Address を入力してください');
  }

  const settings = normalizeSettings({
    wsUrl,
    extensionRelay: extensionRelayEl.checked,
    bitrate: bitrateEl.value,
    targetFps: targetFpsEl.value,
    maxWidth: maxWidthEl.value,
    maxHeight: maxHeightEl.value,
    latencyMode: latencyModeEl.value,
    hardwareAcceleration: hardwareAccelerationEl.value,
    keyframeInterval: keyframeIntervalEl.value,
  });

  if (settings.wsUrl !== wsUrl) {
    throw new Error('WS Address が不正です');
  }

  return settings;
}

function setSettingsStatus(message, kind = '') {
  settingsStatusEl.textContent = message;
  settingsStatusEl.className = `bp-form-status ${kind ? `is-${kind}` : ''}`.trim();
}

function openSettingsOverlay() {
  isSettingsOpen = true;
  applySettingsToForm(currentSettings);
  setSettingsStatus('');
  settingsOverlayEl.classList.add('is-open');
  settingsOverlayEl.setAttribute('aria-hidden', 'false');
}

function closeSettingsOverlay() {
  isSettingsOpen = false;
  settingsOverlayEl.classList.remove('is-open');
  settingsOverlayEl.setAttribute('aria-hidden', 'true');
}

function onOverlayClick(event) {
  if (event.target === settingsOverlayEl) {
    closeSettingsOverlay();
  }
}

function applyDefaultPreset() {
  applySettingsToForm(DEFAULT_SETTINGS);
  setSettingsStatus('デフォルト値を反映しました（未保存）');
}

function onPresetButtonClick(event) {
  const button = event.currentTarget;
  const preset = button.dataset.preset;
  const value = button.dataset.value;
  const label = (button.textContent || value || '').trim();

  if (preset === 'bitrate' && value) {
    bitrateEl.value = String(Number(value));
    setSettingsStatus(`Bitrateを ${label} に設定（未保存）`);
    return;
  }

  if (preset === 'fps' && value) {
    targetFpsEl.value = String(Number(value));
    setSettingsStatus(`FPSを ${label} に設定（未保存）`);
    return;
  }

  if (preset === 'resolution' && value && value.includes('x')) {
    const [width, height] = value.split('x').map(Number);
    if (Number.isFinite(width) && Number.isFinite(height)) {
      maxWidthEl.value = String(width);
      maxHeightEl.value = String(height);
      setSettingsStatus(`Resolutionを ${value} に設定（未保存）`);
    }
  }
}

async function onSettingsSubmit(event) {
  event.preventDefault();

  let payload;
  try {
    payload = collectSettingsFromForm();
  } catch (err) {
    setSettingsStatus(err.message || '設定値を確認してください', 'error');
    return;
  }

  saveSettingsEl.disabled = true;
  setSettingsStatus('保存中...');

  chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: payload }, async (response) => {
    saveSettingsEl.disabled = false;
    if (!response?.success) {
      setSettingsStatus(response?.error || '設定保存に失敗しました', 'error');
      return;
    }

    currentSettings = normalizeSettings(response.settings || payload);
    applySettingsToForm(currentSettings);
    setSettingsStatus('設定を保存しました', 'success');
    await refreshState();
  });
}

async function onPlayerClick(playerId, isActive, isCurrentTab, allowLocalPlayback = false) {
  if (assignmentBusy) return;
  if (isCurrentTab) {
    if (allowLocalPlayback) return;
    chrome.runtime.sendMessage(
      { type: 'UNASSIGN_PLAYER', playerId },
      (response) => {
        if (response?.success) {
          if (assignmentResult && response.warning) assignmentResult.textContent = response.warning;
          refreshState();
        }
      },
    );
    return;
  }

  if (!currentTab) return;

  if (isActive) {
    if (!confirm(`プレイヤー ${playerId} は別のタブで配信中です。\nこのタブに切り替えますか？`)) {
      return;
    }
  }

  assignmentBusy = true;
  if (assignmentResult) assignmentResult.textContent = allowLocalPlayback ? '割当・操作許可を確認中…' : '';
  renderPlayers();
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'ASSIGN_PLAYER', tabId: currentTab.id, playerId, pageUrl: currentTab.url,
      ...(allowLocalPlayback ? {allowLocalPlayback: true} : {}),
    });
    if (response?.success) {
      if (assignmentResult && allowLocalPlayback) assignmentResult.textContent = response.localPlayback === 'allowed'
        ? '割当・再生操作の許可が完了しました（速度・ループは変更不可）。'
        : response.localPlayback === 'unconfirmed'
          ? '配信は開始済みです。操作許可は確認できません。下の操作欄から確認してください。'
          : '配信のみ開始しました。操作許可は行われていません。';
      if (assignmentResult && response.warning) assignmentResult.textContent = [assignmentResult.textContent, response.warning].filter(Boolean).join(' ');
      await refreshState();
    } else {
      if (assignmentResult) assignmentResult.textContent = response?.error || '割り当てに失敗しました';
      await refreshState();
    }
  } catch {
    if (assignmentResult) assignmentResult.textContent = '割り当てを確認できませんでした。';
  } finally {
    assignmentBusy = false;
    renderPlayers();
  }
}
