#!/usr/bin/env python3
"""
Video Grabber — Native Messaging Host per macOS.

Chrome avvia questo script quando l'estensione chiama connectNative().
Protocollo: ogni messaggio è un intero a 32 bit (little-endian) con la lunghezza,
seguito dal JSON in UTF-8. Si legge da stdin e si scrive su stdout.

Comandi ricevuti:
  {"cmd": "ping"}
  {"cmd": "download", "jobId": ..., "engine": "ffmpeg"|"ytdlp", ...}
  {"cmd": "cancel", "jobId": ...}
  {"cmd": "reveal", "path": ..., "open": bool}

Compatibile con Python 3.8+ (anche quello di sistema di macOS).
"""

import collections
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import traceback

VERSION = "1.0.0"

# Chrome avvia l'host con un PATH minimo: aggiungiamo i percorsi di Homebrew.
EXTRA_PATHS = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", os.path.expanduser("~/.local/bin")]
os.environ["PATH"] = os.pathsep.join(EXTRA_PATHS + [os.environ.get("PATH", "/usr/bin:/bin")])

LOG_DIR = os.path.expanduser("~/Library/Logs/VideoGrabber")
LOG_FILE = os.path.join(LOG_DIR, "host.log")

_write_lock = threading.Lock()
_jobs = {}            # jobId -> Job
_jobs_lock = threading.Lock()


# ───────────────────────── utilità ─────────────────────────

def log(*parts):
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        # ruota il log se supera 2 MB
        if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > 2 * 1024 * 1024:
            os.replace(LOG_FILE, LOG_FILE + ".1")
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")
    except Exception:
        pass


def send(msg):
    data = json.dumps(msg, ensure_ascii=False).encode("utf-8")
    with _write_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("<I", raw_len)
    data = sys.stdin.buffer.read(length)
    if len(data) < length:
        return None
    return json.loads(data.decode("utf-8"))


def which(name):
    return shutil.which(name)


def tool_version(path, args):
    try:
        out = subprocess.run([path] + args, capture_output=True, text=True, timeout=8)
        return (out.stdout or out.stderr).strip().splitlines()[0]
    except Exception:
        return ""


def safe_filename(name):
    name = re.sub(r'[/\\:*?"<>|\x00-\x1f]', " ", name or "video")
    name = re.sub(r"\s+", " ", name).strip().strip(".")
    return (name or "video")[:150]


def unique_path(directory, base, ext):
    candidate = os.path.join(directory, base + ext)
    i = 2
    while os.path.exists(candidate):
        candidate = os.path.join(directory, "%s (%d)%s" % (base, i, ext))
        i += 1
    return candidate


def resolve_outdir(outdir):
    d = os.path.expanduser(outdir or "~/Downloads")
    os.makedirs(d, exist_ok=True)
    return d


def fmt_speed(bps):
    if not bps or bps <= 0:
        return ""
    units = ["B/s", "KB/s", "MB/s", "GB/s"]
    i = 0
    while bps >= 1024 and i < len(units) - 1:
        bps /= 1024.0
        i += 1
    return "%.1f %s" % (bps, units[i])


def fmt_eta(seconds):
    if seconds is None or seconds < 0 or seconds > 86400 * 2:
        return ""
    seconds = int(seconds)
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    return "%d:%02d:%02d" % (h, m, s) if h else "%d:%02d" % (m, s)


def parse_hms(s):
    m = re.match(r"(\d+):(\d+):(\d+(?:\.\d+)?)", s)
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


# ───────────────────────── job ─────────────────────────

