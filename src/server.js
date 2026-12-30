const path = require("node:path");

require("dotenv").config();

const compression = require("compression");
const express = require("express");
const helmet = require("helmet");
const { createAuth, getAuthConfig, rejectCrossOrigin } = require("./auth");
const { createConfig, getBoolean } = require("./camera-config");
const { EventManager } = require("./event-manager");
const { EventStore } = require("./event-store");
const { PtzError, PtzManager } = require("./ptz-manager");
const { RecordingManager } = require("./recording-manager");
const { SettingsStore } = require("./settings-store");
const { StreamManager } = require("./stream-manager");

const EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SHUTDOWN_DEADLINE_MS = 13000;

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
      "style-src": ["'self'"],
      "font-src": ["'self'", "data:"],
      "img-src": ["'self'", "data:", "blob:"],
      "media-src": ["'self'", "blob:"],
      "worker-src": ["'self'", "blob:"],
      "connect-src": ["'self'"],
      "object-src": ["'none'"],
      "upgrade-insecure-requests": null
    }
  };
}

function collectCameraStatuses(streamManagers, recordingManagers, eventManagers) {
  return streamManagers.map((streamManager) => {
    const streamStatus = streamManager.getStatus();

    return {
      ...streamStatus,
      recording: recordingManagers.get(streamStatus.id)?.getStatus() || null,
      eventDetection: eventManagers.get(streamStatus.id)?.getStatus() || null
    };
  });
}

async function collectRecordingLibrary(streamManagers, recordingManagers, eventManagers, eventStores) {
  return Promise.all(
    streamManagers.map(async (streamManager) => {
      const streamStatus = streamManager.getStatus();
      const recordingManager = recordingManagers.get(streamStatus.id);
      const eventStore = eventStores.get(streamStatus.id);
      const recordings = recordingManager ? await recordingManager.listRecordings() : [];
      const events = eventStore ? await eventStore.listEvents() : [];

      return {
        id: streamStatus.id,
        name: streamStatus.name,
        configured: streamStatus.configured,
        cameraHost: streamStatus.cameraHost,
        recording: recordingManager?.getStatus() || null,
        eventDetection: eventManagers.get(streamStatus.id)?.getStatus() || null,
        retentionPolicy: recordingManager?.getRetentionPolicy() || null,
        recordings,
        events: events.map((event) => ({
          ...event,
          // Matching on the clip's event id too makes clips available while the event is still active.
          linkedRecordings: recordings.filter(
            (recording) => recording.triggerEventId === event.id || event.recordingIds?.includes(recording.id)
          )
        }))
      };
    })
  );
}

