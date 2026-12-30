const express = require("express");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const app = express();

/* =====================================================
   SERVER
===================================================== */

const PORT = process.env.PORT || 3000;

/* =====================================================
   PATHS
===================================================== */

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DOWNLOAD_DIR = path.join("/tmp", "beatmate-downloads");

/* =====================================================
   PLATFORM & EXECUTABLES
===================================================== */

const IS_WINDOWS = process.platform === "win32";

const YTDLP = IS_WINDOWS
    ? path.join(ROOT, "bin", "yt-dlp.exe")
    : "yt-dlp";

const FFMPEG = IS_WINDOWS
    ? path.join(ROOT, "bin", "ffmpeg.exe")
    : path.join(ROOT, "bin", "ffmpeg");

/* =====================================================
   CREATE DOWNLOAD DIRECTORY
===================================================== */

try {
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
} catch (error) {
    console.error("Could not create download directory:", error.message);
}

/* =====================================================
   YOUTUBE COOKIES (RENDER ENV)
===================================================== */

const COOKIES_PATH = path.join("/tmp", "cookies.txt");

if (process.env.YT_COOKIES_BASE64) {
    try {
        const decodedCookies = Buffer.from(
            process.env.YT_COOKIES_BASE64,
            "base64"
        ).toString("utf8");

        fs.writeFileSync(COOKIES_PATH, decodedCookies);
        console.log("YouTube cookies loaded at:", COOKIES_PATH);
    } catch (error) {
        console.error("Failed to decode YT_COOKIES_BASE64:", error.message);
    }
}

function getCookieArgs() {
    return fs.existsSync(COOKIES_PATH)
        ? ["--cookies", COOKIES_PATH]
        : [];
}

/* =====================================================
   IN-MEMORY INFO CACHE
===================================================== */

const infoCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;

function getCachedInfo(url) {
    const entry = infoCache.get(url);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        infoCache.delete(url);
        return null;
    }
    return entry.data;
}

function setCachedInfo(url, data) {
    if (infoCache.size > 100) {
        const firstKey = infoCache.keys().next().value;
        infoCache.delete(firstKey);
    }
    infoCache.set(url, { data, timestamp: Date.now() });
}

/* =====================================================
   MIDDLEWARE & LOGGER
===================================================== */

app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") {
        return res.sendStatus(200);
    }

    next();
});

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
    console.log("[" + new Date().toISOString() + "] " + req.method + " " + req.url);
    next();
});

if (fs.existsSync(PUBLIC_DIR)) {
    app.use(express.static(PUBLIC_DIR));
}

/* =====================================================
   HELPERS
===================================================== */

function isYouTubeUrl(value) {
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase().replace(/^www\./, "");
        return (
            host === "youtube.com" ||
            host === "m.youtube.com" ||
            host === "youtu.be"
        );
    } catch {
        return false;
    }
}

function extractVideoId(value) {
    try {
        const url = new URL(value);
        const host = url.hostname.toLowerCase().replace(/^www\./, "");
        if (host === "youtu.be") {
            return url.pathname.slice(1).split("/")[0] || null;
        }
        if (url.pathname.startsWith("/shorts/")) {
            return url.pathname.split("/")[2] || null;
        }
        return url.searchParams.get("v") || null;
    } catch {
        return null;
    }
}

function checkExecutable(command) {
    return new Promise((resolve) => {
        let finished = false;
        const child = spawn(
            command,
            [command === FFMPEG ? "-version" : "--version"],
            { windowsHide: IS_WINDOWS }
        );

        const finish = (result) => {
            if (finished) return;
            finished = true;
            resolve(result);
        };

        child.on("error", () => finish(false));
        child.on("close", (code) => finish(code === 0));
    });
}

function getYtDlpVersion() {
    return new Promise((resolve) => {
        let output = "";
        let finished = false;
        const child = spawn(YTDLP, ["--version"], { windowsHide: IS_WINDOWS });

        child.stdout.on("data", (data) => {
            output += data.toString();
        });

        const finish = (value) => {
            if (finished) return;
            finished = true;
            resolve(value);
        };

        child.on("error", () => finish(null));
        child.on("close", (code) => finish(code === 0 ? output.trim() || null : null));
    });
}

