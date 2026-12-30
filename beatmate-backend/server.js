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
   IN-MEMORY CACHE (INFO + STREAM URLS)
===================================================== */

const infoCache = new Map();
const streamCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;

function getCached(map, key) {
    const entry = map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        map.delete(key);
        return null;
    }
    return entry.data;
}

function setCached(map, key, data) {
    if (map.size > 150) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, { data, timestamp: Date.now() });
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
    app.use(express.static(PUBLIC_DIR, {
        setHeaders: (res, filePath) => {
            if (filePath.endsWith(".html")) {
                res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
                res.setHeader("Pragma", "no-cache");
                res.setHeader("Expires", "0");
            }
        }
    }));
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
   TEST API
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

/* =====================================================
   PRE-RESOLVE STREAM URLS IN BACKGROUND
   So clicking Download has ZERO wait time!
===================================================== */

async function resolveDirectStreams(cleanUrl) {
    const existing = getCached(streamCache, cleanUrl);
    if (existing) return existing;

    try {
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

        const info = JSON.parse(output);
        const formats = Array.isArray(info.formats) ? info.formats : [];

        // Find single-file muxed video formats (both video + audio present)
        const muxed = formats.filter(
            (f) => f.url && f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none"
        );

        // Prefer MP4 muxed formats sorted highest resolution first
        const mp4Muxed = muxed
            .filter((f) => f.ext === "mp4")
            .sort((a, b) => (b.height || 0) - (a.height || 0));

        const anyMuxed = muxed.sort((a, b) => (b.height || 0) - (a.height || 0));

        const best720 =
            mp4Muxed.find((f) => (f.height || 0) <= 720) ||
            anyMuxed.find((f) => (f.height || 0) <= 720) ||
            anyMuxed[0] ||
            null;

        const best360 =
            mp4Muxed.find((f) => (f.height || 0) <= 360) ||
            anyMuxed.find((f) => (f.height || 0) <= 360) ||
            best720;

        // Find best audio-only stream (prefer m4a)
        const audioOnly = formats
            .filter((f) => f.url && (!f.vcodec || f.vcodec === "none") && f.acodec && f.acodec !== "none")
            .sort((a, b) => (b.abr || 0) - (a.abr || 0));

        const bestM4a =
            audioOnly.find((f) => f.ext === "m4a") ||
            audioOnly[0] ||
            null;

        const resolved = {
            video720: best720 ? best720.url : null,
            video360: best360 ? best360.url : null,
            audioM4a: bestM4a ? bestM4a.url : null
        };

        if (resolved.video720 || resolved.audioM4a) {
            setCached(streamCache, cleanUrl, resolved);
        }
        return resolved;
    } catch (err) {
        console.log("Background stream pre-resolve skipped:", err.message);
        return null;
    }
}

/* =====================================================
   ULTRA-FAST VIDEO INFO + BACKGROUND STREAM WARMUP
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

        // Start pre-resolving direct stream URLs in the background immediately!
        resolveDirectStreams(cleanUrl);

        const cached = getCached(infoCache, cleanUrl);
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
                setCached(infoCache, cleanUrl, payload);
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

        const info = JSON.parse(output);
        const payload = {
            success: true,
            id: info.id || videoId || "",
            title: info.title || "YouTube Video",
            channel: info.uploader || info.channel || "YouTube",
            thumbnail: info.thumbnail || "",
            duration: info.duration || 0,
            url: info.webpage_url || cleanUrl
        };

        setCached(infoCache, cleanUrl, payload);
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
   INSTANT DOWNLOAD ENDPOINT
   Uses pre-resolved stream URL if ready (0s wait) or resolves on-the-fly,
   then pipes directly to browser with Content-Disposition: attachment
   so Chrome's Downloads manager starts immediately!
===================================================== */

