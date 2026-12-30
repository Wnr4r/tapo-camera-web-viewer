const elements = {
  cameraGrid: document.querySelector("#camera-grid"),
  cameraCardTemplate: document.querySelector("#camera-card-template"),
  wallLoading: document.querySelector("#wall-loading"),
  wallModeGroup: document.querySelector("#wall-mode-group"),
  wallReadyCount: document.querySelector("#wall-ready-count"),
  wallRecordingCount: document.querySelector("#wall-recording-count"),
  recordingGrid: document.querySelector("#recording-grid"),
  recordingPanelTemplate: document.querySelector("#recording-panel-template"),
  archiveRoomTabs: document.querySelector("#archive-room-tabs"),
  streamState: document.querySelector("#stream-state"),
  streamStateText: document.querySelector("#stream-state .status-text"),
  cameraCount: document.querySelector("#camera-count"),
  configuredCount: document.querySelector("#configured-count"),
  readyCount: document.querySelector("#ready-count"),
  runningCount: document.querySelector("#running-count"),
  recordingCount: document.querySelector("#recording-count"),
  healthTitle: document.querySelector("#health-title"),
  healthCopy: document.querySelector("#health-copy"),
  deskClock: document.querySelector("#desk-clock"),
  labelsToggle: document.querySelector("#labels-toggle"),
  themeToggle: document.querySelector("#theme-toggle"),
  themeToggleLabel: document.querySelector("#theme-toggle-label"),
  metaThemeColor: document.querySelector("#meta-theme-color"),
  confirmDialog: document.querySelector("#confirm-dialog"),
  confirmTitle: document.querySelector("#confirm-title"),
  confirmBody: document.querySelector("#confirm-body"),
  confirmAccept: document.querySelector("#confirm-accept")
};

const state = {
  cards: new Map(),
  players: new Map(),
  recordingPanels: new Map(),
  recordingLibrary: new Map(),
  focusedRecordings: new Map(),
  expandedRecordingLists: new Map(),
  selectedRecordings: new Map(),
  clipFilters: new Map(),
  expandedEventTimelines: new Map(),
  pendingRecordingActions: new Set(),
  pendingLibraryActions: new Set(),
  libraryMessages: new Map(),
  libraryMessageTimers: new Map(),
  statusPollTimer: null,
  recordingsPollTimer: null,
  clockTimer: null,
  statusRequestInFlight: false,
  recordingsRequestInFlight: false,
  isPageVisible: document.visibilityState !== "hidden",
  showCameraLabels: true,
  theme: "dark",
  wallMode: "grid",
  focusedCameraId: null,
  activeArchiveRoom: "all"
};

const CAMERA_LABELS_STORAGE_KEY = "tapo-viewer:show-camera-labels";
const THEME_STORAGE_KEY = "tapo-viewer:theme";

const RECORD_ICON_SVG =
  '<circle cx="8" cy="8" r="4.5" fill="currentColor" />';
const STOP_ICON_SVG =
  '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" />';

function formatDate(value) {
  if (!value) {
    return "—";
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf())
    ? value
    : parsed.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false
      });
}

function formatDuration(value) {
  if (!Number.isFinite(value) || value <= 0) {
    return "< 1 min";
  }

  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const seconds = Math.round(value % 60);
  const parts = [];

  if (hours > 0) {
    parts.push(`${hours}h`);
  }

  if (minutes > 0) {
    parts.push(`${minutes}m`);
  }

  if (hours === 0) {
    parts.push(`${seconds}s`);
  }

  return parts.join(" ");
}

