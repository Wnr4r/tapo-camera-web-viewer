const http = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const { Cam } = require("onvif/promises");

const MAX_PULL_FAILURES = 3;
const RENEW_INTERVAL_MS = 30000;

function settleWithin(promise, timeoutMs) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs, null);
  });

  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function stripNamespaces(value) {
  return String(value || "")
    .split("/")
    .map((part) => part.split(":").pop())
    .join("/");
}

function normaliseSimpleItems(node) {
  const simpleItems = node?.simpleItem;

  if (!simpleItems) {
    return [];
  }

  const items = Array.isArray(simpleItems) ? simpleItems : [simpleItems];

  return items
    .map((item) => ({
      name: item?.$?.Name || item?.$?.name || "",
      value: item?.$?.Value ?? item?.$?.value ?? ""
    }))
    .filter((item) => item.name || item.value);
}

function parseBooleanValue(value) {
  if (typeof value === "boolean") {
    return value;
  }

  const normalized = String(value ?? "").trim().toLowerCase();

  if (["true", "1", "yes", "on", "active"].includes(normalized)) {
    return true;
  }

  if (["false", "0", "no", "off", "inactive"].includes(normalized)) {
    return false;
  }

  return null;
}

function rangesOverlap(leftStart, leftEnd, rightStart, rightEnd) {
  const leftStartMs = Date.parse(leftStart || 0);
  const leftEndMs = Date.parse(leftEnd || leftStart || 0);
  const rightStartMs = Date.parse(rightStart || 0);
  const rightEndMs = Date.parse(rightEnd || rightStart || 0);

  if (![leftStartMs, leftEndMs, rightStartMs, rightEndMs].every(Number.isFinite)) {
    return false;
  }

  return leftStartMs <= rightEndMs && rightStartMs <= leftEndMs;
}

function extractMotionState(items) {
  const prioritizedItems = items.filter((item) => {
    const name = item.name.toLowerCase();
    return name.includes("motion") || name.includes("state") || name.includes("alarm") || name.includes("logical");
  });

  for (const item of [...prioritizedItems, ...items]) {
    const parsed = parseBooleanValue(item.value);

    if (parsed !== null) {
      return parsed;
    }
  }

  return null;
}

function parseMotionEvent(rawEvent) {
  const message = rawEvent?.message?.message || {};
  const topic = stripNamespaces(rawEvent?.topic?._ || rawEvent?.topic || "");
  const sourceItems = normaliseSimpleItems(message.source);
  const dataItems = normaliseSimpleItems(message.data);
  const haystack = [
    topic,
    ...sourceItems.map((item) => item.name),
    ...sourceItems.map((item) => item.value),
    ...dataItems.map((item) => item.name),
    ...dataItems.map((item) => item.value)
  ]
    .join(" ")
    .toLowerCase();

  // Some Tapo cameras report a person (IsPeople) without any motion message.
  const type = haystack.includes("motion") ? "motion" : haystack.includes("people") ? "person" : null;

  if (!type) {
    return null;
  }

  const active = extractMotionState(dataItems);

  if (active === null) {
    return null;
  }

  return {
    type,
    label: type === "person" ? "Person detected" : "Motion detected",
    active,
    source: "onvif",
    topic,
    propertyOperation: message?.$?.PropertyOperation || "",
    occurredAt: message?.$?.UtcTime || new Date().toISOString(),
    sourceItems,
    dataItems
  };
}

class EventManager {
  constructor(config, recordingManager, eventStore, settings) {
    this.config = config;
    this.recordingManager = recordingManager;
    this.eventStore = eventStore;
    this.settings = settings;
    this.logPrefix = `[${config.name}]`;
    this.motionRecordingEnabled =
      settings?.get(config.id, "motionRecordingEnabled") ?? config.motionRecordingEnabled !== false;
    this.cam = null;
    this.connected = false;
    this.lastError = "";
    this.lastEventAt = null;
    this.reconnectTimer = null;
    this.lastPullAt = null;
    this.motionStopTimer = null;
    this.motionStopGeneration = 0;
    this.motionOperationChain = Promise.resolve();
    this.activeMotionEvent = null;
    this.autoRecordingEventId = null;
    this.reconnectAttempts = 0;
    this.shuttingDown = false;
    this.idlePullMs = 2000;
    this.pullIntervalMs = 1000;
  }

