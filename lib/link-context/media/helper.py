"""Media helper for Pi's pull_link tool, run in the tool's own virtualenv.

One command per call: `python -I helper.py <command>`, a JSON request on
stdin, a JSON reply on stdout. Errors are a JSON reply with an "error" key and
exit code 1, so the caller never has to parse a traceback.

Commands: info, captions, download, asr, compose, ffmpeg.
"""
import json
import os
import re
import shutil
import sys
from urllib.parse import urlsplit

PREFERRED_LANGS = ["en", "en-US", "en-GB", "en-orig"]


def emit(value, code=0):
    sys.stdout.write(json.dumps(value, ensure_ascii=False))
    sys.stdout.flush()
    sys.exit(code)


def ffmpeg_path():
    """The system ffmpeg first, the bundled static build when there is none.

    The static build crashes on network input on some glibc hosts (its DNS
    lookup), and yt-dlp gives ffmpeg URLs when it cuts clips. Frame stamps are
    drawn with Pillow, so no ffmpeg filter that a system build may lack is used.
    """
    found = shutil.which("ffmpeg")
    if found:
        return found
    import imageio_ffmpeg

    return imageio_ffmpeg.get_ffmpeg_exe()


class QuietLogger:
    """yt-dlp writes progress to stdout otherwise, which would corrupt the reply."""

    def __init__(self):
        self.warnings = []

    def debug(self, msg):
        # yt-dlp says why it skipped a file too large for max_filesize only on its info channel.
        if "max-filesize" in str(msg):
            self.warnings.append(str(msg).strip())

    def info(self, msg):
        pass

    def warning(self, msg):
        self.warnings.append(str(msg))

    def error(self, msg):
        self.warnings.append(str(msg))


def ydl_options(req, logger, extra=None):
    opts = {
        "quiet": True,
        "no_warnings": False,
        "noprogress": True,
        "logger": logger,
        "socket_timeout": 30,
        # A shared watch link often carries &list=; read the one video, never the playlist.
        "noplaylist": True,
        "playlist_items": "1",
        "ffmpeg_location": ffmpeg_path(),
        "js_runtimes": {"node": {"path": req["node"]}} if req.get("node") else {"deno": {}},
    }
    if req.get("serverHome"):
        opts["extractor_args"] = {"youtubepot-bgutilscript": {"server_home": [req["serverHome"]]}}
    if req.get("proxy"):
        opts["proxy"] = req["proxy"]
    if req.get("cookies"):
        # A private copy that the caller (run.ts) made and removes; yt-dlp writes the jar back to it.
        opts["cookiefile"] = req["cookies"]
    if extra:
        opts.update(extra)
    return opts


def comment_list(info, limit):
    out = []
    for c in (info.get("comments") or [])[:limit]:
        out.append({
            "id": c.get("id"),
            "parent": c.get("parent"),
            "author": c.get("author"),
            "text": c.get("text"),
            "likes": c.get("like_count"),
            "timestamp": c.get("timestamp"),
            "pinned": c.get("is_pinned"),
        })
    return out


def cmd_info(req):
    import yt_dlp

    logger = QuietLogger()
    limit = int(req.get("comments") or 0)
    extra = {"skip_download": True}
    if limit > 0:
        extra["getcomments"] = True
        args = extra.setdefault("extractor_args", {})
        args["youtube"] = {"max_comments": [str(limit), "", "", "3"], "comment_sort": ["top"]}
    opts = ydl_options(req, logger)
    if "extractor_args" in extra:
        opts.setdefault("extractor_args", {}).update(extra.pop("extractor_args"))
    opts.update(extra)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(req["url"], download=False)
    if info.get("_type") == "playlist" and info.get("entries"):
        entries = [e for e in info["entries"] if e]
        info = entries[0] if entries else info
    keep = ["id", "title", "uploader", "channel", "uploader_id", "upload_date", "timestamp", "duration",
            "view_count", "like_count", "comment_count", "description", "webpage_url", "extractor_key",
            "chapters", "live_status", "thumbnail", "width", "height"]
    reply = {key: info.get(key) for key in keep if info.get(key) is not None}
    reply["subtitles"] = sorted((info.get("subtitles") or {}).keys())
    reply["automatic_captions"] = sorted((info.get("automatic_captions") or {}).keys())[:200]
    reply["has_video"] = any((f.get("vcodec") or "none") != "none" for f in info.get("formats") or [])
    if limit > 0:
        reply["comments"] = comment_list(info, limit)
    reply["warnings"] = logger.warnings[-5:]
    return reply


