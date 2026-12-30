const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");

const STARTUP_CONFIRMATION_MS = 15000;
const BASE_RESTART_DELAY_MS = 5000;
const MAX_RESTART_DELAY_MS = 300000;
const WATCHDOG_INTERVAL_MS = 5000;
const FORCE_KILL_DELAY_MS = 5000;

function sanitiseDiagnosticMessage(value) {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();

  if (!trimmed) {
    return null;
  }

  return trimmed.replace(/(rtsps?):\/\/[^\s/]+@/gi, "$1://***@");
}

class StreamManager {
  constructor(config) {
    this.config = config;
    this.logPrefix = `[${config.name}]`;
    this.ffmpeg = null;
    this.restartTimer = null;
    this.watchdogTimer = null;
    this.shuttingDown = false;
    this.restartCount = 0;
    this.startedAt = null;
    this.lastExit = null;
    this.lastError = null;
    this.nextRestartAt = null;
    this.consecutiveStartupFailures = 0;
    this.startupConfirmationTimer = null;
    this.startupConfirmed = false;
    this.lastFfmpegMessage = null;
    this.forceKillTimer = null;
  }

  async start() {
    if (!this.config.isConfigured) {
      return;
    }

    await this.prepareOutputDirectory();
    this.spawnFfmpeg();
  }

  async restart() {
    if (!this.config.isConfigured) {
      return;
    }

    await this.assertCameraReachable({ preserveExistingStream: Boolean(this.ffmpeg) });

    await this.stop();
    this.shuttingDown = false;
    await this.start();
  }

  async assertCameraReachable({ preserveExistingStream }) {
    if (!this.config.cameraHost || !this.config.cameraPort) {
      return;
    }

    try {
      await this.probeCameraPort();
    } catch (error) {
      const details = `${this.config.cameraHost}:${this.config.cameraPort}`;
      const action = preserveExistingStream ? "Restart cancelled" : "Camera unreachable";
      const guidance = preserveExistingStream
        ? "The existing stream was left running."
        : "Fix reachability, then retry the stream.";
      const wrappedError = new Error(`${action}: cannot reach ${details}. ${guidance}`);

      wrappedError.status = 503;
      wrappedError.cause = error;
      throw wrappedError;
    }
  }

  probeCameraPort(timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({
        host: this.config.cameraHost,
        port: this.config.cameraPort
      });

      let settled = false;

      const finalize = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        socket.destroy();
        callback(value);
      };

