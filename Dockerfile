FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/studio \
    CURIONILA_ROOT=/app

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-dev \
    ffmpeg \
    fonts-noto-core fonts-noto-ui-core fonts-noto-extra \
    fonts-smc-manjari fonts-smc-gayathri fonts-lohit-deva \
    fonts-dejavu-extra fonts-liberation2 \
    libcairo2-dev pkg-config gcc curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY studio/requirements.txt /app/studio/requirements.txt
RUN python3 -m pip install --break-system-packages --no-cache-dir -r /app/studio/requirements.txt

COPY server/package.json server/package-lock.json* /app/server/
RUN cd /app/server && npm ci

COPY config /app/config
COPY studio /app/studio
COPY server /app/server

RUN cd /app/server && npm run build && npm prune --omit=dev && mkdir -p /app/server/data/media

EXPOSE 4007

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:4007/api/health || exit 1

WORKDIR /app/server
CMD ["node", "dist/index.js"]
