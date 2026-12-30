const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventStore } = require("../src/event-store");

test("the timeline returns the newest events and pruning removes only expired ones", async () => {
  const eventDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapo-events-"));
  const store = new EventStore({ id: "camera-1", name: "Test", eventDir, eventTimelineLimit: 2 });

  for (let day = 60; day >= 1; day -= 1) {
    await store.createEvent({ startedAt: new Date(Date.now() - day * 86400000).toISOString() });
  }

  const newest = await store.listEvents();
  assert.equal(newest.length, 2);
  assert.ok(Date.now() - Date.parse(newest[0].startedAt) < 2 * 86400000);
  assert.equal((await store.listEvents({ limit: Number.MAX_SAFE_INTEGER })).length, 60);

  assert.equal(await store.pruneEvents(), 0);
  store.config.eventRetentionMaxAgeDays = 10.5;
  assert.equal(await store.pruneEvents(), 50);
  assert.equal(fs.readdirSync(eventDir).length, 10);
});