      socket.setTimeout(timeoutMs);
      socket.once("connect", () => finalize(resolve));
      socket.once("timeout", () => finalize(reject, new Error("connection timed out")));
      socket.once("error", (error) => finalize(reject, error));
    });
  }

  async stop() {
    this.shuttingDown = true;
    this.clearStartupConfirmationTimer();
    this.clearWatchdogTimer();
    this.clearForceKillTimer();
    this.nextRestartAt = null;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    if (!this.ffmpeg) {
      return;
    }

    const ffmpeg = this.ffmpeg;
    this.ffmpeg = null;

    await new Promise((resolve) => {
      ffmpeg.once("exit", resolve);
      this.requestProcessTermination(ffmpeg, "FFmpeg did not exit after SIGTERM; forcing kill");
    });
  }

  clearStartupConfirmationTimer() {
    if (!this.startupConfirmationTimer) {
      return;
    }

    clearTimeout(this.startupConfirmationTimer);
    this.startupConfirmationTimer = null;
  }

  clearWatchdogTimer() {
    if (!this.watchdogTimer) {
      return;
    }

    clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  clearForceKillTimer() {
    if (!this.forceKillTimer) {
      return;
    }

    clearTimeout(this.forceKillTimer);
    this.forceKillTimer = null;
  }

  requestProcessTermination(currentProcess, forceKillMessage) {
    if (!currentProcess || currentProcess.exitCode !== null || currentProcess.signalCode !== null) {
      return;
    }

    try {
      currentProcess.kill("SIGTERM");
    } catch (error) {
      if (error?.code !== "ESRCH") {
        throw error;
      }

      return;
    }

    this.clearForceKillTimer();
    this.forceKillTimer = setTimeout(() => {
      this.forceKillTimer = null;

      if (currentProcess.exitCode !== null || currentProcess.signalCode !== null) {
        return;
      }

      console.warn(`${this.logPrefix} ${forceKillMessage}`);

      try {
        currentProcess.kill("SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH") {
          console.warn(`${this.logPrefix} Failed to force-kill FFmpeg`, error);
        }
      }
    }, FORCE_KILL_DELAY_MS);
    this.forceKillTimer.unref();
  }

  getRestartDelayMs() {
    if (this.consecutiveStartupFailures <= 1) {
      return BASE_RESTART_DELAY_MS;
    }

    return Math.min(
      BASE_RESTART_DELAY_MS * 2 ** (this.consecutiveStartupFailures - 1),
      MAX_RESTART_DELAY_MS
    );
  }

  rememberLastError(message) {
    const sanitisedMessage = sanitiseDiagnosticMessage(message);

    if (sanitisedMessage) {
      this.lastError = sanitisedMessage;
    }
  }

  getStatus() {
    return {
      id: this.config.id,
      name: this.config.name,
      configured: this.config.isConfigured,
      cameraHost: this.config.cameraHost || null,
      streamPath: this.config.cameraStreamPath || null,
      streamName: this.config.streamName,
      playlistUrl: this.config.playlistUrl,
      playlistPath: this.getPlaylistPath(),
      playlistReady: this.isPlaylistReady(),
      ffmpegRunning: Boolean(this.ffmpeg),
      ffmpegPid: this.ffmpeg?.pid || null,
      restartCount: this.restartCount,
      consecutiveStartupFailures: this.consecutiveStartupFailures,
      startedAt: this.startedAt,
      lastExit: this.lastExit,
      lastError: this.lastError,
      nextRestartAt: this.nextRestartAt,
      videoCodec: this.config.videoCodec,
      audioCodec: this.config.audioCodec,
      outputDir: this.config.outputDir
    };
  }

  getPlaylistPath() {
    return path.join(this.config.outputDir, `${this.config.streamName}.m3u8`);
  }

  getPlaylistStats() {
    try {
      return fs.statSync(this.getPlaylistPath());
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return null;
      }

      throw error;
    }
  }

  getPlaylistStaleAfterMs() {
    return Math.max(STARTUP_CONFIRMATION_MS, Number(this.config.segmentTime || 0) * 4000);
  }

  getPlaylistAgeMs() {
    const stats = this.getPlaylistStats();

    if (!stats) {
      return Number.POSITIVE_INFINITY;
    }

    return Date.now() - stats.mtimeMs;
  }

  isPlaylistReady() {
    return this.getPlaylistAgeMs() <= this.getPlaylistStaleAfterMs();
  }

  async prepareOutputDirectory() {
    await fsp.mkdir(this.config.outputDir, { recursive: true });
    const files = await fsp.readdir(this.config.outputDir);

    await Promise.all(
      files
        .filter((file) => file.startsWith(this.config.streamName))
        .map((file) => fsp.rm(path.join(this.config.outputDir, file), { force: true }))
    );
  }

  confirmStartupIfHealthy(currentProcess) {
    if (this.ffmpeg !== currentProcess || this.startupConfirmed || !this.isPlaylistReady()) {
      return;
    }

    this.startupConfirmed = true;
    this.consecutiveStartupFailures = 0;
    this.lastError = null;
    this.clearStartupConfirmationTimer();
  }

  restartStalledProcess(currentProcess, reason) {
    if (this.ffmpeg !== currentProcess || !currentProcess || this.shuttingDown) {
      return;
    }

    if (this.forceKillTimer) {
      return;
    }

    this.rememberLastError(reason);
    console.warn(`${this.logPrefix} ${reason}; restarting FFmpeg`);
    this.requestProcessTermination(currentProcess, "FFmpeg did not exit after the watchdog requested a restart; forcing kill");
  }

  monitorStreamHealth(currentProcess) {
    this.confirmStartupIfHealthy(currentProcess);

    if (this.ffmpeg !== currentProcess || this.shuttingDown) {
      return;
    }

    const playlistAgeMs = this.getPlaylistAgeMs();
    const staleAfterMs = this.getPlaylistStaleAfterMs();

    if (!this.startupConfirmed) {
      const startedAtMs = this.startedAt ? Date.parse(this.startedAt) : Date.now();

      if (Date.now() - startedAtMs >= STARTUP_CONFIRMATION_MS && playlistAgeMs > staleAfterMs) {
        this.restartStalledProcess(currentProcess, "Startup stalled before the HLS playlist became ready");
      }

      return;
    }

    if (playlistAgeMs > staleAfterMs) {
      this.restartStalledProcess(currentProcess, "HLS playlist stopped updating");
    }
  }

  spawnFfmpeg() {
    const args = this.buildFfmpegArgs();

    this.ffmpeg = spawn("ffmpeg", args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    this.startedAt = new Date().toISOString();
    this.nextRestartAt = null;
    this.startupConfirmed = false;
    this.lastFfmpegMessage = null;
    console.log(`${this.logPrefix} Starting FFmpeg for Tapo stream`);

    const currentProcess = this.ffmpeg;
    this.clearStartupConfirmationTimer();
    this.startupConfirmationTimer = setTimeout(() => {
      this.startupConfirmationTimer = null;
      this.monitorStreamHealth(currentProcess);
    }, STARTUP_CONFIRMATION_MS);
    this.startupConfirmationTimer.unref();
    this.clearWatchdogTimer();
    this.watchdogTimer = setInterval(() => {
      this.monitorStreamHealth(currentProcess);
    }, WATCHDOG_INTERVAL_MS);
    this.watchdogTimer.unref();

    this.ffmpeg.stdout.on("data", (chunk) => {
      const message = sanitiseDiagnosticMessage(chunk.toString());
      if (message) {
        console.log(`${this.logPrefix} [ffmpeg] ${message}`);
      }
    });

    this.ffmpeg.stderr.on("data", (chunk) => {
      const messages = chunk
        .toString()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      for (const message of messages) {
        this.lastFfmpegMessage = message;
        console.log(`${this.logPrefix} [ffmpeg] ${sanitiseDiagnosticMessage(message)}`);
      }
    });

    this.ffmpeg.once("error", (error) => {
      console.error(`${this.logPrefix} FFmpeg failed to start`, error);
      this.rememberLastError(error.message);
      this.lastExit = {
        code: null,
        signal: "spawn-error",
        at: new Date().toISOString()
      };
    });

    this.ffmpeg.once("exit", (code, signal) => {
      this.clearStartupConfirmationTimer();
      this.clearWatchdogTimer();
      this.clearForceKillTimer();
      this.lastExit = {
        code,
        signal,
        at: new Date().toISOString()
      };

      this.ffmpeg = null;

      if (this.shuttingDown) {
        return;
      }

      if (!this.startupConfirmed) {
        this.consecutiveStartupFailures += 1;
        this.rememberLastError(this.lastFfmpegMessage);
      } else {
        this.consecutiveStartupFailures = 0;
      }

      this.restartCount += 1;
      const restartDelayMs = this.getRestartDelayMs();
      this.nextRestartAt = new Date(Date.now() + restartDelayMs).toISOString();
      console.warn(
        `${this.logPrefix} FFmpeg exited unexpectedly, restarting in ${Math.round(restartDelayMs / 1000)} seconds`
      );
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.spawnFfmpeg();
      }, restartDelayMs);
      this.restartTimer.unref();
    });
  }

  buildFfmpegArgs() {
    const playlistPath = path.join(this.config.outputDir, `${this.config.streamName}.m3u8`);
    const segmentPath = path.join(this.config.outputDir, `${this.config.streamName}_%03d.ts`);

    const args = [
      "-hide_banner",
      "-loglevel",
      this.config.ffmpegLogLevel,
      "-fflags",
      "+genpts+discardcorrupt+nobuffer",
      "-rtsp_transport",
      "tcp",
      "-rtsp_flags",
      "prefer_tcp",
      "-timeout",
      "5000000",
      "-reorder_queue_size",
      "500",
      "-flags",
      "low_delay",
      "-use_wallclock_as_timestamps",
      "1",
      "-max_delay",
      "500000",
      "-i",
      this.config.rtspUrl,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      this.config.videoCodec
    ];

    if (this.config.videoCodec !== "copy") {
      args.push("-preset", "veryfast", "-tune", "zerolatency");
    }

    args.push(
      "-c:a",
      this.config.audioCodec,
      "-af",
      "aresample=async=1:first_pts=0",
      "-b:a",
      this.config.audioBitrate,
      "-ac",
      String(this.config.audioChannels),
      "-ar",
      String(this.config.audioSampleRate),
      "-f",
      "hls",
      "-hls_time",
      String(this.config.segmentTime),
      "-hls_list_size",
      String(this.config.listSize),
      "-hls_delete_threshold",
      "1",
      "-start_number",
      "0",
      "-hls_allow_cache",
      "0",
      "-muxdelay",
      "0",
      "-muxpreload",
      "0",
      "-hls_flags",
      "delete_segments+omit_endlist+program_date_time+independent_segments+temp_file",
      "-hls_segment_filename",
      segmentPath,
      playlistPath
    );

    return args;
  }
}

module.exports = {
  StreamManager
};