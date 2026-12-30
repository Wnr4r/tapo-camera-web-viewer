const { Cam } = require("onvif/promises");

const DIRECTIONS = {
  up: { x: 0, y: 1 },
  down: { x: 0, y: -1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 }
};
const MOVE_SPEED = 0.5;
const DEFAULT_STEP_MS = 400;
const MIN_STEP_MS = 100;
const MAX_STEP_MS = 1000;

class PtzError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

class PtzManager {
  constructor(config) {
    this.config = config;
    this.logPrefix = `[${config.name}]`;
    this.cam = null;
    this.connecting = null;
    this.supported = null;
    this.probeFailedAt = 0;
    this.stopTimer = null;
    this.moveGeneration = 0;
  }

  isEnabled() {
    return Boolean(
      this.config.isConfigured
        && this.config.cameraHost
        && this.config.eventUsername
        && this.config.eventPassword
    );
  }

  async getCapabilities() {
    if (!this.isEnabled()) {
      return { supported: false, presets: [] };
    }

    if (this.supported === false) {
      return { supported: false, presets: [] };
    }

    try {
      const cam = await this.getCam();
      return { supported: true, presets: await this.listPresets(cam) };
    } catch (error) {
      if (error instanceof PtzError && error.status === 404) {
        return { supported: false, presets: [] };
      }

      // The camera may just be unreachable right now; let the UI try again later.
      return { supported: null, presets: [], error: error.message };
    }
  }

  async move(direction, durationMs = DEFAULT_STEP_MS) {
    const vector = DIRECTIONS[direction];

    if (!vector) {
      throw new PtzError("Direction must be up, down, left or right.", 400);
    }

    const duration = Math.min(Math.max(Math.round(Number(durationMs) || DEFAULT_STEP_MS), MIN_STEP_MS), MAX_STEP_MS);
    const cam = await this.getCam();
    const generation = ++this.moveGeneration;

    clearTimeout(this.stopTimer);
    await this.run(cam, () =>
      cam.continuousMove({
        x: vector.x * MOVE_SPEED,
        y: vector.y * MOVE_SPEED,
        onlySendPanTilt: true
      })
    );

    // A newer step owns the stop timer, so this one must not cancel it.
    if (generation !== this.moveGeneration) {
      return;
    }

    this.stopTimer = setTimeout(() => {
      this.stop().catch((error) => {
        console.warn(`${this.logPrefix} PTZ stop failed`, error.message);
      });
    }, duration);
    this.stopTimer.unref?.();
  }

  async stop() {
    clearTimeout(this.stopTimer);
    this.moveGeneration += 1;
    const cam = await this.getCam();
    await this.run(cam, () => cam.stop({ panTilt: true, zoom: true }));
  }

  async gotoPreset(token) {
    if (typeof token !== "string" || !/^[\w.-]{1,64}$/.test(token)) {
      throw new PtzError("Provide a valid preset id.", 400);
    }

    const cam = await this.getCam();
    const presets = await this.listPresets(cam);

    if (!presets.some((preset) => preset.id === token)) {
      throw new PtzError("Preset not found.", 404);
    }

    clearTimeout(this.stopTimer);
    this.moveGeneration += 1;
    await this.run(cam, () => cam.gotoPreset({ preset: token }));
  }

  async listPresets(cam) {
    const presets = await this.run(cam, () => cam.getPresets());

    return Object.entries(presets || {}).map(([id, preset]) => ({
      id,
      name: String(preset?.name || `Preset ${id}`)
    }));
  }

  async close() {
    clearTimeout(this.stopTimer);
    this.cam = null;
    this.connecting = null;
  }

  // A failed call usually means the camera dropped the session, so reconnect next time.
  async run(cam, action) {
    try {
      return await action();
    } catch (error) {
      if (this.cam === cam) {
        this.cam = null;
      }

      throw new PtzError(`Camera did not accept the PTZ request: ${error.message}`);
    }
  }

  async getCam() {
    if (!this.isEnabled()) {
      throw new PtzError("Camera is not configured for ONVIF.", 503);
    }

    if (this.cam) {
      return this.cam;
    }

    if (Date.now() - this.probeFailedAt < 2000) {
      throw new PtzError("Camera ONVIF connection is not available yet.", 503);
    }

    this.connecting ||= this.connect().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  async connect() {
    const cam = new Cam({
      hostname: this.config.cameraHost,
      username: this.config.eventUsername,
      password: this.config.eventPassword,
      port: this.config.eventPort,
      timeout: this.config.eventOnvifTimeoutMs,
      preserveAddress: true
    });

    try {
      await cam.connect();
    } catch (error) {
      this.probeFailedAt = Date.now();
      throw new PtzError(`Could not reach the camera over ONVIF: ${error.message}`, 503);
    }

    if (!cam.activeSource?.ptz) {
      this.supported = false;
      throw new PtzError("This camera does not support pan and tilt.", 404);
    }

    this.supported = true;
    this.cam = cam;
    return cam;
  }
}

module.exports = { PtzManager, PtzError, DIRECTIONS };
