const path = require("node:path");
const { timingSafeEqual } = require("node:crypto");

require("dotenv").config();

const compression = require("compression");
const express = require("express");
const helmet = require("helmet");
const { createConfig } = require("./camera-config");
const { StreamManager } = require("./stream-manager");

function getBoolean(name, defaultValue = false) {
  const value = process.env[name];

  if (!value) {
    return defaultValue;
  }

  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function getServerConfig() {
  const basicAuthUsername = process.env.APP_BASIC_AUTH_USERNAME?.trim() || "";
  const basicAuthPassword = process.env.APP_BASIC_AUTH_PASSWORD?.trim() || "";

  if ((basicAuthUsername && !basicAuthPassword) || (!basicAuthUsername && basicAuthPassword)) {
    throw new Error("APP_BASIC_AUTH_USERNAME and APP_BASIC_AUTH_PASSWORD must be set together.");
  }

  return {
    basicAuthEnabled: Boolean(basicAuthUsername && basicAuthPassword),
    basicAuthUsername,
    basicAuthPassword,
    trustProxy: getBoolean("TRUST_PROXY", false)
  };
}

function safeCompare(left, right) {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

function requestAuthentication(response) {
  response.setHeader("WWW-Authenticate", 'Basic realm="Tapo Viewer"');
  response.status(401).send("Authentication required");
}

function createBasicAuthMiddleware(serverConfig) {
  return (request, response, next) => {
    if (!serverConfig.basicAuthEnabled || request.path === "/health" || request.path === "/ready") {
      next();
      return;
    }

    const authorization = request.headers.authorization;

    if (!authorization?.startsWith("Basic ")) {
      requestAuthentication(response);
      return;
    }

    let decoded;

    try {
      decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    } catch {
      requestAuthentication(response);
      return;
    }

    const separatorIndex = decoded.indexOf(":");

    if (separatorIndex === -1) {
      requestAuthentication(response);
      return;
    }

    const username = decoded.slice(0, separatorIndex);
    const password = decoded.slice(separatorIndex + 1);

    if (!safeCompare(username, serverConfig.basicAuthUsername) || !safeCompare(password, serverConfig.basicAuthPassword)) {
      requestAuthentication(response);
      return;
    }

    next();
  };
}

function shouldCompress(request, response) {
  if (request.path.startsWith("/stream/")) {
    return false;
  }

  return compression.filter(request, response);
}

function createContentSecurityPolicy() {
  return {
    useDefaults: true,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "style-src": ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      "font-src": ["'self'", "https://fonts.gstatic.com", "data:"],
      "img-src": ["'self'", "data:", "blob:"],
      "media-src": ["'self'", "blob:"],
      "worker-src": ["'self'", "blob:"],
      "connect-src": ["'self'"],
      "object-src": ["'none'"],
      "upgrade-insecure-requests": null
    }
  };
}

function collectStatuses(streamManagers) {
  return streamManagers.map((streamManager) => streamManager.getStatus());
}

async function main() {
  const config = createConfig();
  const serverConfig = getServerConfig();
  const app = express();
  const streamManagers = config.cameras.map((cameraConfig) => new StreamManager(cameraConfig));
  const managersById = new Map(streamManagers.map((streamManager) => [streamManager.config.id, streamManager]));
  const publicDir = path.join(__dirname, "public");
  const vendorDir = path.join(process.cwd(), "node_modules", "hls.js", "dist");

  app.set("trust proxy", serverConfig.trustProxy);
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: createContentSecurityPolicy(),
      crossOriginEmbedderPolicy: false
    })
  );
  app.use(compression({ filter: shouldCompress }));
  app.use(express.json({ limit: "1kb" }));
  app.use(createBasicAuthMiddleware(serverConfig));

  app.use(
    "/vendor/hls",
    express.static(vendorDir, {
      fallthrough: false,
      immutable: true,
      maxAge: "1y"
    })
  );
  app.use(
    "/stream",
    (request, response, next) => {
      response.setHeader("Cache-Control", "no-store");
      next();
    },
    express.static(config.outputRootDir, { fallthrough: false })
  );
  app.use(
    express.static(publicDir, {
      maxAge: "1h",
      setHeaders: (response, filePath) => {
        if (filePath.endsWith("index.html")) {
          response.setHeader("Cache-Control", "no-store");
        }
      }
    })
  );

  app.get("/health", (_request, response) => {
    const statuses = collectStatuses(streamManagers);

    response.json({
      ok: true,
      cameraCount: statuses.length,
      camerasConfigured: statuses.filter((status) => status.configured).length,
      camerasReady: statuses.filter((status) => status.playlistReady).length
    });
  });

  app.get("/ready", (_request, response) => {
    const statuses = collectStatuses(streamManagers);
    const configuredCount = statuses.filter((status) => status.configured).length;
    const readyCount = statuses.filter((status) => status.playlistReady).length;
    const ready = configuredCount > 0 && readyCount === configuredCount;

    response.status(ready ? 200 : 503).json({
      ok: ready,
      cameraCount: statuses.length,
      camerasConfigured: configuredCount,
      camerasReady: readyCount
    });
  });

  app.get("/api/status", (_request, response) => {
    response.json({
      cameras: collectStatuses(streamManagers)
    });
  });

  app.post("/api/cameras/:cameraId/restart", async (request, response, next) => {
    try {
      const streamManager = managersById.get(request.params.cameraId);

      if (!streamManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      await streamManager.restart();
      response.status(202).json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  app.get("*", (request, response, next) => {
    if (request.path.startsWith("/api/") || request.path.startsWith("/stream/") || request.path.startsWith("/vendor/")) {
      next();
      return;
    }

    response.sendFile(path.join(publicDir, "index.html"));
  });

  app.use((_request, response) => {
    response.status(404).json({
      ok: false,
      error: "Not found"
    });
  });

  app.use((error, _request, response, _next) => {
    console.error(error);

    if (error.status === 404) {
      response.status(404).json({
        ok: false,
        error: "Not found"
      });
      return;
    }

    response.status(500).json({
      ok: false,
      error: "Internal server error"
    });
  });

  const server = app.listen(config.port, async () => {
    console.log(`Tapo viewer listening on port ${config.port}`);

    const configuredCount = streamManagers.filter((streamManager) => streamManager.config.isConfigured).length;

    if (configuredCount === 0) {
      console.warn("Camera RTSP settings are missing. Set the camera environment variables to start the live stream.");
      return;
    }

    if (configuredCount < streamManagers.length) {
      console.warn("Some camera RTSP settings are missing. Configured cameras will start, unconfigured cameras will stay offline.");
    }

    const results = await Promise.allSettled(streamManagers.map((streamManager) => streamManager.start()));

    results.forEach((result, index) => {
      if (result.status === "rejected") {
        console.error(`Failed to start ${streamManagers[index].config.name}`, result.reason);
      }
    });
  });

  async function shutdown(signal) {
    console.log(`Received ${signal}, shutting down`);
    server.close();
    await Promise.allSettled(streamManagers.map((streamManager) => streamManager.stop()));
    process.exit(0);
  }

  process.on("SIGINT", () => {
    shutdown("SIGINT");
  });

  process.on("SIGTERM", () => {
    shutdown("SIGTERM");
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});