function formatBytes(value) {
  if (!Number.isFinite(value) || value < 1024) {
    return `${Math.max(0, value || 0)} B`;
  }

  const units = ["KB", "MB", "GB", "TB"];
  let size = value / 1024;
  let index = 0;

  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }

  return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[index]}`;
}

function formatRelativeRetryTime(value) {
  if (!value) {
    return null;
  }

  const parsed = new Date(value);

  if (Number.isNaN(parsed.valueOf())) {
    return null;
  }

  const diffMs = parsed.valueOf() - Date.now();

  if (diffMs <= 1000) {
    return "retrying now";
  }

  const totalSeconds = Math.ceil(diffMs / 1000);

  if (totalSeconds < 60) {
    return `retrying in ${totalSeconds}s`;
  }

  const totalMinutes = Math.ceil(totalSeconds / 60);

  if (totalMinutes < 60) {
    return `retrying in ${totalMinutes}m`;
  }

  const totalHours = Math.ceil(totalMinutes / 60);
  return `retrying in ${totalHours}h`;
}

function formatClipTitle(recording) {
  if (!recording) {
    return "Select a clip";
  }

  if (Number.isFinite(recording.chunkIndex)) {
    return `Clip ${recording.chunkIndex + 1}, ${formatDate(recording.startedAt)}`;
  }

  return `Clip from ${formatDate(recording.startedAt)}`;
}

function formatTriggerSource(source) {
  if (!source) {
    return "Manual";
  }

  const normalized = String(source).toLowerCase();
  if (normalized === "motion") {
    return "Motion";
  }

  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function getPolicySummary(policy) {
  const chunkSeconds = policy?.chunkSeconds || 60;

  if (!policy?.enabled) {
    return `${chunkSeconds}s max clips. Set RECORDING_RETENTION_MAX_CLIPS or RECORDING_RETENTION_MAX_AGE_DAYS in .env to enable automatic retention.`;
  }

  const parts = [`${chunkSeconds}s max clips`];

  if (Number.isFinite(policy?.maxClips)) {
    parts.push(`keeps last ${policy.maxClips} non-permanent`);
  }

  if (Number.isFinite(policy?.maxAgeDays)) {
    parts.push(`keeps ${policy.maxAgeDays} day${policy.maxAgeDays === 1 ? "" : "s"}`);
  }

  return `${parts.join(", ")}.`;
}

function isCompactViewport() {
  return window.matchMedia("(max-width: 760px)").matches;
}

function readStoredValue(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function persistValue(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage privacy / quota errors.
  }
}

function applyTheme(theme) {
  const resolved = theme === "light" ? "light" : "dark";
  state.theme = resolved;

  if (resolved === "light") {
    document.documentElement.dataset.theme = "light";
  } else {
    delete document.documentElement.dataset.theme;
  }

  if (elements.metaThemeColor) {
    elements.metaThemeColor.setAttribute("content", resolved === "light" ? "#f1f5f9" : "#0c1015");
  }

  if (elements.themeToggle) {
    const isLight = resolved === "light";
    elements.themeToggle.setAttribute("aria-pressed", String(isLight));
    elements.themeToggle.setAttribute(
      "aria-label",
      isLight ? "Switch to dark appearance" : "Switch to light appearance"
    );
  }

  if (elements.themeToggleLabel) {
    elements.themeToggleLabel.textContent = resolved === "light" ? "Night" : "Day";
  }
}

function initThemeToggle() {
  const stored = readStoredValue(THEME_STORAGE_KEY);
  applyTheme(stored === "light" ? "light" : "dark");

  elements.themeToggle?.addEventListener("click", () => {
    const next = state.theme === "light" ? "dark" : "light";
    applyTheme(next);
    persistValue(THEME_STORAGE_KEY, next);
  });
}

function applyCameraLabels(visible) {
  state.showCameraLabels = visible;
  document.body.classList.toggle("labels-hidden", !visible);

  if (elements.labelsToggle) {
    elements.labelsToggle.checked = visible;
    elements.labelsToggle.setAttribute("aria-checked", String(visible));
  }
}

function initCameraLabelsToggle() {
  const stored = readStoredValue(CAMERA_LABELS_STORAGE_KEY);
  applyCameraLabels(stored !== "hidden");

  elements.labelsToggle?.addEventListener("change", () => {
    const visible = elements.labelsToggle.checked;
    applyCameraLabels(visible);
    persistValue(CAMERA_LABELS_STORAGE_KEY, visible ? "visible" : "hidden");
  });
}

function askConfirm({ title, body, acceptLabel }) {
  if (!elements.confirmDialog || typeof elements.confirmDialog.showModal !== "function") {
    return Promise.resolve(window.confirm(body));
  }

  elements.confirmTitle.textContent = title;
  elements.confirmBody.textContent = body;
  elements.confirmAccept.textContent = acceptLabel || "Delete";

  return new Promise((resolve) => {
    const handleClose = () => {
      elements.confirmDialog.removeEventListener("close", handleClose);
      resolve(elements.confirmDialog.returnValue === "confirm");
    };

    elements.confirmDialog.addEventListener("close", handleClose);
    elements.confirmDialog.showModal();
  });
}

function getStatusPollDelay() {
  if (!state.isPageVisible) {
    return 30000;
  }

  if (navigator.connection?.saveData) {
    return 15000;
  }

  return isCompactViewport() ? 8000 : 5000;
}

function getRecordingsPollDelay() {
  if (!state.isPageVisible) {
    return 60000;
  }

  if (navigator.connection?.saveData) {
    return 30000;
  }

  return isCompactViewport() ? 20000 : 15000;
}

function getVisibleEventCount() {
  return isCompactViewport() ? 3 : 5;
}

function getVisibleRecordingCount() {
  return isCompactViewport() ? 4 : 6;
}

function getEventStateLabel(eventDetection) {
  if (!eventDetection?.enabled) {
    return "Detection off";
  }

  if (eventDetection.activeEventId) {
    return eventDetection.activeEventType === "person" ? "Person seen" : "Motion active";
  }

  if (!eventDetection.motionRecordingEnabled && eventDetection.connected) {
    return "Detect only";
  }

  if (eventDetection.connected) {
    return "Listening";
  }

  if (eventDetection.lastError) {
    return "Retrying";
  }

  return "Connecting";
}

function getEventCopy(camera) {
  const eventDetection = camera.eventDetection || null;
  const events = Array.isArray(camera.events) ? camera.events : [];

  if (!eventDetection?.enabled) {
    return "Motion detection is disabled for this camera. Enable ONVIF events to capture motion-triggered clips.";
  }

  if (!eventDetection.connected) {
    if (eventDetection.lastError) {
      const lastReply = eventDetection.lastPullAt
        ? ` Last reply: ${formatDate(eventDetection.lastPullAt)}.`
        : "";
      return `Retrying ONVIF: ${eventDetection.lastError}.${lastReply}`;
    }
    return "Waiting for the camera’s first ONVIF event reply.";
  }

  if (!eventDetection.motionRecordingEnabled && eventDetection.activeEventId) {
    return "Motion is active, and automatic clip capture is paused for this room.";
  }

  if (!eventDetection.motionRecordingEnabled) {
    return "The ONVIF detector is still listening. Turn auto-save back on to capture clips automatically.";
  }

  if (eventDetection.activeEventId && camera.recording?.isRecording) {
    return "Motion is active and recording automatically. Each clip appears here as soon as it finishes.";
  }

  if (events.length > 0) {
    return "Recent detections link directly to the clip captured for each event.";
  }

  return "Listening for ONVIF motion events from this camera.";
}

function getMotionRecordingCopy(camera) {
  const eventDetection = camera.eventDetection || null;

  if (!camera.configured) {
    return "Configure this camera before enabling motion auto-save.";
  }

  if (!eventDetection?.enabled) {
    return "Motion auto-save requires ONVIF motion detection to be enabled.";
  }

  return eventDetection.motionRecordingEnabled
    ? "Motion or a detected person starts recording automatically."
    : "Detections stay in the timeline without starting a new recording.";
}

function formatEventMeta(event) {
  if (event.status === "active" || !event.endedAt) {
    return `Started ${formatDate(event.startedAt)} (active)`;
  }

  return `${formatDate(event.startedAt)} to ${formatDate(event.endedAt)}`;
}

function getEventDetail(event) {
  if (event.recordingError) {
    return event.recordingError;
  }

  if (event.linkedRecordings?.length) {
    const count = event.linkedRecordings.length;
    const source = String(event.source || "onvif").toUpperCase();
    return `${count} linked clip${count === 1 ? "" : "s"} via ${source}`;
  }

  if (event.status === "active") {
    return "Recording in progress or finalizing clip.";
  }

  return `No saved clip linked to this ${event.type || "motion"} event.`;
}

function formatTimeAgo(value) {
  const minutes = Math.floor((Date.now() - Date.parse(value)) / 60000);

  if (minutes < 1) {
    return "Just now";
  }

  if (minutes < 60) {
    return `${minutes} min ago`;
  }

  const hours = Math.floor(minutes / 60);

  if (hours < 24) {
    return `${hours} h ago`;
  }

  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function openClip(cameraId, panel, recordingId) {
  state.clipFilters.set(cameraId, "all");
  setFocusedRecordingId(cameraId, recordingId);
  rerenderRecordingPanel(cameraId);
  panel.playerShell.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function updateLastDetection(panel, event) {
  const seenAt = event?.lastSeenAt || event?.startedAt;

  panel.lastLabel.textContent = event ? event.label || "Motion detected" : "None yet";
  panel.lastTime.textContent = seenAt ? `${formatTimeAgo(seenAt)}, ${formatDate(seenAt)}` : "";
  panel.lastTime.dateTime = seenAt || "";
  panel.lastClipButton.hidden = !event?.linkedRecordings?.length;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const payload = await response.json().catch(() => ({}));

  if (response.status === 401) {
    window.location.replace("/login");
  }

  if (!response.ok) {
    throw new Error(payload.error || `Request failed (${response.status})`);
  }

  return payload;
}

function setStatusTag(tagElement, textElement, text, { ready = false, recording = false } = {}) {
  if (textElement) {
    textElement.textContent = text;
  }
  if (tagElement) {
    tagElement.classList.toggle("ready", ready);
    tagElement.classList.toggle("recording", recording);
  }
}

function setOverlay(card, title, copy) {
  card.overlayTitle.textContent = title;
  card.overlayCopy.textContent = copy;
}

function setOverlayVisibility(card, visible) {
  card.overlay.hidden = !visible;
}

const LIVE_STALL_MS = 12000;

function checkLivePlayback() {
  if (document.hidden) {
    return;
  }

  const now = performance.now();
  for (const [cameraId, playerState] of state.players) {
    const { video, playlistUrl, sourceAttached } = playerState;
    if (!sourceAttached || playerState.userPaused || playerState.autoplayBlocked) {
      playerState.lastProgressAt = null;
      continue;
    }

    // HLS can keep downloading and seeking even when the decoder stops presenting frames.
    const quality = video.getVideoPlaybackQuality?.();
    const progress = video.paused ? "paused" : quality?.totalVideoFrames
      ? quality.totalVideoFrames - quality.droppedVideoFrames
      : video.currentTime;
    if (playerState.lastProgressAt === null || progress !== playerState.lastProgress) {
      playerState.lastProgress = progress;
      playerState.lastProgressAt = now;
    } else if (now - playerState.lastProgressAt >= LIVE_STALL_MS) {
      console.warn(`[${cameraId}] Live playback stalled; reconnecting player`);
      destroyPlayer(cameraId);
      attachPlayer(cameraId, video, playlistUrl);
    }
  }
}

function getPlayerState(cameraId) {
  if (!state.players.has(cameraId)) {
    state.players.set(cameraId, {
      player: null,
      sourceAttached: false,
      playlistUrl: null,
      video: null,
      userPaused: false,
      autoplayBlocked: false,
      lastProgressAt: null,
      recoveryAttempts: 0
    });
  }

  return state.players.get(cameraId);
}

function playLiveVideo(cameraId, playerState) {
  if (playerState.userPaused || playerState.autoplayBlocked) {
    return;
  }

  playerState.video.play().catch((error) => {
    if (error.name === "NotAllowedError") {
      playerState.autoplayBlocked = true;
    }
    console.warn(`[${cameraId}] Live playback failed`, error);
  });
}

function destroyPlayer(cameraId) {
  const playerState = getPlayerState(cameraId);
  playerState.sourceAttached = false;

  if (playerState.player && typeof playerState.player.destroy === "function") {
    playerState.player.destroy();
  }

  if (playerState.video) {
    playerState.video.removeAttribute("src");
  }

  playerState.player = null;
  playerState.lastProgressAt = null;
  playerState.recoveryAttempts = 0;
  playerState.playlistUrl = null;
}

function attachPlayer(cameraId, video, playlistUrl) {
  const playerState = getPlayerState(cameraId);

  playerState.video = video;

  if (playerState.sourceAttached && playerState.playlistUrl === playlistUrl) {
    return;
  }

  destroyPlayer(cameraId);
  playerState.video = video;

  if (window.Hls?.isSupported()) {
    const hls = new window.Hls({
      liveDurationInfinity: true,
      liveSyncDurationCount: 2,
      liveMaxLatencyDurationCount: 4,
      maxLiveSyncPlaybackRate: 1.8,
      backBufferLength: 0,
      maxBufferLength: 4,
      maxMaxBufferLength: 6,
      enableWorker: true
    });

    hls.loadSource(playlistUrl);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      const liveEdge = hls.liveSyncPosition;

      if (typeof liveEdge === "number") {
        video.currentTime = liveEdge;
      }

      playLiveVideo(cameraId, playerState);
      playerState.sourceAttached = true;
      playerState.playlistUrl = playlistUrl;
      playerState.recoveryAttempts = 0;
    });
    hls.on(window.Hls.Events.LEVEL_UPDATED, (_event, data) => {
      if (!data.details?.live || video.paused) {
        return;
      }

      const liveEdge = hls.liveSyncPosition;

      if (typeof liveEdge !== "number") {
        return;
      }

      const latency = liveEdge - video.currentTime;

      if (latency > 3) {
        video.currentTime = liveEdge;
      }
    });
    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) {
        return;
      }

      const maxRecoveryAttempts = 5;

      if (playerState.recoveryAttempts >= maxRecoveryAttempts) {
        console.error(`[${cameraId}] Recovery exhausted after ${maxRecoveryAttempts} attempts, destroying player`);
        destroyPlayer(cameraId);
        return;
      }

      playerState.recoveryAttempts += 1;

      switch (data.type) {
        case window.Hls.ErrorTypes.NETWORK_ERROR:
          hls.startLoad();
          break;
        case window.Hls.ErrorTypes.MEDIA_ERROR:
          hls.recoverMediaError();
          break;
        default:
          destroyPlayer(cameraId);
          break;
      }
    });
    hls.on(window.Hls.Events.FRAG_LOADED, () => {
      playerState.recoveryAttempts = 0;
    });

    playerState.player = hls;
    return;
  }

  if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = playlistUrl;
    video.addEventListener(
      "loadedmetadata",
      () => {
        if (video.seekable && video.seekable.length > 0) {
          video.currentTime = video.seekable.end(0);
        }

        playLiveVideo(cameraId, playerState);
      },
      { once: true }
    );
    playerState.sourceAttached = true;
    playerState.playlistUrl = playlistUrl;
  }
}

function clearRecordingPlayer(panel) {
  panel.player.pause();
  panel.player.removeAttribute("src");
  panel.player.dataset.recordingId = "";
  panel.player.load();
}

function getFocusedRecordingId(cameraId) {
  return state.focusedRecordings.get(cameraId) || null;
}

function setFocusedRecordingId(cameraId, recordingId) {
  if (!recordingId) {
    state.focusedRecordings.delete(cameraId);
    return;
  }

  state.focusedRecordings.set(cameraId, recordingId);
}

function getSelectedRecordingIds(cameraId) {
  if (!state.selectedRecordings.has(cameraId)) {
    state.selectedRecordings.set(cameraId, new Set());
  }

  return state.selectedRecordings.get(cameraId);
}

function replaceSelectedRecordingIds(cameraId, recordingIds) {
  state.selectedRecordings.set(cameraId, new Set(recordingIds));
}

function clearSelectedRecordingIds(cameraId) {
  state.selectedRecordings.delete(cameraId);
}

function toggleSelectedRecordingId(cameraId, recordingId, selected) {
  const selectedIds = getSelectedRecordingIds(cameraId);

  if (selected) {
    selectedIds.add(recordingId);
    return;
  }

  selectedIds.delete(recordingId);

  if (selectedIds.size === 0) {
    clearSelectedRecordingIds(cameraId);
  }
}

function getClipFilter(cameraId) {
  return state.clipFilters.get(cameraId) || "all";
}

function clearLibraryMessage(cameraId) {
  const timerId = state.libraryMessageTimers.get(cameraId);

  if (timerId) {
    window.clearTimeout(timerId);
    state.libraryMessageTimers.delete(cameraId);
  }

  state.libraryMessages.delete(cameraId);
}

function rerenderRecordingPanel(cameraId) {
  const camera = state.recordingLibrary.get(cameraId);

  if (camera) {
    updateRecordingPanel(camera);
  }
}

function setLibraryMessage(cameraId, type, text) {
  clearLibraryMessage(cameraId);

  if (!text) {
    rerenderRecordingPanel(cameraId);
    return;
  }

  state.libraryMessages.set(cameraId, { type, text });
  rerenderRecordingPanel(cameraId);

  const timerId = window.setTimeout(() => {
    clearLibraryMessage(cameraId);
    rerenderRecordingPanel(cameraId);
  }, 6000);

  state.libraryMessageTimers.set(cameraId, timerId);
}

function formatClock(date = new Date()) {
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

function tickClocks() {
  const now = new Date();
  const label = formatClock(now);

  if (elements.deskClock) {
    elements.deskClock.textContent = label;
    elements.deskClock.dateTime = now.toISOString();
  }

  for (const card of state.cards.values()) {
    if (card.clock) {
      card.clock.textContent = label;
      card.clock.dateTime = now.toISOString();
    }
  }
}

function startClocks() {
  tickClocks();

  if (state.clockTimer) {
    return;
  }

  state.clockTimer = window.setInterval(tickClocks, 1000);
}

function stopClocks() {
  if (!state.clockTimer) {
    return;
  }

  window.clearInterval(state.clockTimer);
  state.clockTimer = null;
}

function observeSectionNav() {
  const links = [...document.querySelectorAll(".section-nav-link")];
  const sections = links
    .map((link) => document.querySelector(link.getAttribute("href")))
    .filter(Boolean);

  if (links.length === 0 || sections.length === 0 || !("IntersectionObserver" in window)) {
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((left, right) => right.intersectionRatio - left.intersectionRatio)[0];

      if (!visible) {
        return;
      }

      const id = `#${visible.target.id}`;

      for (const link of links) {
        const isCurrent = link.getAttribute("href") === id;
        link.classList.toggle("is-current", isCurrent);

        if (isCurrent) {
          link.setAttribute("aria-current", "location");
        } else {
          link.removeAttribute("aria-current");
        }
      }
    },
    { rootMargin: "-20% 0px -65% 0px", threshold: [0.1, 0.35, 0.7] }
  );

  sections.forEach((section) => observer.observe(section));
}

