"""YouTube 链接、字幕与 yt-dlp 探测（S3 · D3）。

这个模块只做 YouTube 自己的事，不碰 B 站的 cookies_from / key.bin：
- 身份是 11 位 external_id，永远不写进 bvid；
- 凭据只认 download.youtube_cookies_file（Netscape cookies.txt），命令行只拼
  --cookies <file>，绝不出现 --cookies-from-browser；
- 代理只认 download.proxy，留空就交给 yt-dlp 继承环境变量。

字幕分两类：人工字幕（subtitles）和自动字幕（automatic_captions）。
默认人工优先（原声 → 中文 → 英文）；只有自动字幕时默认交给 Whisper，
用户显式打开「复用自动字幕」才走 allow_auto=True。自动字幕的 Rolling
Captions 会把同一句反复滚动，parse_vtt 之后必须 clean_rolling_cues。
"""

from __future__ import annotations

import html
import json
import os
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from ..app.errors import WBError
from .downloader import classify_failure, find_ytdlp, ytdlp_argv

PLATFORM = "youtube"
VIDEO_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
}
COVER_HOSTS = ("ytimg.com", "ggpht.com", "googleusercontent.com")
_ID = re.compile(r"^[0-9A-Za-z_-]{11}$")
_PLAYLIST_ID = re.compile(r"^[0-9A-Za-z_-]{10,64}$")
_TIMESTAMP = re.compile(r"(?P<h>\d{1,2}:)?(?P<m>\d{1,2}):(?P<s>\d{1,2})(?:[.,](?P<ms>\d{1,3}))?")
_TAG = re.compile(r"<[^>]+>")
_SPEAKER = re.compile(r"^>>\s*")


@dataclass
class SubtitleTrack:
    """一条可选字幕轨。auto=True 是 YouTube 自动生成字幕。"""

    language: str
    label: str
    auto: bool
    ext: str = "vtt"
    url: str = ""
    name: str = ""
    original: bool = False

    def to_payload(self) -> dict[str, Any]:
        label = self.label or self.language
        return {
            "language": self.language,
            "label": label,
            "auto": self.auto,
            "ext": self.ext,
            "name": self.name or label,
            # B 站字幕接口的字段别名：前端和旧测试都按这套读，避免两套形状。
            "lan": self.language,
            "lan_doc": label,
            "is_ai": self.auto,
            "is_original": self.original,
        }


_SCHEME_PREFIX = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*):")


def _coerce_http_url(raw: Any) -> str:
    """把用户输入折成可交给 urlparse 的 http(s) 地址；非 URL 返回空串。

    兼容无协议头（youtube.com/...、youtu.be/...）与协议相对（//youtube.com/...），
    同时守住边界：含空白字符的文本、非 http/https 协议一律拒绝。
    """
    text = str(raw or "").strip()
    if not text or any(ch.isspace() for ch in text):
        return ""
    if text.startswith("//"):
        return "https:" + text
    scheme = _SCHEME_PREFIX.match(text)
    if scheme:
        if scheme.group(1).lower() not in {"http", "https"}:
            return ""
        if not re.match(r"^https?://", text, re.IGNORECASE):
            return ""
        return text
    return "https://" + text


def is_youtube_url(raw: Any) -> bool:
    text = _coerce_http_url(raw)
    if not text:
        return False
    try:
        host = (urlparse(text).hostname or "").lower()
    except ValueError:
        return False
    return host in VIDEO_HOSTS or any(host.endswith("." + h) for h in VIDEO_HOSTS)


