FROM node:22-trixie-slim

# ffmpeg for the canvas streams (H.264 or MPEG-1 video with MP2 sound), and the
# iHD VA-API driver (non-free) so an Intel iGPU can decode and encode them
RUN sed -i 's/^Components: main$/Components: main non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg intel-media-va-driver-non-free wget \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY public ./public

ENV NODE_ENV=production DATA_DIR=/data PORT=8742
EXPOSE 8742
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -q --spider "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server/index.js"]
