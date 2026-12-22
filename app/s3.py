"""
S3-compatible object storage client for Podbooth editor delivery.

Supports Cloudflare R2, Backblaze B2, or any S3-compatible backend.
Uses boto3 with a lazily-initialized cached client.
"""
import logging
import re
from datetime import datetime, timezone
from app.config import settings

logger = logging.getLogger(__name__)

_client = None

ALLOWED_CONTENT_TYPES = frozenset({
    "audio/wav", "audio/x-wav",
    "video/mp4", "video/quicktime", "video/webm",
})

_KEY_RE = re.compile(r'^[A-Za-z0-9._\-/ ]+$')
_MAX_KEY_LEN = 512


def _validate_key(key: str) -> None:
    if not key or len(key) > _MAX_KEY_LEN:
        raise ValueError(f"Key must be 1–{_MAX_KEY_LEN} characters")
    if ".." in key or "//" in key:
        raise ValueError("Key must not contain '..' or '//'")
    if not _KEY_RE.match(key):
        raise ValueError("Key contains disallowed characters (allowed: A-Za-z0-9 . _ - /)")


def _active_backend() -> tuple[str, str, str | None, str | None, str | None, str | None]:
    """Return (bucket, region, endpoint_url, access_key_id, secret_access_key, public_url)
    for whichever storage backend is configured (S3 → R2 → B2 priority)."""
    if settings.s3_bucket_name:
        return (
            settings.s3_bucket_name,
            settings.s3_region,
            settings.s3_endpoint_url or None,
            settings.s3_access_key_id or None,
            settings.s3_secret_access_key or None,
            settings.s3_public_url or None,
        )
    if settings.r2_bucket:
        endpoint = f"https://{settings.r2_account_id}.r2.cloudflarestorage.com" if settings.r2_account_id else None
        return (
            settings.r2_bucket,
            "auto",
            endpoint,
            settings.r2_access_key_id or None,
            settings.r2_access_key_secret or None,
            None,
        )
    if settings.b2_bucket:
        return (
            settings.b2_bucket,
            "auto",
            settings.b2_endpoint_url or None,
            settings.b2_access_key_id or None,
            settings.b2_access_key_secret or None,
            None,
        )
    raise RuntimeError("No object storage configured (set S3_BUCKET_NAME, R2_BUCKET, or B2_BUCKET)")


def _bucket() -> str:
    return _active_backend()[0]


def s3_upload_configured() -> bool:
    """True if an S3-compatible backend (S3/R2/B2) is configured — as opposed to a
    WebDAV-only backend (Nextcloud/FileBrowser), which has no presigned-URL support
    and can't be used for direct browser-to-storage upload."""
    try:
        _active_backend()
        return True
    except RuntimeError:
        return False


def upload_prefix() -> str:
    """Return the upload path prefix for the active backend (e.g. 'PodBooth')."""
    if settings.s3_bucket_name:
        return ""
    if settings.r2_bucket:
        return settings.r2_upload_path.strip("/")
    if settings.b2_bucket:
        return settings.b2_upload_path.strip("/")
    return ""


def client_config(**overrides):
    """botocore Config shared by every client this app builds. Without
    explicit timeouts a stalled bucket connection hung a worker thread for
    botocore's defaults (60s per attempt, legacy retry mode); adaptive mode
    also backs off when the bucket starts throttling. Imported lazily so
    importing this module doesn't require botocore."""
    from botocore.config import Config
    opts = dict(
        # Shared by concurrent uploads/transfers; default pool is 10.
        max_pool_connections=50,
        connect_timeout=10,
        read_timeout=60,
        retries={"max_attempts": 5, "mode": "adaptive"},
    )
    opts.update(overrides)
    return Config(**opts)