  isEnabled() {
    return Boolean(
      this.config.eventsEnabled
        && this.config.motionEventsEnabled
        && this.config.isConfigured
        && this.config.cameraHost
        && this.config.eventUsername
        && this.config.eventPassword
    );
  }

  getStatus() {
    return {
      enabled: this.isEnabled(),
      connected: this.connected,
      source: "onvif",
      supportedTypes: this.config.motionEventsEnabled ? ["motion", "person"] : [],
      motionRecordingEnabled: this.motionRecordingEnabled,
      lastEventAt: this.lastEventAt,
      lastPullAt: this.lastPullAt,
      lastError: this.lastError,
      activeEventId: this.activeMotionEvent?.id || null,
      activeEventType: this.activeMotionEvent?.type || null
    };
  }

  async setMotionRecordingEnabled(enabled) {
    return this.enqueueMotionOperation(async () => {
      this.motionRecordingEnabled = enabled !== false;
      this.settings?.set(this.config.id, "motionRecordingEnabled", this.motionRecordingEnabled);

      if (!this.motionRecordingEnabled && this.activeMotionEvent) {
        await this.stopAutoRecordingForEvent(this.activeMotionEvent, new Date().toISOString());
      }

      return this.getStatus();
    });
  }

  async start() {
    this.shuttingDown = false;

    if (!this.isEnabled()) {
      return;
    }

    await this.eventStore.ensureDirectory();
    await this.resolvePersistedActiveEvents();
    await this.connect();
  }

  async stop() {
    this.shuttingDown = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.motionStopTimer) {
      clearTimeout(this.motionStopTimer);
      this.motionStopTimer = null;
    }

    this.motionStopGeneration += 1;