function applyWallLayout() {
  const cardEntries = [...state.cards.entries()];
  const count = cardEntries.length;

  if (elements.wallModeGroup) {
    elements.wallModeGroup.hidden = count < 2;
  }

  if (count < 2) {
    state.wallMode = "grid";
    state.focusedCameraId = null;
  } else if (state.wallMode === "focus" && !state.cards.has(state.focusedCameraId)) {
    state.focusedCameraId = cardEntries[0][0];
  }

  if (state.wallMode === "focus" && count >= 2) {
    elements.cameraGrid.dataset.mode = "focus";
    delete elements.cameraGrid.dataset.layout;
  } else {
    delete elements.cameraGrid.dataset.mode;
    elements.cameraGrid.dataset.layout = count === 1 ? "single" : count === 2 ? "dual" : "grid";
  }

  for (const button of document.querySelectorAll("[data-wall-mode]")) {
    const active = button.dataset.wallMode === state.wallMode;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }

  for (const [cameraId, card] of cardEntries) {
    const isFocused = state.wallMode === "focus" && state.focusedCameraId === cameraId;
    card.root.classList.toggle("is-focused", isFocused);
    card.focusButton.hidden = count < 2;
    card.focusButton.textContent = isFocused ? "Exit focus" : "Focus";
    card.focusButton.setAttribute("aria-pressed", String(isFocused));
  }
}

function initWallModeControls() {
  for (const button of document.querySelectorAll("[data-wall-mode]")) {
    button.addEventListener("click", () => {
      const nextMode = button.dataset.wallMode;
      state.wallMode = nextMode === "focus" ? "focus" : "grid";

      if (state.wallMode === "focus" && !state.focusedCameraId && state.cards.size > 0) {
        state.focusedCameraId = state.cards.keys().next().value;
      }

      applyWallLayout();
    });
  }
}

function setRecordButton(card, status) {
  const recordingActive = Boolean(status.recording?.isRecording);
  const isPending = state.pendingRecordingActions.has(status.id);

  card.root.classList.toggle("is-recording", recordingActive);
  card.recordLabel.textContent = isPending
    ? recordingActive
      ? "Stopping…"
      : "Starting…"
    : recordingActive
      ? "Stop recording"
      : "Record";
  card.recordIcon.innerHTML = recordingActive ? STOP_ICON_SVG : RECORD_ICON_SVG;
  card.recordButton.classList.toggle("recording", recordingActive);
  card.recordButton.classList.toggle("is-loading", isPending);
  card.recordButton.dataset.recording = String(recordingActive);
  card.recordButton.disabled = !status.configured || isPending;
}

const PTZ_REPEAT_MS = 350;
const PTZ_RETRY_MS = 30000;