class Job(object):
    def __init__(self, msg):
        self.msg = msg
        self.id = msg["jobId"]
        self.proc = None
        self.cancelled = False
        self.temp_files = []
        self.temp_dirs = []
        self.last_progress = 0.0
        self.last_fields = {"percent": None, "speed": "", "eta": "", "detail": ""}
        self.restart_requested = False

    def progress(self, **kw):
        now = time.time()
        if now - self.last_progress < 0.4:  # massimo ~2 aggiornamenti al secondo
            return
        self.last_progress = now
        kw["type"] = "progress"
        kw["jobId"] = self.id
        send(kw)

    def run_proc(self, args, on_stdout_line=None, on_stderr_line=None):
        log("RUN", self.id, " ".join(redact(a) for a in args))
        self.proc = subprocess.Popen(
            args,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=1,
            universal_newlines=True,
            errors="replace",
            start_new_session=True,  # così si può terminare tutto il gruppo di processi
        )
        keep_awake(self.proc.pid)
        tail = []

        def pump_err():
            for line in self.proc.stderr:
                line = line.rstrip("\r\n")
                tail.append(line)
                if len(tail) > 40:
                    del tail[0]
                if on_stderr_line:
                    try:
                        on_stderr_line(line)
                    except Exception:
                        pass

        t = threading.Thread(target=pump_err, daemon=True)
        t.start()
        self.out_tail = []
        for line in self.proc.stdout:
            if not line.startswith("VGPROG") and "=" not in line[:20]:
                self.out_tail.append(line.rstrip())
                del self.out_tail[:-10]
            if on_stdout_line:
                try:
                    on_stdout_line(line.rstrip("\r\n"))
                except Exception:
                    pass
        self.proc.wait()
        t.join(timeout=2)
        return self.proc.returncode, tail

    def cancel(self):
        self.cancelled = True
        self.stop_proc()

    def stop_proc(self):
        # si lavora su una copia: nel frattempo self.proc può già puntare al processo successivo
        proc = self.proc
        if proc and proc.poll() is None:
            try:
                # ffmpeg e yt-dlp chiudono bene i file con SIGINT; poi, se serve, si forza
                os.killpg(proc.pid, signal.SIGINT)
                for _ in range(50):
                    if proc.poll() is not None:
                        break
                    time.sleep(0.1)
                if proc.poll() is None:
                    os.killpg(proc.pid, signal.SIGKILL)
            except Exception:
                pass

    def cleanup(self):
        for f in self.temp_files:
            try:
                if os.path.exists(f):
                    os.remove(f)
            except Exception:
                pass
        for d in self.temp_dirs:
            shutil.rmtree(d, ignore_errors=True)
        self.temp_dirs = []


def keep_awake(pid):
    """Impedisce lo stop del Mac finché il processo `pid` è vivo.

    caffeinate -w termina da solo quando il processo finisce (anche se annullato).
      -i  niente stop per inattività (lo schermo può comunque spegnersi)
      -s  niente stop di sistema finché il Mac è collegato all'alimentatore
      -m  il disco non va in stop
    Con il coperchio chiuso a batteria macOS va comunque in stop: è un limite del sistema.
    """
    caf = which("caffeinate") or "/usr/bin/caffeinate"
    if not os.path.exists(caf):
        return  # non su macOS (es. test su Linux)
    try:
        subprocess.Popen([caf, "-i", "-s", "-m", "-w", str(pid)],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log("CAFFEINATE pid", pid)
    except Exception as e:
        log("CAFFEINATE fallito", e)


SECRET_HEADERS = re.compile(r"(Cookie|Authorization|X-API-Key|X-Auth[\w-]*|X-Token[\w-]*|[\w-]*Token):\s*[^\r\n]*", re.I)


def redact(arg):
    # non scrivere nel log cookie, chiavi e token
    return SECRET_HEADERS.sub(lambda m: m.group(1) + ": <omesso>", arg)


# ───────────────────────── ffmpeg ─────────────────────────

def headers_arg(headers):
    lines = []
    for k, v in (headers or {}).items():
        if k.lower() == "user-agent" or not v:
            continue
        lines.append("%s: %s" % (k, v))
    return "".join(l + "\r\n" for l in lines)


def build_ffmpeg_args(ffmpeg, msg, out_path, container):
    inputs = msg["inputs"]
    audio_only = msg.get("audioOnly")
    args = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "info"]

    for inp in inputs:
        h = inp.get("headers") or {}
        ua = h.get("User-Agent") or h.get("user-agent")
        if ua:
            args += ["-user_agent", ua]
        hdr = headers_arg(h)
        if hdr:
            args += ["-headers", hdr]
        # riconnessione automatica per connessioni HTTP instabili
        args += ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
        # alcuni server servono playlist con estensioni "strane" per i segmenti
        args += ["-allowed_extensions", "ALL"] if inp["url"].split("?")[0].lower().endswith(".m3u8") else []
        args += ["-i", inp["url"]]

    if audio_only:
        args += ["-map", "%d:a:0" % (len(inputs) - 1), "-vn"]
        if container == ".mp3":
            args += ["-c:a", "libmp3lame", "-q:a", "2"]
        else:
            args += ["-c:a", "copy"]
    else:
        if len(inputs) == 2:
            args += ["-map", "0:v:0", "-map", "1:a:0"]
        else:
            # senza -map ffmpeg sceglie il video a risoluzione più alta e l'audio migliore
            pass
        args += ["-c", "copy", "-sn", "-dn"]
        if container == ".mp4":
            args += ["-movflags", "+faststart"]

    args += ["-progress", "pipe:1", "-nostats", out_path]
    return args


