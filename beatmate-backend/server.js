const express = require("express");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");
const { Readable } = require("stream");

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
    const u = new URL("https://" + "https://youtube.com" + "/watch");
    u.searchParams.set("v", videoId);
    return u.toString();
}

function runYtDlp(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.stderr.on("data", (d) => (stderr += d.toString()));
        child.on("error", reject);
        child.on("close", (code) => {
            if (code === 0) return resolve(stdout.trim());
            reject(new Error(stderr.trim() || "yt-dlp failed with code " + code));
        });
    });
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

        const oembed = new URL("https://" + "https://youtube.com" + "/oembed");
        oembed.searchParams.set("url", cleanUrl);
        oembed.searchParams.set("format", "json");

        const oembedRes = await fetch(oembed.toString());

        if (oembedRes.ok) {
            const data = await oembedRes.json();
            const thumb = videoId
                ? "https://" + "https://ytimg.com" + "/vi/" + videoId + "/hqdefault.jpg"
                : (data.thumbnail_url || "");
            return res.json({
                success: true,
                id: videoId || "",
                title: data.title || "YouTube Video",
                channel: data.author_name || "YouTube",
                thumbnail: thumb,
                url: cleanUrl
            });
        }

        return res.status(404).json({ success: false, error: "Video not found or private." });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

/* =====================================================
   2. IMMEDIATE HEADER-FLUSH DOWNLOAD TO CHROME DOWNLOADS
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
        const cleanUrl = buildWatchUrl(videoId, rawUrl);
        const safeTitle = rawTitle.replace(/[^a-zA-Z0-9_\- ]/g, "").trim() || "beatmate-media";
        const ext = type === "audio" ? "m4a" : "mp4";

        // Flush attachment headers immediately so Chrome opens the Downloads bar right away
        res.setHeader("Content-Disposition", 'attachment; filename="' + safeTitle + "." + ext + '"');
        res.setHeader("Content-Type", type === "audio" ? "audio/mp4" : "video/mp4");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();

        let format = "18/best[ext=mp4]/best";
        if (type === "audio") {
            format = "bestaudio[ext=m4a]/bestaudio/best";
        } else if (quality === "360") {
            format = "18/best[height<=360][ext=mp4]/best";
        } else {
            format = "22/18/best[ext=mp4]/best";
        }

        const directUrl = await runYtDlp([
            ...getCookieArgs(),
            "-g",
            "--no-playlist",
            "--no-warnings",
            "--no-check-certificates",
            "-f", format,
            cleanUrl
        ]);

        const streamUrl = directUrl.split("\n")[0].trim();
        if (!streamUrl) {
            return res.end();
        }

        const upstream = await fetch(streamUrl, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
            }
        });

        if (!upstream.ok || !upstream.body) {
            return res.end();
        }

        const stream = Readable.fromWeb(upstream.body);
        stream.pipe(res);

        req.on("close", () => stream.destroy());
    } catch (err) {
        console.error("DOWNLOAD ERROR:", err.message);
        if (!res.headersSent) {
            res.status(500).send("Download failed: " + err.message);
        } else {
            res.end();
        }
    }
});

app.post("/api/download/start", (req, res) => {
    res.status(400).json({
        success: false,
        error: "Please refresh the page (clear browser cache) to use the new instant downloader."
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
});