function setupPtz(card, cameraId) {
  const base = `/api/cameras/${encodeURIComponent(cameraId)}/ptz`;
  let repeatTimer = null;
  let inFlight = false;

  const note = (text) => {
    card.ptzNote.textContent = text;
  };

  async function send(path, body) {
    try {
      await requestJson(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
      note("");
      return true;
    } catch (error) {
      note(error.message);
      return false;
    }
  }

  async function step(direction) {
    if (inFlight) return true;
    inFlight = true;
    try {
      return await send("/move", { direction });
    } finally {
      inFlight = false;
    }
  }

  function release() {
    window.clearInterval(repeatTimer);
    repeatTimer = null;
    card.ptz.querySelectorAll(".is-held").forEach((button) => button.classList.remove("is-held"));
  }

  card.ptz.querySelectorAll("[data-ptz]").forEach((button) => {
    const direction = button.dataset.ptz;

    button.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      release();
      button.classList.add("is-held");
      step(direction);
      repeatTimer = window.setInterval(async () => {
        if (!(await step(direction))) release();
      }, PTZ_REPEAT_MS);
    });

    for (const type of ["pointerup", "pointerleave", "pointercancel"]) {
      button.addEventListener(type, release);
    }

    // Keyboard activation has no pointer events, so it takes a single step.
    button.addEventListener("click", (event) => {
      if (event.detail === 0) step(direction);
    });
  });

  card.ptz.querySelector('[data-role="ptz-stop"]').addEventListener("click", () => {
    release();
    send("/stop");
  });

  card.ptzPresets.addEventListener("change", async () => {
    const id = card.ptzPresets.value;
    if (!id) return;
    await send("/presets/goto", { id });
    card.ptzPresets.value = "";
  });

  async function loadCapabilities() {
    let result;
    try {
      result = await requestJson(base);
    } catch {
      window.setTimeout(loadCapabilities, PTZ_RETRY_MS);
      return;
    }

    if (result.supported === null) {
      window.setTimeout(loadCapabilities, PTZ_RETRY_MS);
      return;
    }

    card.ptz.hidden = !result.supported;
    card.ptzPresets.replaceChildren(new Option("Go to preset…", ""));
    for (const preset of result.presets || []) {
      card.ptzPresets.append(new Option(preset.name, preset.id));
    }
    card.ptzPresetsWrap.hidden = !(result.presets || []).length;
  }

  loadCapabilities();
}

function createCard(status) {
  const fragment = elements.cameraCardTemplate.content.cloneNode(true);
  const root = fragment.querySelector(".monitor-card");
  root.dataset.cameraId = status.id;

  const card = {
    root,
    name: root.querySelector('[data-role="name"]'),
    hudName: root.querySelector('[data-role="hud-name"]'),
    state: root.querySelector('[data-role="state"]'),
    stateText: root.querySelector('[data-role="state-text"]'),
    subtitle: root.querySelector('[data-role="subtitle"]'),
    video: root.querySelector('[data-role="video"]'),
    overlay: root.querySelector('[data-role="overlay"]'),
    overlayTitle: root.querySelector('[data-role="overlay-title"]'),
    overlayCopy: root.querySelector('[data-role="overlay-copy"]'),
    clock: root.querySelector('[data-role="clock"]'),
    host: root.querySelector('[data-role="host"]'),
    path: root.querySelector('[data-role="path"]'),
    playlist: root.querySelector('[data-role="playlist"]'),
    codec: root.querySelector('[data-role="codec"]'),
    pid: root.querySelector('[data-role="pid"]'),
    restarts: root.querySelector('[data-role="restarts"]'),
    restartButton: root.querySelector('[data-role="restart"]'),
    recordButton: root.querySelector('[data-role="record"]'),
    recordLabel: root.querySelector('[data-role="record-label"]'),
    recordIcon: root.querySelector('[data-role="record"] .btn-icon'),
    focusButton: root.querySelector('[data-role="focus"]'),
    ptz: root.querySelector('[data-role="ptz"]'),
    ptzNote: root.querySelector('[data-role="ptz-note"]'),
    ptzPresetsWrap: root.querySelector('[data-role="ptz-presets-wrap"]'),
    ptzPresets: root.querySelector('[data-role="ptz-presets"]')
  };

  const playerState = getPlayerState(status.id);
  card.video.addEventListener("pause", () => {
    // Native video controls can swallow pointer and keyboard events.
    if (playerState.sourceAttached && card.video.paused && !card.video.ended && !card.video.error) {
      playerState.userPaused = navigator.userActivation?.isActive ?? true;
    }
  });
  card.video.addEventListener("play", () => {
    playerState.userPaused = false;
    playerState.autoplayBlocked = false;
    playerState.lastProgressAt = null;
  });

  card.focusButton.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    if (state.wallMode === "focus" && state.focusedCameraId === cameraId) {
      state.wallMode = "grid";
      state.focusedCameraId = null;
    } else {
      state.wallMode = "focus";
      state.focusedCameraId = cameraId;
    }
    applyWallLayout();
  });

  card.restartButton.addEventListener("click", async () => {
    card.restartButton.disabled = true;
    card.restartButton.classList.add("is-loading");
    card.restartButton.textContent = "Restarting…";

    try {
      await requestJson(`/api/cameras/${encodeURIComponent(status.id)}/restart`, {
        method: "POST"
      });
      destroyPlayer(status.id);
      setStatusTag(card.state, card.stateText, "Restarting worker");
      setOverlayVisibility(card, true);
      setOverlay(
        card,
        "Restart requested",
        "FFmpeg is restarting and will republish the HLS playlist shortly."
      );
    } catch (error) {
      console.error(error);
      setStatusTag(card.state, card.stateText, "Restart failed");
    } finally {
      window.setTimeout(() => {
        card.restartButton.disabled = false;
        card.restartButton.classList.remove("is-loading");
        card.restartButton.textContent = "Restart";
      }, 2000);
      fetchStatus();
    }
  });

  card.recordButton.addEventListener("click", async () => {
    const cameraId = root.dataset.cameraId;
    const stopRecording = card.recordButton.dataset.recording === "true";

    state.pendingRecordingActions.add(cameraId);
    card.recordButton.disabled = true;
    card.recordButton.classList.add("is-loading");
    card.recordLabel.textContent = stopRecording ? "Stopping…" : "Starting…";

    try {
      await requestJson(
        `/api/cameras/${encodeURIComponent(cameraId)}/recordings/${stopRecording ? "stop" : "start"}`,
        { method: "POST" }
      );
    } catch (error) {
      console.error(error);
      setStatusTag(card.state, card.stateText, stopRecording ? "Stop failed" : "Record failed");
    } finally {
      state.pendingRecordingActions.delete(cameraId);
      await Promise.all([fetchStatus(), fetchRecordings()]);
    }
  });

  setupPtz(card, status.id);

  if (elements.wallLoading) {
    elements.wallLoading.remove();
    elements.wallLoading = null;
  }

  elements.cameraGrid.append(root);
  state.cards.set(status.id, card);
  tickClocks();
  return card;
}

function getCard(status) {
  return state.cards.get(status.id) || createCard(status);
}

