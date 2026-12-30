const test = require("node:test");
const assert = require("node:assert/strict");
const { PtzManager } = require("../src/ptz-manager");

function createManager() {
  const calls = [];
  const manager = new PtzManager({
    id: "camera-1",
    name: "Test",
    isConfigured: true,
    cameraHost: "192.0.2.10",
    eventUsername: "user",
    eventPassword: "pass",
    eventPort: 2020
  });
  manager.cam = {
    continuousMove: async (options) => calls.push(["move", options]),
    stop: async () => calls.push(["stop"]),
    getPresets: async () => ({ 1: { name: "Door" }, 2: {} }),
    gotoPreset: async (options) => calls.push(["goto", options.preset])
  };
  return { manager, calls };
}

test("a step moves in the chosen direction and stops by itself", async () => {
  const { manager, calls } = createManager();

  await manager.move("left", 100);
  assert.equal(calls[0][1].x, -0.5);
  assert.equal(calls[0][1].y, 0);

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(calls[1], ["stop"]);
});

test("unknown directions and presets are rejected before reaching the camera", async () => {
  const { manager, calls } = createManager();

  await assert.rejects(manager.move("sideways"), { status: 400 });
  await assert.rejects(manager.gotoPreset("<x>"), { status: 400 });
  await assert.rejects(manager.gotoPreset("99"), { status: 404 });
  assert.equal(calls.length, 0);

  await manager.gotoPreset("1");
  assert.deepEqual(calls, [["goto", "1"]]);
});

test("presets are listed with a fallback name and a failed call drops the session", async () => {
  const { manager } = createManager();

  assert.deepEqual((await manager.getCapabilities()).presets, [
    { id: "1", name: "Door" },
    { id: "2", name: "Preset 2" }
  ]);

  manager.cam.stop = async () => {
    throw new Error("socket hang up");
  };
  await assert.rejects(manager.stop(), { status: 502 });
  assert.equal(manager.cam, null);
});