function getFfmpegVersion() {
    return new Promise((resolve) => {
        let output = "";
        let finished = false;
        const child = spawn(FFMPEG, ["-version"], { windowsHide: IS_WINDOWS });

        child.stdout.on("data", (data) => {
            output += data.toString();
        });

        const finish = (value) => {
            if (finished) return;
            finished = true;
            resolve(value);
        };

        child.on("error", () => finish(null));
        child.on("close", (code) => {
            if (code === 0) {
                const firstLine = output.trim().split("\n")[0];
                finish(firstLine || null);
            } else {
                finish(null);
            }
        });
    });
}

function runYtDlp(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });
        let stdout = "";
        let stderr = "";

        child.stdout.on("data", (data) => {
            stdout += data.toString();
        });

        child.stderr.on("data", (data) => {
            stderr += data.toString();
        });

        child.on("error", (error) => reject(error));

        child.on("close", (code) => {
            if (code === 0) {
                resolve(stdout);
                return;
            }
            reject(new Error(stderr.trim() || "yt-dlp exited with code " + code));
        });
    });
}

/* =====================================================
   TEST & HEALTH APIS
===================================================== */

app.get("/api/test", (req, res) => {
    res.json({
        success: true,
        message: "BEATMATE API is working",
        platform: process.platform,
        nodeVersion: process.version,
        port: PORT,
        cookiesLoaded: fs.existsSync(COOKIES_PATH)
    });
});

app.get("/api/health", async (req, res) => {
    try {
        const ytDlpExists = await checkExecutable(YTDLP);
        const ffmpegExists = await checkExecutable(FFMPEG);
        const ytDlpVersion = ytDlpExists ? await getYtDlpVersion() : null;
        const ffmpegVersion = ffmpegExists ? await getFfmpegVersion() : null;

        return res.json({
            success: true,
            server: true,
            platform: process.platform,
            nodeVersion: process.version,
            ytDlp: ytDlpExists,
            ytDlpVersion: ytDlpVersion,
            ffmpeg: ffmpegExists,
            ffmpegVersion: ffmpegVersion,
            cookiesLoaded: fs.existsSync(COOKIES_PATH),
            downloadDirectory: DOWNLOAD_DIR
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            server: true,
            ytDlp: false,
            ffmpeg: false,
            error: error.message
        });
    }
});

/* =====================================================
   ULTRA-FAST VIDEO INFO (OEMBED + FALLBACK)
===================================================== */

app.post("/api/info", async (req, res) => {
    try {
        const rawUrl = String(req.body.url || "").trim();
        console.log("INFO REQUEST:", rawUrl);

        if (!isYouTubeUrl(rawUrl)) {
            return res.status(400).json({
                success: false,
                error: "Please enter a valid YouTube URL."
            });
        }

        const videoId = extractVideoId(rawUrl);
        const cleanUrl = videoId
            ? "https://www.youtube.com/watch?v=" + videoId
            : rawUrl;

        const cached = getCachedInfo(cleanUrl);
        if (cached) {
            return res.json(cached);
        }

        try {
            const oembedUrl =
                "https://www.youtube.com/oembed?url=" +
                encodeURIComponent(cleanUrl) +
                "&format=json";

            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 3500);
            const oembedRes = await fetch(oembedUrl, { signal: controller.signal });
            clearTimeout(timeout);

            if (oembedRes.ok) {
                const oembedData = await oembedRes.json();
                const payload = {
                    success: true,
                    id: videoId || "",
                    title: oembedData.title || "YouTube Video",
                    channel: oembedData.author_name || "YouTube",
                    thumbnail: videoId
                        ? "https://i.ytimg.com/vi/" + videoId + "/hqdefault.jpg"
                        : (oembedData.thumbnail_url || ""),
                    duration: 0,
                    url: cleanUrl
                };
                setCachedInfo(cleanUrl, payload);
                return res.json(payload);
            }
        } catch (oembedErr) {
            console.log("oEmbed fallback to yt-dlp:", oembedErr.message);
        }

        const output = await runYtDlp([
            ...getCookieArgs(),
            "--dump-single-json",
            "--no-playlist",
            "--no-check-formats",
            "--skip-download",
            "--no-warnings",
            "--no-check-certificates",
            cleanUrl
        ]);

        if (!output.trim()) {
            throw new Error("yt-dlp returned empty information.");
        }

        let info;
        try {
            info = JSON.parse(output);
        } catch {
            throw new Error("Could not parse yt-dlp response.");
        }

        const payload = {
            success: true,
            id: info.id || videoId || "",
            title: info.title || "YouTube Video",
            channel: info.uploader || info.channel || "YouTube",
            thumbnail: info.thumbnail || "",
            duration: info.duration || 0,
            url: info.webpage_url || cleanUrl
        };

        setCachedInfo(cleanUrl, payload);
        return res.json(payload);
    } catch (error) {
        console.error("INFO ERROR:", error.message);
        const message = error.message || "";

        if (message.includes("Sign in to confirm") || message.includes("not a bot")) {
            return res.status(403).json({
                success: false,
                error: "YouTube is requiring verification. Refresh your YT_COOKIES_BASE64 or try another video."
            });
        }

        return res.status(500).json({
            success: false,
            error: message || "Unable to get video information."
        });
    }
});