def get_client():
    """Return cached boto3 S3 client. Raises RuntimeError if not configured."""
    global _client
    if _client is None:
        _, region, endpoint_url, access_key_id, secret_access_key, _ = _active_backend()
        import boto3
        _client = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            aws_access_key_id=access_key_id,
            aws_secret_access_key=secret_access_key,
            region_name=region,
            config=client_config(),
        )
    return _client


def generate_upload_url(key: str, content_type: str, expires_in: int = 3600) -> str:
    """Presigned PUT URL for direct browser upload."""
    _validate_key(key)
    if content_type not in ALLOWED_CONTENT_TYPES:
        raise ValueError(f"Content-type '{content_type}' is not allowed. Allowed: {sorted(ALLOWED_CONTENT_TYPES)}")
    s3 = get_client()
    # Never log the returned URL — it is a bearer token
    url = s3.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": _bucket(),
            "Key": key,
            "ContentType": content_type,
        },
        ExpiresIn=expires_in,
    )
    return url


def generate_download_url(key: str, expires_in: int = 604800) -> str:
    """Presigned GET URL."""
    _validate_key(key)
    s3 = get_client()
    filename = key.rsplit("/", 1)[-1]
    url = s3.generate_presigned_url(
        "get_object",
        Params={
            "Bucket": _bucket(),
            "Key": key,
            "ResponseContentDisposition": f'attachment; filename="{filename}"',
            "ResponseContentType": "application/octet-stream",
        },
        ExpiresIn=expires_in,
    )
    return url


# ── Direct-to-cloud recording upload (multipart) ────────────────────────────
# Browsers upload a stopped recording's raw tracks straight to the bucket in
# parts via presigned URLs (see /api/upload/cloud/* in upload.py) instead of
# through this server, whose own peering is the bottleneck for many guests;
# the server then pulls the finished object down over its own link.


def create_multipart_upload(key: str, content_type: str = "application/octet-stream") -> str:
    """Start a multipart upload, returning its UploadId.

    Unlike generate_upload_url, this isn't restricted to ALLOWED_CONTENT_TYPES —
    it's used for raw recording sources (see /api/upload/cloud/start), not the
    final deliverable types that editor delivery validates against."""
    _validate_key(key)
    s3 = get_client()
    resp = s3.create_multipart_upload(Bucket=_bucket(), Key=key, ContentType=content_type)
    return resp["UploadId"]


def generate_part_upload_url(key: str, upload_id: str, part_number: int, expires_in: int = 3600) -> str:
    """Presigned PUT URL for one part of a multipart upload."""
    _validate_key(key)
    s3 = get_client()
    # Never log the returned URL — it is a bearer token
    return s3.generate_presigned_url(
        "upload_part",
        Params={
            "Bucket": _bucket(),
            "Key": key,
            "UploadId": upload_id,
            "PartNumber": part_number,
        },
        ExpiresIn=expires_in,
    )


def list_uploaded_parts(key: str, upload_id: str) -> list[dict]:
    """Parts that have landed for a multipart upload, as
    [{"part_number", "etag", "size"}, ...]. The server completes uploads from
    this listing rather than from client-reported ETags, so the bucket's CORS
    rule doesn't need to expose the ETag header to browsers."""
    _validate_key(key)
    s3 = get_client()
    parts = []
    paginator = s3.get_paginator("list_parts")
    for page in paginator.paginate(Bucket=_bucket(), Key=key, UploadId=upload_id):
        for p in page.get("Parts", []):
            parts.append({"part_number": p["PartNumber"], "etag": p["ETag"], "size": p["Size"]})
    return parts


def complete_multipart_upload(key: str, upload_id: str, parts: list[dict]) -> None:
    """Complete a multipart upload. `parts` is [{"part_number": int, "etag": str}, ...]."""
    _validate_key(key)
    s3 = get_client()
    ordered = sorted(parts, key=lambda p: p["part_number"])
    s3.complete_multipart_upload(
        Bucket=_bucket(),
        Key=key,
        UploadId=upload_id,
        MultipartUpload={"Parts": [{"PartNumber": p["part_number"], "ETag": p["etag"]} for p in ordered]},
    )