def run_ffmpeg_job(job):
    msg = job.msg
    ffmpeg = which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg non trovato. Installa con: brew install ffmpeg")

    outdir = resolve_outdir(msg.get("outdir"))
    base = safe_filename(msg.get("title"))
    audio_only = bool(msg.get("audioOnly"))
    known_duration = float(msg.get("duration") or 0)
    is_live = bool(msg.get("isLive"))

    # tentativi: mp4 (stream copy) → mkv (stream copy, accetta qualsiasi codec)
    # per l'audio: copia in m4a → mp3 ricodificato
    attempts = [".m4a", ".mp3"] if audio_only else [".mp4", ".mkv"]

    last_err = ""
    for idx, ext in enumerate(attempts):
        final_path = unique_path(outdir, base, ext)
        part_path = final_path[: -len(ext)] + ".part" + ext
        job.temp_files = [part_path]
        send({"type": "started", "jobId": job.id, "output": final_path, "engine": "ffmpeg"})

        state = {"duration": known_duration, "size": 0, "time": 0.0, "speed": "", "t0": time.time()}

        def on_err(line):
            if not state["duration"]:
                m = re.search(r"Duration: (\d+:\d+:\d+(?:\.\d+)?)", line)
                if m:
                    state["duration"] = parse_hms(m.group(1))

        def on_out(line):
            if "=" not in line:
                return
            k, v = line.split("=", 1)
            if k in ("out_time_us", "out_time_ms"):  # entrambi in microsecondi
                try:
                    state["time"] = int(v) / 1e6
                except ValueError:
                    return
            elif k == "total_size":
                try:
                    state["size"] = int(v)
                except ValueError:
                    pass
            elif k == "progress":
                elapsed = max(time.time() - state["t0"], 0.001)
                dur = state["duration"]
                pct = None
                eta = ""
                if dur and not is_live and state["time"] > 0:
                    pct = min(99.9, state["time"] / dur * 100)
                    rate = state["time"] / elapsed  # secondi di video per secondo reale
                    if rate > 0:
                        eta = fmt_eta((dur - state["time"]) / rate)
                detail = "%.1f MB" % (state["size"] / 1048576.0) if state["size"] else ""
                if is_live or not dur:
                    detail = ("%s registrati · " % fmt_eta(state["time"])) + detail
                job.progress(
                    percent=pct,
                    speed=fmt_speed(state["size"] / elapsed),
                    eta=eta,
                    detail=detail.strip(" ·"),
                )

        args = build_ffmpeg_args(ffmpeg, msg, part_path, ext)
        code, tail = job.run_proc(args, on_stdout_line=on_out, on_stderr_line=on_err)

        if job.cancelled:
            # una diretta annullata va comunque salvata: è il modo per "fermare la registrazione"
            if is_live and os.path.exists(part_path) and os.path.getsize(part_path) > 0:
                os.replace(part_path, final_path)
                send({"type": "done", "jobId": job.id, "path": final_path})
                return
            job.cleanup()
            send({"type": "cancelled", "jobId": job.id})
            return

        if code == 0 and os.path.exists(part_path) and os.path.getsize(part_path) > 0:
            os.replace(part_path, final_path)
            log("DONE", job.id, final_path)
            send({"type": "done", "jobId": job.id, "path": final_path})
            return

        job.cleanup()
        last_err = summarize_ffmpeg_error(tail)
        log("FAIL", job.id, ext, code, last_err)
        # se l'errore è di rete/accesso, inutile riprovare con un altro contenitore
        if re.search(r"403|401|404|Forbidden|Unauthorized|Not Found|Connection refused|timed out", last_err):
            break

    raise RuntimeError(last_err or "ffmpeg non è riuscito a scaricare il video")


