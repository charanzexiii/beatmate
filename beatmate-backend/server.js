const express = require("express");
const path = require("path");
const fs = require("fs");
const { spawn, execSync } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const IS_WINDOWS = process.platform === "win32";

const YTDLP = IS_WINDOWS ? path.join(ROOT, "bin", "yt-dlp.exe") : "yt-dlp";
const COOKIES_PATH = path.join("/tmp", "cookies.txt");
const POT_SERVER_SCRIPT = "/opt/bgutil-pot/server/build/main.js";

// Start local PO Token generator server on Render (Linux)
if (!IS_WINDOWS && fs.existsSync(POT_SERVER_SCRIPT)) {
    const potProc = spawn("node", [POT_SERVER_SCRIPT], {
        stdio: "ignore",
        detached: true
    });
    potProc.unref();
    console.log("bgutil PO Token server started on http://127.0.0.1:4416");
}

// Decode cookies and enforce Unix LF line endings
if (process.env.YT_COOKIES_BASE64) {
    try {
        const decoded = Buffer.from(process.env.YT_COOKIES_BASE64, "base64")
            .toString("utf8")
            .replace(/\r\n/g, "\n");
        fs.writeFileSync(COOKIES_PATH, decoded, "utf8");
        console.log("YouTube cookies loaded at:", COOKIES_PATH);
    } catch (err) {
        console.error("Cookie decode error:", err.message);
    }
}

function getCookieArgs() {
    return fs.existsSync(COOKIES_PATH) ? ["--cookies", COOKIES_PATH] : [];
}

function getYtExtractorArgs() {
    // Use mweb + web clients with local bgutil PO Token HTTP provider
    return [
        "--extractor-args", "youtube:player_client=mweb,web",
        "--extractor-args", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
        "--remote-components", "ejs:github"
    ];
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
        const h = u.hostname.toLowerCase().replace(/^www\.|^m\./, "");
        return h === "youtube.com" || h === "youtu.be";
    } catch {
        return false;
    }
}

function extractVideoId(value) {
    try {
        const u = new URL(value);
        const h = u.hostname.toLowerCase().replace(/^www\.|^m\./, "");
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
    let ytDlpVersion = "unknown";
    try {
        ytDlpVersion = execSync(`${YTDLP} --version`).toString().trim();
    } catch {}
    res.json({
        success: true,
        cookiesLoaded: fs.existsSync(COOKIES_PATH),
        potServerInstalled: fs.existsSync(POT_SERVER_SCRIPT),
        ytDlpVersion
    });
});

app.get("/api/debug", (req, res) => {
    const testUrl = req.query.url || "https://youtube.com";
    const child = spawn(YTDLP, [
        ...getCookieArgs(),
        ...getYtExtractorArgs(),
        "-v",
        "--simulate",
        testUrl
    ]);
    let out = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (out += d.toString()));
    child.on("close", (code) => {
        res.type("text/plain").send(`Exit code: ${code}\n\n${out}`);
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
   2. FAST DIRECT PIPE DOWNLOAD TO CHROME DOWNLOADS
===================================================== */
app.get("/api/download/direct", (req, res) => {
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

        const args = [
            ...getCookieArgs(),
            ...getYtExtractorArgs(),
            "--no-playlist",
            "--no-warnings",
            "--no-check-certificates",
            "--buffer-size", "64K",
            "-f", format,
            "-o", "-",
            cleanUrl
        ];

        const child = spawn(YTDLP, args, { windowsHide: IS_WINDOWS });

        child.stdout.pipe(res);

        child.stderr.on("data", (data) => {
            console.error("[YT-DLP STREAM]", data.toString().trim());
        });

        req.on("close", () => {
            if (!child.killed) {
                child.kill("SIGKILL");
            }
        });

        child.on("close", (code) => {
            if (code !== 0) {
                console.error("yt-dlp stream exited with code:", code);
            }
            if (!res.writableEnded) {
                res.end();
            }
        });
    } catch (err) {
        console.error("DOWNLOAD ERROR:", err.message);
        if (!res.writableEnded) {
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