def object_exists(key: str) -> bool:
    """Whether `key` exists in the bucket — tells a retried /cloud/complete
    (whose upload_id S3 has already invalidated by completing it) apart from
    a genuine completion failure."""
    from botocore.exceptions import BotoCoreError, ClientError
    _validate_key(key)
    s3 = get_client()
    try:
        s3.head_object(Bucket=_bucket(), Key=key)
        return True
    except (BotoCoreError, ClientError):
        return False


def abort_multipart_upload(key: str, upload_id: str) -> None:
    """Best-effort abort of an incomplete multipart upload. Logs warning on error."""
    try:
        _validate_key(key)
        get_client().abort_multipart_upload(Bucket=_bucket(), Key=key, UploadId=upload_id)
    except Exception as e:
        logger.warning("S3 abort_multipart_upload failed for %s: %s", key, e)


def download_object_to_path(key: str, dest, on_progress=None) -> int:
    """Download an object to a local path, returning bytes written.
    on_progress(fraction) is called as it goes (from a worker thread).

    Uses boto3's transfer manager (parallel ranged GETs, per-range retries)
    rather than one long streaming GET — a single connection dropping an
    hour into a multi-GB pull used to fail the whole download. It lands in
    "<dest>.part" and is renamed only once the size matches the bucket's, so
    a truncated download can never be mistaken for the track."""
    import os
    from pathlib import Path as _Path
    from boto3.s3.transfer import TransferConfig
    _validate_key(key)
    dest = _Path(dest)
    tmp = dest.with_name(dest.name + ".part")
    s3 = get_client()
    total = s3.head_object(Bucket=_bucket(), Key=key).get("ContentLength") or 0
    done = 0

    def _progress(n: int) -> None:
        nonlocal done
        done += n  # may be called from several transfer threads; progress is approximate
        if on_progress and total:
            on_progress(min(1.0, done / total))

    try:
        # download_fileobj into our own file: download_file stages in
        # "<dest>.part.<random>", which nothing could recognise as ours after
        # a kill — multi-GB orphans, one per interrupted attempt.
        with open(tmp, "wb") as fh:
            s3.download_fileobj(
                _bucket(), key, fh, Callback=_progress,
                Config=TransferConfig(multipart_threshold=32 * 1024 * 1024, multipart_chunksize=16 * 1024 * 1024,
                                      max_concurrency=4),
            )
        written = tmp.stat().st_size
        if total and written != total:
            raise IOError(f"download of {key} is {written} bytes, bucket says {total}")
        os.replace(tmp, dest)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return written


def delete_object(key: str) -> None:
    """Delete a single object. Logs warning on error but does not raise."""
    try:
        _validate_key(key)
        get_client().delete_object(Bucket=_bucket(), Key=key)
    except Exception as e:
        logger.warning("S3 delete_object failed for %s: %s", key, e)


def delete_raw_uploads(session_id: str) -> int:
    """Delete only this session's direct-to-cloud raw uploads — not its
    editor-delivery files under sessions/{id}/, which have their own expiry.
    For when a session is deleted (or expires) locally."""
    return delete_session_objects(session_id, raw_only=True)


