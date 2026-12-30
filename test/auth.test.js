const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const express = require("express");
const { createAuth, rejectCrossOrigin } = require("../src/auth");

const credentials = { enabled: true, username: "owner", password: "correct-horse" };

function makeSessionFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tapo-auth-")), "sessions.json");
}

async function startApp(t, sessionFile, authConfig = credentials) {
  const auth = createAuth(authConfig, sessionFile);
  const app = express();
  app.use(rejectCrossOrigin, express.json());
  app.use("/api/auth", auth.router);
  app.use(auth.requireAuth);
  app.get("/private", (_request, response) => response.send("ok"));

  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    get: (cookie) => fetch(`${base}/private`, { headers: cookie ? { cookie } : {} }),
    login: (password, headers = {}) =>
      fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ username: "owner", password })
      }),
    logout: (cookie) => fetch(`${base}/api/auth/logout`, { method: "POST", headers: { cookie } })
  };
}

const cookieFrom = (response) => response.headers.get("set-cookie").split(";")[0];

test("a session survives a restart and stops working after logout", async (t) => {
  const sessionFile = makeSessionFile();
  const first = await startApp(t, sessionFile);

  assert.equal((await first.get()).status, 401);
  assert.equal((await first.get("tapo_session=forged")).status, 401);

  const response = await first.login(credentials.password);
  assert.equal(response.status, 204);
  assert.match(response.headers.get("set-cookie"), /Max-Age=34560000.*HttpOnly.*SameSite=Lax/i);
  const cookie = cookieFrom(response);
  assert.ok(!fs.readFileSync(sessionFile, "utf8").includes(cookie.split("=")[1]));

  const restarted = await startApp(t, sessionFile);
  assert.equal((await restarted.get(cookie)).status, 200);
  assert.equal((await restarted.logout(cookie)).status, 204);
  assert.equal((await restarted.get(cookie)).status, 401);
});

test("changing the password signs existing devices out", async (t) => {
  const sessionFile = makeSessionFile();
  const before = await startApp(t, sessionFile);
  const cookie = cookieFrom(await before.login(credentials.password));
  const after = await startApp(t, sessionFile, { ...credentials, password: "a-new-password" });

  assert.equal((await after.get(cookie)).status, 401);
});

test("repeated wrong passwords lock the address out, even for the right password", async (t) => {
  t.mock.method(console, "warn", () => {});
  const app = await startApp(t, makeSessionFile());

  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await app.login("wrong-password")).status, 401);
  }

  const locked = await app.login(credentials.password);
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
});

test("state changes from another origin are rejected", async (t) => {
  const app = await startApp(t, makeSessionFile());

  assert.equal((await app.login(credentials.password, { origin: "http://127.0.0.1:1" })).status, 403);
  assert.equal((await app.login(credentials.password, { origin: "null" })).status, 403);
  assert.equal((await app.login(credentials.password, { "sec-fetch-site": "same-site" })).status, 403);
  assert.equal((await app.login(credentials.password, { origin: app.base })).status, 204);
});