app.get("/api/download/direct", async (req, res) => {
    try {
        const rawUrl = String(req.query.url || "").trim();
        const type = String(req.query.type || "video");
        const quality = String(req.query.quality || "720");
        const rawTitle = String(req.query.title || "beatmate-media");

        if (!isYouTubeUrl(rawUrl)) {
            return res.status(400).send("Invalid YouTube URL.");
        }

        const videoId = extractVideoId(rawUrl);
        const cleanUrl = videoId
            ? "https://www.youtube.com/watch?v=" + videoId
            : rawUrl;

        const safeTitle = rawTitle.replace(/[^a-zA-Z0-9_\- ]/g, "").trim() || "beatmate-media";
        const ext = type === "audio" ? "m4a" : "mp4";

        // Send download headers immediately so Chrome starts the download in Downloads right away!
        res.setHeader("Content-Disposition", 'attachment; filename="' + safeTitle + "." + ext + '"');
        res.setHeader("Content-Type", type === "audio" ? "audio/mp4" : "video/mp4");
        res.setHeader("Cache-Control", "no-store");
        if (typeof res.flushHeaders === "function") {
            res.flushHeaders();
        }

        // 1. Check if background pre-resolver already cached the direct CDN stream URL
        const cachedStreams = await resolveDirectStreams(cleanUrl);
        let directCdnUrl = null;

        if (cachedStreams) {
            if (type === "audio") {
                directCdnUrl = cachedStreams.audioM4a;
            } else if (quality === "360") {
                directCdnUrl = cachedStreams.video360;
            } else {
                directCdnUrl = cachedStreams.video720;
            }
        }

        if (directCdnUrl) {
            try {
                const upstream = await fetch(directCdnUrl, {
                    headers: {
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
                    }
                });

                if (upstream.ok && upstream.body) {
                    const contentLength = upstream.headers.get("content-length");
                    if (contentLength && !res.headersSent) {
                        res.setHeader("Content-Length", contentLength);
                    }
                    const { Readable } = require("stream");
                    const nodeStream = Readable.fromWeb(upstream.body);
                    nodeStream.pipe(res);

                    req.on("close", () => {
                        nodeStream.destroy();
                    });
                    return;
                }
            } catch (fetchErr) {
                console.log("CDN proxy fallback to yt-dlp pipe:", fetchErr.message);
            }
        }

        // 2. Fallback: Pipe single-file stream directly via yt-dlp
        let format = "18/best[ext=mp4]/best";
        if (type === "audio") {
            format = "bestaudio[ext=m4a]/bestaudio/best";
        } else if (quality === "360") {
            format = "18/best[height<=360][ext=mp4]/best";
        } else {
            format = "22/18/best[ext=mp4]/best";
        }

        const args = [
            ...getCookieArgs(),
            "--no-playlist",
            "--no-warnings",
            "--no-check-certificates",
            "--no-part",
            "-f", format,
            "-o", "-",
            cleanUrl
        ];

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

        child.on("close", () => {
            if (!res.writableEnded) {
                res.end();
            }
        });
    } catch (error) {
        console.error("DIRECT DOWNLOAD ERROR:", error.message);
        if (!res.writableEnded) {
            res.end();
        }
    }
});

/* =====================================================
   BACKGROUND DOWNLOAD JOBS (FOR 1080P / 480P / MP3)
===================================================== */

const jobs = {};

function createJobId() {
    return Date.now() + "-" + Math.random().toString(36).substring(2, 10);
}