def delete_session_objects(session_id: str, extra_prefixes: list[str] | None = None, raw_only: bool = False) -> int:
    """Delete all objects under sessions/{session_id}/, the session's raw
    direct-to-cloud uploads, and any extra_prefixes. Returns count deleted."""
    from botocore.exceptions import BotoCoreError, ClientError
    s3 = get_client()
    bucket = _bucket()
    # Raw uploads are normally deleted as soon as the server has processed
    # them, but one whose processing failed is deliberately kept — make sure
    # it doesn't outlive its session.
    prefix = upload_prefix()
    raw = f"{prefix}/raw-uploads/{session_id}/" if prefix else f"raw-uploads/{session_id}/"
    prefixes = [raw] if raw_only else [f"sessions/{session_id}/", raw] + (extra_prefixes or [])
    deleted = 0
    try:
        paginator = s3.get_paginator("list_objects_v2")
        to_delete = []
        seen = set()
        for prefix in prefixes:
            for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
                for obj in page.get("Contents", []):
                    key = obj["Key"]
                    if key not in seen:
                        seen.add(key)
                        to_delete.append({"Key": key})
        for i in range(0, len(to_delete), 1000):
            resp = s3.delete_objects(
                Bucket=bucket,
                Delete={"Objects": to_delete[i:i+1000], "Quiet": True},
            )
            deleted += len(to_delete[i:i+1000]) - len(resp.get("Errors", []))
            for err in resp.get("Errors", []):
                logger.warning("S3 delete_objects error: key=%s code=%s message=%s", err.get("Key"), err.get("Code"), err.get("Message"))
        logger.info("S3 deleted %d objects under %s", deleted, prefixes)
    except (BotoCoreError, ClientError) as e:
        logger.warning("S3 delete_session_objects failed for %s: %s", session_id, e)
    return deleted


def list_session_objects(
    session_id: str,
    extra_keys: list[str] | None = None,
    extra_prefixes: list[str] | None = None,
) -> list[dict]:
    """List objects for a session.

    Searches the canonical sessions/{session_id}/ prefix, plus any extra_prefixes
    (e.g. the cloudsync upload path). If all prefix searches yield nothing and
    extra_keys are provided, falls back to head_object lookups on those keys.
    """
    canonical_prefix = f"sessions/{session_id}/"
    manifest_key = f"{canonical_prefix}manifest.json"
    s3 = get_client()
    bucket = _bucket()
    objects = []
    seen_keys: set[str] = set()

    prefixes = [canonical_prefix] + (extra_prefixes or [])
    paginator = s3.get_paginator("list_objects_v2")
    for prefix in prefixes:
        for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
            for obj in page.get("Contents", []):
                key = obj["Key"]
                if key == manifest_key or key in seen_keys:
                    continue
                seen_keys.add(key)
                last_modified: datetime = obj["LastModified"]
                objects.append({
                    "key": key,
                    "size_bytes": obj["Size"],
                    "last_modified": last_modified.astimezone(timezone.utc).isoformat(),
                })

    if not objects and extra_keys:
        from botocore.exceptions import ClientError
        for key in extra_keys:
            if key == manifest_key or key in seen_keys:
                continue
            seen_keys.add(key)
            try:
                head = s3.head_object(Bucket=bucket, Key=key)
                objects.append({
                    "key": key,
                    "size_bytes": head["ContentLength"],
                    "last_modified": head["LastModified"].astimezone(timezone.utc).isoformat(),
                })
            except ClientError:
                logger.warning("s3 head_object: key not found: %s", key)

    return objects


_CONTENT_TYPES = {
    ".wav": "audio/wav",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".txt": "text/plain",
    ".otio": "application/json",
    ".fcpxml": "application/xml",
    ".rpp": "text/plain",
}


def upload_file(key: str, local_path) -> int:
    """Server-side upload of a local file to the editor bucket. Returns size in bytes."""
    from pathlib import Path as _Path
    p = _Path(local_path)
    _validate_key(key)
    content_type = _CONTENT_TYPES.get(p.suffix.lower(), "application/octet-stream")
    client = get_client()
    client.upload_file(str(p), _bucket(), key, ExtraArgs={"ContentType": content_type})
    return p.stat().st_size


def put_object(key: str, body: str | bytes, content_type: str = "application/json") -> None:
    """Write a small object directly (used for manifest.json)."""
    _validate_key(key)
    s3 = get_client()
    if isinstance(body, str):
        body = body.encode()
    s3.put_object(
        Bucket=_bucket(),
        Key=key,
        Body=body,
        ContentType=content_type,
    )
