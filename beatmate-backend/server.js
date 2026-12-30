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
   IMMEDIATE STREAMING DOWNLOAD (SINGLE-FILE STREAMS ONLY)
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

        let format = "18/best[ext=mp4]/best";
        if (type === "audio") {
            format = "bestaudio[ext=m4a]/bestaudio/best";
        } else if (quality === "360") {
            format = "18/best[height<=360][ext=mp4]/best[ext=mp4]/best";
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
            url
        ];

        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });

        let headersSent = false;
        let stderrOutput = "";

        child.stdout.on("data", (chunk) => {
            if (!headersSent) {
                headersSent = true;
                res.setHeader("Content-Disposition", 'attachment; filename="' + safeTitle + "." + ext + '"');
                res.setHeader("Content-Type", type === "audio" ? "audio/mp4" : "video/mp4");
                res.setHeader("Cache-Control", "no-store");
            }
            res.write(chunk);
        });

        child.stderr.on("data", (data) => {
            const msg = data.toString().trim();
            stderrOutput += msg + "\n";
            console.log("[DIRECT STREAM]", msg);
        });

        child.on("close", (code) => {
            if (!headersSent) {
                console.error("DIRECT STREAM FAILED BEFORE DATA:", stderrOutput);
                return res.status(500).send("Download failed: " + (stderrOutput.trim() || "YouTube blocked stream or cookies expired."));
            }
            res.end();
        });

        req.on("close", () => {
            if (!child.killed) {
                child.kill("SIGKILL");
            }
        });

        child.on("error", (err) => {
            console.error("DIRECT STREAM ERROR:", err.message);
            if (!headersSent) {
                res.status(500).send("Stream failed: " + err.message);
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

        console.log("DOWNLOAD REQUEST:", url, "TYPE:", type, "QUALITY:", quality);

        if (!isYouTubeUrl(url)) {
            return res.status(400).json({ success: false, error: "Invalid YouTube URL." });
        }

        if (type !== "video" && type !== "audio") {
            return res.status(400).json({ success: false, error: "Invalid download type." });
        }

        if (!(await checkExecutable(YTDLP))) {
            return res.status(503).json({ success: false, error: "yt-dlp is not available on the server." });
        }

        if (!(await checkExecutable(FFMPEG))) {
            return res.status(503).json({ success: false, error: "FFmpeg is not available on the server." });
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

        child.on("error", (err) => {
            if (!jobs[jobId]) return;
            jobs[jobId].error = err.message;
            jobs[jobId].status = "Failed";
            jobs[jobId].finished = true;
        });

        child.on("close", (code) => {
            const job = jobs[jobId];
            if (!job) return;

            if (code !== 0) {
                console.error("YT-DLP JOB FAILED:", stderrLog);
                job.error = stderrLog.includes("Sign in to confirm")
                    ? "YouTube cookies expired. Please update YT_COOKIES_BASE64 on Render."
                    : "yt-dlp failed (code " + code + "). Try 720p or Audio M4A.";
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