def summarize_ffmpeg_error(tail):
    interesting = [l for l in tail if re.search(r"error|invalid|failed|forbidden|denied|not found|could not|unable|40\d|50\d", l, re.I)]
    lines = interesting[-3:] or tail[-3:]
    return " | ".join(l.strip() for l in lines)[:500]


# ───────────────────────── yt-dlp ─────────────────────────

YTDLP_PROGRESS = re.compile(r"^VGPROG\s+(\S+)\|([^|]*)\|([^|]*)\|(.*)$")


def run_ytdlp_job(job):
    msg = job.msg
    ytdlp = which("yt-dlp")
    if not ytdlp:
        raise RuntimeError("yt-dlp non trovato. Installa con: brew install yt-dlp")
    ffmpeg = which("ffmpeg")

    outdir = resolve_outdir(msg.get("outdir"))
    args = [
        ytdlp,
        "--newline", "--no-colors", "--no-playlist", "--no-mtime",
        "--progress", "--no-simulate",
        "-P", outdir,
        "-o", "%(title).150B [%(id)s].%(ext)s",
        "--progress-template",
        "download:VGPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(info.format_id)s",
        "--print", "after_move:VGFILE %(filepath)s",
        "--windows-filenames",
        "--retries", "15", "--fragment-retries", "15",  # riprova dopo cali di rete (es. al risveglio)
    ]
    if ffmpeg:
        args += ["--ffmpeg-location", ffmpeg]
    if msg.get("browserCookies"):
        args += ["--cookies-from-browser", "chrome"]

    if msg.get("audioOnly"):
        args += ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "0"]
    else:
        args += ["-f", "bv*+ba/b", "--merge-output-format", "mp4/mkv"]
        if msg.get("preferH264"):
            args += ["-S", "vcodec:h264,res,acodec:m4a"]

    args += ["--", msg["url"]]

    result = {"path": None, "stage": 0, "last_fmt": None}

    def on_out(line):
        line = line.strip()
        if line.startswith("VGFILE "):
            result["path"] = line[len("VGFILE "):].strip()
            return
        m = YTDLP_PROGRESS.match(line)
        if m:
            pct_s, speed, eta, fmt = m.groups()
            # video e audio si scaricano separati: conta le fasi
            if fmt != result["last_fmt"]:
                result["last_fmt"] = fmt
                result["stage"] += 1
            try:
                pct = float(pct_s.strip().rstrip("%"))
            except ValueError:
                pct = None
            detail = "parte %d" % result["stage"] if result["stage"] > 1 else ""
            job.progress(
                percent=pct,
                speed=speed.strip() if speed.strip() not in ("NA", "Unknown") else "",
                eta=eta.strip() if eta.strip() not in ("NA", "Unknown") else "",
                detail=detail,
            )
        elif line.startswith("[Merger]") or line.startswith("[ExtractAudio]") or line.startswith("[VideoConvertor]"):
            job.last_progress = 0
            job.progress(percent=None, speed="", eta="", detail="unione/conversione…")

    send({"type": "started", "jobId": job.id})
    code, tail = job.run_proc(args, on_stdout_line=on_out)

    if job.cancelled:
        send({"type": "cancelled", "jobId": job.id})
        return
    if code == 0:
        path = result["path"]
        send({"type": "done", "jobId": job.id, "path": path or outdir})
        log("DONE", job.id, path)
        return

    errs = [l for l in tail if "ERROR" in l]
    message = (errs[-1] if errs else " | ".join(tail[-3:])).replace("ERROR: ", "")
    if "Sign in to confirm" in message or "cookies" in message.lower():
        message += " — prova ad attivare 'usa i cookie di Chrome' nelle impostazioni."
    if "Unsupported URL" in message:
        message = "yt-dlp non supporta questa pagina. Avvia il video e usa l'elenco 'Video in questa pagina'."
    raise RuntimeError(message[:500])