app.post("/api/download/start", async (req, res) => {
    try {
        const url = String(req.body.url || "").trim();
        const type = String(req.body.type || "video");
        const quality = String(req.body.quality || "best");

        if (!isYouTubeUrl(url)) {
            return res.status(400).json({ success: false, error: "Invalid YouTube URL." });
        }

        if (!(await checkExecutable(YTDLP)) || !(await checkExecutable(FFMPEG))) {
            return res.status(503).json({ success: false, error: "yt-dlp or FFmpeg not available." });
        }

        const jobId = createJobId();
        const output = path.join(DOWNLOAD_DIR, jobId + "-%(title)s.%(ext)s");

        let format = "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best";
        if (type === "audio") {
            format = "bestaudio/best";
        } else if (["1080", "720", "480", "360"].includes(quality)) {
            format = "bestvideo[height<=" + quality + "][ext=mp4]+bestaudio[ext=m4a]/best[height<=" + quality + "]";
        }

        const args = [
            ...getCookieArgs(),
            "--no-playlist",
            "--newline",
            "--progress",
            "--no-warnings",
            "--no-check-certificates",
            "--concurrent-fragments", "1",
            "--buffer-size", "16K",
            "--ffmpeg-location", FFMPEG,
            "--postprocessor-args", "ffmpeg:-threads 1",
            "-f", format,
            "-o", output
        ];

        if (type === "audio") {
            const bitrate = ["320", "256", "128"].includes(quality) ? quality + "K" : "192K";
            args.push("-x", "--audio-format", "mp3", "--audio-quality", bitrate);
        } else {
            args.push("--merge-output-format", "mp4");
        }

        args.push(url);

        jobs[jobId] = {
            progress: 0,
            status: "Starting...",
            speed: "",
            finished: false,
            file: null,
            error: null
        };

        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });
        let stderrLog = "";

        child.stdout.on("data", (data) => updateProgress(jobId, data.toString()));
        child.stderr.on("data", (data) => {
            const str = data.toString();
            stderrLog += str;
            updateProgress(jobId, str);
        });

        child.on("close", (code) => {
            const job = jobs[jobId];
            if (!job) return;

            if (code !== 0) {
                job.error = stderrLog.includes("Sign in to confirm")
                    ? "YouTube cookies expired. Please update YT_COOKIES_BASE64 on Render."
                    : "Download failed. Try Instant M4A or 720p/360p.";
                job.status = "Failed";
                job.finished = true;
                return;
            }

            try {
                const files = fs.readdirSync(DOWNLOAD_DIR);
                const fileName = files.find((f) => f.startsWith(jobId + "-"));
                if (!fileName) {
                    job.error = "Downloaded file was not found.";
                    job.status = "Failed";
                    job.finished = true;
                    return;
                }
                job.progress = 100;
                job.status = "Completed";
                job.file = fileName;
                job.finished = true;
            } catch (err) {
                job.error = err.message;
                job.status = "Failed";
                job.finished = true;
            }
        });

        return res.json({ success: true, jobId: jobId });
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message });
    }
});

function updateProgress(jobId, text) {
    const job = jobs[jobId];
    if (!job) return;
    const percentMatch = text.match(/(\d+(?:\.\d+)?)%/);
    if (percentMatch) {
        job.progress = Math.min(99, Math.max(0, Math.round(parseFloat(percentMatch[1]))));
        job.status = "Downloading...";
    }
    const speedMatch = text.match(/\bat\s+([^\s]+)/i);
    if (speedMatch) {
        job.speed = speedMatch[1];
    }
    if (text.toLowerCase().includes("merging")) {
        job.status = "Merging video and audio...";
    }
}

app.get("/api/download/status/:jobId", (req, res) => {
    const job = jobs[req.params.jobId];
    if (!job) {
        return res.status(404).json({ success: false, error: "Job not found." });
    }
    return res.json({ success: true, ...job });
});

app.get("/api/download/file/:jobId", (req, res) => {
    const job = jobs[req.params.jobId];
    if (!job || !job.finished || !job.file) {
        return res.status(404).json({ success: false, error: "File not ready or expired." });
    }

    const filePath = path.join(DOWNLOAD_DIR, job.file);
    if (!fs.existsSync(filePath)) {
        return res.status(404).json({ success: false, error: "File no longer exists on server." });
    }

    const cleanName = job.file.replace(req.params.jobId + "-", "");
    res.download(filePath, cleanName, (err) => {
        if (!err) {
            setTimeout(() => {
                fs.unlink(filePath, () => {});
                delete jobs[req.params.jobId];
            }, 60 * 1000);
        }
    });
});

/* =====================================================
   START SERVER
===================================================== */

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
});