async function main() {
  const config = createConfig();
  const authConfig = getAuthConfig();
  const stateDir = process.env.APP_STATE_DIR || path.join(process.cwd(), "data", "state");
  const auth = createAuth(authConfig, path.join(stateDir, "sessions.json"));
  const settings = new SettingsStore(path.join(stateDir, "settings.json"));
  const app = express();
  const streamManagers = config.cameras.map((cameraConfig) => new StreamManager(cameraConfig));
  const recordingManagers = new Map(config.cameras.map((cameraConfig) => [cameraConfig.id, new RecordingManager(cameraConfig)]));
  const eventStores = new Map(config.cameras.map((cameraConfig) => [cameraConfig.id, new EventStore(cameraConfig)]));
  const eventManagers = new Map(
    config.cameras.map((cameraConfig) => [
      cameraConfig.id,
      new EventManager(cameraConfig, recordingManagers.get(cameraConfig.id), eventStores.get(cameraConfig.id), settings)
    ])
  );
  const ptzManagers = new Map(config.cameras.map((cameraConfig) => [cameraConfig.id, new PtzManager(cameraConfig)]));
  const managersById = new Map(streamManagers.map((streamManager) => [streamManager.config.id, streamManager]));
  const publicDir = path.join(__dirname, "public");
  const vendorDir = path.join(process.cwd(), "node_modules", "hls.js", "dist");

  app.set("trust proxy", getBoolean("TRUST_PROXY", false) ? 1 : false);
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: createContentSecurityPolicy(),
      crossOriginEmbedderPolicy: false
    })
  );
  app.use(compression({ filter: shouldCompress }));
  app.use(rejectCrossOrigin);
  // Large enough for "select all" bulk deletes.
  app.use(express.json({ limit: "64kb" }));

  app.get("/health", (_request, response) => {
    const statuses = collectCameraStatuses(streamManagers, recordingManagers, eventManagers);

    response.json({
      ok: true,
      cameraCount: statuses.length,
      camerasConfigured: statuses.filter((status) => status.configured).length,
      camerasReady: statuses.filter((status) => status.playlistReady).length
    });
  });

  app.get("/ready", (_request, response) => {
    const statuses = collectCameraStatuses(streamManagers, recordingManagers, eventManagers);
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

  // Everything registered above requireAuth is public: health checks and the login screen.
  app.use("/api", (_request, response, next) => {
    response.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use("/api/auth", auth.router);
  app.use("/fonts", express.static(path.join(publicDir, "fonts"), { immutable: true, maxAge: "1y" }));

  for (const asset of ["styles.css", "favicon.svg", "login.js"]) {
    app.get(`/${asset}`, (_request, response) => {
      response.sendFile(path.join(publicDir, asset), { headers: { "Cache-Control": "no-store" } });
    });
  }

  app.get("/login", (request, response) => {
    if (!auth.enabled || auth.getSession(request, response)) {
      response.redirect("/");
      return;
    }

    response.sendFile(path.join(publicDir, "login.html"), { headers: { "Cache-Control": "no-store" } });
  });

  app.use(auth.requireAuth);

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
    "/recordings",
    (request, response, next) => {
      response.setHeader("Cache-Control", "no-store");
      next();
    },
    express.static(config.recordingRootDir, { fallthrough: false })
  );
  app.use(
    express.static(publicDir, {
      maxAge: 0,
      setHeaders: (response, filePath) => {
        if (filePath.endsWith(".html") || filePath.endsWith(".js") || filePath.endsWith(".css")) {
          response.setHeader("Cache-Control", "no-store");
        }
      }
    })
  );

  app.get("/api/status", (_request, response) => {
    response.json({
      cameras: collectCameraStatuses(streamManagers, recordingManagers, eventManagers)
    });
  });

  app.get("/api/recordings", async (_request, response, next) => {
    try {
      response.json({
        cameras: await collectRecordingLibrary(streamManagers, recordingManagers, eventManagers, eventStores)
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cameras/:cameraId/events/test-motion", async (request, response, next) => {
    try {
      const eventManager = eventManagers.get(request.params.cameraId);

      if (!eventManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      const durationSeconds = Number.parseInt(String(request.body?.durationSeconds || ""), 10);
      const event = await eventManager.triggerTestMotion(Number.isInteger(durationSeconds) ? durationSeconds : undefined);
      response.status(202).json({
        ok: true,
        event,
        eventDetection: eventManager.getStatus()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cameras/:cameraId/motion-recording", async (request, response, next) => {
    try {
      const eventManager = eventManagers.get(request.params.cameraId);

      if (!eventManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      if (typeof request.body?.enabled !== "boolean") {
        response.status(400).json({
          ok: false,
          error: "Provide enabled as a boolean."
        });
        return;
      }

      response.json({
        ok: true,
        eventDetection: await eventManager.setMotionRecordingEnabled(request.body.enabled)
      });
    } catch (error) {
      next(error);
    }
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

  app.post("/api/cameras/:cameraId/recordings/start", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      await recordingManager.startRecording();
      response.status(202).json({
        ok: true,
        recording: recordingManager.getStatus()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cameras/:cameraId/recordings/stop", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      await recordingManager.stopRecording();
      response.json({
        ok: true,
        recording: recordingManager.getStatus()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cameras/:cameraId/recordings/prune", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      response.json({
        ok: true,
        result: await recordingManager.applyRetention()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cameras/:cameraId/recordings/bulk-delete", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      if (!Array.isArray(request.body?.recordingIds)) {
        response.status(400).json({
          ok: false,
          error: "recordingIds must be an array."
        });
        return;
      }

      response.json({
        ok: true,
        result: await recordingManager.deleteRecordings(request.body.recordingIds)
      });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/cameras/:cameraId/recordings/:recordingId", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      if (typeof request.body?.isPermanent !== "boolean") {
        response.status(400).json({
          ok: false,
          error: "isPermanent must be a boolean."
        });
        return;
      }

      response.json({
        ok: true,
        recording: await recordingManager.setRecordingPermanent(
          request.params.recordingId,
          request.body.isPermanent
        )
      });
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/cameras/:cameraId/recordings/:recordingId", async (request, response, next) => {
    try {
      const recordingManager = recordingManagers.get(request.params.cameraId);

      if (!recordingManager) {
        response.status(404).json({
          ok: false,
          error: "Camera not found"
        });
        return;
      }

      response.json({
        ok: true,
        recording: await recordingManager.deleteRecording(request.params.recordingId)
      });
    } catch (error) {
      next(error);
    }
  });

  function withPtz(handler) {
    return async (request, response, next) => {
      const ptzManager = ptzManagers.get(request.params.cameraId);

      if (!ptzManager) {
        response.status(404).json({ ok: false, error: "Camera not found" });
        return;
      }

      try {
        await handler(ptzManager, request, response);
      } catch (error) {
        if (error instanceof PtzError) {
          response.status(error.status).json({ ok: false, error: error.message });
          return;
        }

        next(error);
      }
    };
  }

  app.get("/api/cameras/:cameraId/ptz", withPtz(async (ptzManager, _request, response) => {
    response.json({ ok: true, ...(await ptzManager.getCapabilities()) });
  }));

  app.post("/api/cameras/:cameraId/ptz/move", withPtz(async (ptzManager, request, response) => {
    await ptzManager.move(request.body?.direction, request.body?.durationMs);
    response.json({ ok: true });
  }));

  app.post("/api/cameras/:cameraId/ptz/stop", withPtz(async (ptzManager, _request, response) => {
    await ptzManager.stop();
    response.json({ ok: true });
  }));

  app.post("/api/cameras/:cameraId/ptz/presets/goto", withPtz(async (ptzManager, request, response) => {
    await ptzManager.gotoPreset(request.body?.id);
    response.json({ ok: true });
  }));

  app.get("/", (_request, response) => {
    response.sendFile(path.join(publicDir, "index.html"));
  });

  app.use((request, response) => {
    if (
      request.method === "GET" &&
      !request.path.startsWith("/api/") &&
      !request.path.startsWith("/stream/") &&
      !request.path.startsWith("/recordings/") &&
      !request.path.startsWith("/vendor/") &&
      request.accepts("html")
    ) {
      response.status(404).sendFile(path.join(publicDir, "404.html"));
      return;
    }

    response.status(404).json({
      ok: false,
      error: "Not found"
    });
  });

  app.use((error, _request, response, _next) => {
    // Expected client errors (such as an expired HLS segment) would otherwise flood the logs.
    if (!(error.status >= 400 && error.status < 500)) {
      console.error(error);
    }

    if (error.status === 404) {
      response.status(404).json({
        ok: false,
        error: "Not found"
      });
      return;
    }

    if (typeof error.status === "number" && error.status >= 400 && error.status < 600) {
      response.status(error.status).json({
        ok: false,
        error: error.message
      });
      return;
    }

    response.status(500).json({
      ok: false,
      error: "Internal server error"
    });
  });

  function pruneEvents() {
    for (const eventStore of eventStores.values()) {
      eventStore.pruneEvents().catch((error) => console.error("Failed to prune motion events", error));
    }
  }

  const server = app.listen(config.port, async () => {
    console.log(`Tapo viewer listening on port ${config.port}`);

    if (!auth.enabled) {
      console.warn("AUTH_DISABLED is set: anyone who can reach this port can view and delete footage.");
    }

    pruneEvents();
    setInterval(pruneEvents, EVENT_PRUNE_INTERVAL_MS).unref();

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

    await Promise.allSettled([...recordingManagers.values()].map((recordingManager) => recordingManager.applyRetention()));
    await Promise.allSettled([...eventManagers.values()].map((eventManager) => eventManager.start()));
  });

  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    console.log(`Received ${signal}, shutting down`);
    setTimeout(() => process.exit(1), SHUTDOWN_DEADLINE_MS).unref();
    server.close();

    // Stop triggers first, then finalise clips while their source playlists still exist.
    await Promise.allSettled([...ptzManagers.values()].map((ptzManager) => ptzManager.close()));
    await Promise.allSettled([...eventManagers.values()].map((eventManager) => eventManager.stop()));
    await Promise.allSettled([...recordingManagers.values()].map((recordingManager) => recordingManager.stop()));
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
