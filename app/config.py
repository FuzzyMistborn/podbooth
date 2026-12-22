import os
import subprocess
from pydantic_settings import BaseSettings
from functools import lru_cache
from pathlib import Path


def _app_version() -> str:
    if v := os.environ.get("APP_VERSION", "").strip():
        return v
    try:
        tag = subprocess.check_output(
            ["git", "describe", "--tags", "--abbrev=0"],
            cwd=Path(__file__).parent.parent,
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return tag if tag else "dev"
    except Exception:
        return "dev"


APP_VERSION = _app_version()


def _asset_version() -> str:
    """Cache-busting token = newest mtime under the static dir. Recomputed at
    import time, i.e. once per process start / container rebuild, so browsers
    fetch fresh CSS/JS after a deploy instead of serving a stale cache."""
    static_dir = Path(__file__).parent / "static"
    latest = 0.0
    for p in static_dir.rglob("*"):
        if p.is_file():
            latest = max(latest, p.stat().st_mtime)
    return str(int(latest))


ASSET_VERSION = _asset_version()


class Settings(BaseSettings):
    livekit_api_key: str = "devkey"
    livekit_api_secret: str = "devsecret"
    livekit_url: str = "ws://livekit:7880"
    livekit_public_url: str = "ws://localhost:7880"
    secret_key: str = "change-this"
    recordings_dir: str = "/recordings"
    base_url: str = "http://localhost:8000"
    host_password: str = ""
    api_key: str = ""
    retention_days: int = 0
    # Aggregate cap on a single participant's chunk-upload disk usage per
    # session (in GB). Any client holding a valid 72-bit session ID can
    # otherwise write unlimited chunks — this bounds the blast radius of a
    # runaway or malicious uploader. 0 disables the check.
    max_participant_upload_gb: float = 100.0
    # Hard ceiling on one ffmpeg assembly/merge call. A hung or maliciously
    # crafted input could otherwise block that group's assembly slot (and
    # orphan-recovery for it) forever — 4 hours comfortably covers even a
    # slow VPS transcoding a multi-hour 1080p recording.
    ffmpeg_timeout_s: float = 4 * 60 * 60
    # Video encoding (libx264) is by far the heaviest thing this server does:
    # every participant's webcam/screen track is re-encoded to H.264 after
    # upload, and grid exports encode again. Unbounded, several of those at
    # once (each grabbing every core) slowed the whole container to a crawl.
    #   max_concurrent_video_encodes: encodes run one at a time by default;
    #     later ones queue (shown as "Waiting to convert…" in the meter).
    #     Audio conversion and the audio+video merge are cheap and don't queue.
    #   video_encode_preset: x264 speed/size trade-off. "veryfast" is roughly
    #     2-4x faster than "medium" for somewhat larger files at the same CRF.
    #   video_encode_crf: quality (lower = better/larger). Grid exports use
    #     this + 2.
    #   ffmpeg_threads: per-process thread cap; 0 = ffmpeg's default (all cores).
    #   ffmpeg_nice: run ffmpeg at this lower CPU priority so the web app and
    #     live calls stay responsive; 0 disables.
    max_concurrent_video_encodes: int = 1
    video_encode_preset: str = "veryfast"
    video_encode_crf: int = 18
    ffmpeg_threads: int = 0
    ffmpeg_nice: int = 10
    whisperx_api_url: str = ""
    whisperx_model: str = "large-v3-turbo"
    whisperx_language: str = ""

    @property
    def whisperx_urls(self) -> list[str]:
        """WHISPERX_API_URL may hold several comma-separated base URLs, tried in order."""
        return [u.strip().rstrip("/") for u in self.whisperx_api_url.split(",") if u.strip()]

    # Nextcloud upload (WebDAV)
    nextcloud_url: str = ""
    nextcloud_user: str = ""
    nextcloud_password: str = ""
    nextcloud_upload_path: str = "PodBooth"

    # FileBrowser upload
    filebrowser_url: str = ""
    filebrowser_user: str = ""
    filebrowser_password: str = ""
    filebrowser_upload_path: str = "PodBooth"

    # Cloudflare R2 upload (S3-compatible)
    r2_account_id: str = ""
    r2_access_key_id: str = ""
    r2_access_key_secret: str = ""
    r2_bucket: str = ""
    r2_upload_path: str = "PodBooth"

    # Backblaze B2 upload (S3-compatible)
    b2_endpoint_url: str = ""
    b2_access_key_id: str = ""
    b2_access_key_secret: str = ""
    b2_bucket: str = ""
    b2_upload_path: str = "PodBooth"

    # If multiple cloud backends above are configured at once, by default
    # every recording is uploaded to all of them concurrently. Set this to
    # one of "nextcloud", "filebrowser", "r2", "b2" (case-insensitive) to
    # restrict automatic upload to a single backend — e.g. so a slow/flaky
    # backend can't make the whole job appear stalled while a faster one
    # has already finished. Empty (default) uploads to every enabled backend.
    cloud_upload_backend: str = ""

    # After a recording stops, browsers upload its raw tracks straight to the
    # S3-compatible bucket below (R2/B2/S3) in parts, and this server pulls
    # them down over its own link — instead of every guest uploading through
    # this server, whose peering is the bottleneck for many of them. Needs a
    # CORS rule on the bucket allowing PUT from this site's origin (see
    # README). Any track whose cloud upload can't start or fails falls back
    # to the normal upload-to-server path automatically. Opt-in, since it
    # needs that bucket CORS rule; only takes effect when a bucket is
    # configured.
    direct_cloud_upload: bool = False

    # S3-compatible object storage (for editor delivery)
    s3_endpoint_url: str = ""
    s3_region: str = "auto"
    s3_access_key_id: str = ""
    s3_secret_access_key: str = ""
    s3_bucket_name: str = ""
    s3_public_url: str = ""
    s3_upload_expiry_days: int = 7

    # Editor portal
    editor_portal_url: str = ""

    # Discord notifications
    discord_webhook_url: str = ""

    # Outline wiki integration
    outline_api_url: str = ""
    outline_api_key: str = ""

    class Config:
        env_file = ".env"
        extra = "ignore"


# Values shipped in the code, .env.example and compose.yml.
_PLACEHOLDER_SECRETS = {"change-this", "change-me", "changeme", "secret"}


def insecure_defaults(s: "Settings") -> list[str]:
    """Human-readable warnings for settings still at their well-known
    development defaults (or unset where that leaves the app open)."""
    out = []
    if s.secret_key in _PLACEHOLDER_SECRETS or s.secret_key.startswith("change-me"):
        out.append(f"SECRET_KEY is the example value {s.secret_key!r} — set a random value "
                   "(openssl rand -base64 32); host login cookies are signed with it")
    elif len(s.secret_key) < 16:
        out.append("SECRET_KEY is shorter than 16 characters — use a long random value "
                   "(openssl rand -base64 32); host login cookies are signed with it")
    if s.livekit_api_key == "devkey" or s.livekit_api_secret == "devsecret":
        out.append("LIVEKIT_API_KEY/LIVEKIT_API_SECRET are the default devkey/devsecret — anyone who "
                   "can reach LiveKit can mint room tokens; set real keys here and in livekit.yaml")
    if not s.host_password:
        out.append("HOST_PASSWORD is not set — the host dashboard and session controls are open to anyone "
                   "who can reach this server")
    return out


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