    this.detachCamera();
    await this.motionOperationChain.catch(() => {});
  }

  detachCamera() {
    this.pullAgent?.destroy();

    if (!this.cam) {
      this.connected = false;
      return;
    }

    const cam = this.cam;
    this.cam = null;
    this.connected = false;

    if (cam.events?.subscription) {
      void this.unsubscribe(cam);
    }
  }

  async unsubscribe(cam) {
    try {
      await cam.unsubscribe();
    } catch (error) {
      console.warn(`${this.logPrefix} ONVIF unsubscribe failed`, error.message);
    }
  }

  scheduleReconnect() {
    if (this.shuttingDown || this.reconnectTimer || !this.isEnabled()) {
      return;
    }

    const baseDelay = this.config.eventReconnectSeconds * 1000;
    const backoff = Math.min(Math.pow(2, this.reconnectAttempts), 15);
    const delay = baseDelay * backoff;
    this.reconnectAttempts += 1;

    console.log(`${this.logPrefix} Scheduling ONVIF reconnect in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      await this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async connect() {
    if (this.shuttingDown || !this.isEnabled()) {
      return;
    }

    this.detachCamera();

    try {
      const cam = new Cam({
        hostname: this.config.cameraHost,
        username: this.config.eventUsername,
        password: this.config.eventPassword,
        port: this.config.eventPort,
        timeout: this.config.eventOnvifTimeoutMs,
        preserveAddress: true
      });

      await cam.connect();
      if (this.shuttingDown) return;
      this.cam = cam;
      await this.subscribe(cam);
      if (this.cam !== cam) {
        await cam.unsubscribe();
        return;
      }
      console.log(`${this.logPrefix} Subscribed to ONVIF motion events on port ${this.config.eventPort}`);
      this.pollEvents(cam).catch((error) => {
        if (this.cam !== cam) return;
        this.lastError = error.message;
        console.warn(`${this.logPrefix} ONVIF polling failed`, error.message);
        this.detachCamera();
        this.scheduleReconnect();
      });
    } catch (error) {
      this.detachCamera();
      this.lastError = error.message;
      console.warn(`${this.logPrefix} Failed to connect to ONVIF motion events`, error.message);
      this.scheduleReconnect();
    }
  }

  async subscribe(cam) {
    await cam.createPullPointSubscription();

    // Close whatever the previous subscription left unanswered. Tapo cameras only
    // have room for a few connections and lose reports when requests pile up.
    this.pullAgent?.destroy();
    this.pullAgent = new http.Agent();
    const address = cam.events?.subscription?.subscriptionReference?.address;

    if (address) {
      address.agent = this.pullAgent;
    }
  }

  async pollEvents(cam) {
    // Own the pull loop instead of adding an "event" listener, which starts
    // the library's separate retry loop and hides successful empty replies.
    let failures = 0;
    let needsSubscription = false;
    let renewedAt = 0;

    while (this.cam === cam && !this.shuttingDown) {
      try {
        if (needsSubscription) {
          await this.subscribe(cam);

          if (this.cam !== cam) {
            await cam.unsubscribe();
            return;
          }

          needsSubscription = false;
          renewedAt = Date.now();
          this.connected = true;
          this.lastError = "";
        }

        const reply = await settleWithin(cam.pullMessages({ messageLimit: 10 }), this.idlePullMs);
        if (this.cam !== cam) return;
        failures = 0;
        this.reconnectAttempts = 0;

        // Tapo leaves the request open while nothing moves, but reports active
        // motion at once on a new subscription, so replace quiet ones.
        if (!reply) {
          await cam.unsubscribe().catch(() => {});
          needsSubscription = true;
          continue;
        }

        this.lastPullAt = new Date().toISOString();
        this.connected = true;
        this.lastError = "";

        const messages = reply.notificationMessage ?? [];
        for (const message of Array.isArray(messages) ? messages : [messages]) {
          const motion = parseMotionEvent(message);
          if (motion) {
            void this.enqueueMotionOperation(() => this.processMotionEvent(motion));
          }
        }

        if (Date.now() - renewedAt >= RENEW_INTERVAL_MS) {
          renewedAt = Date.now();
          await cam.renew({});
        }
      } catch (error) {
        if (this.cam !== cam) return;
        failures += 1;
        // Tapo drops the odd connection; only repeated failures are an outage.
        if (failures >= MAX_PULL_FAILURES) throw error;
        await cam.unsubscribe().catch(() => {});
        needsSubscription = true;
      }

      // Tapo answers instantly for as long as motion lasts.
      await delay(this.pullIntervalMs);
    }
  }

  async triggerTestMotion(durationSeconds = this.config.eventRecordingPostSeconds) {
    const startedEvent = await this.enqueueMotionOperation(() =>
      this.processMotionEvent({
        type: "motion",
        label: "Motion detected",
        active: true,
        source: "manual",
        topic: "Manual/Motion",
        propertyOperation: "Changed",
        occurredAt: new Date().toISOString(),
        sourceItems: [{ name: "Trigger", value: "manual" }],
        dataItems: [{ name: "State", value: "true" }]
      })
    );

    setTimeout(() => {
      this.enqueueMotionOperation(() =>
        this.processMotionEvent({
          type: "motion",
          label: "Motion detected",
          active: false,
          source: "manual",
          topic: "Manual/Motion",
          propertyOperation: "Changed",
          occurredAt: new Date().toISOString(),
          sourceItems: [{ name: "Trigger", value: "manual" }],
          dataItems: [{ name: "State", value: "false" }]
        })
      ).catch((error) => {
        console.error(`${this.logPrefix} Failed to resolve manual motion event`, error);
      });
    }, Math.max(1, durationSeconds) * 1000).unref?.();

    return startedEvent;
  }

  enqueueMotionOperation(operation) {
    const scheduledOperation = this.motionOperationChain
      .catch(() => null)
      .then(async () => {
        if (this.shuttingDown) {
          return null;
        }

        return operation();
      });

    this.motionOperationChain = scheduledOperation.catch((error) => {
      console.error(`${this.logPrefix} Motion operation failed`, error);
      return null;
    });

    return scheduledOperation;
  }

  async processMotionEvent(event) {
    this.lastEventAt = event.occurredAt;

    if (event.active) {
      return this.handleMotionStart(event);
    }

    return this.handleMotionEnd(event);
  }

  async handleMotionStart(event) {
    this.clearMotionStopTimer();

    if (!this.activeMotionEvent) {
      this.activeMotionEvent = await this.eventStore.createEvent({
        type: event.type,
        label: event.label,
        source: event.source,
        status: "active",
        topic: event.topic,
        propertyOperation: event.propertyOperation,
        sourceItems: event.sourceItems,
        dataItems: event.dataItems,
        startedAt: event.occurredAt,
        lastSeenAt: event.occurredAt
      });
    } else {
      this.activeMotionEvent = await this.eventStore.updateEvent(this.activeMotionEvent.id, {
        status: "active",
        ...(event.type === "person" ? { type: event.type, label: event.label } : {}),
        topic: event.topic,
        propertyOperation: event.propertyOperation,
        sourceItems: event.sourceItems,
        dataItems: event.dataItems,
        lastSeenAt: event.occurredAt,
        recordingError: ""
      });
    }

    const recordingStatus = this.recordingManager.getStatus();

    if (
      recordingStatus.isRecording
      && recordingStatus.triggerSource === "motion"
      && recordingStatus.triggerEventId === this.activeMotionEvent.id
    ) {
      this.autoRecordingEventId = this.activeMotionEvent.id;
    }

    // Orphan cleanup: if a motion-triggered recording is running for a
    // DIFFERENT event (stale from a previous resolution race), stop it
    // so we can start a fresh recording for the current event.
    if (
      recordingStatus.isRecording
      && recordingStatus.triggerSource === "motion"
      && recordingStatus.triggerEventId
      && recordingStatus.triggerEventId !== this.activeMotionEvent.id
    ) {
      console.log(`${this.logPrefix} Stopping orphaned recording (event ${recordingStatus.triggerEventId}) before starting for ${this.activeMotionEvent.id}`);

      try {
        await this.recordingManager.stopRecording();
      } catch (error) {
        console.warn(`${this.logPrefix} Failed to stop orphaned recording`, error.message);
      }
    }

    const currentStatus = this.recordingManager.getStatus();

    if (this.motionRecordingEnabled && !currentStatus.isRecording) {
      try {
        await this.recordingManager.startRecording({
          triggerSource: "motion",
          triggerEventId: this.activeMotionEvent.id
        });
        this.autoRecordingEventId = this.activeMotionEvent.id;
        this.activeMotionEvent = await this.eventStore.updateEvent(this.activeMotionEvent.id, {
          recordingError: ""
        });
      } catch (error) {
        this.activeMotionEvent = await this.eventStore.updateEvent(this.activeMotionEvent.id, {
          recordingError: error.message
        });
        console.error(`${this.logPrefix} Failed to start motion-triggered recording`, error);
      }
    }

    this.scheduleMotionResolution(event.occurredAt);

    return this.activeMotionEvent;
  }

  async handleMotionEnd(event) {
    if (!this.activeMotionEvent) {
      return null;
    }

    this.activeMotionEvent = await this.eventStore.updateEvent(this.activeMotionEvent.id, {
      topic: event.topic,
      propertyOperation: event.propertyOperation,
      sourceItems: event.sourceItems,
      dataItems: event.dataItems,
      lastSeenAt: event.occurredAt,
      recordingError: ""
    });

    this.scheduleMotionResolution(event.occurredAt);

    return this.activeMotionEvent;
  }

  async resolveActiveMotionEvent(endedAt, options = {}) {
    const expectedEventId = options.expectedEventId || null;
    const expectedGeneration = options.generation;

    if (Number.isInteger(expectedGeneration) && expectedGeneration !== this.motionStopGeneration) {
      return null;
    }

    const activeEvent = this.activeMotionEvent;

    if (!activeEvent) {
      return null;
    }

    if (expectedEventId && activeEvent.id !== expectedEventId) {
      return null;
    }

    const activeLastSeenAtMs = Date.parse(activeEvent.lastSeenAt || activeEvent.startedAt || 0);
    const endedAtMs = Date.parse(endedAt || 0);

    if (Number.isFinite(activeLastSeenAtMs) && Number.isFinite(endedAtMs) && activeLastSeenAtMs > endedAtMs) {
      return null;
    }

    this.clearMotionStopTimer();

    // Clear ownership BEFORE the async stop to prevent the race condition:
    // without this, a concurrent handleMotionStart during the await below
    // would update the OLD event and start a new recording with its ID,
    // which then gets orphaned when we null these fields after the await.
    this.activeMotionEvent = null;

    if (this.autoRecordingEventId === activeEvent.id) {
      this.autoRecordingEventId = null;
    }

    const linkedRecordings = await this.stopAutoRecordingForEvent(activeEvent, endedAt);

    await this.eventStore.updateEvent(activeEvent.id, {
      status: "resolved",
      endedAt,
      lastSeenAt: endedAt,
      recordingIds: linkedRecordings.map((recording) => recording.id)
    });

    return true;
  }

  clearMotionStopTimer() {
    if (this.motionStopTimer) {
      clearTimeout(this.motionStopTimer);
      this.motionStopTimer = null;
    }

    this.motionStopGeneration += 1;
  }

  scheduleMotionResolution(endedAt) {
    this.clearMotionStopTimer();

    const generation = this.motionStopGeneration;
    const expectedEventId = this.activeMotionEvent?.id || null;

    this.motionStopTimer = setTimeout(() => {
      this.enqueueMotionOperation(() => this.resolveActiveMotionEvent(endedAt, {
        generation,
        expectedEventId
      })).catch((error) => {
        console.error(`${this.logPrefix} Failed to resolve motion event`, error);
      });
    }, this.config.eventRecordingPostSeconds * 1000);
    this.motionStopTimer.unref?.();
  }

  async resolvePersistedActiveEvents() {
    const events = await this.eventStore.listEvents({ limit: Number.MAX_SAFE_INTEGER });
    const activeEvents = events.filter((event) => event?.status === "active" && ["motion", "person"].includes(event.type));

    if (activeEvents.length === 0) {
      return;
    }

    await Promise.all(
      activeEvents.map((event) =>
        this.eventStore.updateEvent(event.id, {
          status: "resolved",
          endedAt: event.lastSeenAt || event.startedAt || new Date().toISOString()
        })
      )
    );

    console.log(`${this.logPrefix} Resolved ${activeEvents.length} stale motion event${activeEvents.length === 1 ? "" : "s"} from a previous run`);
  }

  async stopAutoRecordingForEvent(activeEvent, endedAt) {
    if (!activeEvent) {
      return [];
    }

    const recordingStatus = this.recordingManager.getStatus();
    const ownsActiveRecording = recordingStatus.isRecording && (
      (recordingStatus.triggerSource === "motion" && recordingStatus.triggerEventId === activeEvent.id)
    );

    if (ownsActiveRecording) {
      try {
        await this.recordingManager.stopRecording();
      } catch (error) {
        console.error(`${this.logPrefix} Failed to stop motion-triggered recording`, error);
      }
    }

    // Long motion can span several recording sessions, so link every clip this event started.
    const recordings = await this.recordingManager.listRecordings();
    let linkedRecordings = recordings.filter((recording) => recording.triggerEventId === activeEvent.id);

    if (linkedRecordings.length === 0) {
      linkedRecordings = recordings.filter((recording) => {
        return rangesOverlap(activeEvent.startedAt, endedAt, recording.startedAt, recording.endedAt);
      });
    }

    if (linkedRecordings.length > 0) {
      await this.eventStore.updateEvent(activeEvent.id, {
        recordingIds: [...(activeEvent.recordingIds || []), ...linkedRecordings.map((recording) => recording.id)],
        recordingError: ""
      });
    }

    if (this.autoRecordingEventId === activeEvent.id) {
      this.autoRecordingEventId = null;
    }

    return linkedRecordings;
  }
}

module.exports = {
  EventManager
};