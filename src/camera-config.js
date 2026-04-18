const path = require("node:path");

function getNumber(name, defaultValue) {
  const value = process.env[name];

  if (!value) {
    return defaultValue;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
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

function createSharedConfig() {
  return {
    port: getNumber("PORT", 3000),
    outputRootDir: process.env.STREAM_OUTPUT_DIR || path.join(process.cwd(), "data", "hls"),
    segmentTime: getNumber("HLS_SEGMENT_TIME", 1),
    listSize: getNumber("HLS_LIST_SIZE", 6),
    ffmpegLogLevel: process.env.FFMPEG_LOGLEVEL || "warning",
    videoCodec: process.env.FFMPEG_VIDEO_CODEC || "copy",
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
  defaultStreamName,
  sharedConfig
}) {
  const streamName = process.env[`${envPrefix}STREAM_NAME`] || defaultStreamName;
  const cameraStreamPath = normaliseStreamPath(process.env[`${envPrefix}STREAM_PATH`]);
  const rtspUrl = buildRtspUrl({ envPrefix, streamPath: cameraStreamPath });

  return {
    id,
    name,
    rtspUrl,
    isConfigured: Boolean(rtspUrl),
    cameraHost: process.env[`${envPrefix}HOST`] || null,
    cameraStreamPath,
    streamName,
    outputDir: path.join(outputRootDir, id),
    playlistUrl: `/stream/${id}/${streamName}.m3u8`,
    ...sharedConfig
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
          defaultStreamName: "live",
          sharedConfig
        })
      );
    }
  }

  return {
    port: sharedConfig.port,
    outputRootDir: sharedConfig.outputRootDir,
    cameras
  };
}

module.exports = {
  createConfig
};