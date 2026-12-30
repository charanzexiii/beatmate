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

// Render filesystem is temporary.
// /tmp is appropriate for downloaded files.
const DOWNLOAD_DIR = path.join(
    "/tmp",
    "beatmate-downloads"
);

/* =====================================================
   PLATFORM
===================================================== */

const IS_WINDOWS = process.platform === "win32";

/* =====================================================
   EXECUTABLE PATHS
===================================================== */

/*
    Windows:
      bin/yt-dlp.exe
      bin/ffmpeg.exe

    Render/Linux:
      yt-dlp is installed using pip
      ffmpeg is copied into ./bin/ffmpeg
*/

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
    fs.mkdirSync(DOWNLOAD_DIR, {
        recursive: true
    });
} catch (error) {
    console.error(
        "Could not create download directory:",
        error.message
    );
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
        console.error(
            "Failed to decode YT_COOKIES_BASE64:",
            error.message
        );
    }
}

function getCookieArgs() {
    return fs.existsSync(COOKIES_PATH)
        ? ["--cookies", COOKIES_PATH]
        : [];
}

/* =====================================================
   MIDDLEWARE
===================================================== */

app.use((req, res, next) => {
    res.header(
        "Access-Control-Allow-Origin",
        "*"
    );

    res.header(
        "Access-Control-Allow-Methods",
        "GET,POST,OPTIONS"
    );

    res.header(
        "Access-Control-Allow-Headers",
        "Content-Type"
    );

    if (req.method === "OPTIONS") {
        return res.sendStatus(200);
    }

    next();
});

app.use(
    express.json({
        limit: "1mb"
    })
);

app.use(
    express.urlencoded({
        extended: true
    })
);

/* =====================================================
   LOGGER
===================================================== */

app.use((req, res, next) => {
    console.log(
        `[${new Date().toISOString()}] ${req.method} ${req.url}`
    );

    next();
});

/* =====================================================
   STATIC FRONTEND
===================================================== */

if (fs.existsSync(PUBLIC_DIR)) {
    app.use(
        express.static(PUBLIC_DIR)
    );
}

/* =====================================================
   YOUTUBE URL VALIDATION
===================================================== */

function isYouTubeUrl(value) {
    try {
        const url = new URL(value);

        const host =
            url.hostname
                .toLowerCase()
                .replace(/^www\./, "");

        return (
            host === "youtube.com" ||
            host === "m.youtube.com" ||
            host === "youtu.be"
        );
    } catch {
        return false;
    }
}

/* =====================================================
   EXECUTABLE CHECK
===================================================== */

function checkExecutable(command) {
    return new Promise((resolve) => {
        let finished = false;

        const child = spawn(
            command,
            [command === FFMPEG ? "-version" : "--version"],
            {
                windowsHide: IS_WINDOWS
            }
        );

        const finish = (result) => {
            if (finished) {
                return;
            }

            finished = true;
            resolve(result);
        };

        child.on("error", () => {
            finish(false);
        });

        child.on("close", (code) => {
            finish(code === 0);
        });
    });
}

/* =====================================================
   GET YT-DLP VERSION
===================================================== */

function getYtDlpVersion() {
    return new Promise((resolve) => {
        let output = "";
        let finished = false;

        const child = spawn(
            YTDLP,
            ["--version"],
            {
                windowsHide: IS_WINDOWS
            }
        );

        child.stdout.on("data", (data) => {
            output += data.toString();
        });

        const finish = (value) => {
            if (finished) {
                return;
            }

            finished = true;
            resolve(value);
        };

        child.on("error", () => {
            finish(null);
        });

        child.on("close", (code) => {
            if (code === 0) {
                finish(output.trim() || null);
            } else {
                finish(null);
            }
        });
    });
}

/* =====================================================
   GET FFMPEG VERSION
===================================================== */

function getFfmpegVersion() {
    return new Promise((resolve) => {
        let output = "";
        let finished = false;

        const child = spawn(
            FFMPEG,
            ["-version"],
            {
                windowsHide: IS_WINDOWS
            }
        );

        child.stdout.on("data", (data) => {
            output += data.toString();
        });

        const finish = (value) => {
            if (finished) {
                return;
            }

            finished = true;
            resolve(value);
        };

        child.on("error", () => {
            finish(null);
        });

        child.on("close", (code) => {
            if (code === 0) {
                const firstLine =
                    output
                        .trim()
                        .split("\n")[0];

                finish(firstLine || null);
            } else {
                finish(null);
            }
        });
    });
}

/* =====================================================
   RUN YT-DLP
===================================================== */

function runYtDlp(args) {
    return new Promise(
        (resolve, reject) => {

            const child = spawn(
                YTDLP,
                args,
                {
                    windowsHide: IS_WINDOWS
                }
            );

            let stdout = "";
            let stderr = "";

            child.stdout.on(
                "data",
                (data) => {
                    stdout += data.toString();
                }
            );

            child.stderr.on(
                "data",
                (data) => {
                    stderr += data.toString();
                }
            );

            child.on(
                "error",
                (error) => {
                    reject(error);
                }
            );

            child.on(
                "close",
                (code) => {

                    if (code === 0) {
                        resolve(stdout);
                        return;
                    }

                    reject(
                        new Error(
                            stderr.trim() ||
                            `yt-dlp exited with code ${code}`
                        )
                    );
                }
            );
        }
    );
}

/* =====================================================
   TEST API
===================================================== */

app.get(
    "/api/test",
    (req, res) => {

        res.json({
            success: true,
            message: "BEATMATE API is working",
            platform: process.platform,
            nodeVersion: process.version,
            port: PORT,
            cookiesLoaded: fs.existsSync(COOKIES_PATH)
        });
    }
);

/* =====================================================
   HEALTH API
===================================================== */