# ───────────────────────── dispatcher ─────────────────────────

# ───────────────────────── HLS in parallelo (yt-dlp + ffmpeg) ─────────────────────────
#
# ffmpeg scarica i segmenti HLS uno alla volta: con server lenti a rispondere o che
# limitano la singola connessione la velocità crolla. yt-dlp (downloader nativo HLS)
# scarica N frammenti in parallelo; poi ffmpeg unisce video e audio senza ricodificare.

PARALLEL_FRAGMENTS = 8

# modalità automatica: si parte alti e si dimezza quando il server inizia a rifiutare
AUTO_START = 16       # partenza se il sito non è ancora noto
AUTO_MAX = 32
AUTO_MIN = 2
AUTO_WINDOW = 15.0    # secondi su cui si contano i rifiuti
AUTO_THRESHOLD = 6    # rifiuti nella finestra che fanno scattare la riduzione
AUTO_GRACE = 1.0      # secondi dopo ogni (ri)avvio prima di valutare (i rifiuti arrivano subito)


def is_hls_job(msg):
    if msg.get("kind") == "hls":
        return True
    inputs = msg.get("inputs") or []
    return bool(inputs) and all(i["url"].split("?")[0].lower().endswith(".m3u8") for i in inputs)


RETRY_RE = re.compile(r"Retrying fragment|Got error:.*Retrying|Retrying \(\d+/\d+\)", re.I)
HTTP_CODE_RE = re.compile(r"HTTP Error (\d{3})")


def retry_warning(stats):
    n = stats["retries"]
    if not n:
        return ""
    codes = ", ".join("HTTP %s ×%d" % (k, v) if k != "rete" else "rete ×%d" % v
                      for k, v in sorted(stats["codes"].items(), key=lambda kv: -kv[1]))
    msg = "%d tentativi ripetuti (%s)" % (n, codes)
    if stats["auto"]:
        if len(stats["history"]) > 1:
            msg += " — adattato: " + " → ".join(str(x) for x in stats["history"]) + " connessioni"
    else:
        throttled = any(k in ("429", "403", "503") for k in stats["codes"])
        if throttled and stats["n"] > 4:
            msg += " — il server rifiuta: riduci le connessioni (ora %d) o usa Automatico" % stats["n"]
    return msg


