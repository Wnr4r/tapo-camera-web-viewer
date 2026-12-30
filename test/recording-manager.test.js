const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { RecordingManager } = require("../src/recording-manager");

function createSession(triggerSource = "motion") {
  const recordingDir = fs.mkdtempSync(path.join(os.tmpdir(), "tapo-recordings-"));
  const manager = new RecordingManager({
    id: "camera-1",
    name: "Test",
    recordingDir,
    recordingBaseUrl: "/recordings/camera-1",
    recordingChunkSeconds: 60
  });
  const prefix = "recording-20261223T100000Z";
  const recording = {
    id: "camera-1-20261223T100000Z",
    filePrefix: prefix,
    segmentListPath: path.join(recordingDir, `${prefix}.segments.csv`),
    startedAt: new Date().toISOString(),
    triggerSource,
    triggerEventId: "event-1"
  };
  const write = (index) => fs.writeFileSync(path.join(recordingDir, `${prefix}-00${index}.mp4`), "video");
  const finish = (index) =>
    fs.appendFileSync(recording.segmentListPath, `${prefix}-00${index}.mp4,${index * 60}.000000,${(index + 1) * 60}.000000\n`);

  manager.openSessions.set(prefix, recording);
  manager.currentRecording = recording;
  return { manager, recording, recordingDir, write, finish };
}

test("finished clips are listed while recording continues and keep their ids", async () => {
  const { manager, recording, write, finish } = createSession();
  const ids = async () => (await manager.listRecordings()).map((clip) => clip.id.slice(-3)).sort();

  write(0);
  assert.deepEqual(await ids(), []);
  finish(0);
  write(1);
  assert.deepEqual(await ids(), ["001"]);
  finish(1);
  write(2);
  assert.deepEqual(await ids(), ["001", "002"]);

  const [second, first] = await manager.listRecordings();
  assert.equal(first.triggerEventId, "event-1");
  await manager.setRecordingPermanent(second.id, true);
  await manager.deleteRecording(first.id);
  manager.currentRecording = null;
  await manager.finalizeRecording(recording, { code: 0, signal: null });
  manager.openSessions.clear();

  const final = await manager.listRecordings();
  assert.deepEqual(await ids(), ["002", "003"]);
  assert.equal(final.find((clip) => clip.id === second.id).isPermanent, true);
});

test("a motion recording is only ended when it stops writing, a manual one after 10 minutes", (t) => {
  t.mock.method(console, "warn", () => {});
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });

  const run = (triggerSource) => {
    const session = createSession(triggerSource);
    let stops = 0;
    session.manager.ffmpeg = {};
    session.manager.stopRecording = async () => {
      stops += 1;
      session.manager.ffmpeg = null;
    };
    session.manager.scheduleRecordingLimit(session.recording);
    session.write(0);
    const file = path.join(session.recordingDir, `${session.recording.filePrefix}-000.mp4`);

    // Advance while the file keeps growing.
    const advance = (minutes) => {
      for (let step = 0; step < minutes * 6; step += 1) {
        t.mock.timers.tick(10000);
        fs.utimesSync(file, new Date(), new Date());
      }
    };

    return { advance, stops: () => stops };
  };

  const motion = run("motion");
  motion.advance(30);
  assert.equal(motion.stops(), 0);
  t.mock.timers.tick(60000);
  assert.equal(motion.stops(), 1);

  const manual = run("manual");
  manual.advance(9);
  assert.equal(manual.stops(), 0);
  manual.advance(1);
  assert.equal(manual.stops(), 1);
});
