FROM node:22-bookworm-slim

# 1. Install Python, FFmpeg, and git
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# 2. Install yt-dlp nightly + curl_cffi + bgutil PO Token plugin
RUN pip3 install --no-cache-dir --break-system-packages -U --pre "yt-dlp[default,curl-cffi]" bgutil-ytdlp-pot-provider

# 3. Deno (yt-dlp needs it for YouTube JS challenges)
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# 4. Install & build bgutil PO Token HTTP server (Node.js)
RUN git clone --single-branch --branch 1.2.2 https://github.com /opt/bgutil-pot \
    && cd /opt/bgutil-pot/server \
    && npm ci \
    && npx tsc

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .

# server.js looks for FFmpeg at ./bin/ffmpeg
RUN mkdir -p bin && ln -sf /usr/bin/ffmpeg bin/ffmpeg

CMD ["node", "server.js"]
