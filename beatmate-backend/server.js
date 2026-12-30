const express = require("express");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { randomUUID } = require("crypto");
const { spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const IS_WINDOWS = process.platform === "win32";

const YTDLP = IS_WINDOWS ? path.join(ROOT, "bin", "yt-dlp.exe") : "yt-dlp";
const COOKIES_PATH = path.join("/tmp", "cookies.txt");

if (process.env.YT_COOKIES_BASE64) {
    try {
        const decoded = Buffer.from(process.env.YT_COOKIES_BASE64, "base64").toString("utf8");
        fs.writeFileSync(COOKIES_PATH, decoded);
        console.log("YouTube cookies loaded at:", COOKIES_PATH);
    } catch (err) {
        console.error("Cookie decode error:", err.message);
    }
}

function getCookieArgs() {
    return fs.existsSync(COOKIES_PATH) ? ["--cookies", COOKIES_PATH] : [];
}

app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type");
    if (req.method === "OPTIONS") return res.sendStatus(200);
    next();
});

app.use(express.json({ limit: "1mb" }));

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

function isYouTubeUrl(value) {
    try {
        const u = new URL(value);
        const h = u.hostname.toLowerCase().replace(/^www\./, "");
        return h === "youtube.com" || h === "https://youtube.com" || h === "youtu.be";
    } catch {
        return false;
    }
}

function extractVideoId(value) {
    try {
        const u = new URL(value);
        const h = u.hostname.toLowerCase().replace(/^www\./, "");
        if (h === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
        if (u.pathname.startsWith("/shorts/")) return u.pathname.split("/")[2] || null;
        return u.searchParams.get("v") || null;
    } catch {
        return null;
    }
}

function buildWatchUrl(videoId, fallbackUrl) {
    if (!videoId) return fallbackUrl;
    const u = new URL("/watch", "https://youtube.com");
    u.searchParams.set("v", videoId);
    return u.toString();
}

app.get("/api/test", (req, res) => {
    res.json({
        success: true,
        cookiesLoaded: fs.existsSync(COOKIES_PATH)
    });
});

/* =====================================================
   1. ULTRA-FAST VIDEO INFO (~150ms)
===================================================== */
app.post("/api/info", async (req, res) => {
    try {
        const rawUrl = String(req.body.url || "").trim();
        if (!isYouTubeUrl(rawUrl)) {
            return res.status(400).json({ success: false, error: "Invalid YouTube URL." });
        }

        const videoId = extractVideoId(rawUrl);
        const cleanUrl = buildWatchUrl(videoId, rawUrl);

        const oembed = new URL("/oembed", "https://youtube.com");
        oembed.searchParams.set("url", cleanUrl);
        oembed.searchParams.set("format", "json");

        const oembedRes = await fetch(oembed.toString());

        if (oembedRes.ok) {
            const data = await oembedRes.json();
            return res.json({
                success: true,
                id: videoId || "",
                title: data.title || "YouTube Video",
                channel: data.author_name || "YouTube",
                thumbnail: data.thumbnail_url || "",
                url: cleanUrl
            });
        }

        return res.status(404).json({ success: false, error: "Video not found or private." });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

/* =====================================================
   2. DOWNLOAD JOBS (start -> status -> file)
===================================================== */
const jobs = new Map();
const FFMPEG = path.join(ROOT, "bin", IS_WINDOWS ? "ffmpeg.exe" : "ffmpeg");

function removeJob(id) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    fs.rm(job.dir, { recursive: true, force: true }, () => {});
}

app.post("/api/download/start", (req, res) => {
    const rawUrl = String(req.body.url || "").trim();
    const type = req.body.type === "audio" ? "audio" : "video";
    const quality = String(req.body.quality || "");

    if (!isYouTubeUrl(rawUrl)) {
        return res.status(400).json({ success: false, error: "Invalid YouTube URL." });
    }

    const id = randomUUID();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "beatmate-"));
    const job = { dir, progress: 0, status: "Starting...", speed: "", finished: false, error: null, file: null };
    jobs.set(id, job);

    const args = [...getCookieArgs(), "--no-playlist", "--newline", "--progress", "--windows-filenames",
        "-o", path.join(dir, "%(title).150B.%(ext)s")];
    if (fs.existsSync(FFMPEG)) args.push("--ffmpeg-location", FFMPEG);

    if (type === "audio") {
        const bitrate = ["320", "256", "128"].includes(quality) ? quality : "192";
        args.push("-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", bitrate + "K");
    } else {
        const height = ["1080", "720", "480", "360"].includes(quality) ? quality : "720";
        // Prefer H.264 + AAC so the MP4 plays everywhere
        args.push("-f", "bv*+ba/b", "-S", "res:" + height + ",vcodec:h264,acodec:m4a", "--merge-output-format", "mp4");
    }
    args.push(buildWatchUrl(extractVideoId(rawUrl), rawUrl));

    let lastError = "";
    const fail = (message) => {
        job.error = message;
        job.status = "Failed";
        job.finished = true;
        setTimeout(() => removeJob(id), 10 * 60 * 1000).unref();
    };

    const child = spawn(YTDLP, args, { windowsHide: true });

    child.stdout.on("data", (data) => {
        const text = data.toString();
        const percent = [...text.matchAll(/(\d+(?:\.\d+)?)%/g)].pop();
        if (percent) {
            job.progress = Math.min(99, Math.round(Number(percent[1])));
            job.status = "Downloading...";
        }
        const speed = text.match(/\bat\s+(\S+\/s)/);
        if (speed) job.speed = speed[1];
        if (/\[(Merger|ExtractAudio)\]/.test(text)) {
            job.status = "Converting...";
            job.speed = "";
        }
    });

    child.stderr.on("data", (data) => {
        const text = data.toString();
        console.error("[YT-DLP]", text.trim());
        const line = text.split("\n").find((l) => l.startsWith("ERROR:"));
        if (line) lastError = line.trim();
    });

    child.on("error", (err) => fail("Could not run yt-dlp: " + err.message));

    child.on("close", (code) => {
        if (job.finished) return;
        if (code !== 0) return fail(lastError || "yt-dlp download failed.");
        const wanted = type === "audio" ? ".mp3" : ".mp4";
        const file = fs.readdirSync(dir).find((f) => f.endsWith(wanted));
        if (!file) return fail("Converted file not found. Check that FFmpeg is installed.");
        Object.assign(job, { file, progress: 100, status: "Completed", finished: true });
        setTimeout(() => removeJob(id), 30 * 60 * 1000).unref();
    });

    res.json({ success: true, jobId: id });
});

app.get("/api/download/status/:jobId", (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) return res.status(404).json({ success: false, error: "Download job not found." });
    const { progress, status, speed, finished, error } = job;
    res.json({ success: true, progress, status, speed, finished, error });
});

app.get("/api/download/file/:jobId", (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job || !job.file) return res.status(404).send("File not available.");
    res.download(path.join(job.dir, job.file), job.file, () => removeJob(req.params.jobId));
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
});