def pick_transcript(listing):
    """Manual English, generated English, then the video's own language."""
    for finder in ("find_manually_created_transcript", "find_generated_transcript"):
        try:
            return getattr(listing, finder)(PREFERRED_LANGS)
        except Exception:
            continue
    items = list(listing)
    manual = [t for t in items if not t.is_generated]
    return (manual or items or [None])[0]


def transcript_api(req):
    from youtube_transcript_api import YouTubeTranscriptApi

    kwargs = {}
    if req.get("proxy"):
        from youtube_transcript_api.proxies import GenericProxyConfig

        kwargs["proxy_config"] = GenericProxyConfig(http_url=req["proxy"], https_url=req["proxy"])
    api = YouTubeTranscriptApi(**kwargs)
    chosen = pick_transcript(api.list(req["videoId"]))
    if chosen is None:
        return None
    fetched = chosen.fetch()
    segments = [{"start": s.start, "end": s.start + s.duration, "text": s.text} for s in fetched.snippets]
    kind = "generated" if chosen.is_generated else "manual"
    return {"source": f"youtube captions ({kind})", "language": chosen.language_code, "segments": segments}


def parse_json3(text):
    data = json.loads(text)
    out = []
    for event in data.get("events") or []:
        segs = event.get("segs")
        if not segs:
            continue
        line = "".join(s.get("utf8", "") for s in segs).strip()
        if not line or line == "\n":
            continue
        start = (event.get("tStartMs") or 0) / 1000
        out.append({"start": start, "end": start + (event.get("dDurationMs") or 0) / 1000, "text": line})
    return out


TIME = re.compile(r"(?:(\d+):)?(\d+):(\d+)[.,](\d+)\s+-->\s+(?:(\d+):)?(\d+):(\d+)[.,](\d+)")


RECENT_LINES = 3


def parse_vtt(text):
    """WebVTT and SRT, with the rolling repeats of auto-captions removed.

    Auto-captions repeat each line in the next cue or two; a line said again
    later in the video is kept, so only the last few lines are compared.
    """
    out = []
    lines = text.splitlines()
    i = 0
    recent = []
    while i < len(lines):
        m = TIME.search(lines[i])
        if not m:
            i += 1
            continue
        g = m.groups()
        start = int(g[0] or 0) * 3600 + int(g[1]) * 60 + int(g[2]) + int(g[3]) / 1000
        end = int(g[4] or 0) * 3600 + int(g[5]) * 60 + int(g[6]) + int(g[7]) / 1000
        i += 1
        body = []
        while i < len(lines) and lines[i].strip():
            body.append(re.sub(r"<[^>]+>", "", lines[i]).strip())
            i += 1
        for line in body:
            if line and line not in recent:
                recent = (recent + [line])[-RECENT_LINES:]
                out.append({"start": start, "end": end, "text": line})
    return out


def ytdlp_captions(req):
    import yt_dlp

    logger = QuietLogger()
    work = req["dir"]
    langs = req.get("langs") or PREFERRED_LANGS
    opts = ydl_options(req, logger, {
        "skip_download": True,
        "writesubtitles": True,
        "writeautomaticsub": True,
        "subtitleslangs": langs,
        "subtitlesformat": "json3/vtt/srt/best",
        "outtmpl": os.path.join(work, "captions.%(ext)s"),
    })
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.extract_info(req["url"], download=True)
    for name in sorted(os.listdir(work)):
        if not name.startswith("captions."):
            continue
        path = os.path.join(work, name)
        with open(path, encoding="utf-8", errors="replace") as handle:
            text = handle.read()
        segments = parse_json3(text) if name.endswith(".json3") else parse_vtt(text)
        if segments:
            language = name.split(".")[-2] if name.count(".") >= 2 else None
            return {"source": "captions via yt-dlp", "language": language, "segments": segments}
    raise RuntimeError("; ".join(logger.warnings[-2:]) or "no captions were written")


def cmd_captions(req):
    errors = []
    if req.get("videoId"):
        try:
            found = transcript_api(req)
            if found:
                return found
        except Exception as error:
            errors.append(f"youtube-transcript-api: {type(error).__name__}: {str(error).splitlines()[0][:300] if str(error) else ''}")
    try:
        return ytdlp_captions(req)
    except Exception as error:
        errors.append(f"yt-dlp: {str(error)[:300]}")
    return {"segments": [], "errors": errors}


# Caps on one download. yt-dlp checks the size a server announces (max_filesize);
# the progress hook also stops a stream that announces none.
MAX_BYTES = {"video": 2 * 1024 ** 3, "audio": 1 * 1024 ** 3}