function createRecordingPanel(camera) {
  const fragment = elements.recordingPanelTemplate.content.cloneNode(true);
  const root = fragment.querySelector(".archive-desk");
  root.dataset.cameraId = camera.id;

  const panel = {
    root,
    name: root.querySelector('[data-role="camera-name"]'),
    state: root.querySelector('[data-role="recording-state"]'),
    stateText: root.querySelector('[data-role="recording-state-text"]'),
    pruneButton: root.querySelector('[data-role="prune"]'),
    clipToolbar: root.querySelector('[data-role="clip-toolbar"]'),
    clipFilters: root.querySelector('[data-role="clip-filters"]'),
    selectAllButton: root.querySelector('[data-role="select-all"]'),
    clearSelectionButton: root.querySelector('[data-role="clear-selection"]'),
    deleteSelectedButton: root.querySelector('[data-role="delete-selected"]'),
    copy: root.querySelector('[data-role="recording-copy"]'),
    retentionCopy: root.querySelector('[data-role="retention-copy"]'),
    feedback: root.querySelector('[data-role="feedback"]'),
    eventState: root.querySelector('[data-role="event-state"]'),
    eventStateText: root.querySelector('[data-role="event-state-text"]'),
    lastLabel: root.querySelector('[data-role="last-label"]'),
    lastTime: root.querySelector('[data-role="last-time"]'),
    lastClipButton: root.querySelector('[data-role="last-clip"]'),
    motionRecordingCopy: root.querySelector('[data-role="motion-recording-copy"]'),
    motionRecordingToggle: root.querySelector('[data-role="motion-recording-toggle"]'),
    eventCopy: root.querySelector('[data-role="event-copy"]'),
    eventList: root.querySelector('[data-role="event-list"]'),
    eventToggle: root.querySelector('[data-role="event-toggle"]'),
    playerShell: root.querySelector('[data-role="player-shell"]'),
    player: root.querySelector('[data-role="player"]'),
    selectedTitle: root.querySelector('[data-role="selected-title"]'),
    selectedDate: root.querySelector('[data-role="selected-date"]'),
    selectedDuration: root.querySelector('[data-role="selected-duration"]'),
    selectedSize: root.querySelector('[data-role="selected-size"]'),
    selectedSource: root.querySelector('[data-role="selected-source"]'),
    downloadLink: root.querySelector('[data-role="download-link"]'),
    emptyState: root.querySelector('[data-role="empty-state"]'),
    emptyCopy: root.querySelector('[data-role="empty-copy"]'),
    filterEmpty: root.querySelector('[data-role="filter-empty"]'),
    list: root.querySelector('[data-role="recording-list"]'),
    recordingToggle: root.querySelector('[data-role="recording-toggle"]')
  };

  for (const button of panel.clipFilters.querySelectorAll("[data-filter]")) {
    button.addEventListener("click", () => {
      const cameraId = root.dataset.cameraId;
      state.clipFilters.set(cameraId, button.dataset.filter || "all");
      rerenderRecordingPanel(cameraId);
    });
  }

  panel.lastClipButton.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    const clip = state.recordingLibrary.get(cameraId)?.events?.[0]?.linkedRecordings?.[0];

    if (clip) {
      openClip(cameraId, panel, clip.id);
    }
  });

  panel.motionRecordingToggle.addEventListener("change", async () => {
    const cameraId = root.dataset.cameraId;
    const actionKey = `motion-recording:${cameraId}`;
    const enabled = panel.motionRecordingToggle.checked;

    state.pendingLibraryActions.add(actionKey);
    setLibraryMessage(
      cameraId,
      "info",
      enabled ? "Enabling automatic motion recording…" : "Disabling automatic motion recording…"
    );

    try {
      const payload = await requestJson(`/api/cameras/${encodeURIComponent(cameraId)}/motion-recording`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled })
      });

      setLibraryMessage(
        cameraId,
        "success",
        payload.eventDetection?.motionRecordingEnabled
          ? "Motion auto-save enabled. New motion starts recording automatically."
          : "Motion auto-save paused. Detections still appear in the log without starting a recording."
      );
    } catch (error) {
      console.error(error);
      setLibraryMessage(cameraId, "error", error.message);
    } finally {
      state.pendingLibraryActions.delete(actionKey);
      await Promise.all([fetchStatus(), fetchRecordings()]);
    }
  });

  panel.eventToggle.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    const currentlyExpanded = state.expandedEventTimelines.get(cameraId) === true;

    if (currentlyExpanded) {
      state.expandedEventTimelines.delete(cameraId);
    } else {
      state.expandedEventTimelines.set(cameraId, true);
    }

    rerenderRecordingPanel(cameraId);
  });

  panel.recordingToggle.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    const currentlyExpanded = state.expandedRecordingLists.get(cameraId) === true;

    if (currentlyExpanded) {
      state.expandedRecordingLists.delete(cameraId);
    } else {
      state.expandedRecordingLists.set(cameraId, true);
    }

    rerenderRecordingPanel(cameraId);
  });

  panel.pruneButton.addEventListener("click", async () => {
    const cameraId = root.dataset.cameraId;
    const actionKey = `prune:${cameraId}`;

    state.pendingLibraryActions.add(actionKey);
    setLibraryMessage(cameraId, "info", "Applying retention policy…");

    try {
      const payload = await requestJson(`/api/cameras/${encodeURIComponent(cameraId)}/recordings/prune`, {
        method: "POST"
      });

      setLibraryMessage(cameraId, payload.result.applied ? "success" : "info", payload.result.message);
    } catch (error) {
      console.error(error);
      setLibraryMessage(cameraId, "error", error.message);
    } finally {
      state.pendingLibraryActions.delete(actionKey);
      await fetchRecordings();
    }
  });

  panel.selectAllButton.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    const cameraState = state.recordingLibrary.get(cameraId);

    if (!cameraState) {
      return;
    }

    const activeFilter = getClipFilter(cameraId);
    const matching = filterRecordings(cameraState.recordings || [], activeFilter);
    replaceSelectedRecordingIds(
      cameraId,
      matching.map((recording) => recording.id)
    );
    rerenderRecordingPanel(cameraId);
  });

  panel.clearSelectionButton.addEventListener("click", () => {
    const cameraId = root.dataset.cameraId;
    clearSelectedRecordingIds(cameraId);
    rerenderRecordingPanel(cameraId);
  });

  panel.deleteSelectedButton.addEventListener("click", async () => {
    const cameraId = root.dataset.cameraId;
    const selectedIds = [...getSelectedRecordingIds(cameraId)];

    if (selectedIds.length === 0) {
      return;
    }

    const count = selectedIds.length;
    const confirmed = await askConfirm({
      title: `Delete ${count} selected clip${count === 1 ? "" : "s"}`,
      body: `These ${count} recording${count === 1 ? "" : "s"} will be permanently removed from disk.`,
      acceptLabel: `Delete ${count} clip${count === 1 ? "" : "s"}`
    });

    if (!confirmed) {
      return;
    }

    const actionKey = `bulk-delete:${cameraId}`;
    state.pendingLibraryActions.add(actionKey);
    setLibraryMessage(cameraId, "info", `Deleting ${count} selected clip${count === 1 ? "" : "s"}…`);

    try {
      const payload = await requestJson(`/api/cameras/${encodeURIComponent(cameraId)}/recordings/bulk-delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recordingIds: selectedIds })
      });

      const focusedRecordingId = getFocusedRecordingId(cameraId);

      if (focusedRecordingId && selectedIds.includes(focusedRecordingId)) {
        setFocusedRecordingId(cameraId, null);
      }

      clearSelectedRecordingIds(cameraId);
      setLibraryMessage(cameraId, "success", payload.result.message);
    } catch (error) {
      console.error(error);
      setLibraryMessage(cameraId, "error", error.message);
    } finally {
      state.pendingLibraryActions.delete(actionKey);
      await fetchRecordings();
    }
  });

  elements.recordingGrid.append(root);
  state.recordingPanels.set(camera.id, panel);
  return panel;
}

function getRecordingPanel(camera) {
  return state.recordingPanels.get(camera.id) || createRecordingPanel(camera);
}

function filterRecordings(recordings, filter) {
  if (filter === "motion") {
    return recordings.filter((recording) => String(recording.triggerSource || "").toLowerCase() === "motion");
  }

  if (filter === "permanent") {
    return recordings.filter((recording) => Boolean(recording.isPermanent));
  }

  return recordings;
}

function renderArchiveRoomTabs(cameras) {
  if (!elements.archiveRoomTabs) {
    return;
  }

  if (cameras.length < 2) {
    elements.archiveRoomTabs.hidden = true;
    state.activeArchiveRoom = "all";
    return;
  }

  if (state.activeArchiveRoom !== "all" && !cameras.some((camera) => camera.id === state.activeArchiveRoom)) {
    state.activeArchiveRoom = "all";
  }

  const totalClips = cameras.reduce((sum, camera) => sum + (camera.recordings?.length || 0), 0);
  const items = [
    { id: "all", label: "All rooms", count: totalClips },
    ...cameras.map((camera) => ({
      id: camera.id,
      label: camera.name,
      count: camera.recordings?.length || 0
    }))
  ];

  elements.archiveRoomTabs.hidden = false;
  elements.archiveRoomTabs.replaceChildren();

  for (const item of items) {
    const button = document.createElement("button");
    const label = document.createElement("span");
    const count = document.createElement("span");
    const isSelected = state.activeArchiveRoom === item.id;

    button.type = "button";
    button.role = "tab";
    button.className = "room-tab";
    button.setAttribute("aria-selected", String(isSelected));
    button.addEventListener("click", () => {
      state.activeArchiveRoom = item.id;
      applyArchiveRoomFilter();
      renderArchiveRoomTabs([...state.recordingLibrary.values()]);
    });

    label.textContent = item.label;
    count.className = "room-tab-count";
    count.textContent = String(item.count);

    button.append(label, count);
    elements.archiveRoomTabs.append(button);
  }
}

function applyArchiveRoomFilter() {
  for (const [cameraId, panel] of state.recordingPanels.entries()) {
    panel.root.hidden = state.activeArchiveRoom !== "all" && state.activeArchiveRoom !== cameraId;
  }
}

function updateSummary(cameras) {
  const cameraCount = cameras.length;
  const configuredCount = cameras.filter((camera) => camera.configured).length;
  const readyCount = cameras.filter((camera) => camera.playlistReady).length;
  const runningCount = cameras.filter((camera) => camera.ffmpegRunning).length;
  const recordingCount = cameras.filter((camera) => camera.recording?.isRecording).length;

  elements.cameraCount.textContent = String(cameraCount);
  elements.configuredCount.textContent = String(configuredCount);
  elements.readyCount.textContent = String(readyCount);
  elements.runningCount.textContent = String(runningCount);
  elements.recordingCount.textContent = String(recordingCount);

  if (elements.wallReadyCount) {
    elements.wallReadyCount.textContent = `${readyCount}/${configuredCount}`;
  }

  if (elements.wallRecordingCount) {
    elements.wallRecordingCount.textContent = String(recordingCount);
  }

  if (configuredCount === 0) {
    setStatusTag(elements.streamState, elements.streamStateText, "Setup required");
    elements.healthTitle.textContent = "Camera settings missing";
    elements.healthCopy.textContent =
      "Configure at least one Tapo camera in the environment file, then restart the container.";
    return;
  }

  if (readyCount === configuredCount && configuredCount === cameraCount) {
    setStatusTag(
      elements.streamState,
      elements.streamStateText,
      recordingCount > 0 ? "Live and recording" : "All feeds live",
      { ready: recordingCount === 0, recording: recordingCount > 0 }
    );
    elements.healthTitle.textContent =
      recordingCount > 0 ? "Live streaming and clip capture" : "All configured feeds are live";
    elements.healthCopy.textContent =
      recordingCount > 0
        ? "Every configured camera is streaming and at least one room is currently recording chunked MP4 clips."
        : "Every configured camera has published a live HLS playlist and is ready for playback.";
    return;
  }

  if (readyCount > 0) {
    setStatusTag(elements.streamState, elements.streamStateText, "Partially live", { ready: true });
    elements.healthTitle.textContent = "Some feeds are live";
    elements.healthCopy.textContent =
      "At least one camera is live, while remaining feeds are buffering or need attention.";
    return;
  }

  if (runningCount > 0) {
    setStatusTag(elements.streamState, elements.streamStateText, "Buffering feeds");
    elements.healthTitle.textContent = "Preparing playlists";
    elements.healthCopy.textContent =
      "RTSP workers are running, waiting for the first HLS segments to appear on disk.";
    return;
  }

  setStatusTag(elements.streamState, elements.streamStateText, "Cameras offline");
  elements.healthTitle.textContent = "Workers are stopped";
  elements.healthCopy.textContent =
    "Check camera credentials, local network reachability, and container logs for feeds that failed to start.";
}

function updateCamera(status) {
  const card = getCard(status);
  const retryLabel = formatRelativeRetryTime(status.nextRestartAt);
  const failureCount = Number.isFinite(status.consecutiveStartupFailures)
    ? status.consecutiveStartupFailures
    : 0;

  card.name.textContent = status.name;
  card.hudName.textContent = status.name;
  card.root.classList.toggle("is-live", Boolean(status.playlistReady));
  card.subtitle.textContent = status.cameraHost || "Missing camera config";
  card.host.textContent = status.cameraHost || "Unconfigured";
  card.path.textContent = status.streamPath || "—";
  card.playlist.textContent = status.playlistReady ? "Ready" : "Pending";
  card.codec.textContent = `${status.videoCodec} / ${status.audioCodec}`;
  card.pid.textContent = status.ffmpegPid ? String(status.ffmpegPid) : "—";
  card.restarts.textContent = retryLabel
    ? `${String(status.restartCount ?? 0)} (${retryLabel})`
    : String(status.restartCount ?? 0);
  setRecordButton(card, status);

  if (!status.configured) {
    destroyPlayer(status.id);
    setStatusTag(card.state, card.stateText, "Setup required");
    setOverlayVisibility(card, true);
    setOverlay(
      card,
      "No RTSP configuration detected",
      "Add the camera host, Tapo RTSP username, password, and stream path in the container environment."
    );
    return;
  }

  if (status.playlistReady) {
    const isRecording = Boolean(status.recording?.isRecording);
    setStatusTag(card.state, card.stateText, isRecording ? "Recording" : "Live", {
      ready: !isRecording,
      recording: isRecording
    });
    setOverlayVisibility(card, false);
    attachPlayer(status.id, card.video, status.playlistUrl);
    return;
  }

  destroyPlayer(status.id);
  setStatusTag(card.state, card.stateText, status.ffmpegRunning ? "Buffering" : "Offline");
  setOverlayVisibility(card, true);
  setOverlay(
    card,
    status.ffmpegRunning ? "First segments are on the way" : "Waiting for camera input",
    status.ffmpegRunning
      ? "This usually takes a few seconds after worker startup."
      : failureCount > 0 && status.lastError
        ? `${status.lastError}${retryLabel ? ` (${retryLabel})` : ""}`
        : "Confirm RTSP is enabled on the Tapo camera and that stream credentials are valid."
  );
}

function updateRecordingPanel(camera) {
  const panel = getRecordingPanel(camera);
  const recordings = Array.isArray(camera.recordings) ? camera.recordings : [];
  const events = Array.isArray(camera.events) ? camera.events : [];
  const eventDetection = camera.eventDetection || null;
  const hasRecordings = recordings.length > 0;
  const isRecording = Boolean(camera.recording?.isRecording);
  const retentionEnabled = Boolean(camera.retentionPolicy?.enabled);
  const motionRecordingEnabled = eventDetection?.motionRecordingEnabled !== false;
  const eventPreviewCount = getVisibleEventCount();
  const recordingPreviewCount = getVisibleRecordingCount();
  const eventsExpanded = state.expandedEventTimelines.get(camera.id) === true;
  const recordingsExpanded = state.expandedRecordingLists.get(camera.id) === true;
  const visibleEvents = eventsExpanded ? events : events.slice(0, eventPreviewCount);
  const activeFilter = getClipFilter(camera.id);
  const filteredRecordings = filterRecordings(recordings, activeFilter);
  const pruneKey = `prune:${camera.id}`;
  const bulkDeleteKey = `bulk-delete:${camera.id}`;
  const motionRecordingKey = `motion-recording:${camera.id}`;
  const selectedIds = getSelectedRecordingIds(camera.id);
  const validRecordingIds = new Set(recordings.map((recording) => recording.id));
  const message = state.libraryMessages.get(camera.id) || null;

  for (const selectedId of [...selectedIds]) {
    if (!validRecordingIds.has(selectedId)) {
      selectedIds.delete(selectedId);
    }
  }

  if (selectedIds.size === 0) {
    clearSelectedRecordingIds(camera.id);
  }

  const selectedCount = selectedIds.size;

  panel.root.dataset.cameraId = camera.id;
  panel.name.textContent = camera.name;
  setStatusTag(
    panel.state,
    panel.stateText,
    isRecording ? "Recording now" : hasRecordings ? `${recordings.length} clip${recordings.length === 1 ? "" : "s"}` : "Idle",
    { ready: hasRecordings && !isRecording, recording: isRecording }
  );

  panel.pruneButton.disabled = !camera.configured || !retentionEnabled || state.pendingLibraryActions.has(pruneKey);
  panel.pruneButton.classList.toggle("is-loading", state.pendingLibraryActions.has(pruneKey));
  panel.pruneButton.textContent = retentionEnabled
    ? state.pendingLibraryActions.has(pruneKey)
      ? "Applying…"
      : "Apply retention"
    : "Retention off";
  panel.pruneButton.title = retentionEnabled
    ? "Run the configured retention policy now."
    : "Set RECORDING_RETENTION_MAX_CLIPS or RECORDING_RETENTION_MAX_AGE_DAYS in .env to enable retention.";

  for (const button of panel.clipFilters.querySelectorAll("[data-filter]")) {
    const active = button.dataset.filter === activeFilter;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }

  panel.clipToolbar.hidden = !hasRecordings;
  panel.selectAllButton.disabled = filteredRecordings.length === 0 || state.pendingLibraryActions.has(bulkDeleteKey);
  panel.clearSelectionButton.disabled = selectedCount === 0 || state.pendingLibraryActions.has(bulkDeleteKey);
  panel.deleteSelectedButton.disabled = selectedCount === 0 || state.pendingLibraryActions.has(bulkDeleteKey);
  panel.deleteSelectedButton.classList.toggle("is-loading", state.pendingLibraryActions.has(bulkDeleteKey));
  panel.deleteSelectedButton.textContent =
    selectedCount > 0
      ? state.pendingLibraryActions.has(bulkDeleteKey)
        ? `Deleting ${selectedCount}…`
        : `Delete selected (${selectedCount})`
      : "Delete selected";

  panel.retentionCopy.textContent = getPolicySummary(camera.retentionPolicy);
  panel.feedback.hidden = !message;
  panel.feedback.textContent = message?.text || "";
  panel.feedback.className = "archive-feedback";

  if (message) {
    panel.feedback.classList.add(`is-${message.type}`);
  }

  setStatusTag(panel.eventState, panel.eventStateText, getEventStateLabel(eventDetection), {
    ready: Boolean(eventDetection?.connected && !eventDetection?.activeEventId),
    recording: Boolean(eventDetection?.activeEventId)
  });

  panel.motionRecordingCopy.textContent = getMotionRecordingCopy(camera);
  panel.motionRecordingToggle.checked = motionRecordingEnabled;
  panel.motionRecordingToggle.disabled =
    !camera.configured || !eventDetection?.enabled || state.pendingLibraryActions.has(motionRecordingKey);
  panel.eventCopy.textContent = getEventCopy(camera);
  updateLastDetection(panel, events[0]);
  panel.eventList.replaceChildren();
  panel.eventToggle.hidden = events.length <= eventPreviewCount;
  panel.eventToggle.textContent = eventsExpanded
    ? "Show fewer detections"
    : `Show all ${events.length} detections`;

  if (events.length === 0) {
    const emptyEvent = document.createElement("div");
    emptyEvent.className = "event-item event-item-empty";
    emptyEvent.textContent = eventDetection?.enabled
      ? "No motion detections recorded yet for this room."
      : "Motion detections appear here once ONVIF events are enabled.";
    panel.eventList.append(emptyEvent);
  } else {
    for (const event of visibleEvents) {
      const row = document.createElement("div");
      const content = document.createElement("div");
      const title = document.createElement("strong");
      const meta = document.createElement("span");
      const detail = document.createElement("span");
      const action = document.createElement("button");
      const primaryClip = event.linkedRecordings?.[0] || null;

      row.className = "event-item";
      row.classList.toggle("is-active", event.status === "active");

      content.className = "event-item-content";

      title.className = "event-item-title";
      title.textContent = event.label || "Motion detected";

      meta.className = "event-item-meta";
      meta.textContent = formatEventMeta(event);

      detail.className = "event-item-detail";
      detail.textContent = getEventDetail(event);

      content.append(title, meta, detail);

      action.type = "button";
      action.className = "btn btn-secondary";

      if (primaryClip) {
        action.textContent = "Open clip";
        action.addEventListener("click", () => openClip(camera.id, panel, primaryClip.id));
      } else {
        action.textContent = event.status === "active" ? "Active" : "No clip";
        action.disabled = true;
      }

      row.append(content, action);
      panel.eventList.append(row);
    }
  }

  if (!camera.configured) {
    panel.copy.textContent = "Configure this camera before clips can be saved or played back.";
  } else if (isRecording) {
    panel.copy.textContent = `Recording since ${formatDate(camera.recording.startedAt)}. Each clip appears as soon as it finishes.`;
  } else if (hasRecordings) {
    const permanentCount = recordings.filter((item) => item.isPermanent).length;
    const summaryParts = [
      `${recordings.length} saved clip${recordings.length === 1 ? "" : "s"}`
    ];
    if (permanentCount > 0) {
      summaryParts.push(`${permanentCount} permanent`);
    }
    if (selectedCount > 0) {
      summaryParts.push(`${selectedCount} selected`);
    }
    panel.copy.textContent = `${summaryParts.join(", ")}.`;
  } else {
    panel.copy.textContent = `Start recording from the live wall to save ${camera.retentionPolicy?.chunkSeconds || 60}-second clips.`;
  }

  panel.list.replaceChildren();

  if (!hasRecordings) {
    panel.list.hidden = true;
    panel.filterEmpty.hidden = true;
    panel.recordingToggle.hidden = true;
    panel.playerShell.hidden = true;
    panel.emptyState.hidden = false;
    panel.emptyCopy.textContent = isRecording
      ? `Recording in progress. The first clip appears within ${camera.retentionPolicy?.chunkSeconds || 60} seconds.`
      : camera.configured
        ? `No saved clips yet for this room. Recordings split automatically into clips up to ${camera.retentionPolicy?.chunkSeconds || 60} seconds long.`
        : "This camera is not configured for recording yet.";
    clearRecordingPlayer(panel);
    setFocusedRecordingId(camera.id, null);
    clearSelectedRecordingIds(camera.id);
    return;
  }

  let focusedRecordingId = getFocusedRecordingId(camera.id);

  if (!recordings.some((recording) => recording.id === focusedRecordingId)) {
    focusedRecordingId = (filteredRecordings[0] || recordings[0]).id;
    setFocusedRecordingId(camera.id, focusedRecordingId);
  }

  const focusedRecording = recordings.find((recording) => recording.id === focusedRecordingId) || recordings[0];
  setFocusedRecordingId(camera.id, focusedRecording.id);

  panel.emptyState.hidden = true;
  panel.playerShell.hidden = false;
  panel.selectedTitle.textContent = formatClipTitle(focusedRecording);
  panel.selectedDate.textContent = formatDate(focusedRecording.startedAt);
  panel.selectedDuration.textContent = formatDuration(focusedRecording.durationSeconds);
  panel.selectedSize.textContent = formatBytes(focusedRecording.sizeBytes);
  panel.selectedSource.textContent = focusedRecording.isPermanent
    ? `${formatTriggerSource(focusedRecording.triggerSource)} (Permanent)`
    : formatTriggerSource(focusedRecording.triggerSource);
  panel.downloadLink.href = focusedRecording.playbackUrl;
  panel.downloadLink.download = focusedRecording.fileName;

  if (panel.player.dataset.recordingId !== focusedRecording.id) {
    panel.player.pause();
    panel.player.src = focusedRecording.playbackUrl;
    panel.player.dataset.recordingId = focusedRecording.id;
    panel.player.load();
  }

  if (filteredRecordings.length === 0) {
    panel.list.hidden = true;
    panel.filterEmpty.hidden = false;
    panel.recordingToggle.hidden = true;
    return;
  }

  panel.list.hidden = false;
  panel.filterEmpty.hidden = true;

  let visibleRecordings = recordingsExpanded
    ? filteredRecordings
    : filteredRecordings.slice(0, recordingPreviewCount);

  if (
    !recordingsExpanded &&
    filteredRecordings.some((recording) => recording.id === focusedRecording.id) &&
    !visibleRecordings.some((recording) => recording.id === focusedRecording.id)
  ) {
    visibleRecordings = [
      ...filteredRecordings.slice(0, Math.max(0, recordingPreviewCount - 1)),
      focusedRecording
    ];
  }

  panel.recordingToggle.hidden = filteredRecordings.length <= recordingPreviewCount;
  panel.recordingToggle.textContent = recordingsExpanded
    ? "Show fewer clips"
    : `Show all ${filteredRecordings.length} clips`;

  for (const recording of visibleRecordings) {
    const actionKey = `delete:${camera.id}:${recording.id}`;
    const permanentActionKey = `permanent:${camera.id}:${recording.id}`;
    const row = document.createElement("div");
    const checkboxShell = document.createElement("label");
    const checkbox = document.createElement("input");
    const button = document.createElement("button");
    const main = document.createElement("span");
    const title = document.createElement("span");
    const file = document.createElement("span");
    const stats = document.createElement("span");
    const durationSize = document.createElement("span");
    const tag = document.createElement("span");
    const rowActions = document.createElement("div");
    const permanentButton = document.createElement("button");
    const deleteButton = document.createElement("button");

    row.className = "recording-item";
    row.classList.toggle("is-permanent", Boolean(recording.isPermanent));

    checkboxShell.className = "recording-checkbox";
    checkbox.setAttribute("aria-label", `Select ${recording.fileName}`);
    checkbox.type = "checkbox";
    checkbox.checked = selectedIds.has(recording.id);
    checkbox.addEventListener("change", () => {
      toggleSelectedRecordingId(camera.id, recording.id, checkbox.checked);
      rerenderRecordingPanel(camera.id);
    });
    checkboxShell.append(checkbox);

    button.type = "button";
    button.className = "recording-select";
    button.classList.toggle("is-active", recording.id === focusedRecording.id);
    button.setAttribute("aria-pressed", String(recording.id === focusedRecording.id));
    button.addEventListener("click", () => {
      setFocusedRecordingId(camera.id, recording.id);
      rerenderRecordingPanel(camera.id);
    });

    main.className = "recording-item-main";
    title.className = "recording-item-title";
    title.textContent = formatClipTitle(recording);

    file.className = "recording-item-file";
    file.textContent = recording.fileName;
    main.append(title, file);

    stats.className = "recording-item-stats";
    durationSize.textContent = `${formatDuration(recording.durationSeconds)}, ${formatBytes(recording.sizeBytes)}`;
    tag.className = "recording-item-tag";
    tag.textContent = recording.isPermanent
      ? "Permanent"
      : formatTriggerSource(recording.triggerSource);
    stats.append(durationSize, tag);

    button.append(main, stats);

    rowActions.className = "recording-row-actions";

    permanentButton.type = "button";
    permanentButton.className = "recording-row-btn recording-permanent";
    permanentButton.classList.toggle("is-active", Boolean(recording.isPermanent));
    permanentButton.textContent = state.pendingLibraryActions.has(permanentActionKey)
      ? "Saving…"
      : recording.isPermanent
        ? "Permanent"
        : "Keep";
    permanentButton.title = recording.isPermanent
      ? "Allow automatic retention to prune this clip."
      : "Protect this clip from automatic retention.";
    permanentButton.disabled =
      state.pendingLibraryActions.has(permanentActionKey) ||
      state.pendingLibraryActions.has(actionKey) ||
      state.pendingLibraryActions.has(bulkDeleteKey);
    permanentButton.addEventListener("click", async () => {
      const nextIsPermanent = !recording.isPermanent;
      state.pendingLibraryActions.add(permanentActionKey);
      setLibraryMessage(
        camera.id,
        "info",
        nextIsPermanent
          ? `Marking ${recording.fileName} as permanent…`
          : `Removing permanent status from ${recording.fileName}…`
      );

      try {
        await requestJson(
          `/api/cameras/${encodeURIComponent(camera.id)}/recordings/${encodeURIComponent(recording.id)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ isPermanent: nextIsPermanent })
          }
        );
        setLibraryMessage(
          camera.id,
          "success",
          nextIsPermanent
            ? `${recording.fileName} is marked permanent and excluded from automatic retention.`
            : `${recording.fileName} is eligible for automatic retention again.`
        );
      } catch (error) {
        console.error(error);
        setLibraryMessage(camera.id, "error", error.message);
      } finally {
        state.pendingLibraryActions.delete(permanentActionKey);
        await fetchRecordings();
      }
    });

    deleteButton.type = "button";
    deleteButton.className = "recording-row-btn recording-delete";
    deleteButton.textContent = state.pendingLibraryActions.has(actionKey) ? "Deleting…" : "Delete";
    deleteButton.disabled =
      state.pendingLibraryActions.has(actionKey) || state.pendingLibraryActions.has(bulkDeleteKey);
    deleteButton.addEventListener("click", async () => {
      const confirmed = await askConfirm({
        title: "Delete clip",
        body: `Remove ${recording.fileName} permanently from disk?`,
        acceptLabel: "Delete clip"
      });

      if (!confirmed) {
        return;
      }

      state.pendingLibraryActions.add(actionKey);
      setLibraryMessage(camera.id, "info", `Deleting ${recording.fileName}…`);

      try {
        const payload = await requestJson(`/api/cameras/${encodeURIComponent(camera.id)}/recordings/bulk-delete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ recordingIds: [recording.id] })
        });

        if (getFocusedRecordingId(camera.id) === recording.id) {
          setFocusedRecordingId(camera.id, null);
        }

        toggleSelectedRecordingId(camera.id, recording.id, false);
        setLibraryMessage(camera.id, "success", payload.result.message);
      } catch (error) {
        console.error(error);
        setLibraryMessage(camera.id, "error", error.message);
      } finally {
        state.pendingLibraryActions.delete(actionKey);
        await fetchRecordings();
      }
    });

    rowActions.append(permanentButton, deleteButton);
    row.append(checkboxShell, button, rowActions);
    panel.list.append(row);
  }
}

function reconcileCards(cameras) {
  const activeCameraIds = new Set(cameras.map((camera) => camera.id));

  for (const [cameraId, card] of state.cards.entries()) {
    if (!activeCameraIds.has(cameraId)) {
      destroyPlayer(cameraId);
      card.root.remove();
      state.cards.delete(cameraId);
      state.players.delete(cameraId);
    }
  }

  cameras.forEach(updateCamera);
  applyWallLayout();
}

function reconcileRecordingPanels(cameras) {
  const activeCameraIds = new Set(cameras.map((camera) => camera.id));

  for (const [cameraId, panel] of state.recordingPanels.entries()) {
    if (!activeCameraIds.has(cameraId)) {
      clearRecordingPlayer(panel);
      panel.root.remove();
      state.recordingPanels.delete(cameraId);
      state.recordingLibrary.delete(cameraId);
      state.focusedRecordings.delete(cameraId);
      state.expandedRecordingLists.delete(cameraId);
      state.selectedRecordings.delete(cameraId);
      state.clipFilters.delete(cameraId);
      state.expandedEventTimelines.delete(cameraId);
      clearLibraryMessage(cameraId);
    }
  }

  for (const camera of cameras) {
    state.recordingLibrary.set(camera.id, camera);
    updateRecordingPanel(camera);
  }

  renderArchiveRoomTabs(cameras);
  applyArchiveRoomFilter();
}

async function fetchStatus() {
  if (state.statusPollTimer) {
    window.clearTimeout(state.statusPollTimer);
    state.statusPollTimer = null;
  }

  if (state.statusRequestInFlight) {
    scheduleStatusPoll();
    return;
  }

  state.statusRequestInFlight = true;

  try {
    const payload = await requestJson("/api/status");
    const cameras = Array.isArray(payload.cameras) ? payload.cameras : [];

    updateSummary(cameras);
    reconcileCards(cameras);
  } catch (error) {
    console.error(error);

    for (const cameraId of state.players.keys()) {
      destroyPlayer(cameraId);
    }

    setStatusTag(elements.streamState, elements.streamStateText, "Backend unavailable");
    elements.healthTitle.textContent = "Cannot reach service";
    elements.healthCopy.textContent = "The browser could not contact the Tapo Viewer backend.";
  } finally {
    state.statusRequestInFlight = false;
    scheduleStatusPoll();
  }
}

async function fetchRecordings() {
  if (state.recordingsPollTimer) {
    window.clearTimeout(state.recordingsPollTimer);
    state.recordingsPollTimer = null;
  }

  if (state.recordingsRequestInFlight) {
    scheduleRecordingsPoll();
    return;
  }

  state.recordingsRequestInFlight = true;

  try {
    const payload = await requestJson("/api/recordings");
    const cameras = Array.isArray(payload.cameras) ? payload.cameras : [];

    reconcileRecordingPanels(cameras);
  } catch (error) {
    console.error(error);
  } finally {
    state.recordingsRequestInFlight = false;
    scheduleRecordingsPoll();
  }
}

function scheduleStatusPoll() {
  if (state.statusPollTimer) {
    window.clearTimeout(state.statusPollTimer);
  }

  state.statusPollTimer = window.setTimeout(() => {
    fetchStatus();
  }, getStatusPollDelay());
}

function scheduleRecordingsPoll() {
  if (state.recordingsPollTimer) {
    window.clearTimeout(state.recordingsPollTimer);
  }

  state.recordingsPollTimer = window.setTimeout(() => {
    fetchRecordings();
  }, getRecordingsPollDelay());
}

function handleVisibilityChange() {
  state.isPageVisible = document.visibilityState !== "hidden";

  if (state.isPageVisible) {
    startClocks();
    fetchStatus();
    fetchRecordings();
    return;
  }

  stopClocks();
  for (const playerState of state.players.values()) {
    playerState.lastProgressAt = null;
  }
  scheduleStatusPoll();
  scheduleRecordingsPoll();
}

async function initLogoutButton() {
  const button = document.querySelector("#logout-button");

  button.addEventListener("click", async () => {
    button.disabled = true;

    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });

      if (response.ok) {
        window.location.replace("/login");
        return;
      }
    } catch (error) {
      console.error(error);
    }

    // The session is still active, so leave the button usable.
    button.disabled = false;
    button.textContent = "Log out failed, retry";
  });

  try {
    const session = await requestJson("/api/auth/session");
    button.hidden = !session.authEnabled;
  } catch (error) {
    console.error(error);
    button.hidden = false;
  }
}

initThemeToggle();
initLogoutButton();
initCameraLabelsToggle();
initWallModeControls();
observeSectionNav();
startClocks();
window.setInterval(checkLivePlayback, 1000);
fetchStatus();
fetchRecordings();
document.addEventListener("visibilitychange", handleVisibilityChange);
window.matchMedia("(max-width: 760px)").addEventListener?.("change", () => {
  scheduleStatusPoll();
  scheduleRecordingsPoll();
});
