const { createHash, randomBytes, scryptSync, timingSafeEqual } = require("node:crypto");
const express = require("express");
const { getBoolean } = require("./camera-config");
const { readJsonFile, writeJsonFile } = require("./json-file");

const COOKIE_NAME = "tapo_session";
const DAY_MS = 24 * 60 * 60 * 1000;
// Browsers cap cookie lifetime at 400 days, so the cookie is renewed while the dashboard is in use.
const SESSION_LIFETIME_MS = 400 * DAY_MS;
const MAX_SESSIONS = 100;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

function getAuthConfig() {
  if (getBoolean("AUTH_DISABLED", false)) {
    return { enabled: false };
  }

  const username = (process.env.APP_AUTH_USERNAME || process.env.APP_BASIC_AUTH_USERNAME || "").trim();
  const password = (process.env.APP_AUTH_PASSWORD || process.env.APP_BASIC_AUTH_PASSWORD || "").trim();

  if (!username || !password) {
    throw new Error(
      "Set APP_AUTH_USERNAME and APP_AUTH_PASSWORD in .env (or AUTH_DISABLED=true to run without a login)."
    );
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`APP_AUTH_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  return { enabled: true, username, password };
}

function sha256(value) {
  return createHash("sha256").update(value).digest();
}

function safeCompare(left, right) {
  return timingSafeEqual(sha256(left), sha256(right));
}

class SessionStore {
  constructor(filePath, { username, password }) {
    this.filePath = filePath;

    const saved = readJsonFile(filePath, {});
    this.salt = saved.salt || randomBytes(16).toString("hex");
    this.credential = scryptSync(`${username}\0${password}`, this.salt, 32).toString("hex");

    // Changing the username or password signs every device out.
    const entries = saved.credential === this.credential ? Object.entries(saved.sessions || {}) : [];
    this.sessions = new Map(entries.filter(([, session]) => Date.now() - session.lastSeenAt < SESSION_LIFETIME_MS));
    this.save();
  }

  save() {
    writeJsonFile(this.filePath, {
      salt: this.salt,
      credential: this.credential,
      sessions: Object.fromEntries(this.sessions)
    });
  }

  create() {
    const token = randomBytes(32).toString("base64url");

    while (this.sessions.size >= MAX_SESSIONS) {
      const [oldest] = [...this.sessions].sort(([, left], [, right]) => left.lastSeenAt - right.lastSeenAt)[0];
      this.sessions.delete(oldest);
    }

    this.sessions.set(sha256(token).toString("hex"), { createdAt: Date.now(), lastSeenAt: Date.now() });
    this.save();
    return token;
  }

  find(token) {
    return token ? this.sessions.get(sha256(token).toString("hex")) || null : null;
  }

  destroy(token) {
    if (token && this.sessions.delete(sha256(token).toString("hex"))) {
      this.save();
    }
  }
}

function readSessionToken(request) {
  for (const part of (request.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");

    if (separator !== -1 && part.slice(0, separator).trim() === COOKIE_NAME) {
      return part.slice(separator + 1).trim();
    }
  }

  return null;
}

function getCookieOptions(request) {
  return { httpOnly: true, sameSite: "lax", secure: request.secure, path: "/" };
}

function setSessionCookie(request, response, token) {
  response.cookie(COOKIE_NAME, token, { ...getCookieOptions(request), maxAge: SESSION_LIFETIME_MS });
}

// SameSite cookies still travel between ports on one host, so state changes also require a matching origin.
function rejectCrossOrigin(request, response, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    next();
    return;
  }

  const fetchSite = request.get("sec-fetch-site");
  const origin = request.get("origin");
  let allowed = !fetchSite || fetchSite === "same-origin" || fetchSite === "none";

  if (allowed && origin !== undefined) {
    try {
      allowed = new URL(origin).host === request.get("host");
    } catch {
      allowed = false;
    }
  }

  if (!allowed) {
    response.status(403).json({ ok: false, error: "Cross-origin request blocked" });
    return;
  }

  next();
}

function createAuth(authConfig, sessionFile) {
  const store = authConfig.enabled ? new SessionStore(sessionFile, authConfig) : null;
  const failedLogins = new Map();
  const router = express.Router();

  function getSession(request, response) {
    const token = readSessionToken(request);
    const session = store?.find(token);

    if (session && Date.now() - session.lastSeenAt > DAY_MS) {
      session.lastSeenAt = Date.now();
      store.save();
      setSessionCookie(request, response, token);
    }

    return session || null;
  }

  function requireAuth(request, response, next) {
    if (!authConfig.enabled || getSession(request, response)) {
      next();
      return;
    }

    if (request.method === "GET" && request.get("accept")?.includes("text/html")) {
      response.redirect("/login");
      return;
    }

    response.status(401).json({ ok: false, error: "Authentication required" });
  }

  router.get("/session", (request, response) => {
    response.json({
      authEnabled: authConfig.enabled,
      authenticated: !authConfig.enabled || Boolean(getSession(request, response))
    });
  });

  router.post("/login", (request, response) => {
    if (!authConfig.enabled) {
      response.status(204).end();
      return;
    }

    const now = Date.now();

    for (const [address, attempt] of failedLogins) {
      if (attempt.resetAt <= now) {
        failedLogins.delete(address);
      }
    }

    const attempt = failedLogins.get(request.ip) || { count: 0, resetAt: now + LOCKOUT_MS };

    if (attempt.count >= MAX_FAILED_LOGINS) {
      response.setHeader("Retry-After", Math.ceil((attempt.resetAt - now) / 1000));
      response.status(429).json({ ok: false, error: "Too many attempts. Try again in 15 minutes." });
      return;
    }

    const { username, password } = request.body || {};
    const valid =
      typeof username === "string" &&
      typeof password === "string" &&
      // Bitwise AND so both comparisons always run.
      Boolean(safeCompare(username.trim(), authConfig.username) & safeCompare(password, authConfig.password));

    if (!valid) {
      attempt.count += 1;
      failedLogins.set(request.ip, attempt);
      console.warn(`Failed login from ${request.ip}`);
      response.status(401).json({ ok: false, error: "Incorrect username or password." });
      return;
    }

    failedLogins.delete(request.ip);
    store.destroy(readSessionToken(request));
    setSessionCookie(request, response, store.create());
    response.status(204).end();
  });

  router.post("/logout", (request, response) => {
    store?.destroy(readSessionToken(request));
    response.clearCookie(COOKIE_NAME, getCookieOptions(request));
    response.status(204).end();
  });

  return {
    enabled: authConfig.enabled,
    getSession,
    requireAuth,
    router
  };
}

module.exports = {
  createAuth,
  getAuthConfig,
  rejectCrossOrigin
};
