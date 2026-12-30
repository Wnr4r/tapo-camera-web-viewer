const path = require("node:path");

function getInteger(name, defaultValue) {
  const value = process.env[name];

  if (!value) {
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue;
}

function getBoolean(name, defaultValue) {
  const value = process.env[name];

  if (!value) {
    return defaultValue;
  }

  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function getNumber(name, defaultValue) {
  const value = process.env[name];

  if (!value) {
    return defaultValue;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function getOptionalPositiveNumber(name) {
  const value = process.env[name];

  if (!value) {
    return null;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function getOptionalPositiveInteger(name) {
  const parsed = getOptionalPositiveNumber(name);

  if (!Number.isFinite(parsed)) {
    return null;
  }

  return Math.max(1, Math.floor(parsed));
}

function normaliseStreamPath(value) {
  if (!value) {
    return "/stream1";
  }

  return value.startsWith("/") ? value : `/${value}`;
}

function hasValue(name) {
  const value = process.env[name];
  return typeof value === "string" && value.trim() !== "";
}

function buildRtspUrl({ envPrefix, streamPath }) {
  const explicitUrl = process.env[`${envPrefix}RTSP_URL`];

  if (explicitUrl) {
    return explicitUrl;
  }

  const cameraHost = process.env[`${envPrefix}HOST`];
  const cameraPort = process.env[`${envPrefix}PORT`] || "554";
  const cameraUsername = process.env[`${envPrefix}USERNAME`];
  const cameraPassword = process.env[`${envPrefix}PASSWORD`];

  if (!cameraHost || !cameraUsername || !cameraPassword) {
    return null;
  }

  return `rtsp://${encodeURIComponent(cameraUsername)}:${encodeURIComponent(cameraPassword)}@${cameraHost}:${cameraPort}${streamPath}`;
}

function getCameraEndpoint({ envPrefix, rtspUrl }) {
  const configuredHost = process.env[`${envPrefix}HOST`] || null;

  if (configuredHost) {
    return {
      cameraHost: configuredHost,
      cameraPort: getInteger(`${envPrefix}PORT`, 554)
    };
  }

  if (!rtspUrl) {
    return {
      cameraHost: null,
      cameraPort: 554
    };
  }

  try {
    const parsedUrl = new URL(rtspUrl);

    return {
      cameraHost: parsedUrl.hostname || null,
      cameraPort: getInteger(`${envPrefix}PORT`, Number(parsedUrl.port || 554))
    };
  } catch {
    return {
      cameraHost: null,
      cameraPort: getInteger(`${envPrefix}PORT`, 554)
    };
  }
}

function createSharedConfig() {
  const recordingChunkSeconds = Math.max(1, Math.min(60, Math.round(getNumber("RECORDING_CHUNK_SECONDS", 60))));

  return {
    port: getNumber("PORT", 3000),
    outputRootDir: process.env.STREAM_OUTPUT_DIR || path.join(process.cwd(), "data", "hls"),
    recordingRootDir: process.env.RECORDING_OUTPUT_DIR || path.join(process.cwd(), "data", "recordings"),
    eventRootDir: process.env.EVENT_OUTPUT_DIR || path.join(process.cwd(), "data", "events"),
    recordingChunkSeconds,
    recordingRetentionMaxClips: getOptionalPositiveInteger("RECORDING_RETENTION_MAX_CLIPS"),
    recordingRetentionMaxAgeDays: getOptionalPositiveNumber("RECORDING_RETENTION_MAX_AGE_DAYS"),
    eventsEnabled: getBoolean("EVENTS_ENABLED", true),
    motionEventsEnabled: getBoolean("MOTION_EVENTS_ENABLED", true),
    motionRecordingEnabled: getBoolean("MOTION_RECORDING_ENABLED", true),
    eventTimelineLimit: getInteger("EVENT_TIMELINE_LIMIT", 12),
    eventRetentionMaxAgeDays: getOptionalPositiveNumber("EVENT_RETENTION_MAX_AGE_DAYS"),
    eventRecordingPostSeconds: getInteger("EVENT_RECORDING_POST_SECONDS", 20),
    eventReconnectSeconds: getInteger("EVENT_RECONNECT_SECONDS", 20),
    eventOnvifTimeoutMs: getInteger("EVENT_ONVIF_TIMEOUT_MS", 10000),
    segmentTime: getNumber("HLS_SEGMENT_TIME", 1),
    listSize: getNumber("HLS_LIST_SIZE", 6),
    ffmpegLogLevel: process.env.FFMPEG_LOGLEVEL || "warning",
    videoCodec: process.env.FFMPEG_VIDEO_CODEC || "copy",
    recordingVideoCodec: process.env.RECORDING_VIDEO_CODEC || "copy",
    audioCodec: process.env.FFMPEG_AUDIO_CODEC || "aac",
    audioBitrate: process.env.FFMPEG_AUDIO_BITRATE || "128k",
    audioChannels: getNumber("FFMPEG_AUDIO_CHANNELS", 1),
    audioSampleRate: getNumber("FFMPEG_AUDIO_SAMPLE_RATE", 44100)
  };
}

function createCameraConfig({
  id,
  name,
  envPrefix,
  outputRootDir,
  recordingRootDir,
  eventRootDir,
  defaultStreamName,
  sharedConfig
}) {
  const streamName = process.env[`${envPrefix}STREAM_NAME`] || defaultStreamName;
  const cameraStreamPath = normaliseStreamPath(process.env[`${envPrefix}STREAM_PATH`]);
  const rtspUrl = buildRtspUrl({ envPrefix, streamPath: cameraStreamPath });
  const cameraEndpoint = getCameraEndpoint({ envPrefix, rtspUrl });
  const eventUsername = process.env[`${envPrefix}ONVIF_USERNAME`] || process.env[`${envPrefix}USERNAME`] || "";
  const eventPassword = process.env[`${envPrefix}ONVIF_PASSWORD`] || process.env[`${envPrefix}PASSWORD`] || "";

  return {
    id,
    name,
    ...sharedConfig,
    rtspUrl,
    isConfigured: Boolean(rtspUrl),
    cameraHost: cameraEndpoint.cameraHost,
    cameraPort: cameraEndpoint.cameraPort,
    cameraStreamPath,
    streamName,
    outputDir: path.join(outputRootDir, id),
    recordingDir: path.join(recordingRootDir, id),
    eventDir: path.join(eventRootDir, id),
    playlistUrl: `/stream/${id}/${streamName}.m3u8`,
    recordingBaseUrl: `/recordings/${id}`,
    eventsEnabled: getBoolean(`${envPrefix}EVENTS_ENABLED`, sharedConfig.eventsEnabled),
    motionEventsEnabled: getBoolean(`${envPrefix}MOTION_EVENTS_ENABLED`, sharedConfig.motionEventsEnabled),
    motionRecordingEnabled: getBoolean(`${envPrefix}MOTION_RECORDING_ENABLED`, sharedConfig.motionRecordingEnabled),
    eventPort: getInteger(`${envPrefix}ONVIF_PORT`, 2020),
    eventUsername,
    eventPassword
  };
}

function getIndexedCameraNumbers() {
  const cameraNumbers = new Set();

  for (const key of Object.keys(process.env)) {
    const match = key.match(/^CAMERA_(\d+)_/);

    if (match) {
      cameraNumbers.add(Number(match[1]));
    }
  }

  return [...cameraNumbers].sort((left, right) => left - right);
}

function hasLegacyCameraConfig() {
  return [
    "CAMERA_HOST",
    "CAMERA_USERNAME",
    "CAMERA_PASSWORD",
    "CAMERA_RTSP_URL",
    "CAMERA_NAME"
  ].some(hasValue);
}

function createConfig() {
  const sharedConfig = createSharedConfig();
  const indexedCameraNumbers = getIndexedCameraNumbers();
  const cameras = [];

  if (indexedCameraNumbers.includes(1)) {
    for (const cameraNumber of indexedCameraNumbers) {
      cameras.push(
        createCameraConfig({
          id: `camera-${cameraNumber}`,
          name: process.env[`CAMERA_${cameraNumber}_NAME`] || `Camera ${cameraNumber}`,
          envPrefix: `CAMERA_${cameraNumber}_`,
          outputRootDir: sharedConfig.outputRootDir,
          recordingRootDir: sharedConfig.recordingRootDir,
          eventRootDir: sharedConfig.eventRootDir,
          defaultStreamName: "live",
          sharedConfig
        })
      );
    }
  } else {
    if (hasLegacyCameraConfig() || indexedCameraNumbers.length === 0) {
      cameras.push(
        createCameraConfig({
          id: "camera-1",
          name: process.env.CAMERA_NAME || "Camera 1",
          envPrefix: "CAMERA_",
          outputRootDir: sharedConfig.outputRootDir,
          recordingRootDir: sharedConfig.recordingRootDir,
          eventRootDir: sharedConfig.eventRootDir,
          defaultStreamName: process.env.STREAM_NAME || "live",
          sharedConfig
        })
      );
    }

    for (const cameraNumber of indexedCameraNumbers.filter((number) => number > 1)) {
      cameras.push(
        createCameraConfig({
          id: `camera-${cameraNumber}`,
          name: process.env[`CAMERA_${cameraNumber}_NAME`] || `Camera ${cameraNumber}`,
          envPrefix: `CAMERA_${cameraNumber}_`,
          outputRootDir: sharedConfig.outputRootDir,
          recordingRootDir: sharedConfig.recordingRootDir,
          eventRootDir: sharedConfig.eventRootDir,
          defaultStreamName: "live",
          sharedConfig
        })
      );
    }
  }

  return {
    port: sharedConfig.port,
    outputRootDir: sharedConfig.outputRootDir,
    recordingRootDir: sharedConfig.recordingRootDir,
    eventRootDir: sharedConfig.eventRootDir,
    cameras
  };
}

module.exports = {
  createConfig,
  getBoolean
};