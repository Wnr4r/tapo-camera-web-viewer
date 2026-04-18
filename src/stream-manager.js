const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");

class StreamManager {
  constructor(config) {
    this.config = config;
    this.logPrefix = `[${config.name}]`;
    this.ffmpeg = null;
    this.restartTimer = null;
    this.shuttingDown = false;
    this.restartCount = 0;
    this.startedAt = null;
    this.lastExit = null;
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

    await this.stop();
    this.shuttingDown = false;
    await this.start();
  }

  async stop() {
    this.shuttingDown = true;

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
      let exited = false;

      ffmpeg.once("exit", resolve);
      ffmpeg.kill("SIGTERM");

      setTimeout(() => {
        if (!exited) {
          ffmpeg.kill("SIGKILL");
        }
      }, 5000).unref();

      ffmpeg.once("exit", () => {
        exited = true;
      });
    });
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
      playlistPath: path.join(this.config.outputDir, `${this.config.streamName}.m3u8`),
      playlistReady: this.isPlaylistReady(),
      ffmpegRunning: Boolean(this.ffmpeg),
      ffmpegPid: this.ffmpeg?.pid || null,
      restartCount: this.restartCount,
      startedAt: this.startedAt,
      lastExit: this.lastExit,
      videoCodec: this.config.videoCodec,
      audioCodec: this.config.audioCodec,
      outputDir: this.config.outputDir
    };
  }

  isPlaylistReady() {
    const playlistPath = path.join(this.config.outputDir, `${this.config.streamName}.m3u8`);
    return fs.existsSync(playlistPath);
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

  spawnFfmpeg() {
    const args = this.buildFfmpegArgs();

    this.ffmpeg = spawn("ffmpeg", args, {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    this.startedAt = new Date().toISOString();
    console.log(`${this.logPrefix} Starting FFmpeg for Tapo stream`);

    this.ffmpeg.stdout.on("data", (chunk) => {
      const message = chunk.toString().trim();
      if (message) {
        console.log(`${this.logPrefix} [ffmpeg] ${message}`);
      }
    });

    this.ffmpeg.stderr.on("data", (chunk) => {
      const message = chunk.toString().trim();
      if (message) {
        console.log(`${this.logPrefix} [ffmpeg] ${message}`);
      }
    });

    this.ffmpeg.once("error", (error) => {
      console.error(`${this.logPrefix} FFmpeg failed to start`, error);
      this.lastExit = {
        code: null,
        signal: "spawn-error",
        at: new Date().toISOString()
      };
    });

    this.ffmpeg.once("exit", (code, signal) => {
      this.lastExit = {
        code,
        signal,
        at: new Date().toISOString()
      };

      this.ffmpeg = null;

      if (this.shuttingDown) {
        return;
      }

      this.restartCount += 1;
      console.warn(`${this.logPrefix} FFmpeg exited unexpectedly, restarting in 5 seconds`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.spawnFfmpeg();
      }, 5000);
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