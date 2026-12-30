# Tapo Viewer

A self-hosted dashboard for Tapo cameras. It converts each camera's RTSP feed to HLS with FFmpeg, so you can watch, record and review motion in a browser without exposing camera credentials to it.

![Live wall with two cameras, pan and tilt pads and preset menus](docs/screenshots/live-wall.png)

*Screenshots use a test card and sample clips, not real cameras.*

## Features

- Live wall for any number of cameras, with grid and focus layouts and per-camera restart.
- Manual recording, plus automatic recording on motion or a detected person, split into clips of up to 60 seconds.
- Archive with playback, download, "Keep" (exempt from retention), bulk delete and retention rules.
- Motion log with each camera's last detection, linked to the saved clips, from its ONVIF event feed.
- Pan, tilt and saved preset positions over ONVIF, on cameras that support them. Hold an arrow to keep moving.
- Password login. A device stays logged in until you choose **Log out**.
- No database: clips, events, sessions and settings are plain files under `./data`.

![Archive with clip player, filters and bulk actions](docs/screenshots/archive.png)

## Requirements

- Docker with Docker Compose.
- One or more Tapo cameras that support RTSP (motion events tested with the C210).
- A **camera account** for each camera, created in the Tapo app under `Device Settings → Advanced Settings → Camera Account`. It is separate from your Tapo app login.
- A fixed IP address for each camera (set a DHCP reservation on your router). The current address is under `Device Settings → Device Info`.

## Quick start

```bash
cp .env.example .env
chmod 600 .env
# Edit .env: set the dashboard login and at least one camera.
docker compose up -d --build
```

Open `http://<server-address>:3001` and log in. If the container keeps restarting, run `docker compose logs` to see which setting is missing.

## Configuration

All settings live in `.env`. Apply changes with `docker compose up -d`.

### Dashboard login and network

| Variable | Default | Description |
| --- | --- | --- |
| `APP_AUTH_USERNAME` | — | Required. |
| `APP_AUTH_PASSWORD` | — | Required, at least 8 characters. Wrap in single quotes if it contains `$` or `#`. |
| `AUTH_DISABLED` | `false` | `true` removes the login. Use only if something else protects the app. |
| `HOST_BIND` | `0.0.0.0` | Host address to publish on. Use `127.0.0.1` behind a reverse proxy on the same machine. |
| `HOST_PORT` | `3001` | Host port. |
| `TRUST_PROXY` | `false` | `true` when exactly one reverse proxy sits in front of the app. |

The older `APP_BASIC_AUTH_USERNAME` and `APP_BASIC_AUTH_PASSWORD` names still work. HTTP Basic authentication is no longer accepted.

### Cameras

Camera 1 uses the `CAMERA_` prefix; further cameras use `CAMERA_2_`, `CAMERA_3_` and so on.

| Variable | Default | Description |
| --- | --- | --- |
| `CAMERA_NAME` | `Camera 1` | Label shown in the dashboard. |
| `CAMERA_HOST` | — | Camera IP address. |
| `CAMERA_PORT` | `554` | RTSP port. |
| `CAMERA_USERNAME`, `CAMERA_PASSWORD` | — | The camera account. |
| `CAMERA_STREAM_PATH` | `/stream1` | `/stream2` is the lower-bitrate feed. |
| `CAMERA_ONVIF_PORT` | `2020` | Used for motion events. |
| `CAMERA_ONVIF_USERNAME`, `CAMERA_ONVIF_PASSWORD` | camera account | Only if ONVIF needs different credentials. |
| `CAMERA_EVENTS_ENABLED` | `true` | ONVIF event detection. |
| `CAMERA_MOTION_EVENTS_ENABLED` | `true` | Motion and person events. |
| `CAMERA_MOTION_RECORDING_ENABLED` | `true` | Initial state of **Auto-save motion**. The dashboard toggle overrides it and is remembered. |

### Recording, retention and events

| Variable | Default | Description |
| --- | --- | --- |
| `RECORDING_CHUNK_SECONDS` | `60` | Clip length; values above 60 are capped. Each clip appears in the archive as soon as it finishes. A manual recording stops after 10 minutes; a motion recording lasts as long as the detection. |
| `RECORDING_RETENTION_MAX_CLIPS` | off | Newest clips to keep per camera. |
| `RECORDING_RETENTION_MAX_AGE_DAYS` | off | Delete clips older than this. |
| `EVENT_RECORDING_POST_SECONDS` | `20` | Recording time after motion ends. There is no pre-roll. |
| `EVENT_TIMELINE_LIMIT` | `12` | Detections shown per camera. |
| `EVENT_RETENTION_MAX_AGE_DAYS` | off | Delete motion log entries older than this. Clips are not affected. |

Set at least one recording retention limit, otherwise the disk will eventually fill. Kept clips are never removed automatically.

### Video and audio

| Variable | Default | Description |
| --- | --- | --- |
| `FFMPEG_VIDEO_CODEC` | `copy` | `libx264` uses more CPU but helps if the live view is black or unstable. |
| `RECORDING_VIDEO_CODEC` | `copy` | `libx264` if saved clips do not play in your browser. |
| `HLS_SEGMENT_TIME` | `1` | Seconds per live segment. |
| `HLS_LIST_SIZE` | `6` | Segments in the live playlist. |

`.env.example` lists the remaining tuning options.

## Production deployment

### HTTPS

On a plain HTTP address the password and video travel unencrypted. For anything beyond a trusted home network, use a VPN such as Tailscale or WireGuard, or put a TLS reverse proxy in front. Set in `.env`:

