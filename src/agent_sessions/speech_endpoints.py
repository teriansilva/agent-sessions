"""Speech endpoints for calling HQ (#1397): the ONE module that talks to STT and TTS servers.

Speech is configured like the HQ model: each side is an OpenAI-compatible endpoint, a base URL, an
optional token and a model. The same code serves a self-hosted server (faster-whisper, Speaches,
Kokoro-FastAPI, VoxCPM, …) and OpenAI. Nothing here is vendor-specific beyond what the contract
below allows a server to differ in.

**The contract** (the P0 ADR, ``docs/voice/adr-p0.md``):

- Transcription: ``POST <base>/audio/transcriptions``, multipart ``file`` (16-bit mono WAV) +
  ``model`` (+ ``language``, ``response_format=json``); the reply is ``{"text": …}``.
- Synthesis: ``POST <base>/audio/speech``, JSON ``{model, input, voice, response_format: "pcm"}``
  (+ ``speed``, ``language``). The reply is EITHER raw 16-bit mono PCM at 24 kHz (what OpenAI sends
  for ``pcm``) OR a WAV file (servers that ignore ``pcm``, e.g. VoxCPM's 48 kHz WAV). Which one is
  decided by the bytes (a ``RIFF`` header) and the content type, never assumed. A reply LABELLED
  compressed (``audio/mpeg`` …) is never played: some gateways put that label on the PCM too, and
  raw PCM can't be told from compressed audio by its bytes, so the sentence is asked for again
  with ``response_format: "wav"`` and that endpoint configuration is asked for WAV from then on
  (#1709). A
  streamed reply is consumed as it arrives, so a server that streams gives earlier first audio.
- Discovery: ``GET <base>/models``; voices from ``GET <base>/audio/voices`` (Kokoro-FastAPI) or
  ``GET <base>/health`` (``voices``), else none: the operator enters the voice by hand.
- Token: optional. Sent only as ``Authorization: Bearer`` to the endpoint's own origin.

**Transport rules, the same as the AI endpoint** (``docs/invariants/ai-key-origin.md``): no ambient
proxies (``trust_env=False``), no redirects (a redirect could carry the token elsewhere), TLS
verified, and a host that resolves to a link-local, multicast or unspecified address (cloud
metadata services live there) is refused before any request. Loopback and private LAN addresses are
allowed on purpose: self-hosting is the point.

Every outbound call is in ``_request``, the single inventoried site
(``tests/test_prompts_registry.py``).
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import ipaddress
import os
import re
import socket
import struct
import time
import wave
from collections.abc import AsyncIterator, Callable
from dataclasses import dataclass
from urllib.parse import urlsplit

import httpx

from . import net_vetting
from .error_text import said

#: OpenAI's `pcm` format: 16-bit little-endian mono at this rate.
OPENAI_PCM_RATE = 24_000
#: Bounds on what a server may send back, so a misbehaving endpoint cannot exhaust memory.
TRANSCRIPT_MAX_BYTES = 256 * 1024
FEED_SLICE = 64 * 1024  # bytes resampled per step (bounded event-loop work)
SPEECH_MAX_BYTES = 48 * 1024 * 1024
LIST_MAX_BYTES = 512 * 1024
#: The sample rates and channel counts a speech reply may claim.
RATE_MIN, RATE_MAX = 8_000, 96_000
#: Bounds on what we send.
TEXT_MAX = 4_000
AUDIO_MAX_BYTES = 16 * 1024 * 1024

CONNECT_TIMEOUT_S = 5.0
TRANSCRIBE_TIMEOUT_S = 30.0
SYNTH_TIMEOUT_S = 60.0
LIST_TIMEOUT_S = 8.0

#: Test seam: tests mount an `httpx.MockTransport` here.
_TRANSPORT: httpx.AsyncBaseTransport | None = None


class SpeechError(Exception):
    """A speech endpoint call failed. `code` is stable and short (the UI names the failure from
    it); `detail` is safe to show (never the token, never the reply body beyond a bounded line)."""

    def __init__(self, code: str, detail: str, *, status: int | None = None):
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status


@dataclass(frozen=True)
class Endpoint:
    """One side of the speech configuration, as the server resolved it (token included). Never
    serialized to a client; `public()` is the client view."""

    base_url: str
    model: str = ""
    api_key: str = ""

    @property
    def base(self) -> str:
        return self.base_url.strip().rstrip("/")

    def public(self) -> dict:
        return {"base_url": self.base_url, "model": self.model, "api_key_set": bool(self.api_key)}


# --- destination checks ------------------------------------------------------------------------


def classify_host(url: str) -> str:
    """`loopback` / `lan` / `remote` / `invalid` for the "where your call goes" panel. Literal
    addresses are classified directly; a name is classified by its usual suffixes only — this is a
    label, never a security decision (`_vet_destination` is)."""
    try:
        host = (urlsplit(url.strip()).hostname or "").lower()
    except ValueError:
        return "invalid"
    if not host:
        return "invalid"
    if host in ("localhost",) or host.endswith(".localhost"):
        return "loopback"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        if host.endswith((".lan", ".local", ".home", ".internal", ".home.arpa")) or "." not in host:
            return "lan"
        return "remote"
    if ip.is_loopback:
        return "loopback"
    if ip.is_private:
        return "lan"
    return "remote"


# The vetted-address rule is shared with the connectors (#1750): `net_vetting`. The names below
# stay so this module's callers and tests are unchanged.
_METADATA = net_vetting.METADATA
_unsafe_ip = net_vetting.unsafe_ip
_Pinned = net_vetting.Pinned


async def _resolve(host: str, port: int) -> list[str]:
    """Every address `host` resolves to. A seam of its own so tests can pin resolution whatever
    event loop runs them."""
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


async def _vet_destination(url: str) -> _Pinned:
    """Resolve the URL's host ONCE, refuse it when any address is link-local (169.254/16,
    fe80::/10 — where cloud metadata services answer), multicast, unspecified or reserved, and
    pin the connection to a vetted address (`net_vetting.vet`, speech's scheme policy: http or
    https). Connecting by name again would resolve again, and a rebinding name could answer
    differently the second time (Hermes on #1621)."""
    # `_resolve` is looked up at call time, so a test that patches it is honoured.
    return await net_vetting.vet(url, resolve=_resolve, error=SpeechError)


# --- the one outbound site ---------------------------------------------------------------------


def _client(timeout: float, uds: str | None = None) -> httpx.AsyncClient:
    transport = _TRANSPORT
    if transport is None and uds is not None:
        transport = httpx.AsyncHTTPTransport(uds=uds)  # the local server: its socket, never TCP
    return httpx.AsyncClient(
        timeout=httpx.Timeout(timeout, connect=CONNECT_TIMEOUT_S),
        transport=transport,
        trust_env=False,
        follow_redirects=False,
    )


def _headers(ep: Endpoint) -> dict[str, str]:
    return {"Authorization": f"Bearer {ep.api_key}"} if ep.api_key else {}


#: How much of a refused request's body is read for its error code (#1716).
ERROR_BODY_MAX = 4096


async def _refusal_code(resp: httpx.Response) -> str | None:
    """`unsupported_language` from a 400/422's bounded JSON body ``{"error": {"code": …}}`` —
    the one code the caller acts on (#1716: never retried without the language). Anything
    else, or a body that can't be read, is None: the refusal stays the generic one."""
    import json as _json

    try:
        raw = await _read_bounded(resp, ERROR_BODY_MAX)
        err = _json.loads(raw).get("error")
        code = err.get("code") if isinstance(err, dict) else None
    except Exception:  # noqa: BLE001 — unreadable: the generic refusal
        return None
    return code if code == "unsupported_language" else None


def _status_error(status: int, where: str) -> SpeechError:
    if status in (401, 403):
        return SpeechError(
            "rejected",
            said(
                f"{where} rejected the token ({status})",
                "errorsVoice.speech.rejectedToken",
                where=str(where),
                status=str(status),
            ),
            status=status,
        )
    if status in (404, 405):
        return SpeechError(
            "unsupported",
            said(
                f"{where} does not offer this ({status})",
                "errorsVoice.speech.doesOffer",
                where=str(where),
                status=str(status),
            ),
            status=status,
        )
    if 300 <= status < 400:
        return SpeechError(
            "redirect",
            said(
                f"{where} answered with a redirect, which is not followed",
                "errorsVoice.speech.answeredRedirectWhichFollowed",
                where=str(where),
            ),
            status=status,
        )
    return SpeechError(
        "failed",
        said(
            f"{where} answered {status}",
            "errorsVoice.speech.answered",
            where=str(where),
            status=str(status),
        ),
        status=status,
    )


#: This machine's speech server (`agent-sessions voice serve`, #1397 P4) is named by its loopback
#: URL in the settings, but it is reached ONLY over its Unix socket in the 0700 voice dir: loopback
#: is no boundary between local users (another user could bind the TCP port while ours is down),
#: a socket in an owner-only directory is. Nothing is ever sent to that TCP port.
LOCAL_SERVER_PORT = 8766


def _is_local_server(ep: Endpoint) -> bool:
    u = urlsplit(ep.base)
    return u.hostname in ("127.0.0.1", "localhost", "::1") and u.port == LOCAL_SERVER_PORT


def local_socket() -> str:
    """The local speech server's socket: from the worker's environment, else the voice dir."""
    env = os.environ.get("AGENT_SESSIONS_SPEECH_SOCKET")
    if env:
        return env
    from . import voice_setup

    return str(voice_setup.socket_path())


@contextlib.asynccontextmanager
async def _request(
    ep: Endpoint,
    method: str,
    path: str,
    *,
    timeout: float,
    json: dict | None = None,
    data: dict | None = None,
    files: dict | None = None,
):
    """THE outbound call (inventoried). Yields the streaming response once its status is 2xx."""
    url = f"{ep.base}{path}"
    uds = local_socket() if _is_local_server(ep) else None
    dest = await _vet_destination(url)
    # identity only: a compressed reply would be inflated before any cap could see it.
    headers = {**_headers(ep), "Host": dest.host_header, "Accept-Encoding": "identity"}
    extensions = {"sni_hostname": dest.sni} if dest.sni else None
    try:
        async with _client(timeout, uds) as client:
            req = client.build_request(
                method,
                dest.url,
                json=json,
                data=data,
                files=files,
                headers=headers,
                extensions=extensions,
            )
            resp = await client.send(req, stream=True)
            try:
                if (
                    path == "/audio/speech"  # only synthesis speaks a language (review of #1751)
                    and resp.status_code in (400, 422)
                    and await _refusal_code(resp)
                ):
                    raise SpeechError(
                        "unsupported_language",
                        said(
                            f"{urlsplit(url).netloc} cannot speak that language",
                            "errorsVoice.speech.cannotSpeakLanguage",
                            netloc=str(urlsplit(url).netloc),
                        ),
                        status=resp.status_code,
                    )
                if not 200 <= resp.status_code < 300:
                    raise _status_error(resp.status_code, urlsplit(url).netloc)
                if resp.headers.get("content-encoding", "identity").strip().lower() not in (
                    "", "identity"
                ):  # fmt: skip
                    raise SpeechError(
                        "unsupported_encoding",
                        said(
                            f"{urlsplit(url).netloc} answered compressed; only identity is "
                            "accepted",
                            "errorsVoice.speech.answeredCompressedIdentityAccepted",
                            netloc=str(urlsplit(url).netloc),
                        ),
                    )
                yield resp
            finally:
                await resp.aclose()
    except SpeechError:
        raise
    except httpx.TimeoutException as e:
        raise SpeechError(
            "timeout",
            said(
                f"{urlsplit(url).netloc} did not answer in time",
                "errorsVoice.speech.didAnswerTime",
                netloc=str(urlsplit(url).netloc),
            ),
        ) from e
    except httpx.HTTPError as e:
        raise SpeechError(
            "unreachable",
            said(
                f"{urlsplit(url).netloc} could not be reached",
                "errorsVoice.speech.couldReached",
                netloc=str(urlsplit(url).netloc),
            ),
        ) from e


async def _read_bounded(resp: httpx.Response, cap: int) -> bytes:
    buf = bytearray()
    async for chunk in resp.aiter_bytes():
        buf += chunk
        if len(buf) > cap:
            raise SpeechError(
                "too_large",
                said(
                    "the endpoint answered with more data than allowed",
                    "errorsVoice.speech.endpointAnsweredMoreData",
                ),
            )
    return bytes(buf)


# --- audio helpers -----------------------------------------------------------------------------


def pcm16_to_wav(pcm: bytes, rate: int) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return out.getvalue()


#: Labels that claim compressed audio. Some gateways put `audio/mpeg` on EVERY reply, the PCM
#: asked for included — and raw PCM has no reserved bytes, so no sniff can tell the two apart
#: (#1709: every heuristic tried was beaten by a valid PCM reply). Such a reply is never played:
#: the sentence is asked for again as WAV, whose RIFF header says what it is.
COMPRESSED_LABELS = ("mpeg", "mp3", "ogg", "opus", "aac", "flac")
#: Endpoint configurations whose PCM came back labelled compressed: asked for WAV from then on,
#: for this process. Keyed by the WHOLE request target — base URL, model, credential AND voice
#: (Hermes 7139, 7149: one key's or one voice's gateway route may differ from another's) — as a
#: digest, so no credential is held here. Bounded; forgetting one only costs one more retry.
_WAV_ENDPOINTS: set[str] = set()
_WAV_ENDPOINTS_MAX = 64


class _CompressedLabel(SpeechError):
    """A `pcm` request answered with a compressed label, before any audio was played."""


def _wav_key(ep: Endpoint, voice: str) -> str:
    import hashlib

    return hashlib.sha256("\0".join((ep.base, ep.model, ep.api_key, voice)).encode()).hexdigest()


def _remember_wav(ep: Endpoint, voice: str) -> None:
    if len(_WAV_ENDPOINTS) >= _WAV_ENDPOINTS_MAX:
        _WAV_ENDPOINTS.clear()
    _WAV_ENDPOINTS.add(_wav_key(ep, voice))


def parse_wav_header(head: bytes) -> tuple[int, int, int, int] | None:
    """`(sample_rate, channels, bits, data_offset)` from the start of a RIFF/WAVE stream, or None
    when `head` is not (yet) a complete header. Tolerates extra chunks before `data` and a
    streaming `data` size of 0/0xFFFFFFFF."""
    if len(head) < 12 or head[:4] != b"RIFF" or head[8:12] != b"WAVE":
        return None
    pos = 12
    fmt: tuple[int, int, int] | None = None
    while pos + 8 <= len(head):
        cid = head[pos : pos + 4]
        size = struct.unpack("<I", head[pos + 4 : pos + 8])[0]
        body = pos + 8
        if cid == b"fmt ":
            if body + 16 > len(head):
                return None
            audio_format, channels, rate = struct.unpack("<HHI", head[body : body + 8])
            bits = struct.unpack("<H", head[body + 14 : body + 16])[0]
            if audio_format not in (1, 0xFFFE):
                raise SpeechError(
                    "unsupported_audio",
                    said(
                        "the endpoint returned non-PCM WAV",
                        "errorsVoice.speech.endpointReturnedNonPcm",
                    ),
                )
            # Untrusted header fields: a zero or tiny rate would divide by zero or multiply the
            # audio without bound when resampled (Hermes on #1621).
            if not RATE_MIN <= rate <= RATE_MAX or not 1 <= channels <= 8 or bits != 16:
                raise SpeechError(
                    "unsupported_audio",
                    said(
                        "the endpoint returned WAV with an unsupported rate, channel count or "
                        "width",
                        "errorsVoice.speech.endpointReturnedWavUnsupported",
                    ),
                )
            fmt = (rate, channels, bits)
        elif cid == b"data":
            if fmt is None:
                raise SpeechError(
                    "unsupported_audio",
                    said("WAV data before its format", "errorsVoice.speech.wavDataBeforeFormat"),
                )
            return (*fmt, body)
        pos = body + size + (size & 1)
    return None


def to_mono16(pcm: bytes, channels: int, bits: int) -> bytes:
    """Interleaved PCM → 16-bit mono (first channel). Only 16-bit input is accepted."""
    if bits != 16:
        raise SpeechError(
            "unsupported_audio",
            said(
                f"{bits}-bit audio is not supported",
                "errorsVoice.speech.bitAudioSupported",
                bits=str(bits),
            ),
        )
    if channels == 1:
        return pcm
    frame = 2 * channels
    usable = len(pcm) - len(pcm) % frame
    return b"".join(pcm[i : i + 2] for i in range(0, usable, frame))


class Resampler:
    """Linear-interpolation resampler for 16-bit mono PCM that keeps its PHASE across chunks:
    the fractional read position and the samples it still needs carry over, so a stream cut
    into chunks of any size produces the same audio as one buffer (Hermes on #1621). Good
    enough for speech; dependency-free."""

    def __init__(self, src: int, dst: int) -> None:
        if not (RATE_MIN <= src <= RATE_MAX and RATE_MIN <= dst <= RATE_MAX):
            raise SpeechError(
                "unsupported_audio",
                said("unsupported sample rate", "errorsVoice.speech.unsupportedSampleRate"),
            )
        self.src, self.dst = src, dst
        self.step = src / dst
        self.buf: list[int] = []
        self.t = 0.0  # next output position, in source samples from buf[0]

    def feed(self, pcm: bytes) -> bytes:
        if self.src == self.dst:
            return pcm
        n = len(pcm) // 2
        if n:
            self.buf.extend(struct.unpack(f"<{n}h", pcm[: n * 2]))
        buf, t, step, out = self.buf, self.t, self.step, []
        while t + 1 < len(buf):
            j = int(t)
            a = buf[j]
            out.append(int(a + (buf[j + 1] - a) * (t - j)))
            t += step
        # Drop what no later position needs — never more than was received: the read position
        # may already be past the buffer (downsampling), and those samples are still to come.
        keep = min(int(t), len(buf))
        self.buf = buf[keep:]
        self.t = t - keep
        return struct.pack(f"<{len(out)}h", *out) if out else b""

    def flush(self) -> bytes:
        """The tail: positions that land on the last sample."""
        if self.src == self.dst or not self.buf:
            return b""
        out = []
        while self.t < len(self.buf):
            out.append(self.buf[int(self.t)])
            self.t += self.step
        self.buf = []
        return struct.pack(f"<{len(out)}h", *out) if out else b""


def resample16(pcm: bytes, src: int, dst: int) -> bytes:
    """One buffer, resampled (see `Resampler`)."""
    if src == dst or not pcm:
        return pcm
    r = Resampler(src, dst)
    return r.feed(pcm) + r.flush()


# --- the calls ---------------------------------------------------------------------------------


@dataclass
class Transcript:
    text: str
    language: str | None
    seconds: float
    #: The reply was a JSON object (not a `response_format=text` body or an error page).
    structured: bool = True
    #: The reply carried a non-empty `language` — even one `language_code` cannot map.
    reported_language: bool = False
    #: The reply had a `language` KEY at all (even empty or null): only its ABSENCE shows an
    #: endpoint that does not report languages.
    language_key: bool = False


async def transcribe(
    ep: Endpoint,
    pcm: bytes,
    rate: int,
    *,
    language: str | None = None,
    prompt: str | None = None,
    detect: bool = False,
    languages: tuple[str, ...] = (),
    language_hint: str | None = None,
) -> Transcript:
    """Transcribe one utterance of 16-bit mono PCM. `languages` (and `language_hint`, the
    conversation's language so far) confine the server's choice of language to the ones the
    call listens in (#1996); they are sent ONLY by a caller that saw the server list the
    feature (`stt_features`), since a strict server may refuse a field it does not know, and
    never together with a fixed `language`."""
    if not pcm:
        return Transcript("", None, 0.0)
    wav = pcm16_to_wav(pcm, rate)
    if len(wav) > AUDIO_MAX_BYTES:
        raise SpeechError(
            "too_large",
            said(
                "the utterance is too long to transcribe",
                "errorsVoice.speech.utteranceTooLongTranscribe",
            ),
        )
    # `verbose_json` carries the detected language (#1397 P3); asked for only when the endpoint was
    # found to support it, so a strict server never gets a format it refuses.
    data = {
        "model": ep.model or "whisper-1",
        "response_format": "verbose_json" if detect else "json",
    }
    if language:
        data["language"] = language
    elif languages:
        data["languages"] = ",".join(languages)
        if language_hint in languages:
            data["language_hint"] = language_hint
    if prompt:
        data["prompt"] = prompt[:400]
    started = time.monotonic()
    async with _request(
        ep,
        "POST",
        "/audio/transcriptions",
        timeout=TRANSCRIBE_TIMEOUT_S,
        data=data,
        files={"file": ("utterance.wav", wav, "audio/wav")},
    ) as resp:
        body = await _read_bounded(resp, TRANSCRIPT_MAX_BYTES)
    seconds = time.monotonic() - started
    try:
        import json as _json

        parsed = _json.loads(body)
        text = parsed.get("text") if isinstance(parsed, dict) else None
        lang = parsed.get("language") if isinstance(parsed, dict) else None
        structured = isinstance(parsed, dict)
        reported = structured and isinstance(lang, str) and bool(lang.strip())
        keyed = structured and "language" in parsed
    except ValueError:
        text, lang = body.decode("utf-8", "replace"), None  # response_format=text servers
        structured = reported = keyed = False
    if not isinstance(text, str):
        raise SpeechError(
            "malformed",
            said(
                "the transcription reply has no text", "errorsVoice.speech.transcriptionReplyText"
            ),
        )
    return Transcript(text.strip(), language_code(lang), seconds, structured, reported, keyed)


# Whisper's language names (what OpenAI's `verbose_json` reports, e.g. "english"), to ISO 639-1.
_WHISPER_LANGUAGES = {
    "afrikaans": "af", "albanian": "sq", "amharic": "am", "arabic": "ar", "armenian": "hy",
    "assamese": "as", "azerbaijani": "az", "bashkir": "ba", "basque": "eu", "belarusian": "be",
    "bengali": "bn", "bosnian": "bs", "breton": "br", "bulgarian": "bg", "catalan": "ca",
    "chinese": "zh", "croatian": "hr", "czech": "cs", "danish": "da", "dutch": "nl",
    "english": "en", "estonian": "et", "faroese": "fo", "finnish": "fi", "french": "fr",
    "galician": "gl", "georgian": "ka", "german": "de", "greek": "el", "gujarati": "gu",
    "haitian creole": "ht", "hausa": "ha", "hawaiian": "haw", "hebrew": "he", "hindi": "hi",
    "hungarian": "hu", "icelandic": "is", "indonesian": "id", "italian": "it", "japanese": "ja",
    "javanese": "jw", "kannada": "kn", "kazakh": "kk", "khmer": "km", "korean": "ko", "lao": "lo",
    "latin": "la", "latvian": "lv", "lingala": "ln", "lithuanian": "lt", "luxembourgish": "lb",
    "macedonian": "mk", "malagasy": "mg", "malay": "ms", "malayalam": "ml", "maltese": "mt",
    "maori": "mi", "marathi": "mr", "mongolian": "mn", "myanmar": "my", "nepali": "ne",
    "norwegian": "no", "nynorsk": "nn", "occitan": "oc", "pashto": "ps", "persian": "fa",
    "polish": "pl", "portuguese": "pt", "punjabi": "pa", "romanian": "ro", "russian": "ru",
    "sanskrit": "sa", "serbian": "sr", "shona": "sn", "sindhi": "sd", "sinhala": "si",
    "slovak": "sk", "slovenian": "sl", "somali": "so", "spanish": "es", "sundanese": "su",
    "swahili": "sw", "swedish": "sv", "tagalog": "tl", "tajik": "tg", "tamil": "ta", "tatar": "tt",
    "telugu": "te", "thai": "th", "tibetan": "bo", "turkish": "tr", "turkmen": "tk",
    "ukrainian": "uk", "urdu": "ur", "uzbek": "uz", "vietnamese": "vi", "welsh": "cy",
    "yiddish": "yi", "yoruba": "yo", "cantonese": "yue",
}  # fmt: skip


def language_code(value: object) -> str | None:
    """A reported language as a two-letter code, or None (unknown: never guessed)."""
    if not isinstance(value, str):
        return None
    if re.fullmatch(r"[a-z]{2}", value):
        return value
    code = _WHISPER_LANGUAGES.get(value.strip().lower())
    return code if code is not None and re.fullmatch(r"[a-z]{2}", code) else None


async def synthesize(
    ep: Endpoint,
    text: str,
    *,
    voice: str,
    out_rate: int,
    speed: float | None = None,
    language: str | None = None,
    extra: dict | None = None,
    plain_fallback: Callable[[], None] | None = None,
) -> AsyncIterator[bytes]:
    """Synthesize `text` and yield 16-bit mono PCM at `out_rate`, chunk by chunk as the endpoint
    delivers it. Raw PCM (OpenAI `pcm`) and WAV replies are both handled; anything else fails.

    `plain_fallback` (#1635 review): a server that REFUSES the request (400/422, before any audio)
    while optional fields were sent — `speed`, `language`, `extra` — is asked once more without
    them, and the callback is told so the caller stops sending them. Never for a conformance
    probe, which must see the refusal."""
    optional = speed is not None or bool(language) or bool(extra)
    got = False
    try:
        async with contextlib.aclosing(
            _synthesize_any(ep, text, voice=voice, out_rate=out_rate, speed=speed,
                            language=language, extra=extra)
        ) as chunks:  # fmt: skip
            async for chunk in chunks:
                got = True
                yield chunk
    except SpeechError as e:
        if (
            got
            or not optional
            or plain_fallback is None
            or e.status not in (400, 422)
            # #1716: a language the server cannot speak is not an optional field to drop —
            # asking again without it would read the text with another language's sounds.
            or e.code == "unsupported_language"
        ):
            raise
        plain_fallback()
        async with contextlib.aclosing(
            _synthesize_any(ep, text, voice=voice, out_rate=out_rate)
        ) as chunks:
            async for chunk in chunks:
                yield chunk


async def _synthesize_any(ep: Endpoint, text: str, **kw) -> AsyncIterator[bytes]:
    """`pcm`, as always — or `wav` where a reply labelled compressed showed the target mislabels
    its PCM (#1709): that reply is dropped unplayed and the sentence asked for again as WAV.

    The target (URL, model, credential and voice) is remembered as WAV only once a WAV reply has
    PLAYED. A remembered target whose WAV fails before any audio is forgotten and asked for PCM in
    the same call — a reply labelled compressed is still never played (second review, Hermes
    7149). A WAV retry that fails before any audio reports the ORIGINAL refusal ("the endpoint
    returned audio/mpeg"), with no HTTP status, so it is never taken for a refused optional field
    (`plain_fallback`)."""
    key = _wav_key(ep, kw["voice"])
    if key in _WAV_ENDPOINTS:
        played = False
        try:
            async with contextlib.aclosing(
                _synthesize(ep, text, response_format="wav", **kw)
            ) as chunks:
                async for chunk in chunks:
                    played = True
                    yield chunk
            return
        except SpeechError as e:
            if played or e.code == "unsupported_language":
                # #1716: a language it cannot speak is final in EVERY format — asking for PCM
                # instead could get the text read with another language's sounds.
                raise
            _WAV_ENDPOINTS.discard(key)  # it stopped taking WAV: ask it for PCM below
    try:
        async with contextlib.aclosing(_synthesize(ep, text, **kw)) as chunks:
            async for chunk in chunks:
                yield chunk
        return
    except _CompressedLabel as e:
        label = SpeechError(e.code, e.detail)
    played = False
    try:
        async with contextlib.aclosing(
            _synthesize(ep, text, response_format="wav", **kw)
        ) as chunks:
            async for chunk in chunks:
                if not played:
                    played = True
                    _remember_wav(ep, kw["voice"])
                yield chunk
    except SpeechError as e:
        if played or e.code == "unsupported_language":
            raise  # #1716: the precise, final refusal, not the compressed-label one
        raise label from None


async def _synthesize(
    ep: Endpoint,
    text: str,
    *,
    voice: str,
    out_rate: int,
    speed: float | None = None,
    language: str | None = None,
    extra: dict | None = None,
    response_format: str = "pcm",
) -> AsyncIterator[bytes]:
    text = text.strip()[:TEXT_MAX]
    if not text:
        return
    body: dict = {
        "model": ep.model or "tts-1",
        "input": text,
        "voice": voice,
        "response_format": response_format,
    }
    if speed is not None:
        body["speed"] = speed
    if language:
        body["language"] = language
    if extra:
        body.update({k: v for k, v in extra.items() if k not in body})
    async with _request(ep, "POST", "/audio/speech", timeout=SYNTH_TIMEOUT_S, json=body) as resp:
        ctype = resp.headers.get("content-type", "").lower()
        head = bytearray()
        fmt: tuple[int, int, int] | None = None  # rate, channels, bits
        total = 0
        produced = 0
        carry = b""
        resampler: Resampler | None = None
        remaining: int | None = None  # bytes of WAV `data` still to play (None: to the end)
        after = b""  # bytes past a sized `data` chunk, held until they are understood

        def decide(head: bytes, final: bool) -> tuple[tuple[int, int, int], bytes] | None:
            """The stream's format and its first audio bytes, once enough has arrived to tell a
            WAV header from raw PCM (a short first read must not be taken for raw audio)."""
            nonlocal remaining
            if head[:4] == b"RIFF" or "wav" in ctype:
                parsed = parse_wav_header(head)
                if parsed is None:
                    if len(head) > 64 * 1024 or final:
                        raise SpeechError(
                            "unsupported_audio",
                            said("unreadable WAV header", "errorsVoice.speech.unreadableWavHeader"),
                        )
                    return None
                rate, channels, bits, off = parsed
                size = struct.unpack("<I", head[off - 4 : off])[0]
                remaining = None if size in (0, 0xFFFFFFFF) else size
                return (rate, channels, bits), head[off:]
            if len(head) < 12 and not final and b"RIFF".startswith(head[:4]):
                return None  # could still become a RIFF header
            if response_format == "wav":  # asked for WAV: nothing else is played
                raise SpeechError(
                    "unsupported_audio",
                    said(
                        f"the endpoint returned {ctype or 'no WAV'}",
                        "errorsVoice.speech.endpointReturned",
                        none="yes" if not ctype else "no",
                        ctype=str(ctype or ""),
                    ),
                )
            if any(t in ctype for t in COMPRESSED_LABELS):
                # Compressed audio, or PCM a gateway mislabelled: no byte sniff tells them apart,
                # so neither is played — `_synthesize_any` asks for WAV instead.
                raise _CompressedLabel("unsupported_audio", f"the endpoint returned {ctype}")
            return (OPENAI_PCM_RATE, 1, 16), head

        def produce(chunk: bytes) -> list[bytes]:
            nonlocal carry, produced, remaining, resampler, after
            if remaining is not None:
                after += chunk[remaining:]
                chunk = chunk[:remaining]
                remaining -= len(chunk)
            if resampler is None:
                resampler = Resampler(fmt[0], out_rate)
            data = carry + chunk
            frame = 2 * fmt[1]
            cut = len(data) - len(data) % frame
            carry = data[cut:]
            outs = []
            # Bounded work per step: never resample more than one slice before checking the cap.
            step = FEED_SLICE - FEED_SLICE % frame  # whole frames only (3, 5, 6, 7 channels)
            for i in range(0, cut, step):
                out = resampler.feed(to_mono16(data[i : min(i + step, cut)], fmt[1], fmt[2]))
                produced += len(out)
                if produced > SPEECH_MAX_BYTES:  # bounded AFTER resampling, too
                    raise SpeechError(
                        "too_large",
                        said(
                            "the endpoint sent more audio than allowed",
                            "errorsVoice.speech.endpointSentMoreAudio",
                        ),
                    )
                if out:
                    outs.append(out)
            return outs

        def drain(final: bool) -> tuple[list[bytes], bool]:
            """What follows a sized WAV `data` chunk, as `(audio, stop)`:
            * another `RIFF` header (a server sending one WAV per sentence) plays on, in the same
              format, or stops if the format changed;
            * a metadata chunk (an ASCII id such as `LIST`) ends the audio;
            * anything else means the header understated the length (Python's `wave` writing to
              a pipe does), so it plays to the end."""
            nonlocal after, remaining
            outs: list[bytes] = []
            while remaining == 0 and after:
                buf = bytes(after)
                if len(buf) < 8 and not final:
                    return outs, False  # a chunk id and its size first, then judge
                if buf[:4] == b"RIFF":
                    parsed = parse_wav_header(buf)
                    if parsed is None:
                        if final or len(buf) > 64 * 1024:
                            return outs, True
                        return outs, False  # wait for the rest of the header
                    rate, channels, bits, off = parsed
                    if (rate, channels, bits) != fmt:
                        return outs, True
                    size = struct.unpack("<I", buf[off - 4 : off])[0]
                    after, remaining = b"", None if size in (0, 0xFFFFFFFF) else size
                    outs += produce(buf[off:])
                    continue
                if len(buf) >= 4 and all(0x20 <= c < 0x7F for c in buf[:4]):
                    return outs, True  # a metadata chunk: the audio is over
                after, remaining = b"", None  # an understated header: play to the end
                outs += produce(buf)
            return outs, False

        async for chunk in resp.aiter_bytes():
            total += len(chunk)
            if total > SPEECH_MAX_BYTES:
                raise SpeechError(
                    "too_large",
                    said(
                        "the endpoint sent more audio than allowed",
                        "errorsVoice.speech.endpointSentMoreAudio",
                    ),
                )
            if fmt is None:
                head += chunk
                got = decide(bytes(head), final=False)
                if got is None:
                    continue
                fmt, chunk = got
            elif remaining == 0:
                after += chunk
                chunk = b""
            for out in produce(chunk) if chunk else []:
                yield out
                await asyncio.sleep(0)
            outs, stop = drain(final=False)
            for out in outs:
                yield out
            if stop:
                break
        else:
            if fmt is None and head:
                fmt, first = decide(bytes(head), final=True)
                for out in produce(first):
                    yield out
            outs, _ = drain(final=True)
            for out in outs:
                yield out
        if resampler is not None:
            tail = resampler.flush()
            if tail:
                produced += len(tail)
                if produced > SPEECH_MAX_BYTES:  # the flushed tail counts against the cap too
                    raise SpeechError(
                        "too_large",
                        said(
                            "the endpoint sent more audio than allowed",
                            "errorsVoice.speech.endpointSentMoreAudio",
                        ),
                    )
                yield tail


async def list_models(ep: Endpoint) -> list[str]:
    async with _request(ep, "GET", "/models", timeout=LIST_TIMEOUT_S) as resp:
        body = await _read_bounded(resp, LIST_MAX_BYTES)
    import json as _json

    try:
        parsed = _json.loads(body)
    except ValueError as e:
        raise SpeechError(
            "malformed", said("the model list is not JSON", "errorsVoice.speech.modelListJson")
        ) from e
    data = parsed.get("data") if isinstance(parsed, dict) else None
    if not isinstance(data, list):
        raise SpeechError(
            "malformed", said("the model list has no data", "errorsVoice.speech.modelListData")
        )
    return [m["id"] for m in data if isinstance(m, dict) and isinstance(m.get("id"), str)][:200]


#: The transcription request fields a server may list for a model (`stt_features`).
STT_FEATURES = frozenset({"languages", "language_hint"})


async def stt_features(ep: Endpoint) -> frozenset[str]:
    """Which optional transcription fields the STT server says it honours for `ep`'s model: the
    `features` list on that model's entry in `/models` (a server that lists none, or no such
    model, or cannot be asked: none). Only names in STT_FEATURES count."""
    import json as _json

    try:
        async with _request(ep, "GET", "/models", timeout=LIST_TIMEOUT_S) as resp:
            body = await _read_bounded(resp, LIST_MAX_BYTES)
        parsed = _json.loads(body)
    except (SpeechError, ValueError):
        return frozenset()
    data = parsed.get("data") if isinstance(parsed, dict) else None
    if not isinstance(data, list):
        return frozenset()
    models = [m for m in data if isinstance(m, dict)]
    mine = [m for m in models if m.get("id") == ep.model] or (models if len(models) == 1 else [])
    out: set[str] = set()
    for m in mine[:1]:
        feats = m.get("features")
        if isinstance(feats, list):
            out |= {f for f in feats if isinstance(f, str)} & STT_FEATURES
    return frozenset(out)


async def list_voices(ep: Endpoint) -> list[str] | None:
    """The TTS endpoint's voices, or None when it publishes no list (enter the voice by hand)."""
    return (await discover(ep))["voices"]


def _names(items: object) -> list[str] | None:
    if not isinstance(items, list):
        return None
    names = [
        v if isinstance(v, str) else v.get("id") or v.get("name")
        for v in items
        if isinstance(v, str) or isinstance(v, dict)
    ]
    return [n for n in names if isinstance(n, str) and len(n) <= 120][:200]


def _languages(value: object) -> list[str] | None:
    """A server's languages as ISO 639-1 codes: a list, or a string such as "en,de + 28 others"
    (only the codes it names are taken)."""
    if isinstance(value, list):
        out = [v for v in value if isinstance(v, str)]
    elif isinstance(value, str):
        out = re.findall(r"\b([a-z]{2})\b", value.split("(")[0])
    else:
        return None
    return [c for c in dict.fromkeys(out) if re.fullmatch(r"[a-z]{2}", c)][:100] or None


async def discover(ep: Endpoint) -> dict:
    """What a TTS endpoint publishes about itself: `{voices, styles, languages}`, each a list or
    None (not published — enter by hand, and never send that field)."""
    import json as _json

    out: dict = {"voices": None, "styles": None, "languages": None}
    for path in ("/audio/voices", "/health"):
        try:
            async with _request(ep, "GET", path, timeout=LIST_TIMEOUT_S) as resp:
                body = await _read_bounded(resp, LIST_MAX_BYTES)
        except SpeechError as e:
            if e.code in ("unsupported", "failed") or any(v is not None for v in out.values()):
                continue  # not offered — or a second, optional lookup failed: keep what was found
            raise
        try:
            parsed = _json.loads(body)
        except ValueError:
            continue
        if not isinstance(parsed, dict):
            continue
        out["voices"] = out["voices"] or _names(parsed.get("voices"))
        out["styles"] = out["styles"] or _names(parsed.get("styles"))
        out["languages"] = out["languages"] or _languages(parsed.get("languages"))
    return out
