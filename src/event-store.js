const fsp = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function formatTimestampForFile(date) {
  const year = String(date.getUTCFullYear());
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");

  return `${year}${month}${day}T${hours}${minutes}${seconds}Z`;
}

class EventStore {
  constructor(config) {
    this.config = config;
  }

  async ensureDirectory() {
    await fsp.mkdir(this.config.eventDir, { recursive: true });
  }

  getEventFilePath(eventId) {
    return path.join(this.config.eventDir, `${eventId}.json`);
  }

  async writeEvent(event) {
    await this.ensureDirectory();
    await fsp.writeFile(this.getEventFilePath(event.id), `${JSON.stringify(event, null, 2)}\n`, "utf8");
  }

  async createEvent(data) {
    await this.ensureDirectory();

    const eventDate = data.startedAt ? new Date(data.startedAt) : new Date();
    const safeDate = Number.isNaN(eventDate.valueOf()) ? new Date() : eventDate;
    const now = new Date().toISOString();
    const event = {
      id: `event-${formatTimestampForFile(safeDate)}-${randomUUID().slice(0, 8)}`,
      cameraId: this.config.id,
      cameraName: this.config.name,
      type: data.type || "motion",
      label: data.label || "Motion detected",
      source: data.source || "onvif",
      status: data.status || "active",
      topic: data.topic || "",
      propertyOperation: data.propertyOperation || "",
      sourceItems: Array.isArray(data.sourceItems) ? data.sourceItems : [],
      dataItems: Array.isArray(data.dataItems) ? data.dataItems : [],
      startedAt: data.startedAt || now,
      lastSeenAt: data.lastSeenAt || data.startedAt || now,
      endedAt: data.endedAt || null,
      recordingIds: Array.isArray(data.recordingIds) ? [...new Set(data.recordingIds)] : [],
      recordingCount: Array.isArray(data.recordingIds) ? [...new Set(data.recordingIds)].length : 0,
      recordingError: data.recordingError || "",
      createdAt: now,
      updatedAt: now
    };

    await this.writeEvent(event);
    return event;
  }

  async getEvent(eventId) {
    try {
      const contents = await fsp.readFile(this.getEventFilePath(eventId), "utf8");
      return JSON.parse(contents);
    } catch {
      return null;
    }
  }

  async updateEvent(eventId, updates) {
    const existing = await this.getEvent(eventId);

    if (!existing) {
      return null;
    }

    const nextEvent = {
      ...existing,
      ...updates,
      updatedAt: updates.updatedAt || new Date().toISOString()
    };

    if (Array.isArray(nextEvent.recordingIds)) {
      nextEvent.recordingIds = [...new Set(nextEvent.recordingIds)];
      nextEvent.recordingCount = nextEvent.recordingIds.length;
    }

    await this.writeEvent(nextEvent);
    return nextEvent;
  }

  async listEvents(options = {}) {
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : this.config.eventTimelineLimit;

    await this.ensureDirectory();

    const files = (await fsp.readdir(this.config.eventDir)).filter((file) => file.endsWith(".json"));
    const events = [];

    // File names start with the event's start time, so only the newest ones need to be read.
    for (const fileName of files.sort().reverse().slice(0, Math.max(limit * 3, 50))) {
      try {
        const contents = await fsp.readFile(path.join(this.config.eventDir, fileName), "utf8");
        events.push(JSON.parse(contents));
      } catch {
        continue;
      }
    }

    events.sort((left, right) => {
      const leftTime = Date.parse(left.updatedAt || left.lastSeenAt || left.startedAt || 0);
      const rightTime = Date.parse(right.updatedAt || right.lastSeenAt || right.startedAt || 0);

      return rightTime - leftTime;
    });

    return events.slice(0, limit);
  }

  async pruneEvents() {
    const maxAgeDays = this.config.eventRetentionMaxAgeDays;

    if (!maxAgeDays) {
      return 0;
    }

    await this.ensureDirectory();

    const cutoff = formatTimestampForFile(new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000));
    const expired = (await fsp.readdir(this.config.eventDir)).filter((file) => {
      const stamp = file.match(/^event-(\d{8}T\d{6}Z)-.*\.json$/)?.[1];
      return stamp && stamp < cutoff;
    });

    for (const fileName of expired) {
      await fsp.rm(path.join(this.config.eventDir, fileName), { force: true });
    }

    return expired.length;
  }
}

module.exports = {
  EventStore
};