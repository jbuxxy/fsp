FROM node:22-trixie-slim

# ffmpeg for the MPEG1/MP3 pipelines; iHD VA-API driver (non-free) for Intel iGPU decode
RUN sed -i 's/^Components: main$/Components: main non-free non-free-firmware/' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg intel-media-va-driver-non-free wget \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY public ./public

ENV NODE_ENV=production DATA_DIR=/data PORT=8742
EXPOSE 8742
CMD ["node", "server/index.js"]