```env
HOST_BIND=127.0.0.1
TRUST_PROXY=true
```

Caddy (obtains certificates automatically):

```text
cameras.example.com {
    reverse_proxy 127.0.0.1:3001
}
```

Nginx must forward the original host, or logins are rejected as cross-origin:

```nginx
location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Never forward the cameras' RTSP or ONVIF ports to the internet.

### Sessions and security

- Sessions are stored (hashed) in `data/state/sessions.json`, so they survive restarts and rebuilds.
- **Log out** ends the session on that device only. Changing the username or password signs out every device; so does deleting `sessions.json` and restarting.
- Browsers limit cookies to 400 days. The app renews the cookie while you use it, so only a device left unused for over 400 days has to log in again.
- Five wrong passwords from one address block further attempts from it for 15 minutes.
- The container runs the app as an unprivileged user on a read-only filesystem with minimal capabilities. Only `./data` is writable.

### Operations

```bash
docker compose ps                  # status and health
docker compose logs -f             # logs (rotated at 3 × 10 MB)
docker compose up -d --build       # apply code updates
docker compose down                # stop
```

Restarting interrupts the live feeds and finalises any recording in progress.

**Backup:** copy `.env` and `data/` (excluding `data/hls`, which is temporary).

## HTTP API

`/health` and `/ready` are public. `/ready` returns `200` only when every configured camera has a live playlist. Everything else needs the session cookie.

```bash
curl -c cookies -H 'Content-Type: application/json' \
  -d '{"username":"...","password":"..."}' http://localhost:3001/api/auth/login
curl -b cookies http://localhost:3001/api/status
```

| Method and path | Purpose |
| --- | --- |
| `POST /api/auth/login`, `POST /api/auth/logout` | Start or end a session. |
| `GET /api/auth/session` | Whether a login is required and active. |
| `GET /api/status` | Stream, recording and motion status. |
| `GET /api/recordings` | Clips and motion timeline. |
| `POST /api/cameras/:id/restart` | Restart a live stream. |
| `POST /api/cameras/:id/recordings/start`, `.../stop` | Manual recording. |
| `PATCH`, `DELETE /api/cameras/:id/recordings/:recordingId` | Keep or delete a clip. |
| `POST /api/cameras/:id/recordings/bulk-delete`, `.../prune` | Bulk delete or apply retention. |
| `POST /api/cameras/:id/motion-recording` | Set auto-save: `{"enabled": true}`. |
| `POST /api/cameras/:id/events/test-motion` | Simulate motion to test recording. |
| `GET /api/cameras/:id/ptz` | Whether the camera can pan and tilt, and its saved presets. |
| `POST /api/cameras/:id/ptz/move`, `.../stop` | Step in a direction: `{"direction": "left"}` (`up`, `down`, `left`, `right`). The camera stops by itself after about 400 ms. |
| `POST /api/cameras/:id/ptz/presets/goto` | Move to a saved preset: `{"id": "1"}`. |

## Development

Requires Node.js 22 or later and FFmpeg.

```bash
npm ci
npm test
npm run dev        # reads .env; set PORT and the *_OUTPUT_DIR paths for local use
```

## Troubleshooting

**Live picture freezes**
- While the tab is visible, the viewer reconnects an affected player after about 12 seconds without frame progress. This does not restart the camera or interrupt recordings.
- On browsers that report recent user interaction, unexpected pauses also trigger recovery. Pauses near a user action are treated as intentional. If autoplay is blocked or the browser cannot distinguish pauses, press Play.

**Live view is black or offline**
- Check the camera IP and camera account, and try the RTSP URL in VLC: `rtsp://USER:PASSWORD@CAMERA_IP:554/stream1`.
- Try `CAMERA_STREAM_PATH=/stream2`, or `FFMPEG_VIDEO_CODEC=libx264` if the feed connects but does not play.

**Motion timeline is empty**
- A live picture does not confirm motion detection. The motion log shows `Listening` once the camera accepts the ONVIF subscription. In `/api/status`, `eventDetection.lastPullAt` is the last time the camera reported motion state.
- Tapo cameras leave requests unanswered while nothing changes, so the app replaces a quiet subscription every 2 seconds. `Retrying` means repeated requests failed.
- Cameras can report a person or motion in short bursts with long gaps. If clips stop while someone is still in view, raise `EVENT_RECORDING_POST_SECONDS`.
- Check that port `2020` is reachable from the server, and look for ONVIF errors in the logs.
- While motion or a person is reported, recording continues. With a clip limit set, busy rooms rotate through it quickly.
- Which detections a camera sends depends on its settings in the Tapo app (motion detection, person detection).

**Recording fails or clips do not play**
- The live feed must be running before you can record.
- Check the logs, confirm `./data` is writable, and try `RECORDING_VIDEO_CODEC=libx264`.

**Pan and tilt controls are missing or fail**
- The controls only appear on cameras that report pan and tilt over ONVIF. Fixed-lens models show the video without them.
- They use the same ONVIF port (`2020`) and camera account as motion events. If the panel stays hidden, check that the account works over ONVIF and that the server can reach the port.
- Presets are the ones saved in the Tapo app. To add one, save it there.

**Login fails**
- `Too many attempts`: wait 15 minutes or restart the container.
- `Cross-origin request blocked`: your reverse proxy is not forwarding the `Host` header (see above).
- A password containing `$` or `#` must be wrapped in single quotes in `.env`.

## License

[MIT](LICENSE)
