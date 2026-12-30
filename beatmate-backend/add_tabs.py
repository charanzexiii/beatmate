from pathlib import Path

server, page = Path("server.js"), Path("public/index.html")
if not server.exists() or not page.exists():
    raise SystemExit("Run this inside the beatmate-backend folder.")
s = server.read_text(encoding="utf-8-sig")
h = page.read_text(encoding="utf-8-sig")
if 'id="formats"' in h:
    raise SystemExit("Tabs were already added.")

def swap(old, new):
    global s
    if old not in s:
        raise SystemExit("server.js differs from expected, nothing changed: " + old)
    s = s.replace(old, new, 1)

swap('"192K"', '["320", "256", "128"].includes(quality) ? quality + "K" : "192K"')
swap('"--merge-output-format",', '"-S",\n                    "res,vcodec:h264,acodec:m4a",\n\n                    "--merge-output-format",')

block = """
<style>
#formats{grid-column:1/-1;margin-top:20px;background:#fff;color:#222;border:1px solid #ddd;border-radius:6px;overflow:hidden;text-align:left}
#formats .tabs{display:flex;background:#f7f7f7;border-bottom:1px solid #ddd}
#formats button{width:auto;margin:0;border:0;cursor:pointer;font:600 15px sans-serif}
#formats .tabs button{background:none;color:#555;padding:14px 24px;border-radius:0}
#formats .tabs button[aria-selected="true"]{background:#fff;color:#c4093f}
#formats table{width:100%;border-collapse:collapse}
#formats th,#formats td{border-top:1px solid #eee;padding:12px}
#formats td button{background:#2e7d32;color:#fff;padding:9px 18px;border-radius:4px}
</style>
<script>
(function () {
    const rows = {
        audio: [["MP3 - 320kbps", "320"], ["MP3 - 256kbps", "256"], ["MP3 - 128kbps", "128"]],
        video: [["MP4 - up to 1080p", "1080"], ["MP4 - up to 720p", "720"], ["MP4 - up to 480p", "480"], ["MP4 - up to 360p", "360"]]
    };
    const box = document.createElement("div");
    box.id = "formats";
    box.innerHTML = '<div class="tabs" role="tablist"><button type="button" role="tab" data-t="audio">Audio</button>' +
        '<button type="button" role="tab" data-t="video">Video</button></div>' +
        '<table><thead><tr><th>File type</th><th>Action</th></tr></thead><tbody></tbody></table>';
    videoBox.appendChild(box);
    [typeInput, qualityInput].forEach(el => (el.closest(".field, .form-group, .option") || el).style.display = "none");
    downloadButton.style.display = "none";

    function show(type) {
        box.querySelectorAll(".tabs button").forEach(b => b.setAttribute("aria-selected", b.dataset.t === type));
        const body = box.querySelector("tbody");
        body.textContent = "";
        rows[type].forEach(([label, quality]) => {
            const tr = body.insertRow();
            tr.insertCell().textContent = label;
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = "Download";
            button.onclick = () => {
                const text = progressStatus.textContent;
                if (downloadButton.disabled && text !== "Download complete!" && text !== "Download failed") return;
                typeInput.value = type;
                qualityInput.add(new Option(quality, quality));
                qualityInput.value = quality;
                downloadButton.disabled = false;
                downloadButton.click();
            };
            tr.insertCell().appendChild(button);
        });
    }
    box.querySelectorAll(".tabs button").forEach(b => b.onclick = () => show(b.dataset.t));
    show("audio");
})();
</script>
"""
if "</body>" not in h:
    raise SystemExit("index.html has no </body>, nothing changed.")
i = h.rindex("</body>")
page.write_text(h[:i] + block + h[i:], encoding="utf-8")
server.write_text(s, encoding="utf-8")
print("Done. Restart with: npm start")