def run_parallel_hls_job(job):
    """Ritorna True se il job è stato gestito (completato o annullato), False per ripiegare su ffmpeg."""
    msg = job.msg
    ytdlp, ffmpeg = which("yt-dlp"), which("ffmpeg")
    if not ytdlp or not ffmpeg:
        return False

    outdir = resolve_outdir(msg.get("outdir"))
    base = safe_filename(msg.get("title"))
    inputs = msg["inputs"]
    tmp_dir = os.path.join(outdir, ".videograbber-" + job.id[:8])
    os.makedirs(tmp_dir, exist_ok=True)
    job.temp_dirs.append(tmp_dir)

    raw = msg.get("fragments")
    auto = str(raw).lower() in ("auto", "0", "none", "")
    if auto:
        try:
            fragments = max(AUTO_MIN, min(AUTO_MAX, int(msg.get("autoStart") or AUTO_START)))
        except (TypeError, ValueError):
            fragments = AUTO_START
    else:
        try:
            fragments = max(1, min(32, int(raw)))
        except (TypeError, ValueError):
            fragments = PARALLEL_FRAGMENTS

    final_path = unique_path(outdir, base, ".mp4")
    send({"type": "started", "jobId": job.id, "output": final_path, "engine": "yt-dlp + ffmpeg"})

    # contatori dei tentativi ripetuti: segnalano un server che rifiuta le troppe connessioni
    stats = {"retries": 0, "codes": {}, "n": fragments, "history": [fragments], "auto": auto}
    labels = ["video", "audio"] if len(inputs) == 2 else [""]
    weights = [0.85, 0.15] if len(inputs) == 2 else [1.0]
    parts = []

    for idx, inp in enumerate(inputs):
        part = os.path.join(tmp_dir, "%d.media" % idx)
        done_before = sum(weights[:idx])

        while True:  # si ripete solo quando la modalità automatica riduce le connessioni
            n = stats["n"]
            args = [
                ytdlp, "--newline", "--no-colors", "--no-playlist", "--progress",
                "--force-generic-extractor",
                "--downloader", "m3u8:native", "-N", str(n),
                # niente --no-part: i file .part/.ytdl permettono di riprendere dopo un riavvio
                "--fixup", "never", "--continue", "--no-mtime",
                "--retries", "15", "--fragment-retries", "15",
                # attesa crescente tra i tentativi (1, 2, 4… fino a 20 s): dà respiro al server
                "--retry-sleep", "fragment:exp=1:20", "--retry-sleep", "http:exp=1:20",
                # un frammento perso dopo tutti i tentativi = buco nel video: meglio fermarsi e ripiegare su ffmpeg
                "--abort-on-unavailable-fragments",
                "-o", part,
                "--progress-template",
                "download:VGPROG %(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|x",
            ]
            for k, v in (inp.get("headers") or {}).items():
                if not v:
                    continue
                if k.lower() == "user-agent":
                    args += ["--user-agent", v]
                else:
                    args += ["--add-header", "%s:%s" % (k, v)]
            args += ["--", inp["url"]]

            window = collections.deque()
            started_at = time.time()
            job.restart_requested = False

            def on_any(line, window=window, started_at=started_at):
                if not RETRY_RE.search(line):
                    return
                stats["retries"] += 1
                code_m = HTTP_CODE_RE.search(line)
                key = code_m.group(1) if code_m else "rete"
                stats["codes"][key] = stats["codes"].get(key, 0) + 1
                now = time.time()
                window.append(now)
                while window and now - window[0] > AUTO_WINDOW:
                    window.popleft()
                # modalità automatica: troppi rifiuti in poco tempo → si dimezzano le connessioni
                if (auto and not job.restart_requested and stats["n"] > AUTO_MIN
                        and now - started_at > AUTO_GRACE and len(window) >= AUTO_THRESHOLD):
                    job.restart_requested = True
                    threading.Thread(target=job.stop_proc, daemon=True).start()
                job.last_progress = 0  # aggiorna subito il popup
                job.progress(**dict(job.last_fields, warning=retry_warning(stats)))

            def on_out(line, w=weights[idx], done_before=done_before, label=labels[idx]):
                on_any(line)
                m = YTDLP_PROGRESS.match(line.strip())
                if not m:
                    return
                pct_s, speed, eta, _ = m.groups()
                try:
                    pct = float(pct_s.strip().rstrip("%"))
                except ValueError:
                    return
                clean = lambda s: "" if s.strip() in ("NA", "Unknown", "N/A") else s.strip()
                detail = "%d connessioni%s" % (stats["n"], " (auto)" if auto else "")
                if label:
                    detail = label + " · " + detail
                job.last_fields = dict(percent=min(99.0, (done_before + w * pct / 100.0) * 100),
                                       speed=clean(speed), eta=clean(eta), detail=detail)
                job.progress(**dict(job.last_fields, warning=retry_warning(stats)))

            code, tail = job.run_proc(args, on_stdout_line=on_out, on_stderr_line=on_any)
            if job.cancelled:
                job.cleanup()
                send({"type": "cancelled", "jobId": job.id})
                return True
            if job.restart_requested:
                stats["n"] = max(AUTO_MIN, stats["n"] // 2)
                stats["history"].append(stats["n"])
                log("AUTO", job.id, "riduco a", stats["n"], "connessioni dopo", len(window), "rifiuti in", AUTO_WINDOW, "s")
                job.last_progress = 0
                job.progress(**dict(job.last_fields, detail="riduco a %d connessioni…" % stats["n"],
                                    warning=retry_warning(stats)))
                continue  # riparte e riprende dai frammenti già scaricati
            if code != 0 or not os.path.exists(part) or os.path.getsize(part) == 0:
                log("PARALLEL FAIL", job.id, "codice", code, "tentativi:", stats["retries"], stats["codes"],
                    " | ".join(tail[-3:]), "|| stdout:", " | ".join(getattr(job, "out_tail", [])[-4:]))
                job.cleanup()
                return False  # ripiega su ffmpeg classico
            break
        parts.append(part)

    # unione / rimux senza ricodifica
    job.last_progress = 0
    if stats["retries"]:
        log("RETRIES", job.id, stats["retries"], stats["codes"], "connessioni:", stats["history"])
    job.progress(percent=99.0, speed="", eta="", detail="unione in mp4…", warning=retry_warning(stats))
    for ext in (".mp4", ".mkv"):
        if ext != ".mp4":
            final_path = unique_path(outdir, base, ext)
        out_part = os.path.join(tmp_dir, "out" + ext)
        args = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error"]
        for p in parts:
            args += ["-i", p]
        if len(parts) == 2:
            args += ["-map", "0:v:0", "-map", "1:a:0"]
        args += ["-c", "copy", "-sn", "-dn"]
        if ext == ".mp4":
            args += ["-movflags", "+faststart"]
        args += [out_part]
        code, tail = job.run_proc(args)
        if job.cancelled:
            job.cleanup()
            send({"type": "cancelled", "jobId": job.id})
            return True
        if code == 0 and os.path.exists(out_part):
            os.replace(out_part, final_path)
            job.cleanup()
            log("DONE (parallel)", job.id, final_path)
            send({"type": "done", "jobId": job.id, "path": final_path,
                  "connections": stats["n"], "autoConnections": auto})
            return True
        log("MUX FAIL", job.id, ext, " | ".join(tail[-3:]))

    job.cleanup()
    return False


def job_thread(job):
    try:
        msg = job.msg
        if msg.get("engine") == "ytdlp":
            run_ytdlp_job(job)
        elif (not msg.get("audioOnly") and not msg.get("isLive") and is_hls_job(msg)
              and run_parallel_hls_job(job)):
            pass  # scaricato in parallelo
        else:
            run_ffmpeg_job(job)
    except Exception as e:
        log("ERROR", job.id, traceback.format_exc())
        job.cleanup()
        send({"type": "error", "jobId": job.id, "message": str(e)})
    finally:
        with _jobs_lock:
            _jobs.pop(job.id, None)


def handle(msg):
    cmd = msg.get("cmd")

    if cmd == "ping":
        ffmpeg = which("ffmpeg")
        ytdlp = which("yt-dlp")
        send({
            "type": "pong",
            "version": VERSION,
            "python": sys.version.split()[0],
            "ffmpeg": ffmpeg,
            "ytdlp": ytdlp,
            "ytdlpVersion": tool_version(ytdlp, ["--version"]) if ytdlp else "",
        })

    elif cmd == "download":
        job = Job(msg)
        with _jobs_lock:
            _jobs[job.id] = job
        threading.Thread(target=job_thread, args=(job,), daemon=True).start()

    elif cmd == "cancel":
        with _jobs_lock:
            job = _jobs.get(msg.get("jobId"))
        if job:
            threading.Thread(target=job.cancel, daemon=True).start()
        else:
            send({"type": "cancelled", "jobId": msg.get("jobId")})

    elif cmd == "reveal":
        path = os.path.expanduser(msg.get("path") or "~/Downloads")
        if msg.get("open") or os.path.isdir(path):
            os.makedirs(path, exist_ok=True)
            subprocess.Popen(["open", path])
        elif os.path.exists(path):
            subprocess.Popen(["open", "-R", path])
        else:
            subprocess.Popen(["open", os.path.dirname(path) or os.path.expanduser("~/Downloads")])

    else:
        send({"type": "log", "message": "comando sconosciuto: %s" % cmd})


def shutdown(*_):
    with _jobs_lock:
        jobs = list(_jobs.values())
    for j in jobs:
        j.cancel()
        j.cleanup()
    os._exit(0)


def main():
    signal.signal(signal.SIGTERM, shutdown)
    log("START host", VERSION, "python", sys.version.split()[0], "args", sys.argv[1:])
    while True:
        try:
            msg = read_message()
        except Exception:
            log("READ ERROR", traceback.format_exc())
            break
        if msg is None:
            break  # Chrome ha chiuso la connessione
        try:
            handle(msg)
        except Exception as e:
            log("HANDLE ERROR", traceback.format_exc())
            send({"type": "error", "jobId": msg.get("jobId"), "message": str(e)})
    log("STOP host")
    shutdown()


if __name__ == "__main__":
    main()
