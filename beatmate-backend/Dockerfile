FROM node:22-bookworm-slim

# Python (for yt-dlp) and FFmpeg
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp nightly with curl_cffi / impersonation support
RUN pip3 install --no-cache-dir --break-system-packages -U --pre "yt-dlp[default,curl-cffi]"

# Deno (yt-dlp needs it for YouTube)
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

# server.js looks for FFmpeg at ./bin/ffmpeg
RUN mkdir -p bin && ln -sf /usr/bin/ffmpeg bin/ffmpeg

CMD ["node", "server.js"]
