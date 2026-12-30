const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");

const STALL_TIMEOUT_MS = 30000;
const STALL_CHECK_INTERVAL_MS = 10000;

function formatTimestampForFile(date) {
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");

  return `${year}${month}${day}T${hours}${minutes}${seconds}Z`;
}

function buildPlaybackUrl(baseUrl, fileName) {
  return `${baseUrl}/${encodeURIComponent(fileName)}`;
}

function addSecondsToIso(baseValue, seconds) {
  const baseMs = Date.parse(baseValue);

  if (!Number.isFinite(baseMs) || !Number.isFinite(seconds)) {
    return null;
  }

  return new Date(baseMs + seconds * 1000).toISOString();
}

function getDurationSeconds(startOffset, endOffset) {
  if (!Number.isFinite(startOffset) || !Number.isFinite(endOffset)) {
    return 0;
  }

  return Math.max(1, Math.round(endOffset - startOffset));
}

function isPositiveNumber(value) {
  return Number.isFinite(value) && value > 0;
}

function stripQuotes(value) {
  return typeof value === "string" ? value.replace(/^"+|"+$/g, "") : value;
}

function parseSegmentLine(line) {
  if (!line) {
    return null;
  }

  const [filePath, startText, endText] = line.split(",");
  const startOffset = Number.parseFloat(startText);
  const endOffset = Number.parseFloat(endText);

  if (!filePath) {
    return null;
  }

  return {
    fileName: path.basename(stripQuotes(filePath.trim())),
    startOffset: Number.isFinite(startOffset) ? startOffset : null,
    endOffset: Number.isFinite(endOffset) ? endOffset : null
  };
}

class RecordingManager {
  constructor(config) {
    this.config = config;
    this.logPrefix = `[${config.name}]`;
    this.ffmpeg = null;
    this.recordingExitPromise = null;
    this.currentRecording = null;
    this.lastCompletedRecording = null;
    this.retentionSweepTimer = null;
    this.recordingLimitTimer = null;
    this._startingRecording = false;
    this.openSessions = new Map();
    this.libraryMutationQueue = Promise.resolve();
  }

  static get MAX_RECORDING_DURATION_MS() {
    return 10 * 60 * 1000; // 10 minutes
  }

  getStatus() {
    return {
      isRecording: Boolean(this.ffmpeg),
      startedAt: this.currentRecording?.startedAt || null,
      fileName: this.currentRecording?.fileNamePattern || null,
      triggerSource: this.currentRecording?.triggerSource || null,
      triggerEventId: this.currentRecording?.triggerEventId || null,
      recordingPid: this.ffmpeg?.pid || null,
      lastCompletedAt: this.lastCompletedRecording?.endedAt || null,
      lastCompletedFileName: this.lastCompletedRecording?.fileName || null,
      chunkSeconds: this.config.recordingChunkSeconds,
      retentionPolicy: this.getRetentionPolicy()
    };
  }

  getRetentionPolicy() {
    return {
      enabled: Boolean(this.config.recordingRetentionMaxClips || this.config.recordingRetentionMaxAgeDays),
      chunkSeconds: this.config.recordingChunkSeconds,
      maxClips: this.config.recordingRetentionMaxClips,
      maxAgeDays: this.config.recordingRetentionMaxAgeDays
    };
  }

  createRecordingExitPromise(ffmpeg, recording) {
    let exitPromise = null;

    exitPromise = new Promise((resolve) => {
      let settled = false;

      const settle = async ({ code, signal, error }) => {
        if (settled) {
          return;
        }

        settled = true;

        if (error) {
          console.error(`${this.logPrefix} Recording FFmpeg failed to start`, error);
        }

        if (this.ffmpeg === ffmpeg) {
          this.ffmpeg = null;
        }

        if (this.currentRecording?.id === recording?.id) {
          this.currentRecording = null;
        }

        this.clearRetentionSweepTimer();
        this.clearRecordingLimit();

        const finalizedRecording = recording
          ? await this.finalizeRecording(recording, { code, signal })
          : [];

        this.openSessions.delete(recording?.filePrefix);

        if (this.recordingExitPromise === exitPromise) {
          this.recordingExitPromise = null;
        }

        resolve(finalizedRecording);
      };

      ffmpeg.once("error", (error) => {
        settle({ code: null, signal: "spawn-error", error });
      });

      ffmpeg.once("exit", (code, signal) => {
        settle({ code, signal });
      });

      if (ffmpeg.exitCode !== null || ffmpeg.signalCode !== null) {
        settle({ code: ffmpeg.exitCode, signal: ffmpeg.signalCode });
      }
    });

    return exitPromise;
  }