/* =====================================================
   IMMEDIATE STREAMING DOWNLOAD (ALL QUALITIES)
   Uses ffmpeg pipe for 1080p/480p and direct pipe for 720p/360p/audio
   so Chrome's Downloads manager opens IMMEDIATELY on click.
===================================================== */

app.get("/api/download/direct", async (req, res) => {
    try {
        const url = String(req.query.url || "").trim();
        const type = String(req.query.type || "video");
        const quality = String(req.query.quality || "720");
        const rawTitle = String(req.query.title || "beatmate-media");

        if (!isYouTubeUrl(url)) {
            return res.status(400).send("Invalid YouTube URL.");
        }

        const safeTitle = rawTitle.replace(/[^a-zA-Z0-9_\- ]/g, "").trim() || "beatmate-media";
        const ext = type === "audio" ? "m4a" : "mp4";

        res.setHeader("Content-Disposition", 'attachment; filename="' + safeTitle + "." + ext + '"');
        res.setHeader("Content-Type", type === "audio" ? "audio/mp4" : "video/mp4");
        res.setHeader("Cache-Control", "no-store");

        // Flush headers immediately so browser starts the download bar right away
        if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
        }

        let format = "18/best[ext=mp4]/best";
        const needsMux = (type === "video" && (quality === "1080" || quality === "480"));

        if (type === "audio") {
            format = "bestaudio[ext=m4a]/bestaudio/best";
        } else if (quality === "360") {
            format = "18/best[height<=360][ext=mp4]/best";
        } else if (quality === "720") {
            format = "22/18/best[height<=720][ext=mp4]/best";
        } else if (quality === "480") {
            format = "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/18/best";
        } else if (quality === "1080") {
            format = "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/22/18/best";
        }

        const args = [
            ...getCookieArgs(),
            "--no-playlist",
            "--no-warnings",
            "--no-check-certificates",
            "--no-part",
            "--concurrent-fragments", "1",
            "--buffer-size", "16K",
            "-f", format,
            "-o", "-"
        ];

        if (needsMux) {
            args.push(
                "--ffmpeg-location", FFMPEG,
                "--merge-output-format", "mp4",
                "--postprocessor-args", "ffmpeg:-movflags frag_keyframe+empty_moov -threads 1"
            );
        }

        args.push(url);

        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });

        child.stdout.pipe(res);

        child.stderr.on("data", (data) => {
            console.log("[DIRECT STREAM]", data.toString().trim());
        });

        req.on("close", () => {
            if (!child.killed) {
                child.kill("SIGKILL");
            }
        });

        child.on("error", (err) => {
            console.error("DIRECT STREAM ERROR:", err.message);
            if (!res.headersSent) {
                res.status(500).send("Stream failed.");
            } else {
                res.end();
            }
        });
    } catch (error) {
        if (!res.headersSent) {
            res.status(500).send(error.message);
        }
    }
});

/* =====================================================
   START SERVER
===================================================== */

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
});