def download_limits(kind):
    limit = MAX_BYTES["audio" if kind == "audio" else "video"]

    def size_guard(progress):
        if (progress.get("downloaded_bytes") or 0) > limit:
            raise RuntimeError(f"the download passed {limit // 1024 ** 3} GiB, so it was stopped")

    def refuse_live(info, *, incomplete=False):
        # A live stream has no end, so no download of it can finish.
        if info.get("is_live") or info.get("live_status") == "is_live":
            raise RuntimeError("this is a live stream, and pull_link does not download live streams")
        return None

    # FFmpeg never reads from the network: native yt-dlp downloaders fetch through net_guard.py, and ffmpeg reads local files only.
    ffmpeg_input = ["-protocol_whitelist", FFMPEG_PROTOCOLS]
    return {
        "max_filesize": limit,
        "progress_hooks": [size_guard],
        "match_filter": refuse_live,
        "hls_prefer_native": True,
        "external_downloader_args": {"ffmpeg_i": ffmpeg_input},
    }


FFMPEG_PROTOCOLS = "file"
URL_SCHEMES = ("http", "https")
URL_KEYS = ("url", "manifest_url", "fragment_base_url")
HTTP_PREFIX = re.compile(r"^https?://", re.IGNORECASE)
# Matches FFmpeg protocol option prefixes such as "subfile,,start,0,,:" or "crypto,key=a/b:".
FFMPEG_OPTION_PREFIX = re.compile(r"^[a-zA-Z][a-zA-Z0-9+._-]*,")


def is_disallowed_url(value, allow_relative=False):
    """True when `value` uses any scheme other than plain http:// or https://, or unsafe relative syntax."""
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text:
        return False
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text):
        return True
    if allow_relative:
        if text.startswith("//") or "://" in text or FFMPEG_OPTION_PREFIX.match(text):
            return True
        path_part = text.split("?", 1)[0].split("#", 1)[0]
        if ":" in path_part:
            return True
        return False
    if not HTTP_PREFIX.match(text):
        return True
    try:
        parsed = urlsplit(text)
    except ValueError:
        return True
    return parsed.scheme.lower() not in URL_SCHEMES or not parsed.hostname


def _scheme_label(url):
    text = url.strip()
    if ":" in text:
        return text.split(":", 1)[0].split(",", 1)[0].lower()
    return text[:24]


def other_scheme_urls(info):
    """URLs of the chosen formats that are not plain http or https: blocks ftp://, rtsp://, data:, file:, and nested FFmpeg prefixes."""
    found = []
    for fmt in info.get("requested_formats") or [info]:
        for key in URL_KEYS:
            value = fmt.get(key)
            if is_disallowed_url(value, allow_relative=False):
                found.append(value)
        for fragment in fmt.get("fragments") or []:
            if not isinstance(fragment, dict):
                continue
            frag_url = fragment.get("url")
            if is_disallowed_url(frag_url, allow_relative=False):
                found.append(frag_url)
            frag_path = fragment.get("path")
            if is_disallowed_url(frag_path, allow_relative=True):
                found.append(frag_path)
    return found


def refuse_other_schemes(info):
    other = other_scheme_urls(info)
    if other:
        # Not PostProcessingError: yt-dlp logs that one and downloads anyway.
        raise RuntimeError(f"pull_link downloads only http and https media, not {_scheme_label(other[0])}://")


def http_only(ydl):
    """A before_dl step that stops the download when a chosen format is not on http or https."""
    from yt_dlp.postprocessor.common import PostProcessor

    class HttpOnly(PostProcessor):
        def run(self, info):
            refuse_other_schemes(info)
            return [], info

    return HttpOnly(ydl)


def restrict_downloaders():
    """Every file yt-dlp fetches (media and captions) gets a native Python downloader through net_guard.py.

    Refuses any URL that is not plain http or https and refuses every external downloader
    (including FFmpegFD, rtmpdump, aria2c, curl, mpv) so ffmpeg never makes network requests.
    Also blocks direct FFmpegFD instantiation inside HlsFD.real_download.
    """
    import yt_dlp  # noqa: F401 (loads the module below; the package's YoutubeDL name is the class)
    from yt_dlp.downloader.external import ExternalFD, FFmpegFD

    module = sys.modules["yt_dlp.YoutubeDL"]
    original = module.get_suitable_downloader

    def checked(info, *args, **kwargs):
        refuse_other_schemes(info)
        downloader = original(info, *args, **kwargs)
        if downloader is not None and (issubclass(downloader, ExternalFD) or downloader.__name__ == "RtmpFD"):
            raise RuntimeError(f"pull_link does not run {downloader.__name__}, an external downloader")
        return downloader

    def refuse_ffmpeg_network(self, filename, info_dict):
        raise RuntimeError("pull_link does not run FFmpegFD for network downloads")

    module.get_suitable_downloader = checked
    FFmpegFD.real_download = refuse_ffmpeg_network