app.get(
    "/api/health",
    async (req, res) => {

        try {

            const ytDlpExists =
                await checkExecutable(YTDLP);

            const ffmpegExists =
                await checkExecutable(FFMPEG);

            let ytDlpVersion = null;
            let ffmpegVersion = null;

            if (ytDlpExists) {
                ytDlpVersion =
                    await getYtDlpVersion();
            }

            if (ffmpegExists) {
                ffmpegVersion =
                    await getFfmpegVersion();
            }

            return res.json({

                success: true,

                server: true,

                platform:
                    process.platform,

                nodeVersion:
                    process.version,

                ytDlp:
                    ytDlpExists,

                ytDlpVersion:
                    ytDlpVersion,

                ffmpeg:
                    ffmpegExists,

                ffmpegVersion:
                    ffmpegVersion,

                cookiesLoaded:
fs.existsSync(COOKIES_PATH),
downloadDirectory:
DOWNLOAD_DIR
});
} catch (error) {
console.error(
"HEALTH ERROR:",
error.message
);
return res.status(500).json({
success: false,
server: true,
ytDlp: false,
ffmpeg: false,
error:
error.message
});
}
}
);
/* =====================================================
VIDEO INFO
===================================================== */
app.post(
"/api/info",
async (req, res) => {
try {
const url =
String(
req.body.url || ""
).trim();
console.log(
"INFO REQUEST:",
url
);
/* -----------------------------
Validate URL
----------------------------- */
if (!isYouTubeUrl(url)) {
return res.status(400).json({
success: false,
error:
"Please enter a valid YouTube URL."
});
}
/* -----------------------------
Check yt-dlp
----------------------------- */
const ytDlpAvailable =
await checkExecutable(YTDLP);
if (!ytDlpAvailable) {
return res.status(503).json({
success: false,
error:
"yt-dlp is not available on the server."
});
}
/* -----------------------------
Get information
----------------------------- */
const output =
await runYtDlp([
...getCookieArgs(),
"--dump-single-json",
"--no-playlist",
"--skip-download",
"--no-warnings",
"--no-check-certificates",
url
]);
if (!output.trim()) {
throw new Error(
"yt-dlp returned empty information."
);
}
let info;
try {
info =
JSON.parse(
output
);
} catch {
throw new Error(
"Could not parse yt-dlp response."
);
}
return res.json({
success: true,
id:
info.id || "",
title:
info.title ||
"YouTube Video",
channel:
info.uploader ||
info.channel ||
"YouTube",
thumbnail:
info.thumbnail ||
"",
duration:
info.duration ||
0,
url:
info.webpage_url ||
url
});
} catch (error) {
console.error(
"INFO ERROR:",
error.message
);
const message =
error.message || "";
/* -----------------------------
YouTube bot detection
----------------------------- */
if (
message.includes(
"Sign in to confirm"
) ||
message.includes(
"not a bot"
)
) {
return res.status(403).json({
success: false,
error:
"YouTube is currently requiring verification for this request. Please refresh your YT_COOKIES_BASE64 or try another video later."
});
}
return res.status(500).json({
success: false,
error:
message ||
"Unable to get video information."
});
}
}
);
/* =====================================================
DOWNLOAD JOBS
===================================================== */
const jobs = {};
/* =====================================================
GENERATE JOB ID
===================================================== */
function createJobId() {
return (
Date.now() +
"-" +
Math.random()
.toString(36)
.substring(2, 10)
);
}
/* =====================================================
START DOWNLOAD
===================================================== */
app.post(
"/api/download/start",
async (req, res) => {
try {
const url =
String(
req.body.url || ""
).trim();
const type =
String(
req.body.type || "video"
);
const quality =
String(
req.body.quality || "best"
);
console.log(
"DOWNLOAD REQUEST"
);
console.log("URL:", url, "TYPE:", type, "QUALITY:", quality);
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
const output = path.join(DOWNLOAD_DIR, ${jobId}-%(title)s.%(ext)s);
let format = "bestvideo*+bestaudio/best";
if (type === "audio") {
format = "bestaudio/best";
} else if (["1080", "720", "480", "360"].includes(quality)) {
format = bestvideo[height<=${quality}]+bestaudio/best;
}
const args = [
...getCookieArgs(),
"--no-playlist",
"--newline",
"--progress",
"--no-warnings",
"--no-check-certificates",
"--ffmpeg-location", FFMPEG,
"-f", format,
"-o", output
];
if (type === "audio") {
args.push(
"-x",
"--audio-format", "mp3",
"--audio-quality", ["320", "256", "128"].includes(quality) ? ${quality}K : "192K"
);
} else {
args.push(
"-S", "res,vcodec:h264,acodec:m4a",
"--merge-output-format", "mp4"
);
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
child.stdout.on("data", (data) => updateProgress(jobId, data.toString()));
child.stderr.on("data", (data) => updateProgress(jobId, data.toString()));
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
job.error = "yt-dlp download failed. YouTube may be requiring fresh cookies.";
job.status = "Failed";
job.finished = true;
return;
}
try {
const files = fs.readdirSync(DOWNLOAD_DIR);
const fileName = files.find((f) => f.startsWith(${jobId}-));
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
return res.json({ success: true, jobId });
} catch (error) {
return res.status(500).json({ success: false, error: error.message });
}
}
);
/* =====================================================
UPDATE PROGRESS
===================================================== */
function updateProgress(jobId, text) {
const job = jobs[jobId];
if (!job) return;
const percentMatch = text.match(/(\d+(?:.\d+)?)%/);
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
/* =====================================================
DOWNLOAD STATUS & FILE DELIVERY
===================================================== */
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
const cleanName = job.file.replace(${req.params.jobId}-, "");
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
console.log(Server running on port ${PORT});
});
