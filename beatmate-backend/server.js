const express = require("express");
const path = require("path");
const fs = require("fs");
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
   2. INSTANT STREAMING DOWNLOAD
===================================================== */
const LOCAL_FFMPEG = path.join(ROOT, "bin", IS_WINDOWS ? "ffmpeg.exe" : "ffmpeg");
const FFMPEG = fs.existsSync(LOCAL_FFMPEG) ? LOCAL_FFMPEG : "ffmpeg";

app.get("/api/download/direct", (req, res) => {
    const rawUrl = String(req.query.url || "").trim();
    const type = req.query.type === "audio" ? "audio" : "video";
    const quality = String(req.query.quality || "");

    if (!isYouTubeUrl(rawUrl)) return res.status(400).send("Invalid YouTube URL.");

    const title = String(req.query.title || "").replace(/[\\/:*?"<>|\r\n]/g, "").trim().slice(0, 120) || "beatmate-media";

    // Send headers now so the browser lists the download immediately
    res.attachment(title + (type === "audio" ? ".mp3" : ".mp4"));
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const args = [...getCookieArgs(), "--no-playlist", "--no-warnings", "-o", "-"];
    if (FFMPEG === LOCAL_FFMPEG) args.push("--ffmpeg-location", FFMPEG);

    if (type === "audio") {
        args.push("-f", "bestaudio/best");
    } else {
        const height = ["1080", "720", "480", "360"].includes(quality) ? quality : "720";
        args.push("-f", "bv*+ba/b", "-S", "res:" + height + ",vcodec:h264,acodec:m4a",
            "--downloader", "ffmpeg",
            "--downloader-args", "ffmpeg_o:-c copy -f mp4 -movflags frag_keyframe+empty_moov+default_base_moof");
    }
    args.push(buildWatchUrl(extractVideoId(rawUrl), rawUrl));

    // Own process group on Linux, so cancelling also stops yt-dlp's FFmpeg child
    const options = { windowsHide: true, detached: !IS_WINDOWS };
    const children = [spawn(YTDLP, args, options)];

    if (type === "audio") {
        const bitrate = ["320", "256", "128"].includes(quality) ? quality : "192";
        const ffmpeg = spawn(FFMPEG, ["-loglevel", "error", "-i", "pipe:0", "-vn",
            "-b:a", bitrate + "k", "-f", "mp3", "pipe:1"], options);
        children[0].stdout.pipe(ffmpeg.stdin);
        ffmpeg.stdin.on("error", () => {});
        children.push(ffmpeg);
    }

    children[children.length - 1].stdout.pipe(res, { end: false });

    const stop = () => children.forEach((child) => {
        try {
            if (IS_WINDOWS) child.kill("SIGKILL");
            else process.kill(-child.pid, "SIGKILL");
        } catch {}
    });

    let running = children.length;
    let failed = false;
    // Abort the connection on failure so Chrome shows "Failed", not a broken file
    const fail = () => {
        failed = true;
        stop();
        res.destroy();
    };

    children.forEach((child) => {
        child.stderr.on("data", (data) => console.error("[DOWNLOAD]", data.toString().trim()));
        child.on("error", (err) => {
            console.error("SPAWN ERROR:", err.message);
            fail();
        });
        child.on("close", (code) => {
            if (code !== 0) return fail();
            if (--running === 0 && !failed) res.end();
        });
    });

    res.on("close", () => {
        if (!res.writableFinished) stop();
    });
});

app.listen(PORT, "0.0.0.0", () => {
    console.log("Server running on port " + PORT);
});