def cut_local_section(source, start, end, out_path, kind):
    """Cuts one exact [start, end) clip from a local downloaded file using ffmpeg with -protocol_whitelist file."""
    import subprocess

    base = [ffmpeg_path(), "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-ss", str(start)]
    if end is not None and end != float("inf"):
        base += ["-t", str(max(0.1, end - start))]
    base += ["-i", source]
    if kind == "audio":
        subprocess.run([*base, "-vn", "-c:a", "aac", "-b:a", "128k", out_path], check=True, capture_output=True)
        return
    # Re-encode video cuts for frame-exact seeking; fall back to mpeg4 if libx264 is absent in a static build.
    first = subprocess.run([*base, "-an", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out_path], capture_output=True)
    if first.returncode != 0:
        subprocess.run([*base, "-an", "-c:v", "mpeg4", "-q:v", "3", out_path], check=True, capture_output=True)


def cmd_download(req):
    """The whole file, or clips for `sections` ([[start, end], ...], end may be null).

    Media downloads always run through yt-dlp's native HTTP/HLS downloaders behind
    net_guard.py. Requested sections are then cut locally with ffmpeg `-protocol_whitelist file`.
    """
    import yt_dlp

    logger = QuietLogger()
    kind = req.get("kind", "video")
    height = int(req.get("maxHeight") or 480)
    if kind == "audio":
        fmt = "bestaudio[ext=m4a]/bestaudio/best"
    else:
        # Video only: frames need no sound, and a single stream needs no merge.
        fmt = f"bv*[height<={height}][ext=mp4]/bv*[height<={height}]/b[height<={height}]/bv*/b"
    sections = [(float(a or 0), float(b) if b is not None else float("inf")) for a, b in req.get("sections") or []]
    name = f".source-{kind}.%(ext)s" if sections else f"{kind}.%(ext)s"
    extra = {"format": fmt, "outtmpl": os.path.join(req["dir"], name), "overwrites": True, **download_limits(kind)}
    with yt_dlp.YoutubeDL(ydl_options(req, logger, extra)) as ydl:
        ydl.add_post_processor(http_only(ydl), when="before_dl")
        info = ydl.extract_info(req["url"], download=True)
        downloads = info.get("requested_downloads") or [{"filepath": ydl.prepare_filename(info)}]
    sources = [d.get("filepath") for d in downloads if d.get("filepath") and os.path.exists(d.get("filepath"))]
    if not sources:
        raise RuntimeError("; ".join(logger.warnings[-2:]) or "download produced no file")
    if not sections:
        return {"files": [{"path": path, "start": 0.0} for path in sources]}
    source = sources[0]
    ext = "m4a" if kind == "audio" else "mp4"
    files = []
    try:
        for index, (start, end) in enumerate(sections):
            clip_path = os.path.join(req["dir"], f"{kind}-{index}-{start}.{ext}")
            cut_local_section(source, start, end, clip_path, kind)
            if os.path.exists(clip_path):
                files.append({"path": clip_path, "start": start})
    finally:
        for path in sources:
            if os.path.exists(path):
                os.remove(path)
    if not files:
        raise RuntimeError("section cutting produced no file")
    return {"files": files}


