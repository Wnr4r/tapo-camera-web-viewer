const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EventManager } = require("../src/event-manager");

function createManager() {
  const manager = new EventManager({ name: "Test" });
  manager.pullIntervalMs = 0;
  manager.idlePullMs = 20;
  return manager;
}

test("an unanswered pull is replaced and detection stays healthy", async () => {
  const manager = createManager();
  const calls = [];
  const cam = {
    pullMessages() {
      calls.push("pull");
      if (calls.length === 1) return new Promise(() => {});
      assert.equal(manager.connected, true);
      manager.cam = null;
      return Promise.resolve({});
    },
    async unsubscribe() { calls.push("unsubscribe"); },
    async createPullPointSubscription() { calls.push("subscribe"); }
  };
  manager.cam = cam;
  await manager.pollEvents(cam);
  assert.deepEqual(calls, ["pull", "unsubscribe", "subscribe", "pull"]);
});

test("replacing a quiet subscription closes its unanswered request", async (t) => {
  const open = new Set();
  const server = http.createServer(() => {});
  server.on("connection", (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const manager = createManager();
  let pulls = 0;
  const cam = {
    async createPullPointSubscription() {
      this.events = { subscription: { subscriptionReference: { address: { host: "127.0.0.1", port: server.address().port } } } };
    },
    async unsubscribe() {},
    pullMessages() {
      pulls += 1;

      if (pulls === 4) {
        manager.cam = null;
        return Promise.resolve({});
      }

      return new Promise((resolve, reject) => {
        http.get(this.events.subscription.subscriptionReference.address).on("error", reject);
      });
    }
  };

  manager.cam = cam;
  await manager.subscribe(cam);
  await manager.pollEvents(cam);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Three pulls went unanswered; only the newest may still be connected.
  assert.ok(open.size <= 1, `${open.size} connections left open`);
});

test("a dropped connection is retried at once and only repeated failures give up", async () => {
  const manager = createManager();
  let pulls = 0;
  let subscriptions = 0;
  const cam = {
    async pullMessages() {
      pulls += 1;
      if (pulls === 2) return {};
      throw new Error("socket hang up");
    },
    async unsubscribe() {},
    async createPullPointSubscription() { subscriptions += 1; },
    async renew() {}
  };
  manager.cam = cam;
  await assert.rejects(manager.pollEvents(cam), /socket hang up/);
  assert.equal(pulls, 5);
  assert.equal(subscriptions, 3);
  assert.ok(manager.lastPullAt);
});

test("a person report without motion is treated as activity", async () => {
  const manager = createManager();
  const events = [];
  manager.processMotionEvent = (event) => events.push([event.type, event.label, event.active]);
  const cam = {
    async pullMessages() {
      return {
        notificationMessage: {
          topic: "tns1:RuleEngine/PeopleDetector/People",
          message: { message: { data: { simpleItem: { $: { Name: "IsPeople", Value: true } } } } }
        }
      };
    },
    async renew() { manager.cam = null; }
  };
  manager.cam = cam;
  await manager.pollEvents(cam);
  await manager.motionOperationChain;
  assert.deepEqual(events, [["person", "Person detected", true]]);
});

test("a camera source token of 1 cannot turn a motion clear into a start", async () => {
  const manager = createManager();
  const states = [];
  manager.processMotionEvent = (event) => states.push(event.active);
  const cam = {
    async pullMessages() {
      return {
        notificationMessage: [true, false, 0].map((Value) => ({
          topic: "RuleEngine/CellMotionDetector/Motion",
          message: { message: {
            source: { simpleItem: { $: { Name: "VideoSourceConfigurationToken", Value: 1 } } },
            data: { simpleItem: { $: { Name: "IsMotion", Value } } }
          } }
        }))
      };
    },
    async renew() { manager.cam = null; }
  };
  manager.cam = cam;
  await manager.pollEvents(cam);
  await manager.motionOperationChain;
  assert.deepEqual(states, [true, false, false]);
});
