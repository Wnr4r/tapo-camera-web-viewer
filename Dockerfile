FROM node:24-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates gosu \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
  && node -e "require('dotenv'); require('express'); require('helmet'); require('compression'); require('onvif'); require('hls.js')" \
  && rm -rf /root/.npm

COPY src ./src

RUN groupadd -r appuser && useradd -r -g appuser -d /app appuser \
  && mkdir -p /app/data/hls /app/data/recordings /app/data/events \
  && chown -R appuser:appuser /app

ENV NODE_ENV=production
ENV PORT=3000
ENV STREAM_OUTPUT_DIR=/app/data/hls
ENV RECORDING_OUTPUT_DIR=/app/data/recordings
ENV EVENT_OUTPUT_DIR=/app/data/events

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/health').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"

COPY entrypoint.sh ./
RUN chmod +x entrypoint.sh

ENTRYPOINT ["./entrypoint.sh"]
CMD ["node", "src/server.js"]