def decode_audio(path):
    """16 kHz mono float32 through the bundled ffmpeg.

    Both backends accept an array; decoding here avoids faster-whisper's PyAV
    path, which breaks across PyAV releases, and mlx-whisper's need for an
    ffmpeg on PATH.
    """
    import subprocess

    import numpy

    raw = subprocess.run(
        [ffmpeg_path(), "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
        check=True,
        capture_output=True,
    ).stdout
    return numpy.frombuffer(raw, dtype=numpy.float32).copy()


def cmd_asr(req):
    backend = req["backend"]
    model = req["model"]
    audio = decode_audio(req["path"])
    if backend == "mlx-whisper":
        import mlx_whisper

        result = mlx_whisper.transcribe(audio, path_or_hf_repo=model, condition_on_previous_text=False)
        language = result.get("language")
        segments = [{"start": s["start"], "end": s["end"], "text": s["text"].strip()} for s in result.get("segments", [])]
    else:
        from faster_whisper import WhisperModel

        engine = WhisperModel(model, device="cpu", compute_type="int8")
        parts, meta = engine.transcribe(audio, vad_filter=True, condition_on_previous_text=False)
        language = meta.language
        segments = [{"start": s.start, "end": s.end, "text": s.text.strip()} for s in parts]
    return {"source": f"speech-to-text ({backend}, {model.split('/')[-1]})", "language": language, "segments": segments}


def stamped(path, label, width):
    """A frame scaled to `width` with its time drawn in the corner.

    Pillow's built-in font needs no system fonts, unlike ffmpeg's drawtext,
    which minimal Linux hosts cannot use.
    """
    from PIL import Image, ImageDraw, ImageFont

    image = Image.open(path).convert("RGB")
    height = max(1, round(image.height * width / image.width))
    image = image.resize((width, height), Image.LANCZOS)
    size = max(14, width // 17)
    font = ImageFont.load_default(size=size)
    draw = ImageDraw.Draw(image)
    left, top, right, bottom = draw.textbbox((0, 0), label, font=font)
    pad = max(3, size // 5)
    draw.rectangle((0, 0, right - left + 2 * pad, bottom - top + 2 * pad), fill=(0, 0, 0))
    draw.text((pad - left, pad - top), label, font=font, fill=(255, 255, 255))
    return image


def cmd_compose(req):
    """Stamped single frames (`singles`) or one contact sheet (`sheet`)."""
    from PIL import Image

    frames = req["frames"]
    width = int(req["width"])
    if req["mode"] == "singles":
        for frame in frames:
            stamped(frame["path"], frame["label"], width).save(frame["out"], quality=85)
        return {"files": [frame["out"] for frame in frames]}
    tiles = [stamped(frame["path"], frame["label"], width) for frame in frames]
    columns = max(1, min(int(req["columns"]), len(tiles)))
    rows = (len(tiles) + columns - 1) // columns
    gap = 4
    tile_height = max(tile.height for tile in tiles)
    sheet = Image.new("RGB", (columns * width + (columns - 1) * gap, rows * tile_height + (rows - 1) * gap), (0, 0, 0))
    for index, tile in enumerate(tiles):
        sheet.paste(tile, ((index % columns) * (width + gap), (index // columns) * (tile_height + gap)))
    sheet.save(req["out"], quality=85)
    return {"files": [req["out"]]}


# The commands that make requests to the link's hosts.
NETWORK_COMMANDS = ("info", "captions", "download")


def load_guard():
    """net_guard.py from this folder; -I keeps the folder off sys.path, so it is loaded by path."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("net_guard", os.path.join(os.path.dirname(os.path.abspath(__file__)), "net_guard.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def guard_network(req):
    """Sends every request of this call through the guard proxy, and then through the user's proxy if one is set.

    The guard reads the user's proxy (linkContext.proxy, else the proxy variables)
    first, then takes its place, so no client reaches that proxy around the check.
    A proxy setting that the guard cannot use stops the call (BadProxy).
    """
    guard = load_guard()
    routes = guard.user_routes(req.get("proxy"))
    proxy = guard.start(req.get("testAllowTargets") or (), routes)
    guard.take_over_environment(proxy)
    req["proxy"] = proxy
    return guard


COMMANDS = {
    "info": cmd_info,
    "captions": cmd_captions,
    "download": cmd_download,
    "asr": cmd_asr,
    "compose": cmd_compose,
    "ffmpeg": lambda req: {"path": ffmpeg_path()},
}


def _scrub_value(value, guard):
    if isinstance(value, str):
        return guard.scrub_secret(value)
    if isinstance(value, list):
        return [_scrub_value(item, guard) for item in value]
    if isinstance(value, dict):
        return {k: _scrub_value(v, guard) for k, v in value.items()}
    return value


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in COMMANDS:
        emit({"error": f"usage: helper.py {'|'.join(COMMANDS)}"}, 2)
    guard = None
    try:
        req = json.loads(sys.stdin.read() or "{}")
        if sys.argv[1] in NETWORK_COMMANDS:
            restrict_downloaders()
            guard = guard_network(req)
        reply, code = COMMANDS[sys.argv[1]](req), 0
    except Exception as error:
        message = str(error).strip().splitlines()
        reply, code = {"error": f"{type(error).__name__}: {message[0][:500] if message else ''}"}, 1
        if guard and guard.REFUSED:
            reply = {"error": f"Refusing a private or local address: {guard.REFUSED[0]} (the link sent yt-dlp there). {reply['error']}"}
    if guard is not None:
        reply = _scrub_value(reply, guard)
    emit(reply, code)


if __name__ == "__main__":
    main()
