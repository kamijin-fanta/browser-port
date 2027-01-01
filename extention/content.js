// BrowserPort - Content Script (content.js)
// WebCodecs H.264 encoding + WebSocket transport.

if (!window.__BrowserPort_listener) {
  window.__BrowserPort_listener = true;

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

  const CONFIG = {
    WS_URL: DEFAULT_SETTINGS.wsUrl,
    EXTENSION_RELAY: false,
  };

  const ENCODE = {
    targetFps: DEFAULT_SETTINGS.targetFps,
    bitrate: DEFAULT_SETTINGS.bitrate,
    keyframeInterval: DEFAULT_SETTINGS.keyframeInterval,
    hardwareAcceleration: DEFAULT_SETTINGS.hardwareAcceleration,
    latencyMode: DEFAULT_SETTINGS.latencyMode,
    maxWidth: DEFAULT_SETTINGS.maxWidth,
    maxHeight: DEFAULT_SETTINGS.maxHeight,
  };

  const PLAYBACK_REPORT_INTERVAL_MS = 250;
  const AUDIO_READER_QUIET_MS = 2000;
  const STATUS_REPORT_INTERVAL_MS = 1000;
  const RECONNECT_INTERVAL_MS = 1000;
  const CONNECT_TIMEOUT_MS = 5000;
  const ASSIGN_CAPTURE_WAIT_MS = 8000;

  const CHUNK_HEADER_SIZE = 20;
  const CHUNK_TYPE_VIDEO = 1;
  const CHUNK_TYPE_AUDIO = 2;
  const CHUNK_VERSION = 1;
  const CHUNK_FLAG_KEYFRAME = 0x01;
  const AUDIO_META_SIZE = 8;
  const AUDIO_BUFFER_SIZE = 2048;
  const SCOPED_AUDIO_SETTLE_MS = 200;
  const PENDING_SEARCH_KEY = 'browserPort.pendingSearch';

  let videoElement = null;
  let mediaStream = null;
  let videoTrack = null;
  let audioTrack = null;
  let capturedAudioSelection = null;
  let encoder = null;
  let webSocket = null;
  let videoWatchSupported = false;
  let audioWatchSupported = false;
  let audioScope = null;
  // A source sample clock is independent of JS callback scheduling.
  let audioMediaClock = null;
  let pendingTrackClockPair = null;
  let audioClockFaults = 0;
  let lastAudioClockFaultMs = null;
  let audioClockFallbackAttempted = false;
  let scopedAudioNotBefore = 0;
  let scopedAudioCapturePage = null;
  let nativePlaybackSupported = false;
  let nativePlaybackRateSupported = false;
  let nativePlaybackLoopSupported = false;
  let nativePlaybackStateSupported = false;
  let nativeGrant = null;
  let youtubeNavigationPending = false;
  let youtubeAdCaptureObserver = null;
  let youtubeAdHold = false;
  let nativePlaybackPending = null;
  let announcedVideoEncoder = null;
  let currentPlayerId = null;
  let currentCaptureId = null;
  let controlMediaId = null;
  // Correlation only, never an assignment or playback permission.
  let watchMediaKey = null;
  let controlMediaRevision = 0;
  let frameCallbackHandle = null;
  let trackProcessor = null;
  let trackReader = null;
  let processorRunning = false;
  let videoReaderFallbackMediaId = null;
  let videoEncoderRetryMediaId = null;
  let lastEncodedTimestampUs = null;
  let lastEncodeCadenceUs = null;
  let lastEncodeGapUs = null;
  let nextEncodeTimestampUs = null;
  let callbackClockIsMedia = null;
  let callbackSeekCompleted = false;
  // A count-only GOP can starve a newly attached viewer on low-FPS tabs.
  const MAX_KEYFRAME_GAP_MS = 2000;
  let framesSinceKeyframe = 0;
  let lastKeyframeAtMs = null;
  let lastDecoderConfigSig = null;
  let pendingDecoderConfig = null;
  let activeEncoderConfig = null;
  let statusTimer = null;
  let playbackTimer = null;
  let lastPlaybackPayload = null;
  let playbackListenersAttached = false;
  let reconnectTimer = null;
  let connectTimeoutTimer = null;
  let captureActive = false;
  let documentActive = true;
  let preparedCapture = null;
  let forceNextKeyframe = false;
  let suppressReconnect = false;
  let audioContext = null;
  let audioCaptureSourceNode = null;
  let audioSourceStream = null;
  let audioProcessorNode = null;
  let audioCaptureSinkNode = null;
  let audioTrackProcessor = null;
  let audioTrackReader = null;
  let audioTrackProcessorRunning = false;
  let audioReaderRestartUsed = false;
  let audioReaderHealth = null;
  let audioCaptureMode = null;
  let audioFallbackTimer = null;
  let lastAudioChunkWallMs = null;
  let audioElementNode = null;
  let audioElementOutputNode = null;
  let audioElementOutputConnected = false;
  let audioElementOutputElement = null;
  const audioElementNodeCache = new WeakMap();
  let captureStreamSupported = false;
  let lastVideoSrc = null;
  let lastVideoStream;
  let measuredFps = null;
  let measuredBitrate = null;
  let metricsWindowStartMs = null;
  let metricsWindowFrames = 0;
  let metricsWindowBytes = 0;
  let currentCodec = null;
  let currentResolution = null;

  // Listen for messages from background
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.type) {
      case 'PREPARE_CAPTURE': {
        const now = Date.now();
        const deadline = message.captureDeadlineMs;
        if (!Number.isSafeInteger(deadline) || deadline <= now || deadline > now + ASSIGN_CAPTURE_WAIT_MS) {
          sendResponse({ ok: false });
          return false;
        }
        const video = findVideo();
        preparedCapture = typeof message.captureId === 'string' && captureReady(video)
          ? { id: message.captureId, video, src: getVideoSrc(video), stream: video.srcObject,
              page: location.href, deadline, monotonicDeadline: performance.now() + (deadline - now) }
          : null;
        sendResponse({ ok: preparedCapture !== null, captureDeadlineMs: deadline });
        return false;
      }
      case 'START_CAPTURE': {
        const review = preparedCapture;
        if (!review || review.id !== message.captureId || review.deadline !== message.captureDeadlineMs) {
          sendResponse({ ok: false });
          return false;
        }
        // Consume one review even if the selected media has already changed
        // or the worker has already abandoned this exact attempt.
        preparedCapture = null;
        if (Date.now() >= review.deadline || performance.now() >= review.monotonicDeadline) {
          sendResponse({ ok: false });
          return false;
        }
        const video = findVideo();
        if (!captureReady(video) || video !== review.video || getVideoSrc(video) !== review.src
            || video.srcObject !== review.stream || location.href !== review.page) {
          sendResponse({ ok: false });
          return false;
        }
        const replacedCaptureId = currentCaptureId;
        captureActive = true;
        applyRuntimeSettings(message.settings);
        cleanup();
        currentPlayerId = message.playerId;
        currentCaptureId = message.captureId;
        // If opening this player's source throws before startup, do not
        // acknowledge it and withdraw the previous player's remote slot.
        const started = startCapture();
        if (!started) {
          captureActive = false;
          cleanup();
          currentCaptureId = null;
        }
        sendResponse({ ok: started, mediaId: started ? controlMediaId : null,
          ...(!started && replacedCaptureId ? { replacedCaptureId } : {}),
          ...(started && youtubeAdHold ? { waitingForAd: true } : {}) });
        return false;
      }
      case 'NATIVE_PLAYBACK_READY':
        sendResponse(nativeGrantReadiness(message));
        return false;
      case 'GRANT_NATIVE_PLAYBACK':
        sendResponse(setNativeGrant(message));
        return false;
      case 'CONTROL_CAPTURE':
        toolbarPlayback(message).then(sendResponse, () => sendResponse({ ok: false }));
        return true;
      case 'UPDATE_SETTINGS': {
        if (message.captureId !== currentCaptureId) return false;
        const before = { ...ENCODE };
        applyRuntimeSettings(message.settings);
        if (captureActive && currentPlayerId !== null) {
          if (!reconfigureCurrentCapture(before)) {
            cleanup(true, false);
            connectWebSocket();
            startCapture();
          }
        }
        sendResponse({ ok: true });
        return false;
      }
      case 'STOP_CAPTURE':
        if (typeof message.captureId !== 'string' || !message.captureId) return false;
        if (preparedCapture?.id === message.captureId) preparedCapture = null;
        if (message.captureId !== currentCaptureId) {
          // An exact cancellation can arrive before START or after retirement.
          // It is safe to acknowledge an already-inactive ID, without touching
          // an unrelated active capture or a newer prepare token.
          sendResponse({ ok: true });
          return false;
        }
        captureActive = false;
        currentCaptureId = null;
        cleanup();
        sendResponse({ ok: true });
        return false;
    }
  });

  // Page visibility alone does not revoke: another tab may be playing the
  // other deck. But a page leaving (including BFCache) ends its selection.
  window.addEventListener('pagehide', () => {
    documentActive = false;
    preparedCapture = null;
    if (!captureActive || currentPlayerId === null || !currentCaptureId) return;
    const playerId = currentPlayerId;
    const captureId = currentCaptureId;
    captureActive = false;
    currentCaptureId = null;
    cleanup();
    try {
      void Promise.resolve(chrome.runtime.sendMessage({
        type: 'STREAM_STATUS', playerId, captureId, status: 'document-hidden',
      })).catch(() => {});
    } catch {
      // The extension may already be detached; the local capture is closed.
    }
  });
  window.addEventListener('pageshow', () => {
    // Restoring the document does not restore capture or native consent.
    documentActive = true;
  });

  function isCurrentCapture(captureId) {
    return documentActive && captureActive && currentPlayerId !== null
      && typeof captureId === 'string' && captureId === currentCaptureId;
  }

  // --- Auto-recapture: MutationObserver ---
  let recaptureTimer = null;
  function cancelScheduledRecapture() {
    if (recaptureTimer === null) return;
    clearTimeout(recaptureTimer);
    recaptureTimer = null;
  }

  function scheduleRecapture() {
    const captureId = currentCaptureId;
    if (!isCurrentCapture(captureId) || youtubeNavigationPending || (youtubeAdHold && findVideo() === videoElement && youtubeAdShowing(findVideo()))) return;
    cancelScheduledRecapture();
    const timer = setTimeout(() => {
      if (recaptureTimer !== timer) return;
      recaptureTimer = null;
      if (!isCurrentCapture(captureId) || youtubeNavigationPending || (youtubeAdHold && findVideo() === videoElement && youtubeAdShowing(findVideo()))) return;
      if (youtubeAdHold && resumeCurrentMediaAfterAd()) return;
      console.log('[BrowserPort] Recapturing after video change');
      cleanup(true, true); // keepPlayerId = true, keepWebSocket = true
      startCapture();
    }, 500);
    recaptureTimer = timer;
  }

  const observer = new MutationObserver((mutations) => {
    if (!isCurrentCapture(currentCaptureId)) return;
    const changedVideoTree = mutations.some(mutation =>
      [...mutation.addedNodes, ...mutation.removedNodes].some(node =>
        node.nodeName === 'VIDEO' || node.querySelector?.('video')));
    // A recommendation/preview video elsewhere in the DOM is not a new
    // capture target. Retain the exact existing media, grant and Watches.
    // Removal also matters: the next selected video may already exist.
    if (changedVideoTree && !capturedVideoIsCurrent(videoElement)) scheduleRecapture();
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // --- YouTube SPA navigation ---
  document.addEventListener('yt-navigate-start', () => {
    if (!isYouTube()) return;
    youtubeNavigationPending = true;
    stopYouTubeAdCaptureObserver();
    preparedCapture = null;
    cancelScheduledRecapture();
    // YouTube may keep the old URL, video and MediaSource during a route
    // transition. Only a fresh binding can publish pictures and playhead.
    controlMediaId = null;
    watchMediaKey = null;
    retireVideoSource();
    retireAudioSource();
  });
  document.addEventListener('yt-navigate-finish', () => {
    if (isYouTube()) {
      youtubeNavigationPending = false;
      clearNativeGrant();
      retireAudioSource();
    }
    scheduleRecapture();
    consumePendingSearchRequest();
  });

  function toIntInRange(value, fallback, min, max) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return fallback;
    const floored = Math.floor(numeric);
    return Math.min(Math.max(floored, min), max);
  }

  function normalizeRuntimeSettings(input) {
    const source = input && typeof input === 'object' ? input : {};
    const wsUrl = typeof source.wsUrl === 'string' ? source.wsUrl.trim() : '';

    return {
      wsUrl: wsUrl || DEFAULT_SETTINGS.wsUrl,
      extensionRelay: source.extensionRelay === true,
      bitrate: toIntInRange(source.bitrate, DEFAULT_SETTINGS.bitrate, 100_000, 200_000_000),
      targetFps: toIntInRange(source.targetFps, DEFAULT_SETTINGS.targetFps, 1, 240),
      maxWidth: toIntInRange(source.maxWidth, DEFAULT_SETTINGS.maxWidth, 16, 7680),
      maxHeight: toIntInRange(source.maxHeight, DEFAULT_SETTINGS.maxHeight, 16, 4320),
      latencyMode: source.latencyMode === 'quality' ? 'quality' : 'realtime',
      hardwareAcceleration: ['prefer-hardware', 'prefer-software', 'no-preference']
        .includes(source.hardwareAcceleration)
        ? source.hardwareAcceleration
        : DEFAULT_SETTINGS.hardwareAcceleration,
      keyframeInterval: toIntInRange(
        source.keyframeInterval,
        DEFAULT_SETTINGS.keyframeInterval,
        1,
        600,
      ),
    };
  }

  function applyRuntimeSettings(input) {
    const settings = normalizeRuntimeSettings(input);
    CONFIG.WS_URL = settings.wsUrl;
    CONFIG.EXTENSION_RELAY = settings.extensionRelay;
    ENCODE.targetFps = settings.targetFps;
    ENCODE.bitrate = settings.bitrate;
    ENCODE.keyframeInterval = settings.keyframeInterval;
    ENCODE.hardwareAcceleration = settings.hardwareAcceleration;
    ENCODE.latencyMode = settings.latencyMode;
    ENCODE.maxWidth = settings.maxWidth;
    ENCODE.maxHeight = settings.maxHeight;
    return settings;
  }
  function reconfigureCurrentCapture(before) {
    // Saving transport settings used to stop captureStream tracks and
    // rebuild the WebAudio graph. On real Chrome a second capture of the
    // still-playing element can produce all-zero audio. Preserve the exact
    // current media and audio graph; do not retain any old socket grant.
    if (!controlMediaId || !capturedVideoIsCurrent(videoElement)
      || videoElement.ended || !encoder || encoder.state !== 'configured'
      || videoTrack?.readyState === 'ended' || audioTrack?.readyState === 'ended') return false;
    const encodingChanged = ['targetFps', 'bitrate', 'hardwareAcceleration', 'latencyMode', 'maxWidth', 'maxHeight']
      .some(key => before[key] !== ENCODE[key]);
    retireVideoSource();
    retireAudioSource();
    stopReconnectTimer();
    if (connectTimeoutTimer) { clearTimeout(connectTimeoutTimer); connectTimeoutTimer = null; }
    if (webSocket) {
      const old = webSocket;
      webSocket = null;
      suppressReconnect = true;
      old.onopen = null; old.onclose = null; old.onmessage = null; old.onerror = null;
      old.close();
    }
    if (encodingChanged) {
      // Only the video encoder needs a new configuration. Keep both
      // tracks and the established audio source, while fencing late chunks.
      stopTrackProcessor();
      cancelScheduledVideoFrame();
      const oldEncoder = encoder;
      encoder = null;
      oldEncoder.close();
      activeEncoderConfig = null; pendingDecoderConfig = null; lastDecoderConfigSig = null;
      if (videoTrack?.applyConstraints) videoTrack.applyConstraints({ frameRate: ENCODE.targetFps }).catch(() => {});
    } else {
      // Existing decoder configuration is sent on new socket open, with a
      // fresh keyframe and new scoped-watch generation after hello-ack.
      forceNextKeyframe = true;
    }
    connectWebSocket();
    return true;
  }

  window.addEventListener('popstate', () => {
    preparedCapture = null;
    clearNativeGrant();
    retireAudioSource();
    scheduleRecapture();
    consumePendingSearchRequest();
  });

  function findVideo() {
    return document.querySelector('video.html5-main-video')
      || document.querySelector('#movie_player video')
      || document.querySelector('video');
  }

  function getVideoSrc(video) {
    if (!video) return '';
    return video.currentSrc || video.src || '';
  }

  function getAudioContext() {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextCtor) return null;
    if (!audioContext) {
      audioContext = new AudioContextCtor();
    }
    return audioContext;
  }

  function ensureAudioContextRunning() {
    if (!audioContext) return;
    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => { });
    }
  }

  function attachElementAudioOutput(element) {
    if (!element) return null;
    const ctx = getAudioContext();
    if (!ctx) return null;

    let elementNode = audioElementNodeCache.get(element);
    if (!elementNode) {
      try {
        elementNode = ctx.createMediaElementSource(element);
        audioElementNodeCache.set(element, elementNode);
      } catch (err) {
        console.warn('[BrowserPort] Failed to bind element audio source:', err);
        return null;
      }
    }

    if (audioElementOutputElement !== element && audioElementOutputConnected) {
      try {
        if (audioElementNode && audioElementOutputNode) {
          audioElementNode.disconnect(audioElementOutputNode);
        }
        audioElementOutputNode.disconnect();
      } catch {
        // ignore
      }
      audioElementOutputConnected = false;
    }

    audioElementNode = elementNode;
    audioElementOutputElement = element;

    if (!audioElementOutputNode) {
      audioElementOutputNode = ctx.createGain();
    }

    if (!audioElementOutputConnected) {
      try {
        audioElementNode.connect(audioElementOutputNode);
        audioElementOutputNode.connect(ctx.destination);
        audioElementOutputConnected = true;
      } catch (err) {
        console.warn('[BrowserPort] Failed to connect element audio output:', err);
      }
    }

    ensureAudioContextRunning();
    return audioElementNode;
  }

  function ensureCaptureForPlayback(reason) {
    if (!captureActive || !currentPlayerId || youtubeNavigationPending || youtubeAdHold || youtubeAdShowing(videoElement)) return;
    if (!videoElement) {
      scheduleRecapture();
      return;
    }

    ensureAudioContextRunning();
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    }

    const trackEnded = videoTrack && videoTrack.readyState === 'ended';
    const streamTracks = mediaStream ? mediaStream.getVideoTracks() : [];
    const hasStreamTrack = streamTracks && streamTracks.length > 0;
    const needsStreamRecapture = captureStreamSupported && (!hasStreamTrack || trackEnded);

    if (needsStreamRecapture) {
      console.log('[BrowserPort] Recapturing for playback', reason);
      cleanup(true, true);
      startCapture();
      return;
    }

    if (!encoder || encoder.state === 'closed') {
      maybeStartEncoding();
      return;
    }

    if (videoTrack && 'MediaStreamTrackProcessor' in window) {
      if (controlMediaId && videoReaderFallbackMediaId === controlMediaId) {
        scheduleVideoFrame();
      } else if (!processorRunning) {
        startTrackProcessor();
      }
    } else if (frameCallbackHandle === null) {
      scheduleVideoFrame();
    }
  }

  function capturedVideoIsCurrent(video) {
    return documentActive && !youtubeNavigationPending && !youtubeAdHold && !youtubeAdShowing(video)
      && video && video === videoElement && findVideo() === video
      && getVideoSrc(video) === lastVideoSrc && video.srcObject === lastVideoStream;
  }

  async function toolbarPlayback({ action, time, rate, rateAllowed, captureId, mediaId, pageUrl }, valid = () => true) {
    const video = videoElement;
    const current = () => valid() && captureActive && capturedVideoIsCurrent(video)
      && pageUrl === location.href
      && captureId === currentCaptureId && mediaId && mediaId === controlMediaId;
    if (!current()) return { ok: false };
    if (action === 'play') {
      await video.play();
    } else if (action === 'pause') {
      video.pause();
    } else if (action === 'seek') {
      if (!Number.isFinite(time) || time < 0 || time > 604800 || !Number.isFinite(video.duration)
          || time > video.duration) return { ok: false, notSeekable: true };
      const ranges = video.seekable;
      let seekable = false;
      for (let i = 0; i < ranges.length; i++) {
        if (time >= ranges.start(i) && time <= ranges.end(i)) {
          seekable = true;
          break;
        }
      }
      if (!seekable) return { ok: false, notSeekable: true };
      video.currentTime = time;
    } else if (action === 'rate') {
      if (rateAllowed !== true || !nativePlaybackRateSupported || !Number.isFinite(rate)
          || rate < 0.5 || rate > 2 || video.seeking || video.ended) return { ok: false };
      if (Math.abs(video.playbackRate - rate) > 0.0001) {
        // Retire the fixed-rate PCM source before changing the element,
        // not only on the later asynchronous ratechange event.
        retireAudioSource('playback-rate-command');
        if (audioReaderHealth) audioReaderHealth.progress = null;
        video.playbackRate = rate;
      }
      if (!Number.isFinite(video.playbackRate) || Math.abs(video.playbackRate - rate) > 0.001) {
        return { ok: false };
      }
    } else {
      return { ok: false };
    }
    if (!current()) return { ok: false };
    reportPlayback(true);
    return { ok: true };
  }

  function isYouTube() {
    try {
      const host = new URL(location.href).hostname;
      return host === 'youtube.com' || host.endsWith('.youtube.com');
    } catch {
      return false;
    }
  }

  function youtubeAdClass(classes) {
    return typeof classes === 'string'
      && classes.split(/\s+/).some(c => c === 'ad-showing' || c === 'ad-interrupting');
  }

  function youtubeControlPlayer(video) {
    return video?.closest?.('#movie_player') ?? null;
  }

  function youtubeAdShowing(video) {
    return isYouTube() && youtubeAdClass(youtubeControlPlayer(video)?.getAttribute?.('class'));
  }

  function stopYouTubeAdCaptureObserver() {
    youtubeAdCaptureObserver?.disconnect();
    youtubeAdCaptureObserver = null;
    youtubeAdHold = false;
  }

  // Ads can reuse the same video element, URL and MediaSource. A captured
  // audio track can stay silent after the ad even though video is valid.
  // Do not send the ad or retain any control permission: wait for the
  // class to clear and bind a fresh capture of the now-playing content.
  function observeYouTubeAdCapture(video, captureId) {
    stopYouTubeAdCaptureObserver();
    const player = isYouTube() ? youtubeControlPlayer(video) : null;
    if (!player) return;
    const page = location.href;
    youtubeAdHold = youtubeAdShowing(video);
    if (youtubeAdHold) console.log('[BrowserPort] Waiting for YouTube ad to end');
    const observer = new MutationObserver(records => {
      if (youtubeAdCaptureObserver !== observer || !isCurrentCapture(captureId)
        || youtubeNavigationPending || videoElement !== video || location.href !== page) return;
      const showing = youtubeAdShowing(video);
      const crossed = records.some(record => youtubeAdClass(record.oldValue));
      if (!showing && !crossed && !youtubeAdHold) return;
      if (!youtubeAdHold) {
        youtubeAdHold = true;
        console.log('[BrowserPort] YouTube ad boundary: retiring capture');
        controlMediaId = null;
        watchMediaKey = null;
        retireVideoSource();
        stopTrackProcessor();
        // The current stream/graph may survive a mid-roll. Stopping and
        // recapturing a still-playing element can starve the new audio
        // track on real Chrome. Suppress every outgoing ad packet, but
        // keep the live graph until the exact post-ad source is checked.
        retireAudioSource();
        if (audioFallbackTimer) {
          clearTimeout(audioFallbackTimer);
          audioFallbackTimer = null;
        }
        cancelScheduledVideoFrame();
        const old = encoder;
        encoder = null;
        if (old && old.state !== 'closed') old.close();
        reportStatus('waiting-ad');
      }
      if (showing) cancelScheduledRecapture();
      else if (recaptureTimer === null) {
        console.log('[BrowserPort] YouTube ad ended: binding fresh content');
        scheduleRecapture();
      }
    });
    youtubeAdCaptureObserver = observer;
    observer.observe(player, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
  }

  function bindFreshWatchMedia() {
    controlMediaId = String(++controlMediaRevision);
    try { watchMediaKey = globalThis.crypto?.randomUUID?.() ?? null; }
    catch { watchMediaKey = null; }
  }

  function resumeCurrentMediaAfterAd() {
    const video = findVideo();
    // Initial pre-roll has no tracks. Changes in video/source, ended
    // tracks or a replaced audio track require the ordinary fresh bind.
    if (!youtubeAdHold || !video || video !== videoElement || youtubeAdShowing(video)
      || video.readyState < 2 || video.ended || scopedAudioCapturePage !== location.href
      || getVideoSrc(video) !== lastVideoSrc || video.srcObject !== lastVideoStream
      || !mediaStream || !videoTrack || videoTrack.readyState === 'ended'
      || !mediaStream.getVideoTracks().includes(videoTrack)
      || (mediaStream.getAudioTracks()[0] ?? null) !== audioTrack
      || audioTrack?.readyState === 'ended' || !capturedAudioTracksCurrent()) return false;
    console.log('[BrowserPort] YouTube ad ended: reusing live media graph');
    youtubeAdHold = false;
    bindFreshWatchMedia();
    retireAudioSource();
    forceNextKeyframe = true;
    startPlaybackReporter();
    if (audioCaptureMode === 'track') {
      lastAudioChunkWallMs = performance.now();
      scheduleAudioFallbackCheck();
    }
    connectWebSocket();
    maybeStartEncoding();
    return true;
  }

  function youtubeControlBlocked(player) {
    return youtubeNavigationPending || !player || youtubeAdClass(player.getAttribute('class'));
  }

  function observeYouTubeGrant(grant) {
    // Watch only the exact player, only during opt-in. The old class value
    // also catches an ad that entered and left between observer callbacks.
    const observer = new MutationObserver(records => {
      if (nativeGrant !== grant) return;
      if (!isNativeGrantCurrent(grant) || records.some(record => youtubeAdClass(record.oldValue))) {
        clearNativeGrant();
      }
    });
    observer.observe(grant.youtubePlayer, {
      attributes: true, attributeFilter: ['class'], attributeOldValue: true,
    });
    grant.observer = observer;
  }

  function isNativeGrantCurrent(grant) {
    return grant && grant === nativeGrant && nativePlaybackSupported
      && (!grant.rateAllowed || nativePlaybackRateSupported)
      && (!grant.loopAllowed || nativePlaybackLoopSupported)
      && grant.socket === webSocket && webSocket?.readyState === WebSocket.OPEN
      && announcedVideoEncoder && captureActive && capturedVideoIsCurrent(grant.video)
      && grant.src === lastVideoSrc && grant.stream === lastVideoStream
      && grant.pageUrl === location.href && grant.captureId === currentCaptureId
      && grant.mediaId === controlMediaId
      && (!grant.youtubePlayer || (grant.youtubePlayer === youtubeControlPlayer(grant.video)
        && !youtubeControlBlocked(grant.youtubePlayer)));
  }

  // The loop attribute is element-local and may outlive its media URL.
  // Undo only our own unchanged attribute on this exact element, never
  // touch a replacement element and never override an outside mutation.
  function takeLoopChange(grant) {
    const change = grant.loopChange;
    grant.loopChange = null;
    if (!change) return null;
    const changed = (change.observer.takeRecords?.() ?? []).length > 0;
    change.observer.disconnect?.();
    return !changed && grant.video.loop === change.applied ? change : null;
  }

  function applyNativeLoop(grant, desired) {
    if (!isNativeGrantCurrent(grant) || !grant.loopAllowed || !nativePlaybackLoopSupported
      || typeof desired !== 'boolean' || typeof grant.video.loop !== 'boolean') return false;
    const video = grant.video;
    const previous = takeLoopChange(grant);
    const original = previous ? previous.original : video.loop;
    if (video.loop !== desired) video.loop = desired;
    if (video.loop !== desired) return false;
    if (desired !== original) {
      const change = { original, applied: desired, observer: null };
      try {
        change.observer = new MutationObserver(() => {
          if (grant.loopChange === change) {
            // Any later mutation is outside our synchronous write. Let
            // the site or operator own the attribute from now on.
            grant.loopChange = null;
            change.observer.disconnect();
          }
        });
        change.observer.observe(video, { attributes: true, attributeFilter: ['loop'] });
        grant.loopChange = change;
      } catch {
        if (video.loop === desired) video.loop = original;
        return false;
      }
    }
    return true;
  }

  function clearNativeGrant() {
    if (!nativeGrant) return;
    const old = nativeGrant;
    nativeGrant = null;
    old.observer?.disconnect();
    const change = takeLoopChange(old);
    if (change) {
      try { old.video.loop = change.original; } catch { /* still revoke the exact grant */ }
    }
    sendJsonMessage({ type: 'video-control-grant-v1', playerId: currentPlayerId, token: null });
  }

  function isNativeRelayUrl() {
    try {
      const url = new URL(CONFIG.WS_URL);
      return url.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
    } catch {
      return false;
    }
  }

  function nativeGrantReadiness({ captureId, mediaId, pageUrl, initialAssignmentDeadlineMs }) {
    const withinDeadline = initialAssignmentDeadlineMs === undefined
      || (Number.isSafeInteger(initialAssignmentDeadlineMs)
        && initialAssignmentDeadlineMs > Date.now()
        && initialAssignmentDeadlineMs <= Date.now() + 5000);
    const current = withinDeadline && captureActive && captureId === currentCaptureId
      && mediaId === controlMediaId && !!controlMediaId && pageUrl === location.href
      && isNativeRelayUrl() && capturedVideoIsCurrent(videoElement)
      && (!isYouTube() || !youtubeControlBlocked(youtubeControlPlayer(videoElement)));
    return {
      current,
      ready: current && nativePlaybackSupported && !!announcedVideoEncoder
        && !!webSocket && webSocket.readyState === WebSocket.OPEN,
    };
  }

  function setNativeGrant({ captureId, mediaId, pageUrl, allow, allowRate, allowLoop,
    initialAssignmentDeadlineMs, assignmentGrantRequest }) {
    if (!captureActive || captureId !== currentCaptureId || mediaId !== controlMediaId
      || !controlMediaId || pageUrl !== location.href) return { ok: false };
    if (assignmentGrantRequest !== undefined
      && (typeof assignmentGrantRequest !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assignmentGrantRequest))) return { ok: false };
    if (allow === false) {
      // A late, targeted cleanup of a combined assignment must never
      // clear a subsequent manually reviewed permission.
      if (assignmentGrantRequest === undefined || nativeGrant?.assignmentGrantRequest === assignmentGrantRequest) clearNativeGrant();
      return { ok: true };
    }
    if (assignmentGrantRequest !== undefined && (initialAssignmentDeadlineMs === undefined || allowRate === true || allowLoop === true)) return { ok: false };
    if (allowRate !== undefined && typeof allowRate !== 'boolean') return { ok: false };
    if (allowRate === true && !nativePlaybackRateSupported) return { ok: false };
    if (allowLoop !== undefined && typeof allowLoop !== 'boolean') return { ok: false };
    if (allowLoop === true && !nativePlaybackLoopSupported) return { ok: false };
    if (allow !== true || !nativeGrantReadiness({captureId,mediaId,pageUrl,initialAssignmentDeadlineMs}).ready) return { ok: false };
    const youtube = isYouTube();
    const youtubePlayer = youtube ? youtubeControlPlayer(videoElement) : null;
    if (youtube && youtubeControlBlocked(youtubePlayer)) return { ok: false };
    clearNativeGrant();
    nativeGrant = { token: crypto.randomUUID(), socket: webSocket, video: videoElement,
      src: lastVideoSrc, stream: lastVideoStream, captureId, mediaId, pageUrl, youtubePlayer,
      rateAllowed: allowRate === true, loopAllowed: allowLoop === true, assignmentGrantRequest, seekEpoch: 0 };
    if (youtubePlayer) observeYouTubeGrant(nativeGrant);
    sendJsonMessage({ type: 'video-control-grant-v1', playerId: currentPlayerId, token: nativeGrant.token,
      ...(nativeGrant.rateAllowed ? {rateAllowed:true} : {}),
      ...(nativeGrant.loopAllowed ? {loopAllowed:true} : {}) });
    reportNativePlaybackState(true);
    return { ok: true };
  }

  async function receiveNativePlayback(message, socket) {
    const grant = nativeGrant;
    const current = () => isNativeGrantCurrent(grant) && socket === grant.socket
      && message.playerId === currentPlayerId && message.token === grant.token;
    if (socket !== webSocket || !/^\d{1,20}$/.test(message.requestId ?? '')
      || !Number.isSafeInteger(message.expiresMs) || message.expiresMs <= Date.now()
      || message.expiresMs > Date.now() + 2500 || !current() || nativePlaybackPending === grant
      || !['play', 'pause', 'seek', 'rate', 'loop'].includes(message.action)
      || (message.action === 'rate' && (!grant.rateAllowed || !nativePlaybackRateSupported
        || message.time !== undefined || !Number.isFinite(message.rate) || message.rate < 0.5 || message.rate > 2))
      || (message.action !== 'rate' && message.rate !== undefined)
      || (message.action === 'loop' && (!grant.loopAllowed || !nativePlaybackLoopSupported
        || message.time !== undefined || typeof message.loop !== 'boolean'))
      || (message.action !== 'loop' && message.loop !== undefined)) return;
    const guardedPlay = message.action === 'play'
      && message.expectedPausedPositionCs !== undefined && message.expectedSeekEpoch !== undefined;
    if ((message.expectedPausedPositionCs !== undefined && !guardedPlay)
      || (message.expectedSeekEpoch !== undefined
        && ((!guardedPlay && !['seek', 'rate'].includes(message.action))
          || !Number.isSafeInteger(message.expectedSeekEpoch)
          || message.expectedSeekEpoch !== grant.seekEpoch
          || grant.video.seeking || grant.video.ended))
      || (guardedPlay && (message.time !== undefined
        || !Number.isSafeInteger(message.expectedPausedPositionCs)
        || message.expectedPausedPositionCs < 0 || message.expectedPausedPositionCs > 60480000
        || !grant.video.paused || !Number.isFinite(grant.video.playbackRate)
        || Math.abs(grant.video.playbackRate - 1) > 0.000001
        || !Number.isFinite(grant.video.currentTime) || !Number.isFinite(grant.video.duration)
        || grant.video.currentTime < 0 || grant.video.currentTime >= grant.video.duration
        || Math.round(grant.video.currentTime * 100) !== message.expectedPausedPositionCs))) {
      sendJsonMessage({ type: 'video-control-result-v1', playerId: currentPlayerId,
        token: grant.token, requestId: message.requestId, status: 'rejected' });
      return;
    }
    nativePlaybackPending = grant;
    let result;
    try {
      result = message.action === 'loop'
        ? { ok: current() && message.expiresMs > Date.now() && applyNativeLoop(grant, message.loop) }
        : await toolbarPlayback({ ...grant, action: message.action, time: message.time, rate: message.rate },
          () => current() && message.expiresMs > Date.now());
    } catch {
      result = { ok: false };
    } finally {
      if (nativePlaybackPending === grant) nativePlaybackPending = null;
    }
    if (!current() || message.expiresMs <= Date.now()) return;
    sendJsonMessage({ type: 'video-control-result-v1', playerId: currentPlayerId,
      token: grant.token, requestId: message.requestId,
      status: result.ok ? 'accepted' : result.notSeekable ? 'not-seekable' : 'rejected' });
    // The agent cleared its last sample at dispatch. Publish only after the
    // result, with seeking/ended flags intact; acceptance isn't completion.
    reportNativePlaybackState(true);
  }

  function captureReady(video) {
    return Boolean(documentActive && !youtubeNavigationPending
      && video && video.readyState >= 2 && !video.error);
  }

  function startCapture() {
    const captureId = currentCaptureId;
    if (!isCurrentCapture(captureId) || youtubeNavigationPending) return false;
    try {
      const video = findVideo();
      if (!video) {
        console.log('[BrowserPort] Waiting for video element');
        scheduleRecapture();
        return false;
      }
      if (video.readyState < 2) {
        // Wait for video to be ready
        video.addEventListener('loadeddata', () => {
          if (isCurrentCapture(captureId) && findVideo() === video && videoElement !== video) startCapture();
        }, { once: true });
        return false;
      }

      if (videoElement !== video) {
        detachVideoListeners();
        stopPlaybackReporter();
      }
      videoElement = video;
      captureStreamSupported = typeof video.captureStream === 'function';
      lastVideoSrc = getVideoSrc(video);
      lastVideoStream = video.srcObject;
      scopedAudioCapturePage = location.href;
      audioTrack = null;
      attachVideoListeners(videoElement);
      observeYouTubeAdCapture(video, captureId);
      startStatusReporter();
      if (youtubeAdHold) {
        // The assignment is reserved but no ad streams or grants exist.
        reportStatus('waiting-ad');
        return true;
      }
      if (captureStreamSupported) {
        mediaStream = video.captureStream?.(ENCODE.targetFps) || video.captureStream();
        const sourceStream = mediaStream;
        bindCapturedAudioTracks(sourceStream, video, captureId);
        const tracks = mediaStream.getVideoTracks();
        if (!tracks.length) {
          throw new Error('キャプチャしたストリームに映像トラックがありません');
        }
        const sourceTrack = tracks[0];
        videoTrack = sourceTrack;
        sourceTrack.onended = () => {
          // A queued event can arrive after a recapture of the same player.
          if (!isCurrentCapture(captureId) || mediaStream !== sourceStream || videoTrack !== sourceTrack) return;
          console.log('[BrowserPort] Video track ended');
          reportStatus('ended');
          scheduleRecapture();
        };
        if (sourceTrack.applyConstraints) {
          sourceTrack.applyConstraints({ frameRate: ENCODE.targetFps }).catch(() => { });
        }
      } else {
        console.warn('[BrowserPort] captureStream is not supported; falling back to DOM frames');
      }
      startAudioCapture();
      console.log('[BrowserPort] Video element ready', {
        playerId: currentPlayerId,
        videoWidth: video.videoWidth,
        videoHeight: video.videoHeight,
      });

      connectWebSocket();
      maybeStartEncoding();
      // Independent opaque identity for the concrete media revision.
      bindFreshWatchMedia();
      startPlaybackReporter();
      return true;
    } catch (err) {
      console.error('[BrowserPort] Failed to capture:', err);
      reportStatus('error', err.message);
      return false;
    }
  }

  // Only a bounded watch-page hint from the already captured page.
  // This does not identify the decoded content or establish audio alignment.
  function canonicalYoutubePageVideoId(page) {
    if (typeof page !== 'string') return null;
    try {
      const url = new URL(page);
      if (!['https://www.youtube.com', 'https://youtube.com', 'https://m.youtube.com'].includes(url.origin)
        || url.username || url.password || url.pathname !== '/watch') return null;
      const ids = url.searchParams.getAll('v');
      return ids.length === 1 && ids[0].length === 11 && /^[A-Za-z0-9_-]{11}$/.test(ids[0]) ? ids[0] : null;
    } catch { return null; }
  }

  function currentYoutubePageVideoId() {
    return scopedAudioCapturePage === location.href
      ? canonicalYoutubePageVideoId(scopedAudioCapturePage) : null;
  }

  // A same-document history change can arrive without a YouTube event or a
  // resource replacement. Never keep the previous page ID attached to an
  // active Watch after observing a different (or invalid) watch-page ID.
  // Query/fragment edits that preserve the exact ID keep the picture alive.
  function retireChangedYoutubePage() {
    if (!captureActive || !currentPlayerId || !scopedAudioCapturePage
      || scopedAudioCapturePage === location.href) return false;
    const previous = canonicalYoutubePageVideoId(scopedAudioCapturePage);
    if (!previous || previous === canonicalYoutubePageVideoId(location.href)) return false;
    controlMediaId = null;
    watchMediaKey = null;
    retireVideoSource();
    retireAudioSource('youtube-page-changed');
    if (!recaptureTimer) scheduleRecapture();
    return true;
  }

  function announceVideoSource() {
    if (retireChangedYoutubePage()) return;
    if (!currentPlayerId || !captureActive || !videoWatchSupported || !controlMediaId
      || !capturedVideoIsCurrent(videoElement)
      || !webSocket || webSocket.readyState !== WebSocket.OPEN
      || !encoder || encoder.state !== 'configured' || announcedVideoEncoder === encoder) return;
    const youtubePageVideoId = currentYoutubePageVideoId();
    webSocket.send(JSON.stringify({
      type: 'video-source-v1', playerId: currentPlayerId, state: 'start',
      ...(watchMediaKey ? { mediaKey: watchMediaKey } : {}),
      ...(youtubePageVideoId ? { youtubePageVideoId } : {}),
      title: typeof document.title === 'string' ? document.title.slice(0, 96) : '',
    }));
    announcedVideoEncoder = encoder;
    // The announcement can follow the first encode if the Agent handshake was
    // still in flight. Give newly scoped viewers an independently decodable AU.
    forceNextKeyframe = true;
  }

  function retireVideoSource() {
    clearNativeGrant();
    if (!announcedVideoEncoder) return;
    announcedVideoEncoder = null;
    if (webSocket?.readyState === WebSocket.OPEN && currentPlayerId) {
      webSocket.send(JSON.stringify({
        type: 'video-source-v1', playerId: currentPlayerId, state: 'stop',
      }));
    }
  }


  // Chrome Port messages use JSON serialization. Track unacknowledged
  // bytes as well as the worker's own socket buffer; a blocked worker
  // must not accumulate an unbounded queue of encoded images.
  function openExtensionRelay(captureId) {
    const limit = 8 * 1024 * 1024;
    const port = chrome.runtime.connect({ name: 'browserport-local-relay-v1:' + captureId });
    const pending = new Map();
    let outstanding = 0;
    let sequence = 0;
    let lastAck = 0;
    const socket = {
      readyState: WebSocket.CONNECTING,
      onopen: null, onmessage: null, onclose: null, onerror: null,
      close: () => finish(true, 'local-close'),
      send(value) {
        if (socket.readyState !== WebSocket.OPEN) return;
        let data, kind;
        if (typeof value === 'string') {
          data = value;
          kind = 'text';
        } else {
          const bytes = value instanceof ArrayBuffer ? new Uint8Array(value)
            : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : null;
          if (!bytes) { finish(true, 'invalid-binary'); return; }
          const encodedSize = 4 * Math.ceil(bytes.byteLength / 3);
          if (encodedSize > limit) { finish(true, 'packet-too-large'); return; }
          // Check the exact base64 cost before encoding. If the relay is
          // already full, do not allocate/copy another multi-MiB string.
          if (outstanding + encodedSize + 64 > limit || pending.size >= 256) {
            finish(true, 'content-queue-limit');
            return;
          }
          try {
            // Modern Chromium can encode the exact typed-array view directly,
            // avoiding intermediate JS strings and per-chunk spread calls.
            // Chrome 116+ still uses the bounded legacy path if unavailable.
            if (typeof bytes.toBase64 === 'function') {
              // Some early implementations ignored byteOffset. A nonzero
              // offset must never expose bytes preceding the supplied view.
              // Normal complete encoded packets already start at offset 0.
              data = (bytes.byteOffset === 0 ? bytes : bytes.slice()).toBase64();
            } else {
              let raw = '';
              for (let i = 0; i < bytes.length; i += 8192) {
                raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
              }
              data = btoa(raw);
            }
          } catch { finish(true, 'base64-failed'); return; }
          kind = 'binary';
        }
        const size = data.length * (kind === 'text' ? 4 : 1) + 64;
        if (outstanding + size > limit || pending.size >= 256) { finish(true, 'content-queue-limit'); return; }
        const seq = ++sequence;
        pending.set(seq, size);
        outstanding += size;
        try { port.postMessage({ kind, data, seq }); } catch { finish(true, 'port-send-failed'); }
      },
    };
    function finish(disconnect, reason) {
      if (socket.readyState === WebSocket.CLOSED) return;
      socket.readyState = WebSocket.CLOSED;
      // Closed categories only; never log data, URL, token, player or
      // media identifiers. One notification per relay lifetime.
      console.debug?.('[BrowserPort] Content relay closed:', reason);
      pending.clear();
      outstanding = 0;
      if (disconnect) { try { port.disconnect(); } catch {} }
      // Match the asynchronous native WebSocket close event, even when
      // a send hits the queue cap inside an encoder callback.
      Promise.resolve().then(() => socket.onclose?.());
    }
    port.onDisconnect.addListener(() => finish(false, 'port-disconnected'));
    port.onMessage.addListener(message => {
      if (socket.readyState === WebSocket.CLOSED) return;
      if (message?.kind === 'open' && socket.readyState === WebSocket.CONNECTING) {
        socket.readyState = WebSocket.OPEN;
        socket.onopen?.();
      } else if (message?.kind === 'ack' && socket.readyState === WebSocket.OPEN
        && message.seq === lastAck + 1 && pending.has(message.seq)) {
        outstanding -= pending.get(message.seq);
        pending.delete(message.seq);
        lastAck = message.seq;
      } else if (message?.kind === 'message' && socket.readyState === WebSocket.OPEN
        && typeof message.data === 'string') {
        socket.onmessage?.({ data: message.data });
      } else {
        finish(true, 'unexpected-port-message');
      }
    });
    return socket;
  }

  function connectWebSocket() {
    if (!shouldReconnect()) {
      return;
    }
    if (webSocket && (webSocket.readyState === WebSocket.OPEN
      || webSocket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    suppressReconnect = false;
    videoWatchSupported = false;
    retireAudioSource();
    audioWatchSupported = false;
    nativePlaybackSupported = false;
    nativePlaybackRateSupported = false;
    nativePlaybackLoopSupported = false;
    nativePlaybackStateSupported = false;
    clearNativeGrant();
    announcedVideoEncoder = null;
    const captureId = currentCaptureId;
    let socket;
    try {
      socket = CONFIG.EXTENSION_RELAY
        ? openExtensionRelay(captureId) : new WebSocket(CONFIG.WS_URL);
    } catch {
      reportStatus('error', 'レシーバーへの接続を開始できません。');
      scheduleReconnect();
      return;
    }
    webSocket = socket;
    socket.binaryType = 'arraybuffer';
    const current = () => socket === webSocket && isCurrentCapture(captureId);

    if (connectTimeoutTimer) clearTimeout(connectTimeoutTimer);
    connectTimeoutTimer = setTimeout(() => {
      if (!current()) return;
      connectTimeoutTimer = null;
      if (socket.readyState === WebSocket.CONNECTING) {
        // Retire before closing so late events from this attempt cannot
        // register a player or interfere with the next socket.
        webSocket = null;
        socket.close();
        reportStatus('error', 'レシーバーへの接続がタイムアウトしました。再接続を試みます。');
        scheduleReconnect();
      }
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => {
      if (!current()) return;
      if (connectTimeoutTimer) {
        clearTimeout(connectTimeoutTimer);
        connectTimeoutTimer = null;
      }
      console.log('[BrowserPort] WebSocket connected, registering player', currentPlayerId);
      socket.send(JSON.stringify({
        type: 'hello',
        role: 'browser-port-extension',
        protocolVersion: 1,
        capabilities: {
          source: 'browser-port-extension',
        },
      }));
      socket.send(JSON.stringify({
        type: 'register',
        playerId: currentPlayerId,
      }));
      stopReconnectTimer();
      // This relay connection has not seen the old one's playhead. In
      // particular a paused tab may never pass the normal change filter.
      reportPlayback(true);
      forceNextKeyframe = true;
      maybeStartEncoding();
    };

    socket.onmessage = (event) => {
      if (!current()) return;
      const message = safeJsonParse(event.data);
      if (!message) return;
      if (message.type === 'tier-info') {
        console.log('[BrowserPort] BrowserPort info:', message);
      } else if (message.type === 'hello-ack') {
        console.log('[BrowserPort] BrowserPort hello acknowledged:', message);
        videoWatchSupported = message.capabilities?.videoWatchV1 === true;
        audioWatchSupported = message.capabilities?.audioWatchV1 === true && isNativeRelayUrl();
        nativePlaybackSupported = message.capabilities?.videoControlV1 === true;
        nativePlaybackRateSupported = nativePlaybackSupported && message.capabilities?.videoControlRateV1 === true;
        nativePlaybackLoopSupported = nativePlaybackSupported && message.capabilities?.videoControlLoopV1 === true;
        nativePlaybackStateSupported = message.capabilities?.videoControlStateV1 === true;
        announceVideoSource();
      } else if (message.type === 'video-control-command-v1') {
        void receiveNativePlayback(message, socket);
      } else if (message.type === 'search') {
        handleSearch(message);
      } else if (message.type === 'control') {
        handleControl(message);
      }
    };

    socket.onclose = () => {
      if (!current()) return;
      clearNativeGrant();
      retireAudioSource();
      audioWatchSupported = false;
      console.log('[BrowserPort] WebSocket closed');
      if (connectTimeoutTimer) {
        clearTimeout(connectTimeoutTimer);
        connectTimeoutTimer = null;
      }
      if (!suppressReconnect) {
        reportStatus('error', 'レシーバーとの接続が切れました。再接続を試みます。');
        scheduleReconnect();
      }
    };

    socket.onerror = (err) => {
      if (!current()) return;
      console.error('[BrowserPort] WebSocket error:', err);
      if (connectTimeoutTimer && socket.readyState !== WebSocket.CONNECTING) {
        clearTimeout(connectTimeoutTimer);
        connectTimeoutTimer = null;
      }
      if (!suppressReconnect) {
        reportStatus('error', 'レシーバーに接続できません。起動しているか確認してください。');
        scheduleReconnect();
      }
    };
  }

  function maybeStartEncoding() {
    if (!videoElement || youtubeAdHold || youtubeAdShowing(videoElement) || !webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    startAudioCapture();
    if (encoder && encoder.state !== 'closed') {
      sendDecoderConfig();
      forceNextKeyframe = true;
      reportStatus('capturing');
      return;
    }
    startEncoding().catch((err) => {
      console.error('[BrowserPort] Failed to start encoder:', err);
      reportStatus('error', err.message);
    });
  }

  function handleSearch(message) {
    const query = typeof message.query === 'string' ? message.query.trim() : '';
    if (!query) return;
    const autoSelectTop = !!message.autoSelectTop;
    const maxResults = Number.isFinite(Number(message.maxResults))
      ? Math.max(1, Math.min(10, Number(message.maxResults)))
      : 5;
    const pending = {
      query,
      autoSelectTop,
      maxResults,
      requestedAt: Date.now(),
    };
    try {
      sessionStorage.setItem(PENDING_SEARCH_KEY, JSON.stringify(pending));
    } catch {
      // ignore
    }
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
    if (window.location.href !== url) {
      window.location.assign(url);
      return;
    }
    processSearchRequest(pending);
  }

  function consumePendingSearchRequest() {
    let raw = null;
    try {
      raw = sessionStorage.getItem(PENDING_SEARCH_KEY);
    } catch {
      raw = null;
    }
    if (!raw) return;
    let pending = null;
    try {
      pending = JSON.parse(raw);
    } catch {
      pending = null;
    }
    if (!pending || typeof pending.query !== 'string' || !pending.query.trim()) {
      try {
        sessionStorage.removeItem(PENDING_SEARCH_KEY);
      } catch {
        // ignore
      }
      return;
    }
    processSearchRequest(pending);
  }

  function processSearchRequest(pending) {
    const deadline = Date.now() + 20_000;
    const waitAndCollect = () => {
      const results = collectSearchResults(pending.maxResults);
      if (results.length === 0 && Date.now() < deadline) {
        setTimeout(waitAndCollect, 350);
        return;
      }
      sendSearchResults(pending.query, results);
      if (pending.autoSelectTop && results.length > 0) {
        selectTopResult(results[0], pending.query);
      }
      try {
        sessionStorage.removeItem(PENDING_SEARCH_KEY);
      } catch {
        // ignore
      }
    };
    waitAndCollect();
  }

  function collectSearchResults(maxResults) {
    const nodes = Array.from(document.querySelectorAll('ytd-video-renderer a#video-title[href]'));
    const results = [];
    for (const node of nodes) {
      const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : '';
      if (!href || !href.startsWith('/watch')) continue;
      const title = (node.textContent || '').trim();
      const url = `https://www.youtube.com${href}`;
      results.push({ title, url });
      if (results.length >= maxResults) break;
    }
    return results;
  }

  function selectTopResult(topResult, query) {
    if (!topResult || typeof topResult.url !== 'string') return;
    sendJsonMessage({
      type: 'search-selected',
      playerId: currentPlayerId,
      query,
      selected: topResult,
    });
    window.location.assign(topResult.url);
  }

  function sendSearchResults(query, results) {
    sendJsonMessage({
      type: 'search-results',
      playerId: currentPlayerId,
      query,
      results,
    });
  }

  function handleControl(message) {
    if (!videoElement) {
      scheduleRecapture();
      return;
    }
    const action = message.action;
    if (action === 'play') {
      videoElement.play().catch(() => { });
      reportPlayback(true);
      return;
    }
    if (action === 'pause') {
      videoElement.pause();
      reportPlayback(true);
      return;
    }
    if (action === 'toggle') {
      if (videoElement.paused) {
        videoElement.play().catch(() => { });
      } else {
        videoElement.pause();
      }
      reportPlayback(true);
      return;
    }
    if (action === 'seek') {
      const time = Number(message.time);
      if (!Number.isFinite(time)) return;
      const duration = Number.isFinite(videoElement.duration) ? videoElement.duration : null;
      if (duration !== null) {
        videoElement.currentTime = Math.min(Math.max(time, 0), duration);
      } else {
        videoElement.currentTime = Math.max(time, 0);
      }
      reportPlayback(true);
      return;
    }
    if (action === 'sync') {
      reportPlayback(true);
    }
  }

  async function startEncoding(retryGuard = null) {
    if (!videoElement) return;
    if (!('VideoEncoder' in window)) {
      throw new Error('このブラウザはWebCodecsに対応していません');
    }

    const video = videoElement;
    const player = currentPlayerId;
    const capture = currentCaptureId;
    const media = controlMediaId;
    const track = videoTrack;
    let configured = false;
    const current = () => encoder === instance && videoElement === video
      && player === currentPlayerId && capture === currentCaptureId && !youtubeAdHold && !youtubeAdShowing(video);
    const instance = new VideoEncoder({
      output: (chunk, metadata) => {
        if (current() && instance.state !== 'closed') handleEncodedChunk(chunk, metadata);
      },
      error: (err) => {
        if (!current()) return;
        console.error('[BrowserPort] Encoder error:', err);
        recoverFailedVideoEncoder(instance, video, track, capture, media, configured);
      },
    });
    encoder = instance;

    let config;
    try {
      const eligible = () => current() && (!retryGuard || retryGuard());
      config = await selectEncoderConfig(video, eligible);
      if (!current()) return;
      if (retryGuard && !eligible()) {
        resetFailedVideoEncoder(instance);
        return;
      }
      if (!config || instance.state === 'closed' || retireChangedYoutubePage()) return;
      instance.configure(config);
      configured = true;
    } catch (err) {
      // A rejected configuration must not leave an unconfigured object
      // blocking a later explicit play/reconnect. Never retry it in a loop.
      if (current()) resetFailedVideoEncoder(instance);
      throw err;
    }
    activeEncoderConfig = config;
    currentCodec = typeof config.codec === 'string' ? config.codec : null;
    currentResolution = Number.isFinite(config.width) && Number.isFinite(config.height)
      ? { width: config.width, height: config.height }
      : null;
    resetMetricsWindow();

    lastEncodedTimestampUs = null;
    lastEncodeCadenceUs = null;
    lastEncodeGapUs = null;
    nextEncodeTimestampUs = null;
    callbackClockIsMedia = null;
    callbackSeekCompleted = false;
    framesSinceKeyframe = 0;
    lastKeyframeAtMs = null;
    lastDecoderConfigSig = null;
    pendingDecoderConfig = {
      codec: config.codec,
      codedWidth: config.width,
      codedHeight: config.height,
      description: null,
    };
    sendDecoderConfig();
    announceVideoSource();

    reportStatus('capturing');
    if (videoTrack && 'MediaStreamTrackProcessor' in window) {
      if (controlMediaId && videoReaderFallbackMediaId === controlMediaId) scheduleVideoFrame();
      else startTrackProcessor();
    } else {
      scheduleVideoFrame();
    }
  }

  function resetFailedVideoEncoder(instance) {
    if (encoder !== instance) return false;
    // Fence old chunks and native playback rights before a new encoder can
    // announce video. Neither the audio graph nor its Watch is restarted.
    encoder = null;
    stopTrackProcessor();
    cancelScheduledVideoFrame();
    retireVideoSource();
    if (instance.state !== 'closed') {
      try { instance.close(); } catch {}
    }
    activeEncoderConfig = null;
    pendingDecoderConfig = null;
    lastDecoderConfigSig = null;
    currentCodec = null;
    currentResolution = null;
    return true;
  }

  function recoverFailedVideoEncoder(instance, video, track, capture, media, configured) {
    if (!resetFailedVideoEncoder(instance)) return;
    if (retireChangedYoutubePage()) return;
    const sameMedia = () => isCurrentCapture(capture) && media && controlMediaId === media
      && capturedVideoIsCurrent(video) && !video.ended && videoTrack === track
      && track?.readyState !== 'ended' && (!track || mediaStream?.getVideoTracks().includes(track));
    if (!configured || !sameMedia() || videoEncoderRetryMediaId === media
      || webSocket?.readyState !== WebSocket.OPEN) {
      reportStatus('error', 'エンコーダーでエラーが発生しました');
      return;
    }
    // WebCodecs may close a configured encoder asynchronously. Retry once
    // on the same reviewed video only; repeated errors leave video stopped
    // rather than generating an endless series of Watch generations.
    videoEncoderRetryMediaId = media;
    console.warn('[BrowserPort] Video encoder failed; retrying current media once');
    startEncoding(sameMedia).catch(err => {
      if (sameMedia()) {
        console.error('[BrowserPort] Video encoder retry failed:', err);
        reportStatus('error', '映像エンコーダーの再起動に失敗しました');
      }
    });
  }

  function clampVideoSize(videoWidth, videoHeight, maxWidth, maxHeight) {
    const rawWidth = Number.isFinite(videoWidth) && videoWidth > 0 ? videoWidth : 16;
    const rawHeight = Number.isFinite(videoHeight) && videoHeight > 0 ? videoHeight : 16;

    const safeMaxWidth = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : rawWidth;
    const safeMaxHeight = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : rawHeight;

    const widthRatio = safeMaxWidth / rawWidth;
    const heightRatio = safeMaxHeight / rawHeight;
    const ratio = Math.min(widthRatio, heightRatio, 1);

    let width = Math.max(16, Math.round(rawWidth * ratio));
    let height = Math.max(16, Math.round(rawHeight * ratio));

    if (width % 2 !== 0) width -= 1;
    if (height % 2 !== 0) height -= 1;

    width = Math.max(16, width);
    height = Math.max(16, height);
    return { width, height };
  }

  async function selectEncoderConfig(video, current) {
    const { width, height } = clampVideoSize(
      video.videoWidth || 0,
      video.videoHeight || 0,
      ENCODE.maxWidth,
      ENCODE.maxHeight,
    );
    const baseConfigs = [
      {
        width,
        height,
        bitrate: ENCODE.bitrate,
        framerate: ENCODE.targetFps,
        hardwareAcceleration: ENCODE.hardwareAcceleration,
        latencyMode: ENCODE.latencyMode,
      },
      // {
      //   width,
      //   height,
      //   bitrate: ENCODE.bitrate,
      //   framerate: ENCODE.targetFps,
      //   hardwareAcceleration: 'no-preference',
      //   latencyMode: ENCODE.latencyMode,
      // },
      // {
      //   width,
      //   height,
      //   bitrate: ENCODE.bitrate,
      //   framerate: ENCODE.targetFps,
      //   hardwareAcceleration: 'no-preference',
      //   latencyMode: 'quality',
      // },
      // {
      //   width,
      //   height,
      //   bitrate: 5_000_000,
      //   framerate: 30,
      // },
      // {
      //   width,
      //   height,
      // },
    ];

    const h264Candidates = [
      // "avc1.64002A", // High 4.2
      // "avc1.4D002A", // Main 4.2
      "avc1.42002A", // Baseline 4.2
      "avc1.42E02A", // Constrained Baseline 4.2
      // "avc1.640028", // High 4.0
      // "avc1.4D0028", // Main 4.0
      "avc1.420028", // Baseline 4.0
      "avc1.42E028", // Constrained Baseline 4.0
      // "avc1.64001F", // High 3.1
      // "avc1.4D001F", // Main 3.1
      // "avc1.42001F", // Baseline 3.1
      // "avc1.42E01F", // Constrained Baseline 3.1
      // "avc1.4D001E", // Main 3.0
      // "avc1.42001E", // Baseline 3.0
      // "avc1.42E01E", // Constrained Baseline 3.0
    ];

    const failures = [];

    const h264Variants = [
      { avc: { format: 'annexb' } },
      { avc: { format: 'avc' } },
      {},
    ];

    const candidateGroups = [
      { codecs: h264Candidates, variants: h264Variants },
    ];

    for (const baseConfig of baseConfigs) {
      for (const group of candidateGroups) {
        for (const codec of group.codecs) {
          for (const variant of group.variants) {
            if (!current()) return null;
            const candidate = { ...baseConfig, codec, ...variant };
            try {
              const support = await VideoEncoder.isConfigSupported(candidate);
              if (support.supported) {
                console.log('[BrowserPort] Encoder config selected:', support.config);
                return support.config;
              }
              failures.push({
                codec,
                variant,
                reason: 'not supported',
                reported: support,
              });
            } catch (err) {
              console.warn('[BrowserPort] Encoder config rejected:', candidate, err);
              failures.push({
                codec,
                variant,
                reason: err?.message || String(err),
              });
            }
          }
        }
      }
    }

    if (!current()) return null;
    console.error('[BrowserPort] H.264 encoder not available. Details:', failures);
    const detail = JSON.stringify(failures);
    throw new Error(`H.264エンコーダーが利用できません: ${detail}`);
  }

  function handleEncodedChunk(chunk, metadata) {
    if (retireChangedYoutubePage()) return;
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    // An encoder may deliver an already queued callback before the DOM's
    // recapture timer runs. Retire the old video watch before more packets.
    if (!controlMediaId || !capturedVideoIsCurrent(videoElement)) {
      controlMediaId = null;
      watchMediaKey = null;
      retireVideoSource();
      retireAudioSource();
      if (!recaptureTimer) scheduleRecapture();
      return;
    }

    if (metadata && metadata.decoderConfig) {
      const config = metadata.decoderConfig;
      currentCodec = typeof config.codec === 'string' ? config.codec : currentCodec;
      if (Number.isFinite(config.codedWidth) && Number.isFinite(config.codedHeight)) {
        currentResolution = {
          width: config.codedWidth,
          height: config.codedHeight,
        };
      }
      // An AVC parameter set can change without changing its byte length,
      // codec string or picture size. Compare the exact description and
      // retain an immutable wire snapshot for a later reconnect.
      const description = config.description == null ? null : bufferToBase64(config.description);
      const signature = JSON.stringify([config.codec, config.codedWidth, config.codedHeight, description]);
      if (signature !== lastDecoderConfigSig) {
        lastDecoderConfigSig = signature;
        pendingDecoderConfig = {
          codec: config.codec,
          codedWidth: config.codedWidth,
          codedHeight: config.codedHeight,
          description,
        };
        sendDecoderConfig();
      }
    }

    sendEncodedChunk(chunk);
  }

  function sendDecoderConfig() {
    if (!pendingDecoderConfig || !webSocket || webSocket.readyState !== WebSocket.OPEN) {
      return;
    }

    webSocket.send(JSON.stringify({
      type: 'config',
      playerId: currentPlayerId,
      codec: pendingDecoderConfig.codec,
      codedWidth: pendingDecoderConfig.codedWidth,
      codedHeight: pendingDecoderConfig.codedHeight,
      description: pendingDecoderConfig.description,
    }));
  }

  function sendEncodedChunk(chunk) {
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;

    const payloadSize = chunk.byteLength;
    const message = new Uint8Array(CHUNK_HEADER_SIZE + payloadSize);
    const view = new DataView(message.buffer);
    view.setUint8(0, CHUNK_TYPE_VIDEO);
    view.setUint8(1, CHUNK_VERSION);
    view.setUint8(2, chunk.type === 'key' ? CHUNK_FLAG_KEYFRAME : 0);
    view.setUint8(3, 0);
    view.setUint32(4, currentPlayerId ?? 0, true);
    view.setBigUint64(8, BigInt(chunk.timestamp ?? 0), true);
    view.setUint32(16, payloadSize, true);

    // WebCodecs accepts a typed-array destination with a byte offset.
    // Copy directly after the header, avoiding a second full H.264 copy
    // and per-packet temporary allocation even at high bitrates.
    chunk.copyTo(message.subarray(CHUNK_HEADER_SIZE));
    webSocket.send(message);
    markVideoChunkEncoded(payloadSize);
  }

  function resetMetricsWindow() {
    measuredFps = null;
    measuredBitrate = null;
    metricsWindowStartMs = null;
    metricsWindowFrames = 0;
    metricsWindowBytes = 0;
  }

  function markVideoChunkEncoded(sizeBytes) {
    const now = performance.now();
    if (metricsWindowStartMs === null) {
      // The first frame is the interval anchor, not an extra frame in the
      // measured interval. Never substitute the configured target for it.
      metricsWindowStartMs = now;
      return;
    }
    metricsWindowFrames += 1;
    metricsWindowBytes += sizeBytes;
    advanceMetricsWindow(now);
  }

  function advanceMetricsWindow(now) {
    if (metricsWindowStartMs === null) return;
    const elapsedMs = now - metricsWindowStartMs;
    if (elapsedMs < 1000) return;

    const elapsedSec = elapsedMs / 1000;
    measuredFps = metricsWindowFrames / elapsedSec;
    measuredBitrate = (metricsWindowBytes * 8) / elapsedSec;
    metricsWindowStartMs = now;
    metricsWindowFrames = 0;
    metricsWindowBytes = 0;
  }

  // Pin the captured audio track list independently of the video encoder.
  // Removing a MediaStreamTrack does not necessarily end it; a queued
  // AudioData callback (or a WebAudio graph) may still have its old audio.
  function sameCapturedAudioTracks(selection, tracks) {
    return selection.tracks.length === tracks.length
      && selection.tracks.every(track => tracks.includes(track));
  }

  function capturedAudioTracksCurrent() {
    const selection = capturedAudioSelection;
    if (!selection) return true; // DOM-only audio capture has no stream list.
    return selection.stream === mediaStream
      && sameCapturedAudioTracks(selection, selection.stream.getAudioTracks())
      && (selection.tracks.length === 0
        ? selection.allowElementFallback && !audioTrack
        : selection.tracks.includes(audioTrack) && audioTrack?.readyState === 'live');
  }

  function bindCapturedAudioTracks(stream, video, captureId) {
    const choose = (initial = false) => {
      const tracks = stream.getAudioTracks();
      // Preserve the initial DOM-audio fallback on browsers whose
      // captureStream exposes no audio. After a real track is removed
      // we must not substitute a different path for that retired source.
      capturedAudioSelection = { stream, tracks, allowElementFallback: initial && tracks.length === 0 };
      audioTrack = tracks[0] || null;
    };
    choose(true);
    const page = location.href;
    const changed = event => {
      if (event.track?.kind !== 'audio' || stream !== mediaStream
        || capturedAudioSelection?.stream !== stream
        || !isCurrentCapture(captureId) || location.href !== page
        || !capturedVideoIsCurrent(video)) return;
      if (sameCapturedAudioTracks(capturedAudioSelection, stream.getAudioTracks())) {
        // A remove/add pair may already have returned the list to its
        // original state by the time queued events arrive. Do not join
        // audio across an observed track event even when no rebuild is needed.
        retireAudioSource('audio-track-change');
        return;
      }
      // Retire before rebuilding only the audio path. The video Watch,
      // encoder, transport, and any existing playback grant remain intact.
      stopAudioCapture('audio-track-change');
      choose();
      if (capturedAudioTracksCurrent()) startAudioCapture();
    };
    stream.addEventListener?.('addtrack', changed);
    stream.addEventListener?.('removetrack', changed);
  }

  function startAudioCapture() {
    // Setup is called on both media discovery and WebSocket readiness.
    // A late track must not run alongside an already active Web Audio graph.
    if (!videoElement || !capturedAudioTracksCurrent() || audioCaptureMode === 'webaudio' || audioTrackProcessorRunning || audioReaderRestartUsed) return;
    if (audioTrack && 'MediaStreamTrackProcessor' in window) {
      if (startAudioTrackProcessor()) {
        scheduleAudioFallbackCheck();
        return;
      }
    }
    startAudioCaptureWebAudio();
  }

  function startAudioCaptureWebAudio() {
    if (!capturedAudioTracksCurrent()) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    ensureAudioContextRunning();

    if (typeof videoElement.captureStream === 'function') {
      captureStreamSupported = true;
      if (!mediaStream) {
        return;
      }
    }

    if (audioProcessorNode || audioCaptureSinkNode) {
      return;
    }

    let sourceNode = null;
    if (mediaStream && mediaStream.getAudioTracks && mediaStream.getAudioTracks().length > 0) {
      try {
        sourceNode = ctx.createMediaStreamSource(mediaStream);
        audioSourceStream = mediaStream;
      } catch (err) {
        console.warn('[BrowserPort] Failed to bind stream audio source:', err);
        sourceNode = null;
        audioSourceStream = null;
      }
    }

    if (!sourceNode) {
      sourceNode = attachElementAudioOutput(videoElement);
      if (!sourceNode) return;
      audioSourceStream = null;
    }

    audioCaptureSourceNode = sourceNode;
    audioProcessorNode = ctx.createScriptProcessor(AUDIO_BUFFER_SIZE, 2, 1);
    audioCaptureSinkNode = ctx.createMediaStreamDestination();

    audioCaptureMode = 'webaudio';
    audioProcessorNode.onaudioprocess = onAudioProcess;
    audioCaptureSourceNode.connect(audioProcessorNode);
    audioProcessorNode.connect(audioCaptureSinkNode);
  }

  function startAudioTrackProcessor() {
    if (!audioTrack || !capturedAudioTracksCurrent() || !('MediaStreamTrackProcessor' in window)) return false;
    if (audioTrack.readyState === 'ended') return false;
    if (audioTrackProcessorRunning) return true;
    stopAudioTrackProcessor();
    try {
      audioTrackProcessor = new MediaStreamTrackProcessor({ track: audioTrack });
      audioTrackReader = audioTrackProcessor.readable.getReader();
      audioTrackProcessorRunning = true;
      audioCaptureMode = 'track';
      const identity = { video: videoElement, track: audioTrack, stream: mediaStream,
        player: currentPlayerId, capture: currentCaptureId, page: location.href,
        src: lastVideoSrc, sourceObject: lastVideoStream };
      audioReaderHealth = { reader: audioTrackReader, identity, scoped: false,
        lastFrameAt: null, progress: null };
      processAudioFrames(audioTrackReader, identity).catch((err) => {
        console.error('[BrowserPort] Audio track processor error:', err);
      });
      return true;
    } catch (err) {
      console.warn('[BrowserPort] Failed to start audio track processor:', err);
      stopAudioTrackProcessor();
      return false;
    }
  }

  async function processAudioFrames(reader, identity) {
    const active = () => audioTrackProcessorRunning && audioCaptureMode === 'track'
      && audioTrackReader === reader;
    try {
      while (active()) {
        const result = await reader.read();
        const audioData = result.value;
        try {
          if (!active() || result.done) break;
          if (audioData) {
            if (audioReaderHealth?.reader === reader) audioReaderHealth.lastFrameAt = performance.now();
            handleAudioData(audioData);
          }
        } finally {
          audioData?.close();
        }
      }
    } catch (err) {
      if (active()) console.error('[BrowserPort] Audio track read failed:', err);
    } finally {
      if (active()) finishAudioTrackReader(identity);
    }
  }

  function sameAudioReaderMedia(identity) {
    return captureActive && currentCaptureId && currentCaptureId === identity.capture
      && currentPlayerId === identity.player && scopedAudioCapturePage === identity.page
      && location.href === identity.page && lastVideoSrc === identity.src
      && lastVideoStream === identity.sourceObject && audioTrack === identity.track
      && audioTrack.readyState === 'live' && mediaStream && mediaStream === identity.stream
      && mediaStream.getAudioTracks()[0] === audioTrack
      && capturedVideoIsCurrent(identity.video) && !identity.video.ended;
  }

  function checkAudioReaderProgress() {
    const health = audioReaderHealth;
    if (!health || health.reader !== audioTrackReader || audioCaptureMode !== 'track') return;
    const now = performance.now();
    // Initial startup retains the existing check. A PCM reader may stop
    // delivering later without ever settling read(). Do not conflate this
    // with a live reader that is delivering samples with an invalid clock.
    if (!audioWatchSupported || !health.scoped || health.lastFrameAt === null
      || now - health.lastFrameAt < AUDIO_READER_QUIET_MS
      || webSocket?.readyState !== WebSocket.OPEN || !controlMediaId
      || !sameAudioReaderMedia(health.identity) || audioTrack.muted) {
      health.progress = null;
      return;
    }
    const video = health.identity.video;
    const at = video.currentTime;
    if (video.paused || video.seeking || video.readyState < 3
      || !Number.isFinite(video.playbackRate) || Math.abs(video.playbackRate - 1) > 0.001
      || !Number.isFinite(at)) {
      health.progress = null;
      return;
    }
    const before = health.progress;
    const wall = before ? (now - before.wall) / 1000 : 0;
    const advance = before ? at - before.at : 0;
    // Require evidence of continuous playback after the silence was
    // noticed. A scrub, loop wrap, stall or heavily delayed timer starts
    // a new observation, never a recovery on its own.
    const continued = before && before.media === controlMediaId
      && before.socket === webSocket && wall > 0 && wall <= 1.5
      && advance > 0 && Math.abs(advance - wall) <= 0.5;
    const from = continued ? before.from : at;
    health.progress = { at, wall: now, from, media: controlMediaId, socket: webSocket };
    if (at - from >= 1) finishAudioTrackReader(health.identity, 'track-reader-stalled');
  }

  function finishAudioTrackReader(identity, reason = 'track-reader-ended') {
    // End the broken watch before exposing any replacement PCM. A
    // canceled/stale reader never reaches here. Retry once for the same
    // already-consented live track, without recapturing the page or video.
    stopAudioTrackProcessor(reason);
    audioCaptureMode = null;
    if (audioReaderRestartUsed || !sameAudioReaderMedia(identity)) return;
    audioReaderRestartUsed = true;
    startAudioTrackProcessor();
  }

  function handleAudioData(audioData) {
    if (!capturedAudioTracksCurrent()) { retireAudioSource('audio-track-change'); return; }
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    if (!videoElement || !currentPlayerId) return;
    if (videoElement.paused) return;

    const playbackRate = Number(videoElement.playbackRate);
    if (!Number.isFinite(playbackRate) || Math.abs(playbackRate - 1.0) > 0.001) {
      return;
    }

    const mono = extractMonoFromAudioData(audioData);
    if (!mono || mono.length === 0) return;

    const currentTime = Number.isFinite(videoElement.currentTime)
      ? videoElement.currentTime
      : 0;
    noteAudioChunk();
    sendAudioChunk(mono, audioData.sampleRate, currentTime, audioData.timestamp);
  }

  function extractMonoFromAudioData(audioData) {
    const frameCount = audioData.numberOfFrames;
    const channelCount = audioData.numberOfChannels;
    if (!frameCount || !channelCount) return null;

    const mono = new Float32Array(frameCount);

    if (channelCount === 1) {
      const buffer = new Float32Array(frameCount);
      if (!copyAudioDataPlanar(audioData, buffer, 0)) {
        if (!copyAudioDataInterleaved(audioData, buffer)) {
          return null;
        }
      }
      mono.set(buffer);
      return mono;
    }

    if (copyAudioDataPlanarChannels(audioData, mono, frameCount, channelCount)) {
      return mono;
    }

    const interleaved = new Float32Array(frameCount * channelCount);
    if (!copyAudioDataInterleaved(audioData, interleaved)) {
      return null;
    }
    for (let i = 0; i < frameCount; i += 1) {
      let sum = 0.0;
      const base = i * channelCount;
      for (let ch = 0; ch < channelCount; ch += 1) {
        sum += interleaved[base + ch];
      }
      mono[i] = sum / channelCount;
    }
    return mono;
  }

  function copyAudioDataPlanar(audioData, buffer, planeIndex) {
    try {
      audioData.copyTo(buffer, { planeIndex, format: 'f32-planar' });
      return true;
    } catch {
      return false;
    }
  }

  function copyAudioDataPlanarChannels(audioData, mono, frameCount, channelCount) {
    const channelBuffer = new Float32Array(frameCount);
    try {
      for (let ch = 0; ch < channelCount; ch += 1) {
        audioData.copyTo(channelBuffer, { planeIndex: ch, format: 'f32-planar' });
        for (let i = 0; i < frameCount; i += 1) {
          mono[i] += channelBuffer[i];
        }
      }
    } catch {
      return false;
    }
    const inv = 1.0 / channelCount;
    for (let i = 0; i < frameCount; i += 1) {
      mono[i] *= inv;
    }
    return true;
  }

  function copyAudioDataInterleaved(audioData, buffer) {
    try {
      audioData.copyTo(buffer, { planeIndex: 0, format: 'f32' });
      return true;
    } catch {
      try {
        audioData.copyTo(buffer);
        return true;
      } catch {
        return false;
      }
    }
  }

  function onAudioProcess(event) {
    if (audioCaptureMode !== 'webaudio' || event.currentTarget !== audioProcessorNode) return;
    if (!capturedAudioTracksCurrent()) { retireAudioSource('audio-track-change'); return; }
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    if (!videoElement || !currentPlayerId) return;
    if (videoElement.paused) return;

    const playbackRate = Number(videoElement.playbackRate);
    if (!Number.isFinite(playbackRate) || Math.abs(playbackRate - 1.0) > 0.001) {
      return;
    }

    const input = event.inputBuffer;
    const frameCount = input.length;
    const channelCount = input.numberOfChannels;
    if (!frameCount || !channelCount) return;

    const mono = new Float32Array(frameCount);
    for (let ch = 0; ch < channelCount; ch += 1) {
      const channel = input.getChannelData(ch);
      for (let i = 0; i < frameCount; i += 1) {
        mono[i] += channel[i];
      }
    }
    if (channelCount > 1) {
      const inv = 1.0 / channelCount;
      for (let i = 0; i < frameCount; i += 1) {
        mono[i] *= inv;
      }
    }

    const currentTime = Number.isFinite(videoElement.currentTime) ? videoElement.currentTime : 0;
    noteAudioChunk();
    sendAudioChunk(mono, input.sampleRate, currentTime,
      Number.isFinite(event.playbackTime) ? Math.round(event.playbackTime * 1_000_000) : null);
  }

  function scopedAudioMediaIsCurrent(scope) {
    return scope && scope.socket === webSocket && capturedAudioTracksCurrent()
      && capturedVideoIsCurrent(scope.video)
      && scope.src === lastVideoSrc && scope.stream === lastVideoStream
      && scope.page === location.href && scope.player === currentPlayerId
      && scope.capture === currentCaptureId && scope.media === controlMediaId
      && scope.mediaKey === watchMediaKey
      && scope.mode === audioCaptureMode && captureActive && !scope.video.paused
      && !scope.video.seeking && !scope.video.ended && Math.abs(scope.video.playbackRate - 1) <= 0.001
      && (!scope.youtubePlayer || (scope.youtubePlayer === youtubeControlPlayer(scope.video)
        && !youtubeControlBlocked(scope.youtubePlayer)));
  }

  // Chromium can expose discarded-frame stats for TrackProcessor. Read
  // at watch start, sample-clock retirement, and on rare bounded clock
  // jitter candidates. Never read it for a normal PCM callback.
  function readAudioTrackDiscardCount() {
    if (audioCaptureMode !== 'track') return null;
    const count = audioTrackProcessor?.discardedFrames;
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  }

  function clearPendingTrackClockPair() {
    const pending = pendingTrackClockPair;
    pendingTrackClockPair = null;
    if (pending) clearTimeout(pending.timer);
    return pending;
  }

  function retireAudioSource(reason = 'source-state', clockFault = null) {
    clearPendingTrackClockPair();
    audioMediaClock = null;
    if (audioWatchSupported) scopedAudioNotBefore = performance.now() + SCOPED_AUDIO_SETTLE_MS;
    if (!audioScope) return;
    const old = audioScope;
    audioScope = null;
    // A fixed-audio discontinuity is deliberately not concealed. Record
    // only the category: no URL, title, token, sample or timeline data.
    console.debug('[BrowserPort] Audio watch retired:', reason);
    if (clockFault !== null) {
      // Closed categories only, emitted once per retired watch. Do not
      // log clock values, identifiers, metadata, frames or browser state.
      const mode = old.mode === 'track' || old.mode === 'webaudio' ? old.mode : 'unknown';
      const count = readAudioTrackDiscardCount();
      const initial = old.initialTrackDiscards;
      const discardEvidence = count === null || initial === null || count < initial
        ? 'unavailable' : count > initial ? 'discarded' : 'no-discard-reported';
      console.debug('[BrowserPort] Audio clock fault:', mode, clockFault, discardEvidence);
    }
    old.observer?.disconnect();
    if (old.socket === webSocket) {
      // A closed diagnostic category only, for the same source the
      // extension is already retiring. Older Agents ignore the extra field.
      sendJsonMessage({ type: 'audio-source-v1', state: 'stop', playerId: old.player,
        ...(reason === 'sample-clock-discontinuity' && clockFault !== null
          ? { sourceDetail: 'sample-clock-discontinuity' } : {}) });
    }
  }

  function prepareScopedAudio(sampleRate, frames, position) {
    if (!audioWatchSupported) return;
    const youtube = isYouTube();
    const youtubePlayer = youtube ? youtubeControlPlayer(videoElement) : null;
    const eligible = captureActive && currentCaptureId && controlMediaId && audioCaptureMode
      && capturedAudioTracksCurrent()
      && scopedAudioCapturePage === location.href
      && capturedVideoIsCurrent(videoElement) && !videoElement.paused
      && !videoElement.seeking && !videoElement.ended && Math.abs(videoElement.playbackRate - 1) <= 0.001
      && lastVideoSrc
      && (!youtube || !youtubeControlBlocked(youtubePlayer))
      && Number.isFinite(videoElement.currentTime) && Number.isFinite(videoElement.duration)
      && videoElement.duration <= 604800 && videoElement.currentTime <= videoElement.duration
      && Number.isInteger(sampleRate) && sampleRate >= 16000 && sampleRate <= 96000
      && frames <= 8192 && Number.isFinite(position) && position >= 0 && position <= 604800;
    if (!eligible || (audioScope && (!scopedAudioMediaIsCurrent(audioScope) || audioScope.rate !== sampleRate))) {
      // Stop precedes any unscoped legacy packet; no old native watcher can receive it.
      retireAudioSource('source-not-eligible');
      return;
    }
    if (audioScope || performance.now() < scopedAudioNotBefore) return;
    const scope = { socket: webSocket, video: videoElement, src: lastVideoSrc, stream: lastVideoStream, page: location.href,
      player: currentPlayerId, capture: currentCaptureId, media: controlMediaId,
      mediaKey: watchMediaKey,
      mode: audioCaptureMode, rate: sampleRate, youtubePlayer,
      initialTrackDiscards: readAudioTrackDiscardCount() };
    audioScope = scope;
    if (scope.mode === 'track' && audioReaderHealth) audioReaderHealth.scoped = true;
    if (youtubePlayer) {
      scope.observer = new MutationObserver(records => {
        if (audioScope === scope && (!scopedAudioMediaIsCurrent(scope)
          || records.some(record => youtubeAdClass(record.oldValue)))) retireAudioSource();
      });
      scope.observer.observe(youtubePlayer, {
        attributes: true, attributeFilter: ['class'], attributeOldValue: true,
      });
    }
    sendJsonMessage({ type: 'audio-source-v1', state: 'start', playerId: scope.player,
      ...(scope.mediaKey ? { mediaKey: scope.mediaKey } : {}),
      title: typeof document.title === 'string' ? document.title.slice(0, 96) : '' });
    reportPlayback(true);
  }

  function handleAudioClockFault(cause) {
    retireAudioSource('sample-clock-discontinuity', cause);
    // A real macOS track processor can expose the same timestamp for each
    // pair of 512-frame buffers. That is not a reliable sample clock.
    // Prefer a verified WebAudio graph after repeated faults; never relax
    // the fixed-capture continuity check or silently join old scopes.
    if (!audioWatchSupported || audioCaptureMode !== 'track' || audioClockFallbackAttempted
      || !videoElement || videoElement.paused || videoElement.seeking || videoElement.ended
      || !capturedVideoIsCurrent(videoElement)) return;
    const now = performance.now();
    audioClockFaults = lastAudioClockFaultMs !== null && now - lastAudioClockFaultMs <= 500
      ? audioClockFaults + 1 : 1;
    lastAudioClockFaultMs = now;
    if (audioClockFaults < 3) return;
    audioClockFallbackAttempted = true;
    stopAudioTrackProcessor();
    audioCaptureMode = null;
    try { startAudioCaptureWebAudio(); }
    catch (err) { console.warn('[BrowserPort] WebAudio clock fallback failed:', err); }
    if (audioCaptureMode !== 'webaudio') startAudioTrackProcessor();
  }

  // A small timestamp wobble can leave the PCM itself contiguous. Allow
  // only limited uncertainty on an already-reviewed TrackProcessor scope
  // with usable, unchanged discard stats. The source/sample anchor remains
  // fixed; the minimum observed whole-buffer period can only narrow the
  // allowance. A hidden partial loss below this bound is not provably
  // distinguishable from timestamp jitter; never claim sample-exact timing.
  function allowBoundedTrackClockJitter(c, intervalError, residualUs, minStepUs) {
    const boundedClockUs = Math.min(5000, Math.max(20, minStepUs * 0.25));
    if (c.mode !== 'track' || Math.abs(residualUs) > boundedClockUs) return false;
    // A late timestamp followed immediately by a shorter step can return
    // to the original sample anchor even when that second interval is a
    // fraction beyond the single-step bound. Only permit this compensating
    // return from a previously accepted positive interval; never permit a
    // larger positive gap, extend the cumulative envelope, or re-anchor.
    // The extra interval allowance is at most 2ms and below a third of the
    // smallest observed buffer period. This is still not sample-exact proof.
    const strictReturnUs = Math.min(2000, Math.max(20, minStepUs * 0.2));
    const previousResidualUs = residualUs - intervalError;
    const compensatingReturn = intervalError < -boundedClockUs
      && c.previousIntervalError > strictReturnUs
      && c.previousIntervalError <= boundedClockUs
      && previousResidualUs > strictReturnUs
      && previousResidualUs <= boundedClockUs
      && Math.abs(residualUs) <= strictReturnUs
      && -intervalError <= Math.min(boundedClockUs + strictReturnUs, minStepUs / 3);
    if (Math.abs(intervalError) > boundedClockUs && !compensatingReturn) return false;
    if (!audioWatchSupported || !audioScope || audioScope.mode !== 'track'
      || !scopedAudioMediaIsCurrent(audioScope)) return false;
    const count = readAudioTrackDiscardCount();
    return count !== null && audioScope.initialTrackDiscards !== null
      && count === audioScope.initialTrackDiscards;
  }

  // Map the source's actual audio clock onto the video timeline once. Raw
  // video.currentTime can be identical for two callbacks delivered together
  // (e.g. 512-frame WebAudio buffers on macOS), followed by a double step.
  // Do not pretend arbitrary buffers are contiguous: check both adjacent
  // clock intervals and the cumulative sample clock, plus the media anchor.
  function scopedAudioPosition(sampleRate, frames, mediaSec, sourceClockUs) {
    if (!Number.isInteger(sampleRate) || sampleRate < 16000 || sampleRate > 96000
      || !Number.isInteger(frames) || frames < 1 || frames > 8192
      || !Number.isFinite(mediaSec) || mediaSec < 0 || mediaSec > 604800) {
      retireAudioSource('invalid-audio-clock-input');
      return null;
    }
    if (!Number.isSafeInteger(sourceClockUs) || sourceClockUs < 0) {
      handleAudioClockFault('invalid-source-clock');
      return null;
    }
    const observedUs = Math.round(mediaSec * 1_000_000);
    const c = audioMediaClock;
    if (!c) {
      audioMediaClock = { rate: sampleRate, mode: audioCaptureMode, socket: webSocket,
        capture: currentCaptureId, media: controlMediaId, key: watchMediaKey,
        mediaUs: observedUs, sourceUs: sourceClockUs, previousUs: sourceClockUs,
        previousFrames: frames, inputFrames: frames, minStepUs: frames * 1e6 / sampleRate,
        previousIntervalError: 0 };
      return observedUs;
    }
    const step = c.previousFrames * 1_000_000 / c.rate;
    const elapsed = c.inputFrames * 1_000_000 / c.rate;
    const predicted = Math.round(c.mediaUs + elapsed);
    // Microsecond rounding and resampler jitter are small; never absorb a
    // missing 512-frame buffer (10.7 ms), duplicate or backwards clock.
    const tolerance = Math.min(2000, Math.max(20, step * 0.2));
    if (c.rate !== sampleRate || c.mode !== audioCaptureMode || c.socket !== webSocket
      || c.capture !== currentCaptureId || c.media !== controlMediaId || c.key !== watchMediaKey
      || Math.abs(observedUs - predicted) > 200000 || predicted > 604800 * 1_000_000) {
      retireAudioSource('media-clock-anchor');
      return null;
    }
    const interval = sourceClockUs - c.previousUs;
    const intervalError = interval - step;
    const residualUs = sourceClockUs - c.sourceUs - elapsed;
    const strictCause = interval === 0 ? 'duplicate'
      : interval < 0 ? 'backward'
      : intervalError > tolerance ? 'long-interval'
      : intervalError < -tolerance ? 'short-interval'
      : Math.abs(residualUs) > 2000 ? 'cumulative-drift'
      : null;
    const minStepUs = Math.min(c.minStepUs, step, frames * 1e6 / sampleRate);
    const mayBeJitter = strictCause === 'long-interval' || strictCause === 'short-interval'
      || strictCause === 'cumulative-drift';
    if (strictCause !== null
      && !(mayBeJitter && allowBoundedTrackClockJitter(c, intervalError, residualUs, minStepUs))) {
      handleAudioClockFault(strictCause);
      return null;
    }
    c.minStepUs = minStepUs;
    c.previousUs = sourceClockUs;
    c.previousFrames = frames;
    c.previousIntervalError = intervalError;
    c.inputFrames += frames;
    return predicted;
  }

  // A rare Chromium TrackProcessor excursion can be larger than the existing
  // single-buffer allowance yet return to the *original* anchor one buffer
  // later. Do not publish the suspect buffer until that actual next buffer
  // has arrived and both intervals are independently bounded. This is still
  // bounded clock uncertainty, not proof that hidden partial loss is absent.
  function trackClockPairCurrent(scope, c, reader, processor) {
    const count = readAudioTrackDiscardCount();
    return audioWatchSupported && scope && audioScope === scope && audioMediaClock === c
      && scope.mode === 'track' && c.mode === 'track' && audioCaptureMode === 'track'
      && c.socket === webSocket && c.capture === currentCaptureId && c.media === controlMediaId
      && c.key === watchMediaKey && scope.rate === c.rate
      && audioTrackReader === reader && audioTrackProcessor === processor
      && webSocket?.readyState === WebSocket.OPEN && scopedAudioMediaIsCurrent(scope)
      && count !== null && scope.initialTrackDiscards !== null && count === scope.initialTrackDiscards;
  }

  function trackClockPairSample(c, samples, rate, mediaSec, timestamp, inputFrames, previousUs, previousFrames, minPeriod) {
    if (rate !== c.rate || !Number.isInteger(rate) || rate < 16000 || rate > 96000
      || !Number.isInteger(samples.length) || samples.length < 1 || samples.length > 8192
      || !Number.isFinite(mediaSec) || mediaSec < 0 || mediaSec > 604800
      || !Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp <= previousUs) return null;
    const elapsed = inputFrames * 1e6 / rate;
    const step = previousFrames * 1e6 / rate;
    const position = Math.round(c.mediaUs + elapsed);
    const minStepUs = Math.min(minPeriod, step, samples.length * 1e6 / rate);
    if (minStepUs < 20000 || position > 604800 * 1e6
      || Math.abs(Math.round(mediaSec * 1e6) - position) > 200000) return null;
    const intervalError = timestamp - previousUs - step;
    const residualUs = timestamp - c.sourceUs - elapsed;
    const bound = Math.min(5000, minStepUs * 0.25);
    const strict = Math.min(2000, minStepUs * 0.2);
    const pairBound = Math.min(bound + strict, minStepUs / 3);
    // Chrome's 48 kHz / 1024-frame reader has exhibited an isolated
    // +8.068 ms step followed by -8.134 ms, with continuous fixture PCM
    // and a return to within 34 us of the original sample anchor.
    // Limit the extra hold allowance to that observed geometry, never
    // a stream that has previously produced a shorter buffer.
    const exactChromeGeometry = rate === 48000 && previousFrames === 1024
      && samples.length === 1024 && minStepUs >= 1024 * 1e6 / 48000;
    // Chrome 160 also produced a +8.533ms residual, just inside 40%
    // of this exact period, followed by a fully compensated return.
    // One nanosecond is only floating-point comparison slack at the
    // exact rational boundary; it is far below timestamp resolution.
    const extendedPairBound = exactChromeGeometry ? minStepUs * 0.4 + 0.001 : pairBound;
    return { position, minStepUs, intervalError, residualUs, bound, strict,
      pairBound, extendedPairBound, exactChromeGeometry };
  }

  function stageTrackClockPair(samples, rate, mediaSec, timestamp) {
    const c = audioMediaClock;
    const scope = audioScope;
    if (!c || !scope || c.mode !== 'track') return false;
    const first = trackClockPairSample(c, samples, rate, mediaSec, timestamp,
      c.inputFrames, c.previousUs, c.previousFrames, c.minStepUs);
    // The cumulative excursion can exceed the single-buffer bound even
    // when the positive interval itself is still within it (e.g. +1.9ms
    // prior residual, followed by a +3.7ms interval). Hold that packet too:
    // the same pair limits, fixed anchor and actual compensating next
    // buffer are required. Do not treat incremental drift as an excursion.
    if (!first || first.intervalError <= first.strict) return false;
    const priorResidual = first.residualUs - first.intervalError;
    // A late step can instead cross the original anchor from a previously
    // accepted negative residual. Chrome measured -4.699 -> +0.667 ->
    // -4.765ms and -3.100 -> +2.867 -> -3.067ms with contiguous fixture PCM.
    // Both sides must stay in the existing cumulative envelope, the late
    // interval in the existing pair limit, and the actual next buffer must
    // return tightly to the previous residual. Do not widen either bound,
    // re-anchor, or allow arbitrary incremental clock drift.
    const crossing = first.exactChromeGeometry && priorResidual < -first.strict
      && priorResidual >= -first.bound && first.intervalError > first.bound
      && first.intervalError <= first.pairBound && first.residualUs >= -first.strict
      && first.residualUs <= first.bound;
    // Conversely the positive interval may exceed the bound while the
    // residual stays just inside it after a small negative prior residual.
    // That packet still fails the single-step test: require the same actual
    // confirming pair, not a wider single-step or cumulative allowance.
    if ((!crossing && first.residualUs <= first.bound && first.intervalError <= first.bound)
      || !trackClockPairCurrent(scope, c, audioTrackReader, audioTrackProcessor)) return false;
    const extended = !crossing
      && (first.intervalError > first.pairBound || first.residualUs > first.pairBound);
    const limit = extended ? first.extendedPairBound : first.pairBound;
    const anchorTolerance = extended ? 500 : first.strict;
    // The adjacent error can exceed the cumulative cap solely because the
    // last genuine frame was slightly early. Chrome 160 produced -935us,
    // +8232us, -801us residuals with +9167/-9033us adjacent errors and
    // independently verified contiguous PCM (no TrackProcessor discards).
    // Keep the same 40% cumulative cap; only the exact 1024/48k geometry
    // with an ordinary negative bias can use a larger *adjacent* interval.
    // Stay at least 1ms clear of the ambiguous half-buffer boundary and
    // require the actual next packet to return to that same prior bias.
    const negativeBiasReturn = extended && first.exactChromeGeometry
      && priorResidual < -anchorTolerance && priorResidual >= -first.strict
      && first.intervalError > limit && first.residualUs <= limit
      && first.intervalError <= first.minStepUs / 2 - 1000;
    if (first.residualUs > limit || (!negativeBiasReturn
      && (first.intervalError > limit || (!crossing && Math.abs(priorResidual) > anchorTolerance)))) return false;
    const pending = { scope, c, reader: audioTrackReader, processor: audioTrackProcessor,
      samples, rate, mediaSec, timestamp, first, extended, crossing, negativeBiasReturn, priorResidual,
      deadline: performance.now() + Math.min(100, 2 * first.minStepUs / 1000 + 20) };
    pendingTrackClockPair = pending;
    pending.timer = setTimeout(() => {
      if (pendingTrackClockPair === pending) handleAudioClockFault('long-interval');
    }, Math.max(0, pending.deadline - performance.now()));
    return true;
  }

  function finishTrackClockPair(pending, samples, rate, mediaSec, timestamp) {
    const { c, scope, first } = pending;
    if (performance.now() > pending.deadline
      || !trackClockPairCurrent(scope, c, pending.reader, pending.processor)) return false;
    const second = trackClockPairSample(c, samples, rate, mediaSec, timestamp,
      c.inputFrames + pending.samples.length, pending.timestamp, pending.samples.length, first.minStepUs);
    if (!second) return false;
    const limit = pending.extended ? second.extendedPairBound : second.pairBound;
    const anchorTolerance = pending.extended ? 500 : second.strict;
    if (first.residualUs > limit || second.intervalError >= -second.strict) return false;
    if (pending.negativeBiasReturn) {
      // Preserve the existing fixed sample anchor. Unlike an ordinary
      // extended pair, the accepted pre-excursion residual is nonzero.
      const adjacentLimit = second.minStepUs / 2 - 1000;
      if (!second.exactChromeGeometry || first.intervalError > adjacentLimit
        || -second.intervalError > adjacentLimit || Math.abs(second.residualUs) > second.strict
        || Math.abs(second.residualUs - pending.priorResidual) > anchorTolerance) return false;
    } else if (first.intervalError > limit || -second.intervalError > limit) return false;
    else if (pending.crossing) {
      if (!second.exactChromeGeometry || Math.abs(second.residualUs) > second.bound
        || Math.abs(second.residualUs - pending.priorResidual) > 500) return false;
    } else {
      // A small already-accepted negative bias must not become more
      // restrictive than the existing negative-bias return above when
      // both adjacent errors are *smaller*. Real 1024/48k Chrome PCM
      // returned from +7699us to -534us (prior -468us, delta -66us).
      // Keep the 500us return-to-prior limit and both 40% excursion caps.
      // Only an already-admissible negative prior within 500us can use
      // this case, and the final residual stays within the ordinary
      // strict clock envelope. No re-anchor or accumulated drift.
      const smallNegativeBiasReturn = pending.extended && second.exactChromeGeometry
        && pending.priorResidual < 0 && pending.priorResidual >= -anchorTolerance
        && second.residualUs < 0 && Math.abs(second.residualUs) <= second.strict
        && Math.abs(second.residualUs - pending.priorResidual) <= anchorTolerance;
      if ((Math.abs(second.residualUs) > anchorTolerance && !smallNegativeBiasReturn)
        || (pending.extended
          && Math.abs(second.residualUs - pending.priorResidual) > anchorTolerance)) return false;
    }
    // Commit both real packets together, in source order, at the original
    // sample positions. No synthetic samples, provisional sends or new anchor.
    c.minStepUs = second.minStepUs;
    c.previousUs = timestamp;
    c.previousFrames = samples.length;
    c.previousIntervalError = second.intervalError;
    c.inputFrames += pending.samples.length + samples.length;
    emitAudioChunk(pending.samples, pending.rate, pending.mediaSec, first.position);
    if (trackClockPairCurrent(scope, c, pending.reader, pending.processor)) {
      emitAudioChunk(samples, rate, mediaSec, second.position);
    } else {
      retireAudioSource('source-not-eligible');
    }
    return true;
  }

  function sendAudioChunk(samples, sampleRate, currentTimeSec, sourceClockUs) {
    if (youtubeAdHold || youtubeAdShowing(videoElement)) { retireAudioSource(); return; }
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    if (!currentPlayerId || !samples || samples.length === 0) return;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return;
    if (samples.length > 0xffff) return;

    const previousMode = audioCaptureMode;
    const pending = clearPendingTrackClockPair();
    if (pending) {
      if (finishTrackClockPair(pending, samples, sampleRate, currentTimeSec, sourceClockUs)) return;
      // An unproved late step is a discontinuity, even if the next packet
      // looks normal. Retire before any further PCM reaches the relay.
      handleAudioClockFault('long-interval');
      if (audioCaptureMode !== previousMode) return;
      emitAudioChunk(samples, sampleRate, currentTimeSec, null);
      return;
    }
    if (stageTrackClockPair(samples, sampleRate, currentTimeSec, sourceClockUs)) return;
    const scopedPositionUs = scopedAudioPosition(sampleRate, samples.length, currentTimeSec, sourceClockUs);
    if (audioCaptureMode !== previousMode) return;
    emitAudioChunk(samples, sampleRate, currentTimeSec, scopedPositionUs);
  }

  function emitAudioChunk(samples, sampleRate, currentTimeSec, scopedPositionUs) {
    const payloadBytes = samples.length * 4;
    const fullHeaderSize = CHUNK_HEADER_SIZE + AUDIO_META_SIZE;
    const message = new ArrayBuffer(fullHeaderSize + payloadBytes);
    const view = new DataView(message);
    view.setUint8(0, CHUNK_TYPE_AUDIO);
    view.setUint8(1, CHUNK_VERSION);
    view.setUint8(2, 0);
    view.setUint8(3, 0);
    view.setUint32(4, currentPlayerId ?? 0, true);

    const timestampUs = scopedPositionUs ?? (Number.isFinite(currentTimeSec)
      ? Math.max(0, Math.round(currentTimeSec * 1_000_000))
      : 0);
    view.setBigUint64(8, BigInt(timestampUs), true);
    view.setUint32(16, AUDIO_META_SIZE + payloadBytes, true);
    view.setUint32(CHUNK_HEADER_SIZE, Math.round(sampleRate), true);
    view.setUint16(CHUNK_HEADER_SIZE + 4, 1, true);
    view.setUint16(CHUNK_HEADER_SIZE + 6, samples.length, true);
    new Float32Array(message, fullHeaderSize, samples.length).set(samples);
    if (scopedPositionUs !== null) prepareScopedAudio(sampleRate, samples.length, scopedPositionUs / 1_000_000);
    webSocket.send(message);
  }

  function noteAudioChunk() {
    lastAudioChunkWallMs = performance.now();
  }

  function scheduleAudioFallbackCheck() {
    if (audioFallbackTimer) {
      clearTimeout(audioFallbackTimer);
    }
    audioFallbackTimer = setTimeout(() => {
      audioFallbackTimer = null;
      if (!videoElement || !captureActive || youtubeAdHold || youtubeAdShowing(videoElement)) {
        return;
      }
      if (videoElement.paused) {
        scheduleAudioFallbackCheck();
        return;
      }
      if (audioWatchSupported && (audioReaderRestartUsed || audioReaderHealth?.scoped)) return;
      const now = performance.now();
      if (lastAudioChunkWallMs === null || (now - lastAudioChunkWallMs) > 1500) {
        if (audioCaptureMode === 'track') {
          console.warn('[BrowserPort] Audio track stalled; falling back to WebAudio');
          stopAudioTrackProcessor();
          startAudioCaptureWebAudio();
        }
      }
    }, 1500);
  }

  function cancelScheduledVideoFrame() {
    const pending = frameCallbackHandle;
    if (!pending) return;
    frameCallbackHandle = null;
    if (pending.videoCallback) {
      pending.video.cancelVideoFrameCallback?.(pending.id);
    } else {
      clearTimeout(pending.id);
    }
  }

  function scheduleVideoFrame() {
    const video = videoElement;
    const instance = encoder;
    const capture = currentCaptureId;
    const media = controlMediaId;
    if (!video || !instance || instance.state !== 'configured') return;
    const active = frameCallbackHandle;
    if (active?.video === video && active.instance === instance
      && active.capture === capture && active.media === media) return;
    cancelScheduledVideoFrame();

    const pending = {
      video, instance, capture, media,
      videoCallback: typeof video.requestVideoFrameCallback === 'function',
      id: null,
    };
    frameCallbackHandle = pending;
    const invoke = (now, metadata) => {
      // Cancellation is not a source identity check: a queued callback may
      // be delivered late. Do not let its old mediaTime reach the new encoder.
      if (frameCallbackHandle !== pending) return;
      frameCallbackHandle = null;
      if (videoElement !== video || encoder !== instance || currentCaptureId !== capture
        || controlMediaId !== media || instance.state !== 'configured') return;
      onVideoFrame(now, metadata);
    };
    try {
      pending.id = pending.videoCallback
        ? video.requestVideoFrameCallback(invoke)
        : setTimeout(() => invoke(performance.now(), {}), 1000 / ENCODE.targetFps);
    } catch (err) {
      if (frameCallbackHandle === pending) frameCallbackHandle = null;
      throw err;
    }
  }

  function startTrackProcessor() {
    const instance = encoder;
    // Playback events can arrive while codec support detection is pending.
    // Only the configured owner may start consuming native video frames.
    if (!instance || instance.state !== 'configured') return;
    if (!videoTrack || !('MediaStreamTrackProcessor' in window)) {
      scheduleVideoFrame();
      return;
    }
    const video = videoElement;
    const track = videoTrack;
    const capture = currentCaptureId;
    const media = controlMediaId;
    stopTrackProcessor();
    cancelScheduledVideoFrame();
    try {
      trackProcessor = new MediaStreamTrackProcessor({ track });
      const reader = trackProcessor.readable.getReader();
      trackReader = reader;
      processorRunning = true;
      void processTrackFrames(reader, instance);
    } catch (err) {
      console.error('[BrowserPort] Video track reader could not start:', err);
      stopTrackProcessor();
      if (encoder === instance) recoverEndedVideoReader(instance, video, track, capture, media);
    }
  }

  async function processTrackFrames(reader, instance) {
    const video = videoElement;
    const track = videoTrack;
    const capture = currentCaptureId;
    const media = controlMediaId;
    const ownsReader = () => processorRunning && trackReader === reader && encoder === instance;
    const sameSource = () => videoElement === video && videoTrack === track
      && currentCaptureId === capture && controlMediaId === media;
    const current = () => ownsReader() && sameSource();
    try {
      while (current()) {
        const { value: frame, done } = await reader.read();
        try {
          if (!current() || done) break;
          if (frame) encodeVideoFrame(frame);
        } finally {
          frame?.close();
        }
      }
    } catch (err) {
      if (current()) console.error('[BrowserPort] Track processor read failed:', err);
    } finally {
      if (ownsReader()) {
        stopTrackProcessor();
        if (sameSource()) recoverEndedVideoReader(instance, video, track, capture, media);
      }
    }
  }

  function recoverEndedVideoReader(instance, video, track, capture, media) {
    // A terminal reader cannot keep its video Watch or native playback
    // grant alive. Fence old queued chunks BEFORE creating another encoder.
    retireVideoSource();
    encoder = null;
    if (instance.state !== 'closed') instance.close();
    pendingDecoderConfig = null;
    lastDecoderConfigSig = null;
    const sameMedia = () => isCurrentCapture(capture) && media && controlMediaId === media
      && capturedVideoIsCurrent(video) && !video.ended && videoTrack === track
      && track?.readyState === 'live' && mediaStream?.getVideoTracks().includes(track);
    if (!sameMedia() || videoReaderFallbackMediaId === media) {
      reportStatus('error', '映像トラックが停止しました');
      return;
    }
    // One switch per exact reviewed media, with a fresh video generation
    // and keyframe rather than changing the timestamp domain in place.
    // Audio TrackProcessor, its sample clock and its Watch are untouched.
    videoReaderFallbackMediaId = media;
    if (webSocket?.readyState !== WebSocket.OPEN) return;
    console.warn('[BrowserPort] Video track reader ended; using DOM video capture');
    startEncoding(sameMedia).catch(err => {
      if (sameMedia()) {
        console.error('[BrowserPort] Video fallback encoder failed:', err);
        reportStatus('error', '映像の再キャプチャに失敗しました');
      }
    });
  }

  function onVideoFrame(now, metadata) {
    if (!videoElement || !encoder || encoder.state === 'closed') return;

    if (videoElement.seeking) {
      scheduleVideoFrame();
      return;
    }

    const usesMediaTime = Number.isFinite(metadata.mediaTime);
    const timestampUs = Math.round(usesMediaTime ? metadata.mediaTime * 1_000_000 : now * 1000);
    const changedClock = callbackClockIsMedia !== null && callbackClockIsMedia !== usesMediaTime;
    const wrapped = usesMediaTime && lastEncodedTimestampUs !== null
      && (lastEncodedTimestampUs - timestampUs) >= (1_000_000 / ENCODE.targetFps);
    if (callbackSeekCompleted || changedClock || wrapped) {
      // Unlike track timestamps, mediaTime can jump backwards. Otherwise
      // the old frame-rate throttle discards video until it catches up.
      lastEncodedTimestampUs = null;
      lastEncodeCadenceUs = null;
      lastEncodeGapUs = null;
      nextEncodeTimestampUs = null;
      forceNextKeyframe = true;
    }
    callbackSeekCompleted = false;
    callbackClockIsMedia = usesMediaTime;

    // A callback mediaTime advances with playbackRate; the real encoder
    // budget is per wall second. Preserve media PTS but pace by callback now.
    encodeVideoFrame(null, timestampUs, Math.round(now * 1000));

    scheduleVideoFrame();
  }

  function encodeVideoFrame(frame, forcedTimestampUs, forcedCadenceUs) {
    if (youtubeAdHold || youtubeAdShowing(videoElement)) return;
    if (!encoder || encoder.state !== 'configured') return;
    if (encoder.encodeQueueSize > 2) return;

    let timestampUs = forcedTimestampUs;
    if (!Number.isFinite(timestampUs)) {
      timestampUs = Number.isFinite(frame?.timestamp)
        ? frame.timestamp
        : Math.round(performance.now() * 1000);
    }

    const cadenceUs = Number.isFinite(forcedCadenceUs) ? forcedCadenceUs : timestampUs;
    const intervalUs = 1_000_000 / ENCODE.targetFps;
    // Keep the target cadence independent of each accepted frame's jitter.
    // Rounded integer microseconds at 30/60 fps otherwise fall just below
    // a fractional minimum interval and systematically lose valid frames.
    // Track timestamps need only integer rounding tolerance. The DOM
    // callback clock also has presentation/dispatch jitter (especially at
    // 0.5x, when each actual picture is near the 15fps budget). Allow an
    // early callback by at most a quarter slot and one 60Hz display tick.
    // Keep the due phase fixed below, so accepting early never adds budget.
    // PTS ordering and the inter-frame burst guard remain independent.
    const earlyUs = Number.isFinite(forcedCadenceUs)
      ? Math.min(intervalUs / 4, 16_667) + 1 : 1;
    // Real slow-playback callbacks can arrive a display tick late, then
    // recover the original phase on the next distinct picture. Permit one
    // shorter gap only after an overlong *accepted* gap. The fixed due
    // phase and strict PTS remain mandatory; no catch-up after suspension,
    // no duplicate picture, and no change to TrackProcessor pacing.
    const gapUs = lastEncodeCadenceUs === null ? null : cadenceUs - lastEncodeCadenceUs;
    const compensated = Number.isFinite(forcedCadenceUs)
      && lastEncodeGapUs !== null && lastEncodeGapUs > intervalUs + earlyUs
      && gapUs !== null && gapUs >= 16666 && gapUs < intervalUs / 2 - 1;
    const burstGap = gapUs !== null && gapUs < intervalUs / 2 - 1 && !compensated;
    if (lastEncodedTimestampUs !== null && (timestampUs <= lastEncodedTimestampUs
      || cadenceUs <= lastEncodeCadenceUs
      || burstGap
      || cadenceUs + earlyUs < nextEncodeTimestampUs)) return;

    // The DOM callback has no frame yet. Avoid creating a native picture
    // for an ad, backed-up encoder, duplicate PTS or off-cadence callback.
    // A TrackProcessor frame already exists and belongs to its reader.
    const ownsFrame = frame === null;
    const inputFrame = frame ?? new VideoFrame(videoElement, { timestamp: timestampUs });

    // Keep the user-selected frame interval as an upper bound, but also
    // cap elapsed time. A 5 fps source with the default 120-frame GOP
    // would otherwise take up to 24 s to join, longer than a scoped watch.
    // Use monotonic time: media clocks can seek, loop or play at other rates.
    const nowMs = performance.now();
    const keyFrame = forceNextKeyframe || lastKeyframeAtMs === null
      || framesSinceKeyframe >= ENCODE.keyframeInterval
      || nowMs - lastKeyframeAtMs >= MAX_KEYFRAME_GAP_MS;
    try {
      encoder.encode(inputFrame, { keyFrame });
    } finally {
      if (ownsFrame) inputFrame.close();
    }
    forceNextKeyframe = false;
    if (keyFrame) {
      lastKeyframeAtMs = nowMs;
      framesSinceKeyframe = 1;
    } else {
      framesSinceKeyframe += 1;
    }
    // Skip missed slots, not catch-up frames. A gap of at least one full
    // slot reanchors the cadence; ordinary rounding/jitter does not drift.
    const dueUs = nextEncodeTimestampUs === null || cadenceUs - nextEncodeTimestampUs >= intervalUs
      ? cadenceUs : nextEncodeTimestampUs;
    nextEncodeTimestampUs = dueUs + intervalUs;
    lastEncodeGapUs = gapUs;
    lastEncodeCadenceUs = cadenceUs;
    lastEncodedTimestampUs = timestampUs;
  }

  function stopTrackProcessor() {
    processorRunning = false;
    const reader = trackReader;
    trackReader = null;
    trackProcessor = null;
    if (reader) {
      try { reader.cancel().catch(() => { }); } catch {}
      try { reader.releaseLock(); } catch {}
    }
  }

  function safeJsonParse(raw) {
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function bufferToBase64(buffer) {
    const bytes = ArrayBuffer.isView(buffer)
      ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function startPlaybackReporter() {
    stopPlaybackReporter();
    playbackTimer = setInterval(() => {
      checkAudioReaderProgress();
      reportPlayback(false);
    }, PLAYBACK_REPORT_INTERVAL_MS);
    reportPlayback(true);
  }

  function stopPlaybackReporter() {
    if (playbackTimer) {
      clearInterval(playbackTimer);
      playbackTimer = null;
    }
    lastPlaybackPayload = null;
  }

  function startStatusReporter() {
    stopStatusReporter();
    if (!captureActive || currentPlayerId === null) return;
    statusTimer = setInterval(() => {
      // Preserve connection errors while no socket can carry the stream.
      if (!captureActive || currentPlayerId === null || webSocket?.readyState !== WebSocket.OPEN) return;
      reportStatus(youtubeAdHold || youtubeAdShowing(videoElement) ? 'waiting-ad' : 'capturing');
    }, STATUS_REPORT_INTERVAL_MS);
  }

  function stopStatusReporter() {
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
  }

  function roundMetric(value, digits) {
    if (!Number.isFinite(value)) return null;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  function buildStreamStats(capturing = true) {
    // Status reporting also closes idle windows. A stalled/paused sender
    // must eventually report a measured zero, not its last nonzero rate.
    if (capturing && metricsWindowStartMs !== null) advanceMetricsWindow(performance.now());
    const resolution = currentResolution && Number.isFinite(currentResolution.width)
      && Number.isFinite(currentResolution.height)
      ? {
        width: Math.round(currentResolution.width),
        height: Math.round(currentResolution.height),
      }
      : null;

    return {
      codec: currentCodec || (activeEncoderConfig?.codec ?? null),
      resolution,
      fps: capturing ? roundMetric(measuredFps, 2) : null,
      bitrate: capturing && Number.isFinite(measuredBitrate) ? Math.round(measuredBitrate) : null,
      targetFps: ENCODE.targetFps,
      targetBitrate: ENCODE.bitrate,
      encoder: ENCODE.hardwareAcceleration || null,
      tabTitle: typeof document.title === 'string' && document.title.trim()
        ? document.title.trim()
        : null,
    };
  }

  function attachVideoListeners(video) {
    if (playbackListenersAttached && videoElement === video) return;
    detachVideoListeners();
    if (!video) return;
    video.addEventListener('play', onPlaybackEvent);
    video.addEventListener('playing', onPlaybackEvent);
    video.addEventListener('pause', onPlaybackEvent);
    video.addEventListener('timeupdate', onPlaybackEvent);
    video.addEventListener('durationchange', onPlaybackEvent);
    video.addEventListener('seeked', onPlaybackEvent);
    video.addEventListener('seeking', onPlaybackEvent);
    video.addEventListener('ratechange', onPlaybackEvent);
    video.addEventListener('ended', onPlaybackEvent);
    video.addEventListener('loadedmetadata', onPlaybackEvent);
    video.addEventListener('emptied', onPlaybackEvent);
    playbackListenersAttached = true;
  }

  function detachVideoListeners() {
    if (!videoElement || !playbackListenersAttached) return;
    videoElement.removeEventListener('play', onPlaybackEvent);
    videoElement.removeEventListener('playing', onPlaybackEvent);
    videoElement.removeEventListener('pause', onPlaybackEvent);
    videoElement.removeEventListener('timeupdate', onPlaybackEvent);
    videoElement.removeEventListener('durationchange', onPlaybackEvent);
    videoElement.removeEventListener('seeked', onPlaybackEvent);
    videoElement.removeEventListener('seeking', onPlaybackEvent);
    videoElement.removeEventListener('ratechange', onPlaybackEvent);
    videoElement.removeEventListener('ended', onPlaybackEvent);
    videoElement.removeEventListener('loadedmetadata', onPlaybackEvent);
    videoElement.removeEventListener('emptied', onPlaybackEvent);
    playbackListenersAttached = false;
  }

  function onPlaybackEvent(event) {
    if (event?.currentTarget && event.currentTarget !== videoElement) return;
    if (youtubeAdHold || youtubeAdShowing(videoElement)) {
      if (youtubeAdHold && !youtubeAdShowing(videoElement) && recaptureTimer === null) scheduleRecapture();
      return;
    }
    if (event?.type === 'emptied') clearNativeGrant();
    // A jump can finish between Agent polls (including native EOF loop).
    // Retain the event epoch with this exact grant even while a command is pending.
    if (['seeking', 'seeked'].includes(event?.type) && nativeGrant && isNativeGrantCurrent(nativeGrant)) {
      nativeGrant.seekEpoch += 1;
    }
    if (['pause', 'seeking', 'seeked', 'ratechange', 'ended', 'loadedmetadata', 'emptied'].includes(event?.type)) {
      retireAudioSource('playback-' + event.type);
      if (audioReaderHealth) audioReaderHealth.progress = null;
    }
    const force = event?.type && event.type !== 'timeupdate';
    if (event?.type === 'play' || event?.type === 'playing') {
      ensureCaptureForPlayback(event.type);
    } else if (event?.type === 'seeked') {
      callbackSeekCompleted = true;
    } else if (event?.type === 'ended') {
      reportStatus('ended');
      scheduleRecapture();
    } else if (event?.type === 'loadedmetadata' || event?.type === 'emptied') {
      if (event.type === 'emptied' || !capturedVideoIsCurrent(videoElement)) {
        // Keep the original source pin until startCapture binds a fresh
        // decoder and media ID, even if the next source already has metadata.
        controlMediaId = null;
        watchMediaKey = null;
        retireVideoSource();
        scheduleRecapture();
      }
    }
    reportPlayback(force);
  }

  // Read-only status is scoped to the exact permission token; never infer
  // media time from captured frame timestamps or generic player messages.
  // Even stationary paused media needs a bounded heartbeat.
  function reportNativePlaybackState(force) {
    const grant = nativeGrant;
    if (!nativePlaybackStateSupported || !grant || !isNativeGrantCurrent(grant) || nativePlaybackPending === grant) return;
    const now = performance.now();
    if (!force && Number.isFinite(grant.lastStateMs) && now >= grant.lastStateMs
        && now - grant.lastStateMs < PLAYBACK_REPORT_INTERVAL_MS) return;
    grant.lastStateMs = now;
    const video = grant.video;
    sendJsonMessage({
      type: 'video-control-state-v1', playerId: currentPlayerId, token: grant.token,
      currentTime: Number.isFinite(video.currentTime) ? video.currentTime : null,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : null,
      paused: !!video.paused, seeking: !!video.seeking, ended: !!video.ended,
      seekEpoch: grant.seekEpoch, guardedPlayV1: true,
      ...(nativePlaybackLoopSupported && typeof video.loop === 'boolean' ? {loop:video.loop} : {}),
    });
  }

  function reportPlayback(force) {
    if (retireChangedYoutubePage()) return;
    if (nativeGrant && !isNativeGrantCurrent(nativeGrant)) clearNativeGrant();
    if (audioScope && !scopedAudioMediaIsCurrent(audioScope)) retireAudioSource('scope-no-longer-current');
    if (!currentPlayerId || !controlMediaId || !capturedVideoIsCurrent(videoElement)
      || !webSocket || webSocket.readyState !== WebSocket.OPEN) return;

    reportNativePlaybackState(force);
    const duration = Number.isFinite(videoElement.duration) ? videoElement.duration : null;
    const currentTime = Number.isFinite(videoElement.currentTime)
      ? videoElement.currentTime
      : null;

    const payload = {
      type: 'playback',
      playerId: currentPlayerId,
      currentTime,
      duration,
      paused: videoElement.paused,
      playbackRate: Number.isFinite(videoElement.playbackRate) ? videoElement.playbackRate : null,
      seeking: !!videoElement.seeking,
    };

    if (!force && !shouldSendPlayback(payload)) return;
    lastPlaybackPayload = payload;
    webSocket.send(JSON.stringify(payload));
  }

  function sendJsonMessage(payload) {
    if (!webSocket || webSocket.readyState !== WebSocket.OPEN) return;
    webSocket.send(JSON.stringify(payload));
  }

  function shouldSendPlayback(payload) {
    if (!lastPlaybackPayload) return true;
    if (payload.paused !== lastPlaybackPayload.paused) return true;
    if (payload.playbackRate !== lastPlaybackPayload.playbackRate) return true;
    if (payload.seeking !== lastPlaybackPayload.seeking) return true;
    if (payload.duration !== lastPlaybackPayload.duration) return true;
    if (payload.currentTime === null || lastPlaybackPayload.currentTime === null) return true;
    return Math.abs(payload.currentTime - lastPlaybackPayload.currentTime) >= 0.25;
  }

  function stopAudioCapture(reason = 'source-state') {
    retireAudioSource(reason);
    stopAudioTrackProcessor(reason);
    if (audioCaptureSourceNode && audioProcessorNode) {
      try {
        audioCaptureSourceNode.disconnect(audioProcessorNode);
      } catch {
        // ignore
      }
    }
    if (audioProcessorNode) {
      audioProcessorNode.onaudioprocess = null;
      try {
        audioProcessorNode.disconnect();
      } catch {
        // ignore
      }
      audioProcessorNode = null;
    }
    if (audioCaptureSinkNode) {
      try {
        audioCaptureSinkNode.disconnect();
      } catch {
        // ignore
      }
      audioCaptureSinkNode = null;
    }
    audioCaptureSourceNode = null;
    audioSourceStream = null;
    audioCaptureMode = null;
    lastAudioChunkWallMs = null;
    audioClockFaults = 0;
    lastAudioClockFaultMs = null;
    audioClockFallbackAttempted = false;
    audioReaderRestartUsed = false;
  }

  function stopAudioTrackProcessor(reason = 'source-state') {
    retireAudioSource(reason);
    audioTrackProcessorRunning = false;
    audioReaderHealth = null;
    if (audioFallbackTimer !== null) {
      clearTimeout(audioFallbackTimer);
      audioFallbackTimer = null;
    }
    if (audioTrackReader) {
      audioTrackReader.cancel().catch(() => { });
      audioTrackReader.releaseLock();
      audioTrackReader = null;
    }
    audioTrackProcessor = null;
  }

  function cleanup(keepPlayerId = false, keepWebSocket = false) {
    stopYouTubeAdCaptureObserver();
    cancelScheduledRecapture();
    stopReconnectTimer();
    if (connectTimeoutTimer && !keepWebSocket) {
      clearTimeout(connectTimeoutTimer);
      connectTimeoutTimer = null;
    }

    stopPlaybackReporter();
    stopStatusReporter();
    detachVideoListeners();
    stopTrackProcessor();
    videoReaderFallbackMediaId = null;
    videoEncoderRetryMediaId = null;
    stopAudioCapture();

    cancelScheduledVideoFrame();

    retireVideoSource();
    if (encoder) {
      const oldEncoder = encoder;
      encoder = null;
      if (oldEncoder.state !== 'closed') oldEncoder.close();
    }

    if (webSocket && !keepWebSocket) {
      suppressReconnect = true;
      webSocket.onopen = null;
      webSocket.onmessage = null;
      webSocket.onclose = null;
      webSocket.onerror = null;
      webSocket.close();
      webSocket = null;
    }

    if (videoTrack) {
      const retiredTrack = videoTrack;
      videoTrack = null;
      retiredTrack.onended = null;
      retiredTrack.stop();
    }
    if (audioTrack) {
      audioTrack.stop();
      audioTrack = null;
    }
    capturedAudioSelection = null;
    mediaStream = null;
    videoElement = null;
    controlMediaId = null;
    watchMediaKey = null;
    scopedAudioCapturePage = null;
    captureStreamSupported = false;
    lastVideoSrc = null;
    lastVideoStream = undefined;
    resetMetricsWindow();
    activeEncoderConfig = null;
    currentCodec = null;
    currentResolution = null;
    lastDecoderConfigSig = null;
    pendingDecoderConfig = null;
    lastEncodedTimestampUs = null;
    lastEncodeCadenceUs = null;
    lastEncodeGapUs = null;
    nextEncodeTimestampUs = null;
    callbackClockIsMedia = null;
    callbackSeekCompleted = false;
    framesSinceKeyframe = 0;
    lastKeyframeAtMs = null;
    forceNextKeyframe = false;

    if (!keepPlayerId) {
      currentPlayerId = null;
    }
  }

  function shouldReconnect() {
    return captureActive && currentPlayerId !== null;
  }

  function scheduleReconnect() {
    if (!shouldReconnect()) return;
    if (reconnectTimer) return;
    const captureId = currentCaptureId;
    const timer = setInterval(() => {
      if (reconnectTimer !== timer) return;
      if (!isCurrentCapture(captureId)) {
        stopReconnectTimer();
        return;
      }
      if (!webSocket || webSocket.readyState === WebSocket.CLOSED) {
        connectWebSocket();
      }
    }, RECONNECT_INTERVAL_MS);
    reconnectTimer = timer;
  }

  function stopReconnectTimer() {
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function reportStatus(status, error) {
    if (currentPlayerId === null) return;
    const stats = status === 'waiting-ad' ? null : buildStreamStats(status === 'capturing');
    chrome.runtime.sendMessage({
      type: 'STREAM_STATUS',
      playerId: currentPlayerId,
      captureId: currentCaptureId,
      mediaId: controlMediaId,
      status,
      error,
      stats,
    });
    if (webSocket && webSocket.readyState === WebSocket.OPEN) {
      webSocket.send(JSON.stringify({
        type: 'status',
        playerId: currentPlayerId,
        status,
        error: error || null,
        stats,
      }));
    }
  }

  consumePendingSearchRequest();
}