  ensureRecordingExitPromise() {
    if (!this.ffmpeg || this.recordingExitPromise) {
      return this.recordingExitPromise;
    }

    if (!this.currentRecording) {
      return null;
    }

    console.warn(`${this.logPrefix} Recording process is still alive but exit promise was lost; recovering stop tracking`);
    const recoveredPromise = this.createRecordingExitPromise(this.ffmpeg, this.currentRecording);
    this.recordingExitPromise = recoveredPromise;
    return recoveredPromise;
  }

  async startRecording(options = {}) {
    if (!this.config.isConfigured) {
      const error = new Error("Camera is not configured for RTSP recording.");
      error.status = 400;
      throw error;
    }

    const playlistPath = path.join(this.config.outputDir, `${this.config.streamName}.m3u8`);

    if (!fs.existsSync(playlistPath)) {
      const error = new Error("Live playlist is not ready yet for this camera.");
      error.status = 409;
      throw error;
    }

    if (this.ffmpeg || this._startingRecording) {
      const error = new Error("Recording is already in progress for this camera.");
      error.status = 409;
      throw error;
    }

    this._startingRecording = true;

    try {
      await fsp.mkdir(this.config.recordingDir, { recursive: true });
      await this.applyRetention();
    } catch (error) {
      this._startingRecording = false;
      throw error;
    }

    const startedAt = new Date();
    const fileStamp = formatTimestampForFile(startedAt);
    const triggerSource = options.triggerSource === "motion" ? "motion" : "manual";
    const triggerEventId =
      triggerSource === "motion" && typeof options.triggerEventId === "string" && options.triggerEventId.trim() !== ""
        ? options.triggerEventId.trim()
        : null;
    const recording = {
      id: `${this.config.id}-${fileStamp}`,
      filePrefix: `recording-${fileStamp}`,
      fileNamePattern: `recording-${fileStamp}-%03d.mp4`,
      segmentListPath: path.join(this.config.recordingDir, `recording-${fileStamp}.segments.csv`),
      startedAt: startedAt.toISOString(),
      triggerSource,
      triggerEventId
    };

    const ffmpeg = spawn("ffmpeg", this.buildFfmpegArgs(playlistPath, recording), {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.ffmpeg = ffmpeg;
    this._startingRecording = false;
    this.currentRecording = recording;
    this.openSessions.set(recording.filePrefix, recording);
    console.log(`${this.logPrefix} Starting recording ${recording.fileNamePattern}`);
    this.scheduleRetentionSweep();
    this.scheduleRecordingLimit(recording);

    ffmpeg.stdout.on("data", (chunk) => {
      const message = chunk.toString().trim();

      if (message) {
        console.log(`${this.logPrefix} [recording] ${message}`);
      }
    });

    ffmpeg.stderr.on("data", (chunk) => {
      const message = chunk.toString().trim();

      if (message) {
        console.log(`${this.logPrefix} [recording] ${message}`);
      }
    });

    this.recordingExitPromise = this.createRecordingExitPromise(ffmpeg, recording);

    return this.getStatus();
  }

  async stopRecording() {
    if (!this.ffmpeg) {
      const error = new Error("Recording is not active for this camera.");
      error.status = 409;
      throw error;
    }

    const exitPromise = this.ensureRecordingExitPromise();

    if (!exitPromise) {
      const error = new Error("Recording process is alive but stop tracking is unavailable for this camera.");
      error.status = 500;
      throw error;
    }

    this.clearRetentionSweepTimer();
    this.clearRecordingLimit();

    const ffmpeg = this.ffmpeg;

    try {
      ffmpeg.stdin.write("q\n");
    } catch {
      try {
        ffmpeg.kill("SIGTERM");
      } catch {
        return exitPromise;
      }
    }

    const termTimer = setTimeout(() => {
      if (this.ffmpeg === ffmpeg) {
        ffmpeg.kill("SIGTERM");
      }
    }, 5000);
    termTimer.unref();

    const killTimer = setTimeout(() => {
      if (this.ffmpeg === ffmpeg) {
        ffmpeg.kill("SIGKILL");
      }
    }, 10000);
    killTimer.unref();

    try {
      return await exitPromise;
    } finally {
      clearTimeout(termTimer);
      clearTimeout(killTimer);
    }
  }

  async stop() {
    if (!this.ffmpeg) {
      return;
    }

    try {
      await this.stopRecording();
    } catch (error) {
      console.error(`${this.logPrefix} Failed to stop recording cleanly`, error);
    }
  }

  async listRecordings() {
    await fsp.mkdir(this.config.recordingDir, { recursive: true });
    await this.publishFinishedSegments();

    const files = await fsp.readdir(this.config.recordingDir);
    const recordings = [];
    const knownFiles = new Set();

    for (const metadataFile of files.filter((file) => file.endsWith(".json"))) {
      const metadataPath = path.join(this.config.recordingDir, metadataFile);

      try {
        const parsed = JSON.parse(await fsp.readFile(metadataPath, "utf8"));

        if (!parsed.fileName) {
          continue;
        }

        const mediaPath = path.join(this.config.recordingDir, parsed.fileName);
        const stat = await fsp.stat(mediaPath).catch(() => null);

        if (!stat?.isFile()) {
          continue;
        }

        knownFiles.add(parsed.fileName);
        recordings.push(this.normaliseRecording(parsed, stat.size));
      } catch (error) {
        console.warn(`${this.logPrefix} Failed to read recording metadata ${metadataFile}`, error);
      }
    }

    const openPrefixes = [...this.openSessions.keys()];

    for (const fileName of files.filter((file) => file.endsWith(".mp4") && !knownFiles.has(file))) {
      // Without metadata, a file from an open session is still being written.
      if (openPrefixes.some((prefix) => fileName.startsWith(`${prefix}-`))) {
        continue;
      }

      const filePath = path.join(this.config.recordingDir, fileName);
      const stat = await fsp.stat(filePath).catch(() => null);

      if (!stat?.isFile()) {
        continue;
      }

      recordings.push(
        this.normaliseRecording(
          {
            fileName,
            startedAt: stat.birthtime.toISOString(),
            endedAt: stat.mtime.toISOString(),
            durationSeconds: 0,
            chunkMaxSeconds: this.config.recordingChunkSeconds
          },
          stat.size
        )
      );
    }

    recordings.sort((left, right) => {
      const leftTime = Date.parse(left.endedAt || left.startedAt || 0);
      const rightTime = Date.parse(right.endedAt || right.startedAt || 0);

      return rightTime - leftTime;
    });

    return recordings;
  }

  async deleteRecording(recordingId) {
    const result = await this.deleteRecordings([recordingId]);
    return result.deletedRecordings[0] || null;
  }

  async setRecordingPermanent(recordingId, isPermanent) {
    return this.runLibraryMutation(() => this.setRecordingPermanentUnlocked(recordingId, isPermanent));
  }

  async setRecordingPermanentUnlocked(recordingId, isPermanent) {
    const recordings = await this.listRecordings();
    const recording = recordings.find((candidate) => candidate.id === recordingId);

    if (!recording) {
      const error = new Error(`Recording not found: ${recordingId}`);
      error.status = 404;
      throw error;
    }

    const updatedRecording = {
      ...recording,
      isPermanent
    };

    await fsp.writeFile(
      path.join(this.config.recordingDir, `${path.basename(recording.fileName, ".mp4")}.json`),
      `${JSON.stringify(updatedRecording, null, 2)}\n`,
      "utf8"
    );

    return updatedRecording;
  }

  async deleteRecordings(recordingIds) {
    return this.runLibraryMutation(() => this.deleteRecordingsUnlocked(recordingIds));
  }

  async deleteRecordingsUnlocked(recordingIds) {
    const uniqueIds = [...new Set(recordingIds.filter((value) => typeof value === "string" && value.trim() !== ""))];

    if (uniqueIds.length === 0) {
      const error = new Error("Provide at least one recording id to delete.");
      error.status = 400;
      throw error;
    }

    const recordings = await this.listRecordings();
    const recordingsById = new Map(recordings.map((recording) => [recording.id, recording]));
    const missingIds = uniqueIds.filter((recordingId) => !recordingsById.has(recordingId));

    if (missingIds.length > 0) {
      const error = new Error(
        missingIds.length === 1
          ? `Recording not found: ${missingIds[0]}`
          : `Some recordings were not found: ${missingIds.join(", ")}`
      );
      error.status = 404;
      throw error;
    }

    const deletedRecordings = [];

    for (const recordingId of uniqueIds) {
      const recording = recordingsById.get(recordingId);
      await this.deleteRecordingFiles(recording);
      deletedRecordings.push(recording);
    }

    await this.refreshLastCompletedRecording();

    return {
      deletedCount: deletedRecordings.length,
      deletedRecordings,
      message:
        deletedRecordings.length === 1
          ? "Deleted 1 clip."
          : `Deleted ${deletedRecordings.length} clips.`
    };
  }

  async applyRetention() {
    return this.runLibraryMutation(() => this.applyRetentionUnlocked());
  }

  async applyRetentionUnlocked() {
    const policy = this.getRetentionPolicy();

    if (!policy.enabled) {
      await this.refreshLastCompletedRecording();
      return {
        applied: false,
        deletedCount: 0,
        deletedRecordings: [],
        retentionPolicy: policy,
        message: "Retention is disabled. Set RECORDING_RETENTION_MAX_CLIPS and/or RECORDING_RETENTION_MAX_AGE_DAYS in the env file."
      };
    }

    const recordings = await this.listRecordings();
    const retainedRecordings = recordings.filter((recording) => !recording.isPermanent);
    const deletions = new Map();

    if (isPositiveNumber(policy.maxAgeDays)) {
      const cutoffTime = Date.now() - policy.maxAgeDays * 24 * 60 * 60 * 1000;

      for (const recording of retainedRecordings) {
        const referenceTime = Date.parse(recording.endedAt || recording.startedAt || 0);

        if (Number.isFinite(referenceTime) && referenceTime < cutoffTime) {
          deletions.set(recording.id, recording);
        }
      }
    }

    if (Number.isFinite(policy.maxClips) && retainedRecordings.length > policy.maxClips) {
      for (const recording of retainedRecordings.slice(policy.maxClips)) {
        deletions.set(recording.id, recording);
      }
    }

    for (const recording of deletions.values()) {
      await this.deleteRecordingFiles(recording);
    }

    await this.refreshLastCompletedRecording();

    return {
      applied: true,
      deletedCount: deletions.size,
      deletedRecordings: [...deletions.values()],
      retentionPolicy: policy,
      message:
        deletions.size === 0
          ? "Retention checked this camera and no clips needed removal."
          : deletions.size === 1
            ? "Retention removed 1 clip."
            : `Retention removed ${deletions.size} clips.`
    };
  }

  buildFfmpegArgs(playlistPath, recording) {
    const outputPattern = path.join(this.config.recordingDir, `${recording.filePrefix}-%03d.mp4`);
    const args = [
      "-hide_banner",
      "-loglevel",
      this.config.ffmpegLogLevel,
      "-y",
      // Without this FFmpeg waits forever on a playlist that stops updating, ignores stop
      // requests, and has to be killed, which leaves the last clip unplayable.
      "-m3u8_hold_counters",
      "20",
      "-live_start_index",
      "-1",
      "-i",
      playlistPath,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      this.config.recordingVideoCodec
    ];

    if (this.config.recordingVideoCodec !== "copy") {
      args.push("-preset", "veryfast");
    }

    args.push(
      "-c:a",
      "copy",
      "-bsf:a",
      "aac_adtstoasc",
      "-f",
      "segment",
      "-segment_time",
      String(this.config.recordingChunkSeconds),
      "-segment_format",
      "mp4",
      "-segment_format_options",
      "movflags=+faststart",
      "-segment_list",
      recording.segmentListPath,
      "-segment_list_type",
      "csv",
      "-reset_timestamps",
      "1",
      outputPattern
    );

    return args;
  }

  normaliseRecording(recording, sizeBytes) {
    return {
      id: recording.id || `${this.config.id}-${path.basename(recording.fileName, path.extname(recording.fileName))}`,
      cameraId: recording.cameraId || this.config.id,
      cameraName: recording.cameraName || this.config.name,
      sessionId: recording.sessionId || null,
      triggerSource: recording.triggerSource || null,
      triggerEventId: recording.triggerEventId || null,
      chunkIndex: Number.isFinite(recording.chunkIndex) ? recording.chunkIndex : null,
      chunkMaxSeconds: recording.chunkMaxSeconds || this.config.recordingChunkSeconds,
      fileName: recording.fileName,
      playbackUrl: buildPlaybackUrl(this.config.recordingBaseUrl, recording.fileName),
      startedAt: recording.startedAt || null,
      endedAt: recording.endedAt || null,
      durationSeconds: Number.isFinite(recording.durationSeconds) ? recording.durationSeconds : 0,
      isPermanent: recording.isPermanent === true,
      sizeBytes
    };
  }

  async finalizeRecording(recording, exit) {
    return this.runLibraryMutation(() => this.finalizeRecordingUnlocked(recording, exit));
  }

  async finalizeRecordingUnlocked(recording, exit) {
    const finalizedRecordings = await this.materialiseRecordings(recording);

    if (finalizedRecordings.length === 0) {
      await this.cleanupRecordingArtifacts(recording);

      if (exit.code !== 0 || exit.signal) {
        console.warn(`${this.logPrefix} Recording exited without a saved clip`, exit);
      }

      return [];
    }

    if (exit.code !== 0 && exit.signal !== "SIGTERM") {
      console.warn(`${this.logPrefix} Recording FFmpeg exited`, exit);
    }

    await this.applyRetentionUnlocked();
    return finalizedRecordings;
  }

  async refreshLastCompletedRecording() {
    const recordings = await this.listRecordings();
    this.lastCompletedRecording = recordings[0] || null;
  }

  async readSegmentEntries(segmentListPath) {
    const contents = await fsp.readFile(segmentListPath, "utf8").catch(() => "");

    if (!contents.trim()) {
      return [];
    }

    return contents
      .slice(0, contents.lastIndexOf("\n") + 1)
      .split(/\r?\n/)
      .map((line) => parseSegmentLine(line.trim()))
      .filter(Boolean);
  }

  // Synchronous, so a half-written metadata file is never visible to another request.
  writeSegmentMetadata(recording, fileName, entry = {}) {
    const mediaPath = path.join(this.config.recordingDir, fileName);
    const metadataPath = path.join(this.config.recordingDir, `${path.basename(fileName, ".mp4")}.json`);
    const stat = fs.statSync(mediaPath, { throwIfNoEntry: false });

    if (!stat?.isFile() || stat.size === 0) {
      return null;
    }

    let existingMetadata = null;

    try {
      existingMetadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    } catch {
      // No metadata yet.
    }

    // Taken from the file name, so ids stay put when earlier clips have been deleted.
    const index = Number(fileName.slice(recording.filePrefix.length + 1, -".mp4".length));
    const fallbackStart = index * this.config.recordingChunkSeconds;
    const startOffset = Number.isFinite(entry.startOffset) ? entry.startOffset : fallbackStart;
    const fallbackEnd = fallbackStart + this.config.recordingChunkSeconds;
    const endOffset = Number.isFinite(entry.endOffset) ? entry.endOffset : fallbackEnd;
    const metadata = this.normaliseRecording(
      {
        id: `${recording.id}-${String(index + 1).padStart(3, "0")}`,
        cameraId: this.config.id,
        cameraName: this.config.name,
        sessionId: recording.id,
        triggerSource: recording.triggerSource,
        triggerEventId: recording.triggerEventId,
        chunkIndex: index,
        chunkMaxSeconds: this.config.recordingChunkSeconds,
        fileName,
        startedAt: addSecondsToIso(recording.startedAt, startOffset),
        endedAt: addSecondsToIso(recording.startedAt, endOffset),
        durationSeconds: getDurationSeconds(startOffset, endOffset),
        isPermanent: existingMetadata?.isPermanent === true
      },
      stat.size
    );

    fs.writeFileSync(`${metadataPath}.tmp`, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
    fs.renameSync(`${metadataPath}.tmp`, metadataPath);
    return metadata;
  }

  // FFmpeg lists a segment only once it is complete, so those clips can be shown while recording continues.
  async publishFinishedSegments() {
    for (const recording of this.openSessions.values()) {
      for (const entry of await this.readSegmentEntries(recording.segmentListPath)) {
        const metadataPath = path.join(this.config.recordingDir, `${path.basename(entry.fileName, ".mp4")}.json`);

        if (!fs.existsSync(metadataPath)) {
          this.writeSegmentMetadata(recording, entry.fileName, entry);
        }
      }
    }
  }

  async materialiseRecordings(recording) {
    const files = await fsp.readdir(this.config.recordingDir).catch(() => []);
    const mediaFiles = files.filter((file) => file.startsWith(`${recording.filePrefix}-`) && file.endsWith(".mp4")).sort();
    const segmentEntries = await this.readSegmentEntries(recording.segmentListPath);
    const entriesByFileName = new Map(segmentEntries.map((entry) => [entry.fileName, entry]));
    const finalizedRecordings = [];

    for (const fileName of mediaFiles) {
      const metadata = this.writeSegmentMetadata(recording, fileName, entriesByFileName.get(fileName));

      if (metadata) {
        finalizedRecordings.push(metadata);
      } else {
        await fsp.rm(path.join(this.config.recordingDir, fileName), { force: true }).catch(() => {});
      }
    }

    await fsp.rm(recording.segmentListPath, { force: true }).catch(() => {});

    finalizedRecordings.sort((left, right) => {
      const leftTime = Date.parse(left.endedAt || left.startedAt || 0);
      const rightTime = Date.parse(right.endedAt || right.startedAt || 0);

      return rightTime - leftTime;
    });

    return finalizedRecordings;
  }

  async cleanupRecordingArtifacts(recording) {
    const files = await fsp.readdir(this.config.recordingDir).catch(() => []);
    const staleFiles = files.filter((file) => file.startsWith(recording.filePrefix));

    await Promise.allSettled(staleFiles.map((file) => fsp.rm(path.join(this.config.recordingDir, file), { force: true })));
  }

  async deleteRecordingFiles(recording) {
    const mediaPath = path.join(this.config.recordingDir, recording.fileName);
    const metadataPath = path.join(this.config.recordingDir, `${path.basename(recording.fileName, ".mp4")}.json`);

    await Promise.allSettled([
      fsp.rm(mediaPath, { force: true }),
      fsp.rm(metadataPath, { force: true })
    ]);
  }

  runLibraryMutation(operation) {
    const result = this.libraryMutationQueue.then(operation, operation);
    this.libraryMutationQueue = result.catch(() => {});
    return result;
  }

  scheduleRetentionSweep() {
    this.clearRetentionSweepTimer();

    if (!this.ffmpeg || !this.getRetentionPolicy().enabled) {
      return;
    }

    const intervalMs = Math.max(5000, this.config.recordingChunkSeconds * 1000);

    this.retentionSweepTimer = setTimeout(async () => {
      this.retentionSweepTimer = null;

      try {
        await this.applyRetention();
      } catch (error) {
        console.error(`${this.logPrefix} Failed automatic retention sweep`, error);
      } finally {
        if (this.ffmpeg) {
          this.scheduleRetentionSweep();
        }
      }
    }, intervalMs);
    this.retentionSweepTimer.unref?.();
  }

  clearRetentionSweepTimer() {
    if (this.retentionSweepTimer) {
      clearTimeout(this.retentionSweepTimer);
      this.retentionSweepTimer = null;
    }
  }

  // Manual recordings stop after a fixed time in case they are forgotten. Motion recordings
  // last as long as the detection does, so only one that has stopped writing is ended.
  scheduleRecordingLimit(recording) {
    this.clearRecordingLimit();

    if (recording.triggerSource === "motion") {
      this.recordingLimitTimer = setInterval(() => {
        if (this.ffmpeg && this.isRecordingStalled(recording)) {
          this.clearRecordingLimit();
          this.autoStop(`Recording wrote nothing for ${STALL_TIMEOUT_MS / 1000}s`);
        }
      }, STALL_CHECK_INTERVAL_MS);
    } else {
      this.recordingLimitTimer = setTimeout(() => {
        this.recordingLimitTimer = null;

        if (this.ffmpeg) {
          this.autoStop(`Recording exceeded max duration (${RecordingManager.MAX_RECORDING_DURATION_MS / 1000}s)`);
        }
      }, RecordingManager.MAX_RECORDING_DURATION_MS);
    }

    this.recordingLimitTimer.unref?.();
  }

  isRecordingStalled(recording) {
    const writeTimes = fs
      .readdirSync(this.config.recordingDir)
      .filter((file) => file.startsWith(`${recording.filePrefix}-`) && file.endsWith(".mp4"))
      .map((file) => fs.statSync(path.join(this.config.recordingDir, file), { throwIfNoEntry: false })?.mtimeMs || 0);

    return Date.now() - Math.max(Date.parse(recording.startedAt), ...writeTimes) > STALL_TIMEOUT_MS;
  }

  autoStop(reason) {
    console.warn(`${this.logPrefix} ${reason}, auto-stopping`);

    this.stopRecording().catch((error) => {
      console.error(`${this.logPrefix} Failed to auto-stop recording`, error);
    });
  }

  clearRecordingLimit() {
    if (this.recordingLimitTimer) {
      clearTimeout(this.recordingLimitTimer);
      this.recordingLimitTimer = null;
    }
  }
}

module.exports = {
  RecordingManager
};
