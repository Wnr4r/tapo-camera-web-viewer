const elements = {
  cameraGrid: document.querySelector("#camera-grid"),
  cameraCardTemplate: document.querySelector("#camera-card-template"),
  streamState: document.querySelector("#stream-state"),
  cameraCount: document.querySelector("#camera-count"),
  configuredCount: document.querySelector("#configured-count"),
  readyCount: document.querySelector("#ready-count"),
  runningCount: document.querySelector("#running-count"),
  healthTitle: document.querySelector("#health-title"),
  healthCopy: document.querySelector("#health-copy")
};

const state = {
  cards: new Map(),
  players: new Map()
};

function formatDate(value) {
  if (!value) {
    return "-";
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? value : parsed.toLocaleString();
}

function setSummaryPill(text, ready) {
  elements.streamState.textContent = text;
  elements.streamState.classList.toggle("ready", ready);
}

function setCardPill(card, text, ready) {
  card.state.textContent = text;
  card.state.classList.toggle("ready", ready);
}

function setOverlay(card, title, copy) {
  card.overlayTitle.textContent = title;
  card.overlayCopy.textContent = copy;
}

function setOverlayVisibility(card, visible) {
  card.overlay.hidden = !visible;
}

function getPlayerState(cameraId) {
  if (!state.players.has(cameraId)) {
    state.players.set(cameraId, {
      player: null,
      sourceAttached: false,
      playlistUrl: null,
      video: null
    });
  }

  return state.players.get(cameraId);
}

function destroyPlayer(cameraId) {
  const playerState = getPlayerState(cameraId);

  if (playerState.player && typeof playerState.player.destroy === "function") {
    playerState.player.destroy();
  }

  if (playerState.video) {
    playerState.video.removeAttribute("src");
  }

  playerState.player = null;
  playerState.sourceAttached = false;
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

      video.play().catch(() => {});
      playerState.sourceAttached = true;
      playerState.playlistUrl = playlistUrl;
    });
    hls.on(window.Hls.Events.LEVEL_UPDATED, (_event, data) => {
      if (!data.details?.live) {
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
      if (data.fatal) {
        destroyPlayer(cameraId);
      }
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

        video.play().catch(() => {});
      },
      { once: true }
    );
    playerState.sourceAttached = true;
    playerState.playlistUrl = playlistUrl;
  }
}

function createCard(status) {
  const fragment = elements.cameraCardTemplate.content.cloneNode(true);
  const root = fragment.querySelector(".camera-card");
  const card = {
    root,
    name: root.querySelector('[data-role="name"]'),
    state: root.querySelector('[data-role="state"]'),
    subtitle: root.querySelector('[data-role="subtitle"]'),
    video: root.querySelector('[data-role="video"]'),
    overlay: root.querySelector('[data-role="overlay"]'),
    overlayTitle: root.querySelector('[data-role="overlay-title"]'),
    overlayCopy: root.querySelector('[data-role="overlay-copy"]'),
    host: root.querySelector('[data-role="host"]'),
    path: root.querySelector('[data-role="path"]'),
    playlist: root.querySelector('[data-role="playlist"]'),
    codec: root.querySelector('[data-role="codec"]'),
    pid: root.querySelector('[data-role="pid"]'),
    restarts: root.querySelector('[data-role="restarts"]'),
    restartButton: root.querySelector('[data-role="restart"]')
  };

  card.restartButton.addEventListener("click", async () => {
    card.restartButton.disabled = true;

    try {
      await fetch(`/api/cameras/${encodeURIComponent(status.id)}/restart`, {
        method: "POST"
      });
      destroyPlayer(status.id);
      setCardPill(card, "Restarting worker", false);
      setOverlay(card, "Restart requested", "The backend is restarting FFmpeg and will republish the playlist shortly.");
    } finally {
      window.setTimeout(() => {
        card.restartButton.disabled = false;
      }, 2000);
    }
  });

  elements.cameraGrid.append(root);
  state.cards.set(status.id, card);
  return card;
}

function getCard(status) {
  return state.cards.get(status.id) || createCard(status);
}

