# Tapo Viewer

Tapo Viewer is a containerised web app that pulls one or more Tapo RTSP feeds, converts them to HLS with FFmpeg, and serves a browser dashboard for live viewing.

## What you get

- A single Docker service for all configured cameras.
- One FFmpeg worker and one HLS playlist per camera.
- Browser playback without exposing camera credentials to the client.
- A multi-camera dashboard with per-camera restart controls.

## Before you start

You need:

- A Tapo camera model that supports RTSP.
- Docker and Docker Compose.
- A dedicated Tapo camera account for third-party access.

Important Tapo notes:

- Create the camera account in `Device Settings -> Advanced Settings -> Camera Account`.
- This camera account is separate from your normal Tapo app login.
- Find each camera IP in `Device Settings -> Device Info` or in your router DHCP client list.
- RTSP usually uses port `554`.
- The main stream is usually `/stream1`.
- The lower bitrate stream is usually `/stream2`.
- ONVIF software such as Agent DVR usually uses port `2020` with the same camera credentials.

Typical RTSP URL:

```text
rtsp://USERNAME:PASSWORD@CAMERA_IP:554/stream1
```

## Quick start

1. Copy `.env.example` to `.env` if you have not done that already.
2. Fill in the first camera block.
3. Fill in the second camera block if you want a second feed.
4. Start the app with Docker Compose.
5. Open the dashboard in your browser.

## Environment configuration

Example:

```env
HOST_BIND=0.0.0.0
HOST_PORT=3001
PORT=3000
TRUST_PROXY=false
APP_BASIC_AUTH_USERNAME=
APP_BASIC_AUTH_PASSWORD=

CAMERA_NAME=Front Door
CAMERA_HOST=192.0.2.10
CAMERA_PORT=554
CAMERA_USERNAME=tapo-user
CAMERA_PASSWORD=change-me
CAMERA_STREAM_PATH=/stream1

CAMERA_2_NAME=Living Room
CAMERA_2_HOST=192.0.2.11
CAMERA_2_PORT=554
CAMERA_2_USERNAME=tapo-user-2
CAMERA_2_PASSWORD=change-me-too
CAMERA_2_STREAM_PATH=/stream1

STREAM_NAME=live
STREAM_OUTPUT_DIR=/app/data/hls
HLS_SEGMENT_TIME=1
HLS_LIST_SIZE=6
FFMPEG_LOGLEVEL=warning
FFMPEG_VIDEO_CODEC=copy
FFMPEG_AUDIO_CODEC=aac
FFMPEG_AUDIO_BITRATE=128k
FFMPEG_AUDIO_CHANNELS=1
FFMPEG_AUDIO_SAMPLE_RATE=44100
```

How camera blocks work:

- `CAMERA_*` is camera 1.
- `CAMERA_2_*` is camera 2.
- `CAMERA_3_*` is camera 3, and so on.
- Leave a camera block blank if you do not want to use it yet.

Key settings:

- `HOST_BIND`: listen address on the host. Use `127.0.0.1` when you only want local or reverse-proxy access.
- `HOST_PORT`: port exposed on your machine. Open `http://localhost:HOST_PORT`.
- `TRUST_PROXY`: set to `true` when running behind a reverse proxy that terminates TLS.
- `APP_BASIC_AUTH_USERNAME` and `APP_BASIC_AUTH_PASSWORD`: optional dashboard protection. If you set one, you must set both.
- `CAMERA_NAME`: label shown in the UI.
- `CAMERA_HOST`: local IP of the camera.
- `CAMERA_PORT`: usually `554`.
- `CAMERA_USERNAME` and `CAMERA_PASSWORD`: Tapo camera account credentials.
- `CAMERA_STREAM_PATH`: usually `/stream1` or `/stream2`.
- `FFMPEG_VIDEO_CODEC=copy`: lowest CPU usage if the browser accepts the source well.
- `FFMPEG_VIDEO_CODEC=libx264`: better compatibility if playback is unstable or black.

## Running the app

Start or rebuild:

```bash
docker compose up -d --build
```

Open the dashboard:

```text
http://localhost:3001
```

Useful commands:

```bash
docker compose logs -f
docker compose restart
docker compose down
```

## Production notes

Recommended minimum production settings:

- Set `APP_BASIC_AUTH_USERNAME` and `APP_BASIC_AUTH_PASSWORD`.
- If you front the app with Caddy, Nginx, or Traefik on the same host, set `HOST_BIND=127.0.0.1`.
- If TLS is terminated by a reverse proxy, set `TRUST_PROXY=true`.
- Keep the app on a trusted network or behind a VPN. Do not expose camera RTSP ports directly to the internet.

Health endpoints:

- `/health`: liveness check for the web service.
- `/ready`: readiness check. Returns `200` only when all configured cameras have live playlists.

The app now returns proper `404` responses for missing playlists and API routes instead of falling back to the HTML dashboard.

## Reverse proxy example

Typical pattern:

1. Set `HOST_BIND=127.0.0.1` in `.env`.
2. Keep the container published on `127.0.0.1:3001`.
3. Terminate HTTPS in Caddy or Nginx.
4. Forward requests to `http://127.0.0.1:3001`.

## How the UI is laid out

- The top of the page is the live camera wall.
- Summary and health cards sit below the feeds.
- Each camera card shows host, stream path, codec, worker state, and a restart button.

## Troubleshooting

Feed is black:

- Confirm the camera IP and credentials are correct.
- Confirm RTSP is enabled in the Tapo app.
- Try `/stream2` if `/stream1` is too heavy.
- If the browser still struggles, set `FFMPEG_VIDEO_CODEC=libx264` and rebuild.

Feed looks cropped or zoomed:

- The UI is designed to fit the full frame in the player.
- If the image still looks wrong, check whether the camera itself is using a cropped digital zoom or lens mode in the Tapo app.

Second camera does not appear:

- Make sure `CAMERA_2_HOST`, `CAMERA_2_USERNAME`, and `CAMERA_2_PASSWORD` are filled in.
- Rebuild after editing `.env` with `docker compose up -d --build`.

Worker is running but no stream appears:

- Check logs with `docker compose logs -f`.
- Try the same RTSP URL in VLC to confirm the camera is reachable.
- Switch from `copy` to `libx264` if browser playback is the problem rather than the RTSP feed itself.

Dashboard asks for authentication:

- This is expected if `APP_BASIC_AUTH_USERNAME` and `APP_BASIC_AUTH_PASSWORD` are set.
- Use the browser prompt or your reverse proxy credentials flow to access the app.