def parse_url(raw: str) -> dict[str, Any]:
    """识别 YouTube 链接并归一化。

    支持 watch?v=（可带 list）、youtu.be/<id>、shorts/<id>、live/<id>、
    embed/<id> 与 playlist?list=。认不出抛 VALIDATION。
    返回 kind 属于 video/playlist，并保留 start（秒）。
    """
    text = str(raw or "").strip()
    if not text:
        raise WBError("VALIDATION", "请输入 YouTube 链接")
    coerced = _coerce_http_url(text)
    if not coerced:
        raise WBError("VALIDATION", "YouTube 链接格式不对", text[:200])
    text = coerced
    try:
        parsed = urlparse(text)
    except ValueError as exc:
        raise WBError("VALIDATION", "YouTube 链接格式不对", str(exc)) from exc
    host = (parsed.hostname or "").lower()
    if not (host in VIDEO_HOSTS or any(host.endswith("." + h) for h in VIDEO_HOSTS)):
        raise WBError("VALIDATION", "这不是 YouTube 链接", text[:200])

    query = parse_qs(parsed.query or "")
    path_parts = [part for part in (parsed.path or "").split("/") if part]
    video_id = ""
    playlist_id = (query.get("list") or [""])[0].strip()
    if host.endswith("youtu.be"):
        video_id = path_parts[0] if path_parts else ""
    elif parsed.path.rstrip("/") == "/watch":
        video_id = (query.get("v") or [""])[0].strip()
    elif path_parts and path_parts[0] in {"shorts", "live", "embed", "v"}:
        video_id = path_parts[1] if len(path_parts) > 1 else ""
    elif path_parts and path_parts[0] == "playlist":
        playlist_id = playlist_id or (path_parts[1] if len(path_parts) > 1 else "")

    if video_id and not _ID.match(video_id):
        raise WBError("VALIDATION", "YouTube 视频 ID 不是 11 位", video_id[:80])
    if not video_id and not playlist_id:
        raise WBError(
            "VALIDATION",
            "没认出 YouTube 视频或播放列表：支持 watch?v=、youtu.be、shorts、live、playlist?list=",
            text[:200],
        )
    if playlist_id and not _PLAYLIST_ID.match(playlist_id):
        raise WBError("VALIDATION", "YouTube 播放列表 ID 不合法", playlist_id[:80])

    start: int | None = None
    raw_start = (query.get("t") or query.get("start") or [""])[0]
    if raw_start:
        start = _parse_start(raw_start)
    if start is None and parsed.fragment:
        frag = parse_qs(parsed.fragment)
        if frag.get("t"):
            start = _parse_start(frag["t"][0])

    kind = "playlist" if playlist_id and not video_id else "video"
    normalized = (
        f"https://www.youtube.com/playlist?list={playlist_id}"
        if kind == "playlist"
        else canonical_url(video_id, start=start)
    )
    return {
        "platform": PLATFORM,
        "kind": kind,
        "video_id": video_id,
        "external_id": video_id or playlist_id,
        "playlist_id": playlist_id,
        "start": start,
        "url": normalized,
    }


def _parse_start(raw: str) -> int | None:
    text = str(raw or "").strip().lower()
    if not text:
        return None
    if text.isdigit():
        return max(0, int(text))
    match = re.match(r"^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$", text)
    if not match:
        return None
    hours, minutes, seconds = (int(part or 0) for part in match.groups())
    return hours * 3600 + minutes * 60 + seconds


def canonical_url(video_id: str, start: int | None = None) -> str:
    base = f"https://www.youtube.com/watch?v={video_id}"
    if start is not None and start > 0:
        return f"{base}&t={int(start)}s"
    return base


def short_url(video_id: str, start: int | None = None) -> str:
    """笔记反链用的短链：https://youtu.be/<id>?t=<sec>（D3.3）。"""
    base = f"https://youtu.be/{video_id}"
    if start is not None and start > 0:
        return f"{base}?t={int(start)}"
    return base


def normalize_cover(url: Any) -> str:
    """只保留 YouTube 图床的 https 地址；其他域返回空串（CSP 只放行 https）。"""
    text = str(url or "").strip()
    if not text:
        return ""
    if text.startswith("//"):
        text = "https:" + text
    if text.startswith("http://"):
        rest = text[len("http://") :]
        host = rest.split("/", 1)[0].rsplit("@", 1)[-1].split(":", 1)[0].lower()
        if any(host == item or host.endswith("." + item) for item in COVER_HOSTS):
            return "https://" + rest
        return ""
    if not text.startswith("https://"):
        return ""
    host = (urlparse(text).hostname or "").lower()
    if any(host == item or host.endswith("." + item) for item in COVER_HOSTS):
        return text
    return ""


def cover_for(video_id: str, info: dict[str, Any] | None = None) -> str:
    data = info or {}
    thumb = str(data.get("thumbnail") or "").strip()
    if thumb:
        return normalize_cover(thumb)
    return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"