function updateSummary(cameras) {
  const cameraCount = cameras.length;
  const configuredCount = cameras.filter((camera) => camera.configured).length;
  const readyCount = cameras.filter((camera) => camera.playlistReady).length;
  const runningCount = cameras.filter((camera) => camera.ffmpegRunning).length;

  elements.cameraCount.textContent = String(cameraCount);
  elements.configuredCount.textContent = String(configuredCount);
  elements.readyCount.textContent = String(readyCount);
  elements.runningCount.textContent = String(runningCount);

  if (configuredCount === 0) {
    setSummaryPill("Configuration required", false);
    elements.healthTitle.textContent = "Camera settings missing";
    elements.healthCopy.textContent = "Configure at least one Tapo camera in the env file, then restart the container.";
    return;
  }

  if (readyCount === configuredCount && configuredCount === cameraCount) {
    setSummaryPill("All feeds live", true);
    elements.healthTitle.textContent = "Streaming in progress";
    elements.healthCopy.textContent = "Every configured camera has published a playlist and is serving live video.";
    return;
  }

  if (readyCount > 0) {
    setSummaryPill("Partially live", true);
    elements.healthTitle.textContent = "Some feeds are ready";
    elements.healthCopy.textContent = "At least one camera is live, while the remaining feeds are still buffering or need attention.";
    return;
  }

  if (runningCount > 0) {
    setSummaryPill("Buffering feeds", false);
    elements.healthTitle.textContent = "Preparing playlists";
    elements.healthCopy.textContent = "The RTSP workers are connected, but the first HLS segments have not appeared yet.";
    return;
  }

  setSummaryPill("Cameras offline", false);
  elements.healthTitle.textContent = "Workers are stopped";
  elements.healthCopy.textContent = "Check the camera credentials, network reachability, and container logs for the feeds that are not starting.";
}

function updateWallMode(cameras) {
  const liveOrConfiguredCount = cameras.filter((camera) => camera.configured).length;
  elements.cameraGrid.dataset.layout = liveOrConfiguredCount === 2 ? "dual" : "grid";
}

function updateCamera(status) {
  const card = getCard(status);

  card.name.textContent = status.name;
  card.subtitle.textContent = status.cameraHost || "Missing camera config";
  card.host.textContent = `Host: ${status.cameraHost || "Missing config"}`;
  card.path.textContent = `Path: ${status.streamPath || "-"}`;
  card.playlist.textContent = `Playlist: ${status.playlistReady ? "Ready" : "Pending"}`;
  card.codec.textContent = `Codec: ${status.videoCodec} / ${status.audioCodec}`;
  card.pid.textContent = `PID: ${status.ffmpegPid || "-"}`;
  card.restarts.textContent = `Restarts: ${String(status.restartCount ?? 0)}`;

  if (!status.configured) {
    destroyPlayer(status.id);
    setCardPill(card, "Configuration required", false);
    setOverlayVisibility(card, true);
    setOverlay(
      card,
      "No RTSP configuration detected",
      "Add the camera host, Tapo RTSP username, password, and stream path in the container environment."
    );
    return;
  }

  if (status.playlistReady) {
    setCardPill(card, "Live feed ready", true);
    setOverlayVisibility(card, false);
    attachPlayer(status.id, card.video, status.playlistUrl);
    return;
  }

  destroyPlayer(status.id);
  setCardPill(card, status.ffmpegRunning ? "Buffering stream" : "Camera offline", false);
  setOverlayVisibility(card, true);
  setOverlay(
    card,
    status.ffmpegRunning ? "First segments are on the way" : "Waiting for camera input",
    status.ffmpegRunning
      ? "This usually takes a few seconds after startup."
      : "Make sure RTSP is enabled on the Tapo camera and that the stream credentials are correct."
  );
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

  updateWallMode(cameras);
  cameras.forEach(updateCamera);
}

async function fetchStatus() {
  try {
    const response = await fetch("/api/status", { cache: "no-store" });
    const payload = await response.json();
    const cameras = Array.isArray(payload.cameras) ? payload.cameras : [];

    updateSummary(cameras);
    reconcileCards(cameras);
  } catch (_error) {
    for (const cameraId of state.players.keys()) {
      destroyPlayer(cameraId);
    }

    setSummaryPill("Backend unavailable", false);
    elements.healthTitle.textContent = "Cannot reach service";
    elements.healthCopy.textContent = "The browser could not contact the tapo-viewer backend.";
  }
}

fetchStatus();
window.setInterval(fetchStatus, 5000);