def _pick_subtitle_format(formats: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not formats:
        return None
    preferred = {"vtt": 0, "srt": 1, "json3": 2, "srv3": 3, "ttml": 4}
    usable = [f for f in formats if isinstance(f, dict) and str(f.get("ext") or "") in preferred]
    if not usable:
        usable = [f for f in formats if isinstance(f, dict) and f.get("url")]
    if not usable:
        return None
    return min(usable, key=lambda f: preferred.get(str(f.get("ext") or ""), 9))


def _clean_track_label(name: str, code: str) -> str:
    """清掉 yt-dlp 偶尔把语言码粘在显示名后面的尾巴（Englishen → English）。"""
    text = str(name or "").strip()
    language = str(code or "").strip()
    if not text:
        return language
    if not language:
        return text
    low_text = text.lower()
    low_code = language.lower()
    suffix = low_code.replace("_", "-").split("-", 1)[0]
    if suffix and low_text.endswith(suffix) and len(text) > len(suffix):
        prefix = text[: -len(suffix)].rstrip(" -_/()（）")
        if prefix and not prefix.lower().endswith(suffix):
            return prefix
    return text


def tracks_from_info(info: dict[str, Any]) -> list[SubtitleTrack]:
    """把 yt-dlp 的 --dump-single-json 结果摊平成字幕轨列表。"""
    out: list[SubtitleTrack] = []
    seen: set[tuple[str, bool]] = set()
    for auto, key in ((False, "subtitles"), (True, "automatic_captions")):
        group = info.get(key) or {}
        if not isinstance(group, dict):
            continue
        for lang, formats in group.items():
            chosen = _pick_subtitle_format(formats if isinstance(formats, list) else [])
            if chosen is None:
                continue
            code = str(lang or "").strip()
            if not code or (code, auto) in seen:
                continue
            seen.add((code, auto))
            label = _clean_track_label(str(chosen.get("name") or ""), code)
            out.append(
                SubtitleTrack(
                    language=code,
                    label=label or code,
                    auto=auto,
                    ext=str(chosen.get("ext") or "vtt"),
                    url=str(chosen.get("url") or ""),
                    name=label,
                )
            )
    return out


def _lang_bucket(code: str) -> str:
    """把语言标签折成可比较的主语言码。

    只做归一化，不把小语种合并成 other：原始语言是 ja、候选里同时有 fr/ja
    时，把两者都压成 other 会让排序按字符串挑走 fr，直接选错原声字幕。
    """
    low = str(code or "").strip().lower().replace("_", "-")
    if not low:
        return ""
    if low in {"chinese", "cmn", "yue"}:
        return "zh"
    if low in {"english"}:
        return "en"
    base = low.split("-", 1)[0]
    if base in {"zh", "cmn", "yue"}:
        return "zh"
    if base == "en":
        return "en"
    if len(base) >= 2 and base.isalpha():
        return base
    return "other"


def _same_language(left: str, right: str) -> bool:
    a = str(left or "").strip().lower().replace("_", "-")
    b = str(right or "").strip().lower().replace("_", "-")
    if not a or not b:
        return False
    return a == b or _lang_bucket(a) == _lang_bucket(b)


def find_track(tracks: list[SubtitleTrack], language: str) -> SubtitleTrack | None:
    """按用户手选的语言找轨：精确 code 优先，其次同主语言。"""
    wanted = str(language or "").strip()
    if not wanted:
        return None
    exact = [track for track in tracks if str(track.language).strip().lower() == wanted.lower()]
    if exact:
        return exact[0]
    return next((track for track in tracks if _same_language(track.language, wanted)), None)


def select_track(
    tracks: list[SubtitleTrack],
    *,
    original_language: str = "",
    preferred_lang: str = "",
    allow_auto: bool = False,
) -> SubtitleTrack | None:
    """选字幕：人工优先（原声 → 中文 → 英文）；仅自动字幕时按 allow_auto 决定。

    人工字幕永远优先于自动字幕——自动字幕没有标点、会把专有名词听错，
    能不用就不用。原声语言来自 yt-dlp 的 language 字段（可能是 en-US）。
    preferred_lang 是用户在界面上手选的轨道，优先级高于自动排序。
    """
    wanted = str(preferred_lang or "").strip()
    if wanted:
        picked = find_track([track for track in tracks if not track.auto], wanted)
        if picked is not None:
            return picked
        if allow_auto:
            picked = find_track([track for track in tracks if track.auto], wanted)
            if picked is not None:
                return picked
    humans = [track for track in tracks if not track.auto]
    pool = humans
    if not pool:
        if not allow_auto:
            return None
        pool = [track for track in tracks if track.auto]
    if not pool:
        return None
    original = _lang_bucket(original_language) if str(original_language or "").strip() else ""

    def rank(track: SubtitleTrack) -> tuple[int, int, str]:
        bucket = _lang_bucket(track.language)
        if original and bucket == original:
            first = 0
        elif bucket == "zh":
            first = 1
        elif bucket == "en":
            first = 2
        else:
            first = 3
        return (first, 0 if track.label else 1, track.language)

    return sorted(pool, key=rank)[0]


def _strip_tags(text: str) -> str:
    value = _TAG.sub("", text or "")
    value = html.unescape(value)
    value = value.replace("\u200b", "").replace("\ufeff", "")
    value = _SPEAKER.sub("", value)
    return re.sub(r"\s+", " ", value).strip()


def _cue_time(raw: str) -> int:
    match = _TIMESTAMP.fullmatch(raw.strip())
    if not match:
        return 0
    hours = int((match.group("h") or "0:").rstrip(":"))
    minutes = int(match.group("m"))
    seconds = int(match.group("s"))
    millis_raw = match.group("ms") or "0"
    millis = int(millis_raw.ljust(3, "0")[:3])
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis


def parse_vtt(text: str) -> list[dict[str, Any]]:
    """解析 WebVTT（含 YouTube 自动字幕的 <c> / 时间戳标签）。"""
    return _parse_cues(text, vtt=True)


def parse_srt(text: str) -> list[dict[str, Any]]:
    return _parse_cues(text, vtt=False)


def _parse_cues(text: str, *, vtt: bool) -> list[dict[str, Any]]:
    raw = (text or "").replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    blocks = re.split(r"\n{2,}", raw)
    cues: list[dict[str, Any]] = []
    for block in blocks:
        lines = [line for line in block.split("\n") if line.strip()]
        if not lines:
            continue
        if vtt and lines[0].strip().upper().startswith("WEBVTT"):
            continue
        if lines[0].strip().upper().startswith(("NOTE", "STYLE", "REGION")):
            continue
        timing_index = next((idx for idx, line in enumerate(lines) if "-->" in line), None)
        if timing_index is None:
            continue
        timing = lines[timing_index]
        left, _, right = timing.partition("-->")
        start = _cue_time(left)
        end = _cue_time(right.strip().split(" ")[0])
        body = "\n".join(lines[timing_index + 1 :]).strip()
        body = _strip_tags(body)
        if body and end >= start:
            cues.append({"start_ms": start, "end_ms": end, "text": body})
    return cues


def clean_rolling_cues(cues: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """去掉 YouTube 自动字幕的滚动重复，再按标点/停顿合并成句。

    自动字幕常见形状：上一块「大家好」、下一块「大家好，欢迎」——整句每 1.5 秒
    重发一次。这里用「前缀增长」判增量，再用句末标点或 >2s 停顿断句；不这样做，
    transcript 会出现同一句话十几遍，总结模型会把重复当重点。
    """
    cleaned: list[dict[str, Any]] = []
    previous = ""
    for cue in cues:
        text = str(cue.get("text") or "").strip()
        if not text:
            continue
        original_text = text
        if previous:
            if text == previous or previous.endswith(text):
                continue
            if text.startswith(previous):
                text = text[len(previous) :].strip()
                if not text:
                    previous = original_text
                    continue
            else:
                overlap = _word_overlap(previous, text)
                if overlap:
                    text = text[overlap:].strip()
                    if not text:
                        previous = original_text
                        continue
        cleaned.append(
            {
                "start_ms": int(cue.get("start_ms") or 0),
                "end_ms": int(cue.get("end_ms") or 0),
                "text": text,
            }
        )
        previous = original_text

    merged: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for cue in cleaned:
        if current is None:
            current = dict(cue)
            continue
        gap = int(cue["start_ms"]) - int(current["end_ms"])
        joined = str(current["text"]) + str(cue["text"])
        ends_sentence = bool(re.search(r"[。！？.!?；;]$", str(current["text"]).strip()))
        if gap > 2000 or ends_sentence or len(joined) > 120:
            merged.append(current)
            current = dict(cue)
        else:
            current["end_ms"] = int(cue["end_ms"])
            separator = " " if _needs_space(str(current["text"]), str(cue["text"])) else ""
            current["text"] = str(current["text"]) + separator + str(cue["text"])
    if current is not None:
        merged.append(current)

    out: list[dict[str, Any]] = []
    for cue in merged:
        text = re.sub(r"\s+", " ", str(cue.get("text") or "")).strip()
        if not text:
            continue
        out.append(
            {
                "start_ms": int(cue["start_ms"]),
                "end_ms": max(int(cue["end_ms"]), int(cue["start_ms"]) + 1),
                "text": text,
            }
        )
    return out


def _needs_space(left: str, right: str) -> bool:
    if not left or not right:
        return False
    if re.match(r"^[\u4e00-\u9fff，。！？、；：]", right):
        return False
    if re.search(r"[\u4e00-\u9fff]$", left):
        return False
    return True


def _word_overlap(previous: str, current: str) -> int:
    """返回 current 开头与 previous 结尾重复的字符数（最多 80 个）。"""
    limit = min(len(previous), len(current), 80)
    for size in range(limit, 5, -1):
        if previous[-size:] == current[:size]:
            return size
    return 0


def parse_subtitle_file(path: str | Path) -> list[dict[str, Any]]:
    file_path = Path(path)
    try:
        text = file_path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError:
        text = file_path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        raise WBError("IO", "读不了字幕文件", str(exc)) from exc
    cues = parse_vtt(text) if "WEBVTT" in text[:200].upper() else parse_srt(text)
    if not cues:
        raise WBError("VALIDATION", "字幕文件里没有可用的时间轴", str(file_path))
    return clean_rolling_cues(cues)


def _ytdlp_extra(cookies_file: str = "", proxy: str = "") -> list[str]:
    args: list[str] = ["--no-warnings", "--no-progress"]
    cookie = str(cookies_file or "").strip()
    if cookie:
        if not Path(cookie).is_file():
            raise WBError(
                "VALIDATION",
                "YouTube cookies 文件不存在，请在设置页重新选择",
                cookie,
            )
        args += ["--cookies", cookie]
    proxy_text = str(proxy or "").strip()
    if proxy_text:
        args += ["--proxy", proxy_text]
    return args


def _run_json(args: list[str], *, timeout: int = 90, yt_dlp_path: str = "") -> dict[str, Any]:
    binary = find_ytdlp(yt_dlp_path)
    if not binary:
        raise WBError(
            "DEPENDENCY_MISSING",
            "缺少 yt-dlp：pip install yt-dlp，或把 yt-dlp.exe 放进 tools/ 目录",
        )
    argv = [*ytdlp_argv(binary), *args]
    env = dict(os.environ)
    env.setdefault("PYTHONIOENCODING", "utf-8")
    try:
        proc = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise WBError("PROCESS_FAILED", "yt-dlp 启动失败", str(exc), retryable=True) from exc
    output = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0:
        raise classify_failure(output)
    body = (proc.stdout or "").strip()
    if not body:
        raise WBError("PROCESS_FAILED", "yt-dlp 没有返回信息", output[-4000:])
    for line in reversed(body.splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            data = json.loads(line)
        except ValueError:
            continue
        if isinstance(data, dict):
            return data
    raise WBError("PROCESS_FAILED", "yt-dlp 返回的不是 JSON", body[-4000:])


@dataclass
class YouTubeInfo:
    """探测结果：单视频或播放列表。"""

    kind: str
    title: str
    channel: str = ""
    channel_id: str = ""
    duration_ms: int = 0
    cover: str = ""
    video_id: str = ""
    playlist_id: str = ""
    description: str = ""
    language: str = ""
    chapters: list[dict[str, Any]] = field(default_factory=list)
    tracks: list[SubtitleTrack] = field(default_factory=list)
    entries: list[dict[str, Any]] = field(default_factory=list)
    raw: dict[str, Any] = field(default_factory=dict)

    def to_payload(self) -> dict[str, Any]:
        return {
            "platform": PLATFORM,
            "kind": self.kind,
            "title": self.title,
            "channel": self.channel,
            "channel_id": self.channel_id,
            "up_name": self.channel,
            "duration_ms": self.duration_ms,
            "cover": self.cover,
            "video_id": self.video_id,
            "external_id": self.video_id or self.playlist_id,
            "playlist_id": self.playlist_id,
            "description": self.description,
            "language": self.language,
            "chapters": self.chapters,
            "subtitles": [track.to_payload() for track in self.tracks],
            "subtitles_human": [track.to_payload() for track in self.tracks if not track.auto],
            "subtitles_auto": [track.to_payload() for track in self.tracks if track.auto],
            "entries": self.entries,
        }

    @property
    def auto_only(self) -> bool:
        return bool(self.tracks) and all(track.auto for track in self.tracks)


def _ms(seconds: Any) -> int:
    try:
        return int(round(float(seconds) * 1000))
    except (TypeError, ValueError):
        return 0


def _chapters(info: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for chapter in info.get("chapters") or []:
        if not isinstance(chapter, dict):
            continue
        out.append(
            {
                "title": str(chapter.get("title") or ""),
                "start_ms": _ms(chapter.get("start_time")),
                "end_ms": _ms(chapter.get("end_time")),
            }
        )
    return out


def info_from_json(raw: dict[str, Any], *, kind: str = "") -> YouTubeInfo:
    data = raw or {}
    video_id = str(data.get("id") or data.get("video_id") or "").strip()
    playlist_id = str(data.get("playlist_id") or "").strip()
    entries: list[dict[str, Any]] = []
    for entry in data.get("entries") or []:
        if not isinstance(entry, dict):
            continue
        entry_id = str(entry.get("id") or "").strip()
        if not entry_id:
            continue
        entries.append(
            {
                "video_id": entry_id,
                "external_id": entry_id,
                "title": str(entry.get("title") or entry_id),
                "duration_ms": _ms(entry.get("duration")),
                "url": canonical_url(entry_id),
                "cover": cover_for(entry_id, entry),
                "platform": PLATFORM,
            }
        )
    resolved_kind = kind or ("playlist" if entries else ("video" if video_id else "playlist"))
    language = str(data.get("language") or "")
    tracks = tracks_from_info(data)
    original_bucket = _lang_bucket(language) if language else ""
    if original_bucket:
        for track in tracks:
            track.original = _lang_bucket(track.language) == original_bucket
    return YouTubeInfo(
        kind=resolved_kind,
        title=str(data.get("title") or data.get("playlist_title") or video_id or "YouTube"),
        channel=str(data.get("channel") or data.get("uploader") or ""),
        channel_id=str(data.get("channel_id") or data.get("uploader_id") or ""),
        duration_ms=_ms(data.get("duration")),
        cover=cover_for(video_id, data),
        video_id=video_id,
        playlist_id=playlist_id,
        description=str(data.get("description") or ""),
        language=language,
        chapters=_chapters(data),
        tracks=tracks,
        entries=entries,
        raw=data,
    )


class YouTubeClient:
    """带 cookies/proxy 的 yt-dlp 客户端。每次调用都从配置里现读，不缓存凭据。"""

    def __init__(self, cookies_file: str = "", proxy: str = "", yt_dlp_path: str = "") -> None:
        self.cookies_file = str(cookies_file or "")
        self.proxy = str(proxy or "")
        # 自定义 yt-dlp 路径（download.yt_dlp_path）。空串 = 自动探测。
        self.yt_dlp_path = str(yt_dlp_path or "")

    def _base(self) -> list[str]:
        return _ytdlp_extra(self.cookies_file, self.proxy)

    def probe(self, url: str, *, timeout: int = 90) -> YouTubeInfo:
        parsed = parse_url(url)
        target = parsed["url"]
        args = [*self._base(), "--dump-single-json", "--skip-download"]
        if parsed["kind"] == "playlist":
            args += ["--flat-playlist"]
        args += [target]
        data = _run_json(args, timeout=timeout, yt_dlp_path=self.yt_dlp_path)
        info = info_from_json(data, kind=parsed["kind"])
        if parsed["video_id"]:
            info.video_id = parsed["video_id"]
        if parsed["playlist_id"]:
            info.playlist_id = parsed["playlist_id"]
        return info

    def resolve(self, url: str) -> dict[str, Any]:
        info = self.probe(url)
        parsed = parse_url(url)
        if info.kind == "playlist" or len(info.entries) > 1:
            items = []
            for index, entry in enumerate(info.entries):
                items.append(
                    {
                        "bvid": "",
                        "aid": 0,
                        "cid": 0,
                        "page": index + 1,
                        "title": entry["title"],
                        "part_title": "",
                        "page_count": len(info.entries),
                        "duration_ms": entry["duration_ms"],
                        "collection_index": index,
                        "cover": entry["cover"],
                        "platform": PLATFORM,
                        "external_id": entry["external_id"],
                        "source_url": entry["url"],
                        "chapters": [],
                        "subtitles": [],
                        "subtitles_auto_only": False,
                    }
                )
            return {
                "kind": "playlist",
                "title": info.title,
                "up_name": info.channel,
                "up_mid": None,
                "cover": info.cover,
                "collection_title": info.title,
                "season_id": None,
                "note": f"共 {len(items)} 个视频",
                "raw": json.dumps(info.raw, ensure_ascii=False)[:4000],
                "count": len(items),
                "items": items,
                "platform": PLATFORM,
                "playlist_id": info.playlist_id,
            }
        payload = info.to_payload()
        return {
            "kind": "single",
            "title": info.title,
            "up_name": info.channel,
            "up_mid": None,
            "cover": info.cover,
            "collection_title": "",
            "season_id": None,
            "note": "",
            "raw": json.dumps(info.raw, ensure_ascii=False)[:4000],
            "count": 1,
            "items": [
                {
                    "bvid": "",
                    "aid": 0,
                    "cid": 0,
                    "page": 1,
                    "title": info.title,
                    "part_title": "",
                    "page_count": 1,
                    "duration_ms": info.duration_ms,
                    "collection_index": None,
                    "cover": info.cover,
                    "platform": PLATFORM,
                    "external_id": info.video_id or parsed["external_id"],
                    "source_url": canonical_url(info.video_id or parsed["video_id"]),
                    "chapters": payload["chapters"],
                    "subtitles": payload["subtitles"],
                    "subtitles_auto_only": info.auto_only,
                }
            ],
        }

    def download_subtitle(
        self,
        url: str,
        track: SubtitleTrack,
        dest_dir: str | Path,
        *,
        timeout: int = 120,
    ) -> Path:
        """把一条字幕轨落成 dest_dir/subtitle.vtt（不下载视频）。"""
        binary = find_ytdlp(self.yt_dlp_path)
        if not binary:
            raise WBError("DEPENDENCY_MISSING", "缺少 yt-dlp，无法下载 YouTube 字幕")
        target_dir = Path(dest_dir)
        target_dir.mkdir(parents=True, exist_ok=True)
        args = [*self._base(), "--skip-download", "--sub-format", "vtt", "--convert-subs", "vtt"]
        args.append("--write-sub" if not track.auto else "--write-auto-sub")
        args += ["--sub-langs", track.language, "-o", "subtitle.%(ext)s", url]
        try:
            proc = subprocess.run(
                [*ytdlp_argv(binary), *args],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                cwd=str(target_dir),
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise WBError("PROCESS_FAILED", "下载 YouTube 字幕失败", str(exc)) from exc
        output = (proc.stdout or "") + "\n" + (proc.stderr or "")
        if proc.returncode != 0:
            raise classify_failure(output)
        for pattern in ("subtitle*.vtt", "subtitle*.srt"):
            for candidate in sorted(target_dir.glob(pattern)):
                return candidate
        raise WBError("NOT_FOUND", "yt-dlp 没有产出字幕文件", output[-4000:])


def probe_available(
    url: str, *, cookies_file: str = "", proxy: str = "", yt_dlp_path: str = ""
) -> YouTubeInfo:
    return YouTubeClient(cookies_file, proxy, yt_dlp_path).probe(url)


def resolve_available(
    url: str, *, cookies_file: str = "", proxy: str = "", yt_dlp_path: str = ""
) -> dict[str, Any]:
    return YouTubeClient(cookies_file, proxy, yt_dlp_path).resolve(url)


__all__ = [
    "PLATFORM",
    "SubtitleTrack",
    "YouTubeClient",
    "YouTubeInfo",
    "canonical_url",
    "clean_rolling_cues",
    "cover_for",
    "find_track",
    "info_from_json",
    "is_youtube_url",
    "normalize_cover",
    "parse_srt",
    "parse_subtitle_file",
    "parse_url",
    "parse_vtt",
    "probe_available",
    "resolve_available",
    "select_track",
    "short_url",
    "tracks_from_info",
]
