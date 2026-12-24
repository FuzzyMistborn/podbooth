"""
Chunked upload + final assembly.

How assembly works:
  MediaRecorder chunks (after the first) are NOT standalone files — they are a
  continuation of one bytestream. So we byte-concatenate all chunks in index
  order into a single source file, then run ffmpeg ONCE on that file.

  Raw PCM audio (from the AudioWorklet capture path) is interleaved float32;
  ffmpeg reads it with -f f32le and writes lossless 24-bit WAV.

  Video: assembled to video_noaudio.mp4 first (video-only). Once both
  audio.wav and video_noaudio.mp4 exist, they are merged into video.mp4
  (H.264 video + AAC audio). audio.wav is kept as a standalone lossless file.

  Screen: assembled to screen.mp4 (video-only, no audio mixing).
"""

import asyncio
import json
import logging
import os
import re
import stat
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import aiofiles
from fastapi import APIRouter, UploadFile, File, Form, HTTPException, Request
from fastapi.responses import JSONResponse

from datetime import datetime, timedelta

from app import s3
from app.config import settings
from app.models import get_session
from app.utils import _safe_name, epoch_to_ms, niced, video_encode_slot, x264_args

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/upload")

# After the host ends a session, guests still need to flush whatever's still
# buffered locally (see handleSessionEnded in ui.js, which uploads everything
# outstanding before redirecting) — so upload endpoints can't reject on
# session.ended outright. This bounds how long that tail is allowed to run,
# so a session can't be uploaded/assembled into indefinitely after it ends.
_POST_END_UPLOAD_GRACE = timedelta(hours=2)


def _require_joined_participant(session, participant: str, identity: str = "") -> None:
    """Anyone with the session ID could otherwise call the upload endpoints
    directly, bypassing the lobby admission flow entirely — /api/token only
    hands out a LiveKit token (and records the caller in session.participants
    and session.identities) to the host or an admitted guest, so requiring
    the caller's display name to already be there reuses that gate instead of
    re-checking host_token/admitted_guests independently in every upload
    route. Checking participant name alone isn't enough on its own — display
    names aren't secret (visible in the studio UI to every other
    participant) — so also require the caller's identity to be the one that
    actually registered under that name at token time, closing the gap where
    anyone who merely knows a joined participant's name could upload/finalize
    into their directory.
    """
    if not participant or participant not in session.participants:
        raise HTTPException(status_code=403, detail="Not a participant of this session")
    if not identity or session.identities.get(identity) != participant:
        raise HTTPException(status_code=403, detail="Identity does not match participant")
    if session.ended:
        try:
            ended_at = datetime.fromisoformat(session.ended_at) if session.ended_at else None
        except ValueError:
            ended_at = None
        # A missing ended_at means this session ended before the field
        # existed (migrated from an older sessions.json) — treat that as
        # long past the grace window rather than granting it unrestricted
        # upload access forever.
        if session.uploads_reopened_at:
            try:
                ended_at = max(ended_at or datetime.min, datetime.fromisoformat(session.uploads_reopened_at))
            except ValueError:
                pass
        if ended_at is None or datetime.now() - ended_at > _POST_END_UPLOAD_GRACE:
            raise HTTPException(status_code=403, detail="Session has ended")

# Keep references to background tasks so they aren't garbage-collected mid-run
_tasks: set[asyncio.Task] = set()

# Per-directory+epoch locks so the merge step runs at most once per epoch.
_merge_locks: dict[str, asyncio.Lock] = {}

# Directory+epoch keys with an audio+video merge (ffmpeg mux) currently
# running. assembly_status checks this so it doesn't report "done" — and let
# the client probe files for verify-recordings — while the final video is
# still being written.
_merge_in_progress: set[str] = set()


# When each participant directory last received an upload request (chunk,
# finalize or direct-to-cloud start), monotonic seconds. The server can't see
# a guest's browser, so "uploaded something in the last few seconds" is its
# only evidence that someone is mid-upload — used to warn a host before they
# end the session (see session_wrap_up_state).
_upload_activity: dict[str, float] = {}
_UPLOAD_ACTIVE_WINDOW_S = 30


def _touch_upload(directory: Path) -> None:
    _upload_activity[str(directory)] = time.monotonic()


# What each guest's browser last reported about its own post-stop upload pass
# (POST /api/upload/progress). Far better evidence than inferring from chunk
# arrivals: it also covers a guest between chunks, on direct-to-cloud, or
# whose tab died mid-upload (reported "uploading", then silence = stalled).
_client_upload_state: dict[str, dict] = {}
_CLIENT_HEARTBEAT_STALE_S = 20


def session_wrap_up_state(session) -> list[dict]:
    """Per-participant "is anything still in flight?" for a session.

    state is "uploading" (an upload request arrived within the last
    _UPLOAD_ACTIVE_WINDOW_S seconds), "processing" (server-side assembly still
    running) or "idle". Uploading wins over processing since it's the one a
    host ending the session can actually interrupt."""
    session_path = Path(settings.recordings_dir) / session.dir_name
    if not session_path.is_dir():
        return []
    now = time.monotonic()
    out = []
    for pdir in sorted(p for p in session_path.iterdir() if p.is_dir()):
        last = _upload_activity.get(str(pdir))
        rep = _client_upload_state.get(str(pdir))
        extra = {}
        if rep and rep["state"] == "uploading":
            if now - rep["seen"] <= _CLIENT_HEARTBEAT_STALE_S or (
                    last is not None and now - last <= _UPLOAD_ACTIVE_WINDOW_S):
                state = "uploading"
            else:
                state = "stalled"  # said it was uploading, then went silent
            extra = {"fraction": rep["fraction"], "bytes_done": rep["bytes_done"],
                     "bytes_total": rep["bytes_total"]}
        elif rep and rep["state"] == "error":
            state = "failed"
        elif last is not None and now - last <= _UPLOAD_ACTIVE_WINDOW_S:
            state = "uploading"
        elif (has_assembly_task(pdir) or is_merging(pdir)
              or has_pending_chunks(pdir)):
            state = "processing"
        elif has_failed_group(pdir):
            state = "failed"  # given up on, chunks still there — don't read as "done"
        else:
            state = "idle"
        out.append({"participant": pdir.name, "state": state, **extra})
    return out


def is_merging(directory: Path) -> bool:
    """True if any epoch under this directory currently has a merge running."""
    prefix = f"{directory}|"
    return any(key.startswith(prefix) for key in _merge_in_progress)


def has_assembly_task(directory: Path) -> bool:
    """True while any assembly task for this directory is still running —
    covering its whole lifetime (concatenate, transcode, the probes after,
    and the A/V merge it hands off to), not just the windows where chunk
    files or a merge flag happen to be visible."""
    d = str(directory)
    return any(key[0] == d for key in _assembly_in_progress)


def session_has_assembly_task(session_dir: Path) -> bool:
    """True while any participant directory under session_dir has a running
    assembly task (see has_assembly_task)."""
    prefix = str(session_dir) + "/"
    return any(key[0].startswith(prefix) for key in _assembly_in_progress)


def session_in_use(session) -> bool:
    """True if deleting this session now would pull files out from under
    someone: it's recording, a guest can still upload into it (inside the
    post-end grace window), a participant is sending right now, or chunks /
    assembly are still outstanding."""
    if session.recording:
        return True
    if session.ended:
        try:
            ended_at = datetime.fromisoformat(session.ended_at) if session.ended_at else None
            if session.uploads_reopened_at:
                reopened = datetime.fromisoformat(session.uploads_reopened_at)
                ended_at = max(ended_at or reopened, reopened)
        except ValueError:
            ended_at = None
        if ended_at is not None and datetime.now() - ended_at <= _POST_END_UPLOAD_GRACE:
            return True
    session_path = Path(settings.recordings_dir) / session.dir_name
    if session_has_assembly_task(session_path):
        return True
    if not session_path.is_dir():
        return False
    for pdir in session_path.iterdir():
        if pdir.is_dir() and (_upload_is_live(pdir) or has_pending_chunks(pdir)):
            return True
    return False


def purge_session_state(session_dir: Path) -> None:
    """Drop every _merge_locks/_epoch_take_map/_dir_take_counter entry under
    session_dir — called from delete_session once a session (and its
    recordings directory) is gone for good.

    Without this, these dicts are keyed by participant directory and never
    otherwise pruned, so a long-running server accumulates one entry per
    (directory, epoch) or (directory, participant-slug) ever assembled,
    forever. Safe to do unconditionally here: once a session is deleted,
    get_session() returns None for it, so no request can reach the code that
    would create a *new* entry for this directory again — anything already
    holding a reference to an old Lock object finishes using it fine, a
    dict-key deletion doesn't invalidate the object itself.
    """
    prefix = str(session_dir) + "/"  # participant dirs live one level under the session dir
    for d in (_merge_locks, _epoch_take_map, _dir_take_counter, _assembly_progress, _upload_activity, _client_upload_state):
        stale = [k for k in d if str(k[0] if isinstance(k, tuple) else k).startswith(prefix)]
        for k in stale:
            del d[k]

# Live progress of server-side assembly, for the meter /assembly-status
# feeds the client's post-upload banner. Keyed (str(directory), job, epoch)
# where job is a track type or "merge" (the audio+video mux). Each value:
#   stage:    "combining" (concatenating chunks) | "queued" (waiting for a
#             video encode slot) | "converting" (ffmpeg transcode) |
#             "merging" | "done" | "failed"
#   fraction: 0..1 for this job, or None while its length isn't known
# Finished jobs stay (at 1.0) so the session-wide meter doesn't jump
# backwards when one participant's track finishes ahead of another's;
# they're pruned once stale (see _session_assembly_jobs).
_assembly_progress: dict[tuple[str, str, str], dict] = {}
_ASSEMBLY_PROGRESS_KEEP_S = 30 * 60
# Share of a track job's meter spent concatenating chunks vs transcoding —
# rough, but concatenation is a plain byte copy and much faster than ffmpeg.
_COMBINE_SHARE = 0.1


def _report_progress(directory: Path, job: str, epoch: str, stage: str, fraction: float | None) -> None:
    _assembly_progress[(str(directory), job, epoch)] = {
        "participant": directory.name,
        "job": job,
        "epoch": epoch,
        "stage": stage,
        "fraction": None if fraction is None else max(0.0, min(1.0, fraction)),
        "updated": time.monotonic(),
    }


def _session_assembly_jobs(session_path: Path, participant_dirs: list[Path] | None = None) -> list[dict]:
    """Progress entries for every assembly job under this session (or just
    these participant directories), oldest finished ones pruned."""
    now = time.monotonic()
    # Unfinished entries go too once they're older than any ffmpeg run could
    # be (an assembly that bailed out early never reports done/failed).
    stale = [k for k, v in _assembly_progress.items()
             if now - v["updated"] > (_ASSEMBLY_PROGRESS_KEEP_S if v["stage"] in ("done", "failed")
                                      else settings.ffmpeg_timeout_s + 60)]
    for k in stale:
        del _assembly_progress[k]
    prefix = str(session_path) + "/"
    wanted = {str(d) for d in participant_dirs} if participant_dirs is not None else None
    return [
        {k: v for k, v in entry.items() if k != "updated"}
        for key, entry in sorted(_assembly_progress.items())
        if key[0].startswith(prefix) and (wanted is None or key[0] in wanted)
    ]


def _assembly_progress_fraction(jobs: list[dict]) -> float | None:
    """Overall 0..1 for these jobs, or None if any job's length is unknown.

    Jobs are weighted equally, and a take with both audio and video counts
    its A/V merge from the start (as 0 until the merge actually begins) —
    otherwise the merge appearing as a brand-new job once both transcodes
    finish dragged the average backwards (e.g. 95% → 81%), which reads as
    something having gone wrong."""
    if not jobs:
        return None
    fractions = [j["fraction"] for j in jobs]
    by_take: dict[tuple[str, str], set[str]] = {}
    for j in jobs:
        by_take.setdefault((j["participant"], j.get("epoch", "")), set()).add(j["job"])
    for kinds in by_take.values():
        if {"audio", "video"} <= kinds and "merge" not in kinds:
            fractions.append(0.0)
    if None in fractions:
        return None
    return sum(fractions) / len(fractions)


# Tracks (str(directory), track_type, epoch) tuples currently being assembled.
# Prevents recover_orphaned_chunks from queuing duplicate tasks while ffmpeg runs.
_assembly_in_progress: set[tuple[str, str, str]] = set()

def _failed_glob(track_type: str, epoch: str) -> str:
    epoch_tag = f"_{epoch}" if epoch else ""
    return f"{track_type}{epoch_tag}_source*.failed"


def _group_failed(directory: Path, track_type: str, epoch: str) -> bool:
    """True once a (track_type, epoch) group has been given up on — a failed
    transcode renames its source to *.failed, and _mark_group_failed leaves
    the same kind of marker for failures that never got that far. Failed
    groups keep their chunk files (so nothing is lost), but must no longer
    read as "still assembling" or be re-queued by orphan recovery."""
    return any(directory.glob(_failed_glob(track_type, epoch)))


def _mark_group_failed(directory: Path, track_type: str, epoch: str, reason: str) -> None:
    epoch_tag = f"_{epoch}" if epoch else ""
    marker = directory / f"{track_type}{epoch_tag}_source.aborted.failed"
    try:
        marker.write_text(f"{reason}\n(delete this file to let orphan recovery retry the chunks)\n")
    except OSError as e:
        logger.warning("could not write failure marker %s: %s", marker, e)
    _report_progress(directory, track_type, epoch, "failed", 1.0)


def _chunk_groups(directory: Path):
    """Yield each (track_type, epoch) that has chunk files here, once."""
    seen: set[tuple[str, str]] = set()
    for f in directory.iterdir():
        m = _CHUNK_SCAN_RE.match(f.name)
        if m and f.is_file():
            g = (m.group(1), m.group(2) or "")
            if g not in seen:
                seen.add(g)
                yield g


def has_pending_chunks(directory: Path) -> bool:
    """True if this participant directory holds chunk files for a group that
    still has assembly ahead of it (failed groups don't count — see
    _group_failed). Stops at the first live group."""
    return any(not _group_failed(directory, t, e) for t, e in _chunk_groups(directory))


def has_failed_group(directory: Path) -> bool:
    """True if a group here was given up on but its chunks are still on disk."""
    return any(_group_failed(directory, t, e) for t, e in _chunk_groups(directory))


# A crash (disk briefly full, I/O error) is retried by orphan recovery a few
# times before the group is parked as failed: parking on the first one meant a
# one-off fault lost the track until someone deleted the marker by hand.
_MAX_CRASH_ATTEMPTS = 3


def _crash_file(directory: Path, track_type: str, epoch: str) -> Path:
    epoch_tag = f"_{epoch}" if epoch else ""
    return directory / f"{track_type}{epoch_tag}_crash.json"


def _clear_crash_state(directory: Path, track_type: str, epoch: str) -> None:
    """Called once a group produced its output: forget earlier crashes/parking."""
    epoch_tag = f"_{epoch}" if epoch else ""
    _crash_file(directory, track_type, epoch).unlink(missing_ok=True)
    (directory / f"{track_type}{epoch_tag}_source.aborted.failed").unlink(missing_ok=True)


def _handle_assembly_crash(directory: Path, track_type: str, epoch: str, exc: Exception, mark_failed: bool) -> None:
    crash = _crash_file(directory, track_type, epoch)
    try:
        attempts = int(json.loads(crash.read_text()).get("attempts", 0)) + 1
    except (OSError, ValueError, TypeError, AttributeError):
        attempts = 1
    try:
        crash.write_text(json.dumps({"attempts": attempts, "last_error": repr(exc)}))
    except OSError:
        pass
    _report_progress(directory, track_type, epoch, "failed", 1.0)
    epoch_tag = f"_{epoch}" if epoch else ""
    # A half-written concatenation/download is useless and can be big.
    for stale in directory.glob(f"{track_type}{epoch_tag}_source.*"):
        if not stale.name.endswith(".failed"):
            stale.unlink(missing_ok=True)
    if attempts < _MAX_CRASH_ATTEMPTS:
        logger.warning("assemble: %s/%s epoch=%r crash %d/%d — recovery will retry",
                       track_type, directory.name, epoch, attempts, _MAX_CRASH_ATTEMPTS)
        return
    if mark_failed:
        _mark_group_failed(directory, track_type, epoch, f"gave up after {attempts} crashes: {exc!r}")
    else:
        # Cloud pull: stop re-downloading every sweep; the bucket copy is kept.
        _cloudpull_marker(directory, track_type, epoch).unlink(missing_ok=True)
        logger.error("cloud pull %s/%s epoch=%r gave up after %d crashes (bucket copy kept)",
                     track_type, directory.name, epoch, attempts)


def _spawn_assembly(directory: Path, track_type: str, epoch: str, coro, mark_failed: bool = True) -> asyncio.Task:
    """Run an assembly coroutine as a tracked background task. Tasks used to be
    created bare, so an exception inside one (disk full while concatenating,
    say) was never logged, left the progress meter stuck mid-"combining", and
    left the chunk files reading as "still assembling" forever."""
    key = (str(directory), track_type, epoch)
    _assembly_in_progress.add(key)

    async def guarded():
        try:
            await coro
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.exception("assemble: %s/%s epoch=%r crashed", track_type, directory.name, epoch)
            _handle_assembly_crash(directory, track_type, epoch, e, mark_failed)

    task = asyncio.create_task(guarded())
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    task.add_done_callback(lambda _t, k=key: _assembly_in_progress.discard(k))
    return task


# How long a (track_type, epoch) group's chunk files must sit untouched before
# recover_orphaned_chunks will treat it as abandoned rather than mid-upload.
# A single hung attempt can legitimately leave the file untouched for close to
# CHUNK_UPLOAD_TIMEOUT_MS (60s in upload.js) plus up to 15s of backoff before
# the next attempt starts writing again — call it ~75s worst case for one
# retry cycle. This threshold needs comfortable margin above that so a
# still-retrying (not crashed) client isn't mistaken for abandoned mid-upload.
# The client's retry budget per chunk is 10 minutes, so this must outlast that:
# at 3 minutes the 5-minute maintenance sweep assembled the first half of a
# take from a guest whose connection was merely down, and the late tail then
# overwrote it. Live uploads are also detected directly (see _upload_is_live).
ORPHAN_IDLE_THRESHOLD_S = 900

# Take-number assignment: maps (dir, epoch) → (slug, take) so all tracks for
# the same recording run share a consistent take number.
_epoch_take_map: dict[tuple[str, str], tuple[str, int]] = {}
_dir_take_counter: dict[tuple[str, str], int] = {}  # (dir, slug) → last assigned take
_take_lock = asyncio.Lock()
_metadata_lock = asyncio.Lock()

# Epoch is client-supplied and ends up in filenames and glob patterns, so it
# must never contain path separators or glob metacharacters.
_EPOCH_RE = re.compile(r"^[A-Za-z0-9-]{0,64}$")

# Doubles as the cap for a File System Access whole-recording upload (see
# fsa-store.js), which arrives as a single "chunk 0" rather than many small
# MediaRecorder-timeslice pieces — a long take can be several GB.
_MAX_CHUNK_BYTES = 20 * 1024 * 1024 * 1024  # 20 GB


def _dir_size_bytes(directory: Path) -> int:
    """Sum file sizes in a directory. Blocking (stat syscalls) — run via asyncio.to_thread.

    Files can vanish between iterdir() and stat(): concurrent chunk uploads
    rename their .part temp files into place, and assembly deletes chunks
    once transcoded. A vanished file just doesn't count — letting the
    FileNotFoundError escape turned a concurrent upload into a 500 (and a
    client retry) for an unrelated chunk.
    """
    total = 0
    for f in directory.iterdir():
        try:
            st = f.stat()
        except FileNotFoundError:
            continue
        if stat.S_ISREG(st.st_mode):
            total += st.st_size
    return total

# Matches chunk files in both epoch and no-epoch forms:
#   audio_abc123_chunk_000000.raw   →  track=audio  epoch=abc123  ext=raw
#   audio_chunk_000000.raw          →  track=audio  epoch=None    ext=raw
# Epoch uses [A-Za-z0-9]+ (no underscores) to avoid ambiguity with _chunk_.
_CHUNK_SCAN_RE = re.compile(
    r'^(audio|video|screen)_(?:([A-Za-z0-9-]+)_)?chunk_\d+\.(raw|webm|mp4)$'
)


def _validate_epoch(epoch) -> str:
    if not isinstance(epoch, str) or not _EPOCH_RE.match(epoch):
        raise HTTPException(status_code=400, detail="Invalid epoch")
    return epoch


_CHUNK_INDEX_RE = re.compile(r'_chunk_(\d+)\.')


def _find_missing_chunk_indices(chunks: list[Path], subsumes: int = 0) -> list[int]:
    """Given chunk files sorted by name, return any gaps in the 0..N index sequence.

    `subsumes` handles an FSA→IndexedDB failover: when a track's local file is
    uploaded as chunk 0 but actually contains the first `subsumes` chunks
    (original indices 0..subsumes-1), those folded indices aren't on disk as
    separate files. Treat them as present so the real, contiguous bytestream
    isn't misreported as missing chunks 1..subsumes-1.
    """
    present = set()
    for c in chunks:
        m = _CHUNK_INDEX_RE.search(c.name)
        if m:
            present.add(int(m.group(1)))
    if not present:
        return []
    if subsumes > 1 and 0 in present:
        present.update(range(0, subsumes))
    hi = max(present)
    return [i for i in range(0, hi + 1) if i not in present]


def _oname(base: str, epoch: str, ext: str, mid: str = "") -> str:
    """Build output filename with optional epoch tag and middle suffix.
    e.g. _oname("audio","abc","wav") → "audio_abc.wav"
         _oname("video","abc","mp4","_noaudio") → "video_abc_noaudio.mp4" """
    if epoch:
        return f"{base}_{epoch}{mid}.{ext}"
    return f"{base}{mid}.{ext}"


# MediaRecorder timestamps frames as they arrive (variable rate), which editors
# such as Kdenlive flag against a 30 fps project. Duplicate/drop to a constant
# rate while transcoding. h264 stream copies are left as recorded.
CFR_ARGS = ["-r", "30"]


def _display_slug(name: str) -> str:
    """Sanitize a display name for use in filenames (e.g. 'Alice Smith' → 'Alice_Smith')."""
    slug = re.sub(r'[^A-Za-z0-9]+', '_', name).strip('_')
    return slug[:40] or 'participant'


async def _assign_take(directory: Path, epoch: str, participant: str) -> tuple[str, int] | None:
    """Return (slug, take_number) for this (directory, epoch), or None if no participant.

    All tracks in the same recording run share an epoch, so they always get the
    same take number.  The counter is seeded from the filesystem on first use so
    a server restart doesn't re-use take numbers.
    """
    if not participant:
        return None
    async with _take_lock:
        key = (str(directory), epoch)
        if key in _epoch_take_map:
            return _epoch_take_map[key]

        # A second guest with the same display name has a suffixed directory
        # (see _resolve_participant_dir); name their files after it so the two
        # stay distinct once downloaded into one folder.
        slug = _display_slug(participant)
        if directory.name.startswith(f"{slug}_"):
            slug = directory.name
        dir_slug = (str(directory), slug)

        if dir_slug not in _dir_take_counter:
            # Seed from disk: count completed output files for any track type.
            existing = max(
                len(list(directory.glob(f"{slug}_*.wav"))),
                len(list(directory.glob(f"{slug}_*_video.mp4"))),
                len(list(directory.glob(f"{slug}_*_screen.mp4"))),
            )
            _dir_take_counter[dir_slug] = existing

        take = _dir_take_counter[dir_slug] + 1
        _dir_take_counter[dir_slug] = take
        _epoch_take_map[key] = (slug, take)
        return slug, take


def _final_name(track_type: str, slug: str, take: int, ext: str) -> str:
    """Build the final output filename: '{slug}_{take}.ext' for audio, '{slug}_{take}_{type}.ext' for video/screen."""
    if track_type == "audio":
        return f"{slug}_{take}.{ext}"
    return f"{slug}_{take}_{track_type}.{ext}"


def _read_captured_at(directory: Path, track_type: str, epoch: str) -> float | None:
    """Server-clock capture start from the track's start sidecar, if it has one."""
    try:
        return json.loads((directory / f"{track_type}_{epoch}_start.json").read_text())["captured_at_ms"]
    except (OSError, ValueError, KeyError):
        return None


def _decode_epoch_ms(epoch: str) -> int | None:
    """Decode a base-36 JS Date.now() epoch string to milliseconds.

    A screen-share restart's sub-epoch (e.g. "mrv3jq9-s1", see screenEpoch in
    recording.js) isn't a real Date.now() value, so it's never decodable here —
    "-" is filename-safe but not a base-36 digit, and int() raises on it.
    """
    return epoch_to_ms(epoch)


async def _save_run_metadata(
    part_dir: Path,
    epoch_ms: int,
    nametake: tuple[str, int],
    track_type: str,
    filename: str,
    expected_duration_s: float | None = None,
    captured_at_ms: float | None = None,
):
    """Append/update recording start-time metadata in the session directory."""
    session_dir = part_dir.parent
    metadata_path = session_dir / "recording_metadata.json"
    slug, take = nametake
    participant = part_dir.name

    async with _metadata_lock:
        data: dict = {}
        if metadata_path.exists():
            try:
                data = json.loads(metadata_path.read_text())
            except Exception as e:
                # Starting over from {} would silently drop every earlier run's
                # start time (breaking export alignment) — keep the unreadable
                # file for repair and say so loudly.
                aside = metadata_path.with_name(f"recording_metadata.corrupt-{int(time.time())}.json")
                logger.error("recording_metadata.json unreadable (%s) — moving it to %s", e, aside.name)
                try:
                    metadata_path.replace(aside)
                except OSError:
                    pass
                data = {}

        runs: list = data.setdefault("runs", [])
        # Local uploads (no start time, epoch_ms=0) and recordings number their
        # takes independently, so one must never be written into the other's run.
        run = next((r for r in runs if r["slug"] == slug and r["take"] == take
                    and bool(r.get("start_ms")) == bool(epoch_ms)), None)
        if run is None:
            run = {"participant": participant, "slug": slug, "take": take,
                   "start_ms": epoch_ms, "tracks": {}}
            runs.append(run)

        run["tracks"][track_type] = filename
        if captured_at_ms is not None:
            run.setdefault("starts", {})[track_type] = captured_at_ms
        # Client-reported capture duration, used by verify-recordings to catch
        # truncated output (e.g. one dropped/short chunk with no missing index)
        # that ffprobe's absolute empty/very-short heuristic alone can't see.
        if expected_duration_s is not None:
            run.setdefault("durations", {})[filename] = expected_duration_s
        # Temp file + rename: a crash mid-write must never leave a truncated
        # file that the read above would treat as corrupt.
        tmp = metadata_path.with_name(".recording_metadata.json.tmp")
        with open(tmp, "w") as f:
            f.write(json.dumps(data, indent=2))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, metadata_path)


def _resolve_participant_dir(session, participant: str, identity: str = "") -> Path:
    """Where participant_dir puts this participant's files — without creating
    anything, so read-only callers (e.g. /assembly-status) can use it too.

    Directory is keyed by display-name slug (not identity) so filenames stay
    human-readable, but that means two different guests using the same
    display name would otherwise interleave their takes in one directory.
    A first-writer-wins ".identity" marker detects that and disambiguates
    the second identity into its own directory instead."""
    name = _display_slug(participant) if participant else _safe_name(identity or "")
    if not name:
        raise HTTPException(status_code=400, detail="Invalid participant name")
    base = Path(settings.recordings_dir) / session.dir_name
    path = base / name
    if identity:
        marker = path / ".identity"
        if path.is_dir() and marker.exists():
            owner = marker.read_text().strip()
            if owner and owner != identity:
                path = base / f"{name}_{re.sub(r'[^A-Za-z0-9_-]', '_', identity[-6:])}"
    return path


def participant_dir(session, participant: str, identity: str = "") -> Path:
    path = _resolve_participant_dir(session, participant, identity)
    path.mkdir(parents=True, exist_ok=True)
    if identity:
        marker = path / ".identity"
        if not marker.exists():
            marker.write_text(identity)
    return path


@router.post("/progress")
async def report_upload_progress(request: Request):
    """A guest's browser reporting its own upload pass (every few seconds
    while it runs, and once more when it finishes) so the host can see who is
    still sending, how far along, and who has gone silent."""
    data = await request.json()
    session = get_session(str(data.get("session_id", "")))
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    participant = str(data.get("participant", ""))
    identity = str(data.get("identity", ""))
    _require_joined_participant(session, participant, identity)
    state = data.get("state")
    if state not in ("uploading", "idle", "error"):
        raise HTTPException(status_code=400, detail="Invalid state")

    def _num(v):
        return max(0, int(v)) if isinstance(v, (int, float)) and v == v else 0
    # Wrap-up status lists participants by directory, so an unfinished upload
    # claims one now: otherwise a guest whose first chunk hasn't landed is
    # invisible to the host.
    resolve = _resolve_participant_dir if state == "idle" else participant_dir
    directory = resolve(session, participant, identity)
    frac = data.get("fraction")
    _client_upload_state[str(directory)] = {
        "state": state,
        "fraction": max(0.0, min(1.0, float(frac))) if isinstance(frac, (int, float)) and frac == frac else None,
        "bytes_done": _num(data.get("bytes_done")),
        "bytes_total": _num(data.get("bytes_total")),
        "seen": time.monotonic(),
    }
    return JSONResponse({"ok": True})


@router.get("/time")
async def server_time():
    """This server's clock, which clients measure their own against so that
    tracks from different machines line up (see syncServerClock)."""
    return JSONResponse({"server_ms": time.time() * 1000}, headers={"Cache-Control": "no-store"})


@router.get("/chunks")
async def get_chunk_progress(
    session_id: str,
    identity: str = "",
    participant: str = "",
    track_type: str = "",
    epoch: str = "",
):
    """Return the next chunk index to use for a resumable upload."""
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    if track_type not in ("audio", "video", "screen"):
        raise HTTPException(status_code=400, detail="Invalid track_type")
    _validate_epoch(epoch)

    # Must match participant_dir's naming exactly (participant/display-name
    # slug takes priority over identity) or this looks in the wrong directory
    # and always reports next_chunk=0 even when chunks already landed.
    if not (participant or identity) or not (_display_slug(participant) if participant else _safe_name(identity or "")):
        return JSONResponse({"next_chunk": 0})

    # Same resolution as participant_dir, including its display-name-collision
    # handling: a second guest sharing a name lives in "<name>_<id suffix>",
    # and reading the first guest's directory instead would report *their*
    # chunks as already uploaded — letting this client delete its only copy.
    directory = _resolve_participant_dir(session, participant, identity)
    if not directory.is_dir():
        return JSONResponse({"next_chunk": 0})

    max_index = -1
    present_indices = set()
    for f in directory.iterdir():
        if not f.is_file():
            continue
        m = _CHUNK_SCAN_RE.match(f.name)
        if not m:
            continue
        if m.group(1) != track_type:
            continue
        file_epoch = m.group(2) or ""
        if file_epoch != epoch:
            continue
        # Extract chunk index from the filename
        idx_match = re.search(r'_chunk_(\d+)\.', f.name)
        if idx_match:
            idx = int(idx_match.group(1))
            max_index = max(max_index, idx)
            present_indices.add(idx)

    # next_chunk is kept for backwards compatibility (older clients), but
    # uploads run several-wide concurrently, so a retry-exhausted chunk in
    # the middle of the range can leave a gap below max_index — a client
    # trusting "everything below next_chunk is on the server" would delete
    # its only copy of that gap. present_indices lets the client only ever
    # delete chunks it can confirm the server actually has.
    return JSONResponse({
        "next_chunk": max_index + 1,
        "present_indices": sorted(present_indices),
    })


@router.post("/chunk")
async def upload_chunk(
    session_id: str = Form(...),
    participant: str = Form(...),
    identity: str = Form(default=""),  # LiveKit identity — unique, used for dir naming
    track_type: str = Form(...),       # "audio", "video", or "screen"
    chunk_index: int = Form(...),
    ext: str = Form(...),              # "raw" (pcm), "webm", or "mp4"
    epoch: str = Form(default=""),     # recording-run identifier to avoid chunk collisions
    chunk_meta: str = Form(default=""),  # optional JSON metadata (e.g. chunk_offset_s)
    expected_size: int = Form(default=-1),  # client-reported blob.size; -1 means unknown/old client
    file: UploadFile = File(...),
):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    _require_joined_participant(session, participant, identity)
    if track_type not in ("audio", "video", "screen"):
        raise HTTPException(status_code=400, detail="Invalid track_type")
    if ext not in ("raw", "webm", "mp4"):
        raise HTTPException(status_code=400, detail="Invalid ext")
    if chunk_index < 0:
        raise HTTPException(status_code=400, detail="Invalid chunk_index")
    _validate_epoch(epoch)

    directory = participant_dir(session, participant, identity)
    _touch_upload(directory)

    # Aggregate cap: _MAX_CHUNK_BYTES above only bounds a single chunk, so
    # anyone holding a valid session ID could otherwise write unlimited
    # chunks. Checked against what's already on disk for this participant
    # before accepting another chunk, rather than tracked in memory, so it
    # survives a server restart and needs no separate bookkeeping to stay
    # in sync with the filesystem.
    max_size = _MAX_CHUNK_BYTES
    if settings.max_participant_upload_gb > 0:
        cap_bytes = int(settings.max_participant_upload_gb * 1024 ** 3)
        existing_bytes = await asyncio.to_thread(_dir_size_bytes, directory)
        if existing_bytes >= cap_bytes:
            raise HTTPException(status_code=413, detail="Participant upload storage limit reached")
        # A single chunk allowed up to _MAX_CHUNK_BYTES (20 GB, for the FSA
        # whole-file-as-one-chunk path) could otherwise blow straight past
        # the aggregate cap in one request — bound this chunk by whatever
        # headroom is actually left, not just the per-chunk ceiling.
        max_size = min(max_size, cap_bytes - existing_bytes)

    prefix = f"{track_type}_{epoch}_" if epoch else f"{track_type}_"
    chunk_path = directory / f"{prefix}chunk_{chunk_index:06d}.{ext}"

    # Stream to disk rather than `await file.read()` — a normal MediaRecorder
    # chunk is a few MB, but a File System Access whole-recording upload (see
    # fsa-store.js) can be many GB, and buffering that entirely in memory
    # before writing a single byte would be a self-inflicted OOM.
    size = 0
    # Leading dot keeps this out of the chunk_* glob patterns assemble_track
    # and recover_orphaned_chunks use — a large (FSA whole-file) upload can
    # take a while to stream in, and either of those matching a still-being-
    # written file would be the same premature-assembly race fixed above. A
    # random suffix per request (rather than a name derived only from
    # track/epoch/chunk_index) keeps a client retry that fires while the
    # original, still-in-flight request is mid-write from truncating/racing
    # on the same file — each attempt gets its own temp file, and only the
    # attempt that actually finishes and passes validation gets renamed into
    # the real chunk_path.
    tmp_path = chunk_path.with_name(f".{chunk_path.name}.{uuid.uuid4().hex}.part")
    try:
        async with aiofiles.open(tmp_path, "wb") as f:
            while True:
                piece = await file.read(8 * 1024 * 1024)
                if not piece:
                    break
                size += len(piece)
                if size > max_size:
                    raise HTTPException(status_code=413, detail="Chunk exceeds size limit")
                await f.write(piece)
    except BaseException:
        # Not just HTTPException: a client that disconnects mid-body, a full
        # disk (OSError) or a cancelled request used to leave the .part file
        # behind — and it counts toward the participant's storage cap.
        tmp_path.unlink(missing_ok=True)
        raise

    if size == 0:
        # A genuinely empty chunk is only legitimate when the client didn't
        # tell us how big it should be (old client, expected_size < 0). If the
        # client sent expected_size > 0 and we received nothing, the body was
        # dropped in transit (a proxy/connection that truncated the whole
        # payload but still closed cleanly) — fall through to the size-mismatch
        # rejection below so the client's retry loop resends it, rather than
        # ACKing it as "skipped empty" and letting the client delete its only
        # copy of a real, non-empty chunk.
        if expected_size <= 0:
            tmp_path.unlink(missing_ok=True)
            logger.info("chunk skip empty: %s/%s #%d", track_type, participant, chunk_index)
            return JSONResponse({"ok": True, "chunk": chunk_index, "skipped": "empty"})
    if expected_size >= 0 and size != expected_size:
        # Bytes arrived but don't match what the browser actually sent — a
        # truncating proxy or a flaky connection can still return 200/close
        # cleanly despite dropping part of the body. Reject so the client's
        # existing retry loop resends the chunk instead of writing a corrupt
        # (short) chunk file that assembly would silently include.
        tmp_path.unlink(missing_ok=True)
        logger.error(
            "chunk size mismatch: %s/%s #%d expected=%d got=%d",
            track_type, participant, chunk_index, expected_size, size,
        )
        raise HTTPException(status_code=400, detail="Chunk size mismatch")

    tmp_path.rename(chunk_path)
    logger.info("chunk saved: %s/%s #%d size=%d epoch=%r", track_type, participant, chunk_index, size, epoch)

    # An FSA→IndexedDB failover uploads its salvaged local file as chunk 0 and
    # reports how many original chunks that one file folds in. Persist it so
    # assemble_track's gap check (and the recovery path, which re-reads from
    # disk) knows chunk 0 covers indices 0..subsumes-1 rather than just 0.
    if chunk_index == 0 and chunk_meta:
        try:
            subsumes = int(json.loads(chunk_meta).get("subsumes_chunks", 0))
        except (ValueError, TypeError):
            subsumes = 0
        if subsumes > 1:
            epoch_tag = f"_{epoch}" if epoch else ""
            try:
                (directory / f"{track_type}{epoch_tag}_subsumes.json").write_text(
                    json.dumps({"subsumes_chunks": subsumes})
                )
            except OSError as e:
                logger.warning("could not write subsumes sidecar for %s/%s: %s", track_type, participant, e)

    return JSONResponse({"ok": True, "chunk": chunk_index})


@dataclass
class _Finalize:
    session_id: str
    participant: str
    track_type: str
    fmt: str
    epoch: str
    sample_rate: int
    channels: int
    expected_duration_s: float | None
    start_time_ms: float | None
    directory: Path


def _parse_finalize(data: dict) -> _Finalize:
    """Validate a track's finalize payload (shared by /finalize and
    /cloud/complete) and persist its start_time_ms sidecar."""
    session_id = data.get("session_id")
    participant = data.get("participant")
    identity = data.get("identity", "")
    track_type = data.get("track_type")
    fmt = data.get("format", "container")
    epoch = data.get("epoch", "")
    try:
        sample_rate = int(data.get("sample_rate") or 48000)
        channels = int(data.get("channels") or 1)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid sample_rate or channels")
    if not (1 <= sample_rate <= 384000):
        raise HTTPException(status_code=400, detail="sample_rate out of range (1–384000)")
    if not (1 <= channels <= 8):
        raise HTTPException(status_code=400, detail="channels out of range (1–8)")
    try:
        expected_duration_s = data.get("expected_duration_s")
        expected_duration_s = float(expected_duration_s) if expected_duration_s is not None else None
    except (TypeError, ValueError):
        expected_duration_s = None

    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    _require_joined_participant(session, participant, identity)
    if track_type not in ("audio", "video", "screen"):
        raise HTTPException(status_code=400, detail="Invalid track_type")
    _validate_epoch(epoch)

    directory = participant_dir(session, participant, identity)
    _touch_upload(directory)

    # Persist the start times: start_time_ms (the client's performance.now())
    # lets _try_merge_av align audio to video; captured_at_ms (server clock)
    # places the track on the export timeline.
    times = {}
    for name in ("start_time_ms", "captured_at_ms"):
        try:
            times[name] = float(data[name])
        except (KeyError, TypeError, ValueError):
            pass
    if not 1e12 < times.get("captured_at_ms", 0) < 1e14:
        times.pop("captured_at_ms", None)
    if times and epoch:
        try:
            (directory / f"{track_type}_{epoch}_start.json").write_text(json.dumps(times))
        except OSError:
            times = {}
    else:
        times = {}
    start_time_ms = times.get("start_time_ms")

    return _Finalize(session_id, participant, track_type, fmt, epoch, sample_rate, channels,
                     expected_duration_s, start_time_ms, directory)


@router.post("/finalize")
async def finalize_track(request: Request):
    """
    Called by the client AFTER all chunks for a track have finished uploading.
    Body: { session_id, participant, track_type,
            format: "pcm" | "container",
            epoch, ext, sample_rate?, channels? }
    """
    data = await request.json()
    f = _parse_finalize(data)
    session_id, participant, track_type, fmt, epoch = f.session_id, f.participant, f.track_type, f.fmt, f.epoch
    sample_rate, channels, expected_duration_s, directory = f.sample_rate, f.channels, f.expected_duration_s, f.directory

    logger.info("finalize: %s/%s epoch=%r fmt=%s start_time_ms=%s", track_type, participant, epoch, fmt, f.start_time_ms)
    in_progress_key = (str(directory), track_type, epoch)
    if in_progress_key not in _assembly_in_progress:
        _spawn_assembly(directory, track_type, epoch,
                        assemble_track(directory, track_type, fmt, sample_rate, channels, epoch, session_id,
                                       participant, expected_duration_s))

    return JSONResponse({"ok": True, "assembling": True})


# ── Direct-to-cloud upload ───────────────────────────────────────────────────
# After stop, a browser uploads each raw track straight to the S3-compatible
# bucket (R2/B2/S3) in parts via presigned URLs, instead of through this
# server — for many guests this server's own peering is the bottleneck, and
# Cloudflare's edge isn't. /cloud/complete then finishes the upload and
# returns immediately; this server pulls the object down over its own link in
# the background (shown as "Downloading" in the processing meter), hands it
# to the normal transcode pipeline, and deletes the bucket copy once that
# succeeds. Any track whose cloud upload can't start or fails falls back to
# the chunked upload above (see _uploadTrackDirectToCloud in upload.js).

# Part size for direct-to-cloud uploads. S3/R2 require ≥5 MB for every part
# but the last; 16 MB keeps a failed part cheap to resend while a 60-minute
# 1080p video stays well under S3's 10,000-part limit.
CLOUD_UPLOAD_PART_BYTES = 16 * 1024 * 1024
# /cloud/start presigns every part's URL up front, so once an upload has
# started the browser only needs this server again to finish it — a guest
# whose route to this server is flaky (the case direct upload exists for)
# shouldn't have the upload stall on a per-part request here. 12h covers a
# multi-GB track on a slow link; an expired URL is refreshed via /part-url.
CLOUD_PART_URL_EXPIRY_S = 12 * 60 * 60
_S3_MAX_PARTS = 10000

_CLOUD_CONTENT_TYPES = {"raw": "application/octet-stream", "webm": "video/webm", "mp4": "video/mp4"}


def direct_cloud_upload_enabled() -> bool:
    return settings.direct_cloud_upload and s3.s3_upload_configured()


def _cloud_raw_key(session_id: str, directory: Path, track_type: str, epoch: str, ext: str) -> str:
    prefix = s3.upload_prefix()
    dirpart = f"{prefix}/" if prefix else ""
    return f"{dirpart}raw-uploads/{session_id}/{directory.name}/{track_type}_{epoch}.{ext}"


def _cloud_key_in_session(key, session_id: str) -> bool:
    prefix = s3.upload_prefix()
    dirpart = f"{prefix}/" if prefix else ""
    return isinstance(key, str) and key.startswith(f"{dirpart}raw-uploads/{session_id}/")


def _require_cloud_key_in_session(key: str, session_id: str) -> None:
    """The part-url/abort/complete calls carry a key+upload_id the client got
    from /cloud/start — refuse one that wasn't minted for this session."""
    if not _cloud_key_in_session(key, session_id):
        raise HTTPException(status_code=403, detail="Key does not belong to this session")


# A cloud pull (download + transcode) runs as an in-memory task, so a server
# restart mid-pull would otherwise lose it: the bucket copy is still there but
# nothing on disk says it was ever queued (it leaves no chunk files for
# recover_orphaned_chunks to find). /cloud/complete therefore drops this marker
# next to the track; recover_orphaned_chunks re-queues any marker without a
# live task. It's removed once the pull has run to an outcome — success or a
# handled failure (which keeps the bucket copy, and must not be retried on
# every recovery scan) — but not when the task is cancelled by a shutdown.
_CLOUDPULL_RE = re.compile(r'^(audio|video|screen)(?:_([A-Za-z0-9-]+))?_cloudpull\.json$')


def _cloudpull_marker(directory: Path, track_type: str, epoch: str) -> Path:
    epoch_tag = f"_{epoch}" if epoch else ""
    return directory / f"{track_type}{epoch_tag}_cloudpull.json"


def _write_cloudpull_marker(f: "_Finalize", key: str, ext: str) -> None:
    try:
        _cloudpull_marker(f.directory, f.track_type, f.epoch).write_text(json.dumps({
            "key": key, "ext": ext, "fmt": f.fmt, "sample_rate": f.sample_rate, "channels": f.channels,
            "participant": f.participant, "expected_duration_s": f.expected_duration_s,
        }))
    except OSError as e:
        # Only costs restart-recovery of this pull; the pull itself proceeds.
        logger.warning("could not write cloud-pull marker for %s/%s: %s", f.track_type, f.participant, e)


@router.post("/cloud/start")
async def cloud_upload_start(request: Request):
    """Begin a direct-to-cloud multipart upload for one stopped track."""
    data = await request.json()
    session_id = data.get("session_id")
    participant = data.get("participant")
    identity = data.get("identity", "")
    track_type = data.get("track_type")
    epoch = data.get("epoch", "")
    ext = data.get("ext")
    try:
        total_size = int(data.get("total_size", 0))
    except (TypeError, ValueError):
        total_size = 0

    if not direct_cloud_upload_enabled():
        raise HTTPException(status_code=503, detail="Direct-to-cloud upload is not configured")
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    _require_joined_participant(session, participant, identity)
    if track_type not in ("audio", "video", "screen"):
        raise HTTPException(status_code=400, detail="Invalid track_type")
    if ext not in _CLOUD_CONTENT_TYPES:
        raise HTTPException(status_code=400, detail="Invalid ext")
    _validate_epoch(epoch)
    if total_size <= 0:
        raise HTTPException(status_code=400, detail="Invalid total_size")

    directory = participant_dir(session, participant, identity)
    _touch_upload(directory)
    if settings.max_participant_upload_gb > 0:
        cap_bytes = int(settings.max_participant_upload_gb * 1024 ** 3)
        existing_bytes = await asyncio.to_thread(_dir_size_bytes, directory)
        if existing_bytes + total_size > cap_bytes:
            raise HTTPException(status_code=413, detail="Participant upload storage limit reached")

    part_count = -(-total_size // CLOUD_UPLOAD_PART_BYTES)
    if part_count > _S3_MAX_PARTS:
        raise HTTPException(status_code=413, detail="Track too large for a cloud upload")

    key = _cloud_raw_key(session_id, directory, track_type, epoch, ext)
    try:
        upload_id = await asyncio.to_thread(s3.create_multipart_upload, key, _CLOUD_CONTENT_TYPES[ext])
        # Signing is local (no request to the bucket), so this is cheap even
        # for a thousand-part video.
        part_urls = await asyncio.to_thread(lambda: [
            s3.generate_part_upload_url(key, upload_id, n, CLOUD_PART_URL_EXPIRY_S)
            for n in range(1, part_count + 1)
        ])
    except Exception as e:
        logger.error("cloud_upload_start: could not start %s: %s", key, e)
        raise HTTPException(status_code=503, detail="Could not start cloud upload")

    logger.info("cloud_upload_start: %s/%s epoch=%r key=%s total_size=%d parts=%d",
                track_type, participant, epoch, key, total_size, part_count)
    return JSONResponse({
        "key": key, "upload_id": upload_id, "part_size": CLOUD_UPLOAD_PART_BYTES, "part_urls": part_urls,
    })


@router.post("/cloud/part-url")
async def cloud_upload_part_url(request: Request):
    """Presigned PUT URL for one part of an in-progress cloud upload."""
    data = await request.json()
    session_id = data.get("session_id")
    key = data.get("key")
    upload_id = data.get("upload_id")
    try:
        part_number = int(data.get("part_number"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid part_number")
    if not session_id or not key or not upload_id or not (1 <= part_number <= 10000):
        raise HTTPException(status_code=400, detail="Missing session_id/key/upload_id/part_number")
    if not get_session(session_id):
        raise HTTPException(status_code=404, detail="Session not found")
    _require_cloud_key_in_session(key, session_id)
    # The bytes go browser → bucket, so there's no on-disk total to check the
    # way /chunk does — bound the part count by the cap instead.
    if settings.max_participant_upload_gb > 0:
        cap_bytes = int(settings.max_participant_upload_gb * 1024 ** 3)
        if part_number > max(1, -(-cap_bytes // CLOUD_UPLOAD_PART_BYTES)):
            raise HTTPException(status_code=413, detail="Participant upload storage limit reached")
    try:
        url = await asyncio.to_thread(s3.generate_part_upload_url, key, upload_id, part_number)
    except Exception as e:
        logger.error("cloud_upload_part_url: failed for %s part %d: %s", key, part_number, e)
        raise HTTPException(status_code=503, detail="Could not generate part upload URL")
    return JSONResponse({"url": url})


@router.post("/cloud/abort")
async def cloud_upload_abort(request: Request):
    """Best-effort abort, called when a client gives up on (or cancels) a
    cloud upload so the bucket doesn't keep the incomplete parts."""
    data = await request.json()
    session_id = data.get("session_id")
    key = data.get("key")
    upload_id = data.get("upload_id")
    if not session_id or not key or not upload_id:
        raise HTTPException(status_code=400, detail="Missing session_id/key/upload_id")
    if not get_session(session_id):
        raise HTTPException(status_code=404, detail="Session not found")
    _require_cloud_key_in_session(key, session_id)
    await asyncio.to_thread(s3.abort_multipart_upload, key, upload_id)
    return JSONResponse({"ok": True})


@router.post("/cloud/complete")
async def cloud_upload_complete(request: Request):
    """Finish a track's cloud upload and queue its pull + transcode.

    Body: the track's normal finalize payload (see /finalize) plus key,
    upload_id, ext, part_count and total_size. Returns as soon as the bucket
    has the complete object — the download back to this server runs in the
    background (the old version did it inside this request, which for an
    hour of video could outlast any proxy or browser timeout).
    """
    data = await request.json()
    key = data.get("key")
    upload_id = data.get("upload_id")
    ext = data.get("ext")
    try:
        part_count = int(data.get("part_count"))
        total_size = int(data.get("total_size"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Invalid part_count/total_size")
    if ext not in _CLOUD_CONTENT_TYPES:
        raise HTTPException(status_code=400, detail="Invalid ext")
    if not key or not upload_id:
        raise HTTPException(status_code=400, detail="Missing key/upload_id")
    _require_cloud_key_in_session(key, data.get("session_id") or "")
    f = _parse_finalize(data)

    completed = False
    try:
        parts = await asyncio.to_thread(s3.list_uploaded_parts, key, upload_id)
    except Exception:
        parts = None  # upload_id is gone once completed — see the retry case below
    if parts is not None:
        landed = sorted(p["part_number"] for p in parts)
        landed_bytes = sum(p["size"] for p in parts)
        if landed != list(range(1, part_count + 1)) or landed_bytes != total_size:
            # Never complete a partial upload: the client falls back to the
            # normal server upload, which still has every byte locally.
            logger.error("cloud_upload_complete: %s has parts %s (%d bytes), expected 1..%d (%d bytes)",
                         key, landed[:5] + (["..."] if len(landed) > 5 else []), landed_bytes, part_count, total_size)
            raise HTTPException(status_code=409, detail="Uploaded parts don't match — falling back")
        try:
            await asyncio.to_thread(s3.complete_multipart_upload, key, upload_id, parts)
            completed = True
        except Exception as e:
            logger.warning("cloud_upload_complete: complete_multipart_upload failed for %s: %s", key, e)
    # A retry can land after a previous attempt already completed the upload
    # (S3 then rejects the stale upload_id) — the object existing means it's
    # fine to carry on to the pull.
    if not completed and not await asyncio.to_thread(s3.object_exists, key):
        raise HTTPException(status_code=503, detail="Could not complete cloud upload")

    in_progress_key = (str(f.directory), f.track_type, f.epoch)
    _write_cloudpull_marker(f, key, ext)
    if in_progress_key not in _assembly_in_progress:
        _assembly_in_progress.add(in_progress_key)
        _report_progress(f.directory, f.track_type, f.epoch, "downloading", 0.0)
        _spawn_assembly(f.directory, f.track_type, f.epoch, _pull_cloud_source_and_assemble(f, key, ext),
                        mark_failed=False)

    logger.info("cloud_upload_complete: %s/%s epoch=%r key=%s (%d parts, %d bytes) — pulling down",
                f.track_type, f.participant, f.epoch, key, part_count, total_size)
    return JSONResponse({"ok": True, "assembling": True})


# A transient bucket/network error shouldn't cost the whole pull: the bucket
# copy is the only complete one until the transcode succeeds.
_CLOUD_PULL_ATTEMPTS = 3
_CLOUD_PULL_BACKOFF_S = 20


async def _pull_cloud_source_and_assemble(f: _Finalize, key: str, ext: str) -> None:
    """Download a completed cloud upload, transcode it, and delete the bucket
    copy only once the transcode has succeeded — until then it's the only
    complete copy anywhere but the participant's own browser."""
    epoch_tag = f"_{f.epoch}" if f.epoch else ""
    source = f.directory / f"{f.track_type}{epoch_tag}_source.{ext}"
    marker = _cloudpull_marker(f.directory, f.track_type, f.epoch)

    def on_progress(fraction: float) -> None:
        _report_progress(f.directory, f.track_type, f.epoch, "downloading", _COMBINE_SHARE * fraction)

    started = time.monotonic()
    size = 0
    for attempt in range(1, _CLOUD_PULL_ATTEMPTS + 1):
        try:
            size = await asyncio.get_running_loop().run_in_executor(
                _PULL_POOL, s3.download_object_to_path, key, source, on_progress)
            break
        except Exception as e:
            source.unlink(missing_ok=True)
            if attempt < _CLOUD_PULL_ATTEMPTS:
                delay = _CLOUD_PULL_BACKOFF_S * attempt
                logger.warning("cloud pull: download of %s failed (attempt %d/%d), retrying in %.0fs: %s",
                               key, attempt, _CLOUD_PULL_ATTEMPTS, delay, e)
                await asyncio.sleep(delay)
                continue
            logger.error("cloud pull: download failed for %s (left in bucket): %s", key, e)
            _report_progress(f.directory, f.track_type, f.epoch, "failed", 1.0)
            marker.unlink(missing_ok=True)
            return
    if size <= 0:
        logger.error("cloud pull: %s downloaded empty (left in bucket)", key)
        source.unlink(missing_ok=True)
        _report_progress(f.directory, f.track_type, f.epoch, "failed", 1.0)
        marker.unlink(missing_ok=True)
        return
    logger.info("cloud pull: %s → %s (%d bytes in %.1fs)", key, source.name, size, time.monotonic() - started)

    ok = await assemble_from_source(f.directory, f.track_type, f.fmt, f.sample_rate, f.channels, source,
                                    f.epoch, f.participant, f.expected_duration_s)
    # Cleared before the bucket delete: a crash in between must not re-run a
    # transcode that already produced the final file (a duplicate take).
    marker.unlink(missing_ok=True)
    if ok:
        await asyncio.to_thread(s3.delete_object, key)
    else:
        logger.error("cloud pull: transcode failed for %s — keeping the bucket copy", key)


async def assemble_track(
    directory: Path,
    track_type: str,
    fmt: str,
    sample_rate: int,
    channels: int,
    epoch: str = "",
    session_id: str = "",
    participant: str = "",
    expected_duration_s: float | None = None,
):
    """Chunk-gap-check + byte-concatenate local chunk files into one source
    file, then hand off to _transcode_source. This is the normal (server-
    proxied chunk upload) path. The direct-to-cloud path skips straight to
    _transcode_source with an already-complete downloaded source file — see
    assemble_from_source below."""
    nametake = await _assign_take(directory, epoch, participant)

    prefix = f"{track_type}_{epoch}_" if epoch else f"{track_type}_"
    chunks = sorted(directory.glob(f"{prefix}chunk_*"))
    if not chunks:
        logger.warning("assemble: no chunks found in %s for %s epoch=%r", directory, track_type, epoch)
        return

    total_bytes = sum(c.stat().st_size for c in chunks)
    logger.info("assemble: %s/%s epoch=%r chunks=%d total_bytes=%d files=%s",
                track_type, directory.name, epoch, len(chunks), total_bytes,
                [c.name for c in chunks])

    epoch_tag = f"_{epoch}" if epoch else ""

    # A failed-over FSA track's chunk 0 folds in the first `subsumes` chunks
    # (see upload_chunk); account for those so the gap check doesn't flag the
    # coalesced indices as missing.
    subsumes = 0
    subsumes_path = directory / f"{track_type}{epoch_tag}_subsumes.json"
    if subsumes_path.exists():
        try:
            subsumes = int(json.loads(subsumes_path.read_text()).get("subsumes_chunks", 0))
        except (ValueError, TypeError, OSError):
            subsumes = 0

    missing = _find_missing_chunk_indices(chunks, subsumes)
    if missing:
        logger.error(
            "assemble: %s/%s epoch=%r is missing chunk index(es) %s — "
            "source will be corrupt/discontinuous",
            track_type, directory.name, epoch, missing,
        )
        marker = directory / f"{track_type}{epoch_tag}_MISSING_CHUNKS.txt"
        marker.write_text(f"missing chunk indices: {missing}\n")
        source_ext = chunks[0].suffix
        if 0 in missing and source_ext in (".webm", ".mp4"):
            # Chunk 0 carries the container's init segment (EBML/moov header);
            # without it ffmpeg can't parse the stream at all, so don't bother
            # concatenating and running ffmpeg on a known-corrupt source.
            logger.error(
                "assemble: %s/%s epoch=%r missing chunk 0 — aborting assembly, "
                "%s source would have no container header",
                track_type, directory.name, epoch, source_ext,
            )
            subsumes_path.unlink(missing_ok=True)
            # Leave the chunks (they're all that's left) but stop treating the
            # group as in-flight: otherwise /assembly-status read "assembling"
            # forever and orphan recovery re-queued it on every scan.
            _mark_group_failed(directory, track_type, epoch,
                               f"missing chunk 0 (container header); other missing indices: {missing}")
            return

    # The subsumes sidecar has served its only purpose (the gap check above).
    # A failed ffmpeg run below leaves a .failed source that blocks any
    # automatic re-assembly of this group, so there's no later read to preserve
    # it for — drop it now so it doesn't linger in the participant dir.
    subsumes_path.unlink(missing_ok=True)

    # Byte-concatenate chunks in index order into one source file.
    source_ext = chunks[0].suffix  # .raw / .webm / .mp4
    source = directory / f"{track_type}{epoch_tag}_source{source_ext}"
    _report_progress(directory, track_type, epoch, "combining", 0.0)

    def on_copied(copied: int) -> None:
        _report_progress(directory, track_type, epoch, "combining", _COMBINE_SHARE * copied / max(1, total_bytes))

    # One worker thread for the whole copy: aiofiles pays a thread hop per
    # read *and* per write, which for multi-GB tracks in 1 MB pieces was
    # thousands of round trips (and the dominant cost of "combining").
    await asyncio.get_running_loop().run_in_executor(_CONCAT_POOL, _concat_files, chunks, source, on_copied)

    await _transcode_source(directory, track_type, fmt, sample_rate, channels, epoch, nametake, source, chunks, expected_duration_s)


_CONCAT_BUFFER = 16 * 1024 * 1024
# Multi-GB copies and bucket pulls get their own small pools: on the default
# executor a burst of them (a restart re-queues every idle group) filled it
# and stalled every other asyncio.to_thread call — chunk-size checks, session
# saves, S3 requests.
_CONCAT_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="pb-concat")
_PULL_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="pb-pull")


def _concat_files(parts: list[Path], dest: Path, on_copied=None) -> int:
    """Byte-concatenate `parts` into `dest` (blocking — run in a thread).
    Returns bytes written; on_copied(total_so_far) is called after each part."""
    copied = 0
    with open(dest, "wb") as out:
        for part in parts:
            with open(part, "rb") as src:
                while data := src.read(_CONCAT_BUFFER):
                    out.write(data)
                    copied += len(data)
            if on_copied:
                on_copied(copied)
    return copied


async def assemble_from_source(
    directory: Path,
    track_type: str,
    fmt: str,
    sample_rate: int,
    channels: int,
    source: Path,
    epoch: str = "",
    participant: str = "",
    expected_duration_s: float | None = None,
) -> bool:
    """Direct-to-cloud entry point: `source` is already a complete, downloaded
    file (see /api/upload/cloud/complete) — there's nothing to gap-check or
    concatenate, so skip straight to transcoding. Returns whether it worked."""
    nametake = await _assign_take(directory, epoch, participant)
    logger.info("assemble: %s/%s epoch=%r from downloaded cloud source, size=%d",
                track_type, directory.name, epoch, source.stat().st_size)
    return await _transcode_source(directory, track_type, fmt, sample_rate, channels, epoch, nametake, source, [], expected_duration_s)


async def _transcode_source(
    directory: Path,
    track_type: str,
    fmt: str,
    sample_rate: int,
    channels: int,
    epoch: str,
    nametake,
    source: Path,
    chunks: list[Path],
    expected_duration_s: float | None,
) -> bool:
    """Transcode `source` into this track's final file. Returns whether the
    transcode succeeded (on failure the source is kept as *.failed)."""
    # A group that was assembled early (its guest looked idle) and then gets
    # its late tail must not silently replace the take already produced.
    if track_type == "video":
        target = (directory / _final_name("video", nametake[0], nametake[1], "mp4")) if nametake \
            else directory / _oname("video", epoch, "mp4")
    elif nametake:
        target = directory / _final_name(track_type, *nametake, "wav" if track_type == "audio" else "mp4")
    else:
        target = directory / _oname(track_type, epoch, "wav" if track_type == "audio" else "mp4")
    if target.exists():
        logger.error("assemble: %s already exists — refusing to overwrite it with %s/%s epoch=%r; "
                     "the new chunks are kept", target.name, track_type, directory.name, epoch)
        _mark_group_failed(directory, track_type, epoch, f"{target.name} already exists (late chunks for an "
                           "already-assembled take); not overwriting")
        return False
    # The output length ffmpeg's progress is measured against. Raw PCM's is
    # exact from its size; everything else uses the client-reported capture
    # length (None — an indeterminate meter — if it never sent one).
    duration_s = expected_duration_s
    if track_type == "audio" and fmt == "pcm" and sample_rate and channels:
        try:
            duration_s = source.stat().st_size / (sample_rate * channels * 4)
        except OSError:
            pass

    def on_progress(fraction: float | None) -> None:
        _report_progress(directory, track_type, epoch, "converting",
                         None if fraction is None else _COMBINE_SHARE + (1 - _COMBINE_SHARE) * fraction)

    on_progress(0.0 if duration_s else None)

    async def run_encode(cmd: list[str], out: Path) -> bool:
        # A libx264 re-encode waits for one of the shared encode slots (see
        # max_concurrent_video_encodes) — several at once, each grabbing every
        # core, slowed the whole container to a crawl. A stream copy (h264
        # source) is cheap and doesn't queue.
        slot = video_encode_slot()
        if slot.locked():
            _report_progress(directory, track_type, epoch, "queued", _COMBINE_SHARE)
        async with slot:
            on_progress(0.0 if duration_s else None)
            return await _run_ffmpeg(cmd, directory, track_type, on_progress=on_progress, duration_s=duration_s,
                                     output=out)

    # Read up front: _try_merge_av (here or in a sibling track's task) deletes
    # the sidecar.
    captured_at_ms = _read_captured_at(directory, track_type, epoch)

    if track_type == "audio":
        if nametake:
            output = directory / _final_name("audio", *nametake, "wav")
        else:
            output = directory / _oname("audio", epoch, "wav")
        if fmt == "pcm":
            cmd = [
                "ffmpeg", "-y",
                "-f", "f32le",
                "-ar", str(sample_rate),
                "-ac", str(channels),
                "-i", str(source),
                "-c:a", "pcm_s24le",
                str(output),
            ]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-i", str(source),
                "-vn",
                "-c:a", "pcm_s24le",
                "-ar", "48000",
                "-ac", "2",
                str(output),
            ]
        ok = await _run_ffmpeg(cmd, directory, track_type, on_progress=on_progress, duration_s=duration_s,
                               output=output)
        _report_progress(directory, track_type, epoch, "done" if ok else "failed", 1.0)
        if ok:
            logger.info("assemble: audio output %s size=%d", output.name, output.stat().st_size)
            for chunk in chunks:
                chunk.unlink(missing_ok=True)
            source.unlink(missing_ok=True)
            await _try_merge_av(directory, epoch, nametake, duration_s=duration_s)
            if epoch and nametake:
                epoch_ms = _decode_epoch_ms(epoch)
                if epoch_ms is not None:
                    await _save_run_metadata(directory, epoch_ms, nametake, "audio", output.name, expected_duration_s, captured_at_ms)
        else:
            logger.error("assemble: audio ffmpeg failed for %s/%s", directory.name, epoch)
            source.rename(source.with_suffix(source.suffix + ".failed"))

    elif track_type == "video":
        # Keep epoch-based name for the intermediate (no-audio) file.
        noaudio = directory / _oname("video", epoch, "mp4", "_noaudio")
        codec = await _probe_video_codec(source)
        if codec == "h264":
            cmd = [
                "ffmpeg", "-y",
                "-fflags", "+genpts+discardcorrupt",
                "-err_detect", "ignore_err",
                "-i", str(source),
                "-c:v", "copy",
                "-an",
                "-movflags", "+faststart",
                str(noaudio),
            ]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-fflags", "+genpts+discardcorrupt",
                "-err_detect", "ignore_err",
                "-i", str(source),
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                *CFR_ARGS,
                *x264_args(),
                "-an",
                "-movflags", "+faststart",
                str(noaudio),
            ]
        ok = await (_run_ffmpeg(cmd, directory, track_type, on_progress=on_progress, duration_s=duration_s,
                                output=noaudio)
                    if codec == "h264" else run_encode(cmd, noaudio))
        _report_progress(directory, track_type, epoch, "done" if ok else "failed", 1.0)
        if ok:
            ok = await _probe_has_video(noaudio)
            if not ok:
                logger.error("assemble: video noaudio %s exists but has no readable video stream", noaudio.name)
                noaudio.unlink(missing_ok=True)
                _report_progress(directory, track_type, epoch, "failed", 1.0)
        if ok:
            logger.info("assemble: video noaudio %s size=%d", noaudio.name, noaudio.stat().st_size)
            for chunk in chunks:
                chunk.unlink(missing_ok=True)
            source.unlink(missing_ok=True)
            await _try_merge_av(directory, epoch, nametake, duration_s=duration_s)
            if epoch and nametake:
                epoch_ms = _decode_epoch_ms(epoch)
                if epoch_ms is not None:
                    final_video = _final_name("video", nametake[0], nametake[1], "mp4") if nametake else _oname("video", epoch, "mp4")
                    await _save_run_metadata(directory, epoch_ms, nametake, "video", final_video, expected_duration_s, captured_at_ms)
        else:
            logger.error("assemble: video ffmpeg failed for %s/%s", directory.name, epoch)
            source.rename(source.with_suffix(source.suffix + ".failed"))

    else:  # screen
        if nametake:
            output = directory / _final_name("screen", *nametake, "mp4")
        else:
            output = directory / _oname("screen", epoch, "mp4")
        codec = await _probe_video_codec(source)
        if codec == "h264":
            cmd = [
                "ffmpeg", "-y",
                "-fflags", "+genpts+discardcorrupt",
                "-err_detect", "ignore_err",
                "-i", str(source),
                "-c:v", "copy",
                "-an",
                "-movflags", "+faststart",
                str(output),
            ]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-fflags", "+genpts+discardcorrupt",
                "-err_detect", "ignore_err",
                "-i", str(source),
                "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                *CFR_ARGS,
                *x264_args(),
                "-an",
                "-movflags", "+faststart",
                str(output),
            ]
        ok = await (_run_ffmpeg(cmd, directory, track_type, on_progress=on_progress, duration_s=duration_s,
                                output=output)
                    if codec == "h264" else run_encode(cmd, output))
        _report_progress(directory, track_type, epoch, "done" if ok else "failed", 1.0)
        if ok:
            logger.info("assemble: screen output %s size=%d", output.name, output.stat().st_size)
            for chunk in chunks:
                chunk.unlink(missing_ok=True)
            source.unlink(missing_ok=True)
            if epoch and nametake:
                # A restarted screen share has a sub-epoch ("<epoch>-s1"),
                # which only decodes without its suffix. captured_at_ms says
                # when this segment actually began.
                epoch_ms = _decode_epoch_ms(epoch.split("-", 1)[0])
                if epoch_ms is not None:
                    await _save_run_metadata(directory, epoch_ms, nametake, "screen", output.name, expected_duration_s, captured_at_ms)
        else:
            logger.error("assemble: screen ffmpeg failed for %s/%s", directory.name, epoch)
            source.rename(source.with_suffix(source.suffix + ".failed"))
    if ok:
        _clear_crash_state(directory, track_type, epoch)
    return ok


async def _try_merge_av(directory: Path, epoch: str = "", nametake=None, duration_s: float | None = None):
    """Merge epoch-matched video_noaudio + audio → video once both are ready.
    duration_s is the take's length (from whichever track's transcode
    triggered the merge), for the progress meter only."""
    key = f"{directory}|{epoch}"
    if key not in _merge_locks:
        _merge_locks[key] = asyncio.Lock()

    async with _merge_locks[key]:
        if nametake:
            audio = directory / _final_name("audio", *nametake, "wav")
            video_out = directory / _final_name("video", *nametake, "mp4")
        else:
            audio = directory / _oname("audio", epoch, "wav")
            video_out = directory / _oname("video", epoch, "mp4")
        video_noaudio = directory / _oname("video", epoch, "mp4", "_noaudio")

        if not audio.exists() or not video_noaudio.exists():
            logger.info("merge_av: skipping — audio=%s video_noaudio=%s",
                        audio.exists(), video_noaudio.exists())
            return
        if not await _probe_has_video(video_noaudio):
            logger.error("merge_av: %s is not a readable video file (moov atom missing or corrupt) — skipping merge",
                         video_noaudio.name)
            return
        if video_out.exists():
            return
        # Compute A/V start-time offset so the merge is temporally aligned.
        # Both timestamps come from performance.now() on the same client machine,
        # so their difference is the real delay between when video and audio
        # capture began. A positive offset means audio started later than video.
        audio_offset_ms = 0.0
        if epoch:
            try:
                v_meta = json.loads((directory / f"video_{epoch}_start.json").read_text())
                a_meta = json.loads((directory / f"audio_{epoch}_start.json").read_text())
                audio_offset_ms = a_meta["start_time_ms"] - v_meta["start_time_ms"]
            except (FileNotFoundError, KeyError, ValueError, OSError):
                audio_offset_ms = 0.0
        logger.info("merge_av: merging %s + %s → %s (audio_offset_ms=%.1f)",
                    audio.name, video_noaudio.name, video_out.name, audio_offset_ms)

        if audio_offset_ms > 0:
            # Audio started later: pad the front of the audio stream.
            cmd = [
                "ffmpeg", "-y",
                "-i", str(video_noaudio),
                "-i", str(audio),
                "-c:v", "copy",
                "-filter:a", f"adelay={audio_offset_ms:.0f}:all=1",
                "-c:a", "aac", "-b:a", "320k",
                "-movflags", "+faststart",
                str(video_out),
            ]
        elif audio_offset_ms < 0:
            # Audio started earlier: trim the head of the audio stream.
            trim_s = -audio_offset_ms / 1000.0
            cmd = [
                "ffmpeg", "-y",
                "-i", str(video_noaudio),
                "-ss", f"{trim_s:.6f}",
                "-i", str(audio),
                "-c:v", "copy",
                "-c:a", "aac", "-b:a", "320k",
                "-movflags", "+faststart",
                str(video_out),
            ]
        else:
            cmd = [
                "ffmpeg", "-y",
                "-i", str(video_noaudio),
                "-i", str(audio),
                "-c:v", "copy",
                "-c:a", "aac", "-b:a", "320k",
                "-movflags", "+faststart",
                str(video_out),
            ]
        merge_duration_s = duration_s if duration_s and duration_s > 0 else None
        _report_progress(directory, "merge", epoch, "merging", 0.0 if merge_duration_s else None)
        _merge_in_progress.add(key)
        try:
            ok = await _run_ffmpeg(
                cmd, directory, "merge",
                on_progress=lambda f: _report_progress(directory, "merge", epoch, "merging", f),
                duration_s=merge_duration_s,
                output=video_out,
            )
        finally:
            _merge_in_progress.discard(key)
        _report_progress(directory, "merge", epoch, "done" if ok else "failed", 1.0)
        if ok:
            logger.info("merge_av: done %s size=%d", video_out.name, video_out.stat().st_size)
            video_noaudio.unlink(missing_ok=True)
            for track in ("audio", "video"):
                (directory / f"{track}_{epoch}_start.json").unlink(missing_ok=True)
            _merge_locks.pop(key, None)
        else:
            logger.error("merge_av: ffmpeg failed for %s", video_out.name)


# An in-flight upload keeps touching its .part file; one untouched for this
# long belongs to a request that died without cleaning up (server killed
# mid-write, say) and is only costing the participant's storage cap.
_STALE_PART_S = 15 * 60


def _is_part_file(name: str) -> bool:
    """Temp files a request/transcode/download leaves behind if it dies:
    chunk ".part"s, cloud-pull "<source>.part", ffmpeg's hidden temp output."""
    return name.endswith(".part") or (name.startswith(".") and "_source_tmp" in name)


def _sweep_stale_part(f: Path, now: float) -> bool:
    """Delete a temp file untouched for _STALE_PART_S. Returns True if it was
    stale (removed), False if it still looks live."""
    try:
        if now - f.stat().st_mtime > _STALE_PART_S:
            f.unlink()
            logger.info("removed stale partial file %s", f.name)
            return True
    except OSError:
        return True
    return False


def _upload_is_live(pdir: Path) -> bool:
    """True if this participant is demonstrably uploading right now: a request
    arrived recently, or their browser's heartbeat says "uploading"."""
    now = time.monotonic()
    last = _upload_activity.get(str(pdir))
    if last is not None and now - last <= 2 * _UPLOAD_ACTIVE_WINDOW_S:
        return True
    rep = _client_upload_state.get(str(pdir))
    return bool(rep and rep["state"] == "uploading" and now - rep["seen"] <= 3 * _CLIENT_HEARTBEAT_STALE_S)


async def recover_orphaned_chunks(session) -> int:
    """
    Scan participant dirs for chunk sets that were never finalized — e.g. the
    client crashed or closed the browser before /finalize was sent. Queues
    assembly for each orphaned (track_type, epoch) group found. The filesystem
    scan is fast; actual assembly runs in background tasks tracked by _tasks.
    Returns the number of tracks queued.

    Skipped entirely while the session is actively recording: recording is
    local-only until stop (see upload.js/_uploadAllRecordedChunks), so every
    chunk on disk for the live epoch is legitimately unfinalized for the
    whole recording, not abandoned. Without this guard, anything that hits
    /api/session/{id}/recordings mid-recording (e.g. opening the Files
    panel) would "recover" an in-progress take early, consuming its chunks
    (including the container track's header, chunk 0) and leaving every
    chunk captured afterward assembled without one — corrupting the file.
    session.recording flips False as soon as stop is requested — but the
    client's own post-stop upload pass (_uploadAllRecordedChunks in
    upload.js) then sends that track's chunks to the server one at a time,
    so there's still a window, after stop, where chunks for a live epoch
    keep landing on disk well before /finalize arrives. Guarding on
    session.recording alone doesn't cover that window, so a group is also
    only treated as orphaned once none of its chunk files have been
    touched recently — actively-uploading chunks keep pushing that
    timestamp forward, so recovery only fires once the client has genuinely
    gone quiet (crashed, closed tab) rather than just being mid-upload.
    """
    if session.recording:
        return 0

    recordings_dir = Path(settings.recordings_dir) / session.dir_name
    if not recordings_dir.is_dir():
        return 0

    queued = 0
    now = time.time()
    for pdir in recordings_dir.iterdir():
        if not pdir.is_dir():
            continue

        pending: dict[tuple[str, str], tuple[str, float]] = {}  # (track_type, epoch) → (ext, latest_mtime)
        fresh_part = False
        for f in pdir.iterdir():
            if not f.is_file():
                continue
            if _is_part_file(f.name):
                if not _sweep_stale_part(f, now):
                    fresh_part = True   # a request is still writing this chunk
                continue
            m = _CHUNK_SCAN_RE.match(f.name)
            if not m:
                continue
            track_type = m.group(1)
            epoch = m.group(2) or ""
            ext = m.group(3)
            mtime = f.stat().st_mtime
            key = (track_type, epoch)
            prev = pending.get(key)
            pending[key] = (ext, max(mtime, prev[1]) if prev else mtime)

        # Never assemble under a guest who is still sending: a stalled-but-
        # retrying client keeps its heartbeat going, and an in-flight chunk
        # leaves a fresh .part file.
        if fresh_part or _upload_is_live(pdir):
            queued += _recover_cloud_pulls(session, pdir)
            continue

        for (track_type, epoch), (ext, latest_mtime) in pending.items():
            if now - latest_mtime < ORPHAN_IDLE_THRESHOLD_S:
                continue
            in_progress_key = (str(pdir), track_type, epoch)
            if in_progress_key in _assembly_in_progress:
                continue
            epoch_tag = f"_{epoch}" if epoch else ""
            if _group_failed(pdir, track_type, epoch):
                continue
            fmt = "pcm" if ext == "raw" else "container"
            logger.info(
                "Recovering orphaned %s chunks in %s/%s (epoch=%r)",
                track_type, session.dir_name, pdir.name, epoch,
            )
            _spawn_assembly(pdir, track_type, epoch,
                            assemble_track(pdir, track_type, fmt, 48000, 2, epoch, session.id, pdir.name))
            queued += 1

        queued += _recover_cloud_pulls(session, pdir)

    return queued


def _recover_cloud_pulls(session, pdir: Path) -> int:
    """Re-queue direct-to-cloud pulls that were interrupted by a restart —
    see _write_cloudpull_marker. Returns the number queued."""
    queued = 0
    if not direct_cloud_upload_enabled():
        return 0  # no bucket access right now — keep the markers for when there is
    for marker in pdir.glob("*_cloudpull.json"):
        m = _CLOUDPULL_RE.match(marker.name)
        if not m:
            continue
        track_type, epoch = m.group(1), m.group(2) or ""
        in_progress_key = (str(pdir), track_type, epoch)
        if in_progress_key in _assembly_in_progress:
            continue
        epoch_tag = f"_{epoch}" if epoch else ""
        if any(pdir.glob(f"{track_type}{epoch_tag}_source*.failed")):
            marker.unlink(missing_ok=True)
            continue
        try:
            meta = json.loads(marker.read_text())
            key, ext = meta["key"], meta["ext"]
            if ext not in _CLOUD_CONTENT_TYPES or not _cloud_key_in_session(key, session.id):
                raise ValueError("key/ext not valid for this session")
            f = _Finalize(session.id, str(meta.get("participant") or ""), track_type, str(meta["fmt"]), epoch,
                          int(meta["sample_rate"]), int(meta["channels"]), meta.get("expected_duration_s"),
                          None, pdir)
        except (OSError, ValueError, KeyError, TypeError) as e:
            logger.warning("ignoring unreadable cloud-pull marker %s/%s: %s", pdir.name, marker.name, e)
            continue
        logger.info("Recovering interrupted cloud pull of %s in %s/%s (epoch=%r)",
                    track_type, session.dir_name, pdir.name, epoch)
        _report_progress(pdir, track_type, epoch, "downloading", 0.0)
        _spawn_assembly(pdir, track_type, epoch, _pull_cloud_source_and_assemble(f, key, ext), mark_failed=False)
        queued += 1
    return queued


async def _probe_has_video(path: Path) -> bool:
    """Return True if ffprobe can open the file and finds at least one video stream."""
    if not path.exists() or path.stat().st_size == 0:
        return False
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=codec_type",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=settings.ffmpeg_timeout_s)
        except asyncio.TimeoutError:
            logger.error("ffprobe timed out after %.0fs (%s)", settings.ffmpeg_timeout_s, path)
            proc.kill()
            await proc.wait()
            return False
        return stdout.decode().strip() == "video"
    except Exception:
        return False


async def _probe_video_codec(source: Path) -> str:
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=codec_name",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(source),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=settings.ffmpeg_timeout_s)
        except asyncio.TimeoutError:
            logger.error("ffprobe timed out after %.0fs (%s)", settings.ffmpeg_timeout_s, source)
            proc.kill()
            await proc.wait()
            return ""
        return stdout.decode().strip()
    except Exception:
        return ""


_FFMPEG_PROGRESS_RE = re.compile(rb"out_time_(?:us|ms)=(\d+)")


async def _watch_ffmpeg_progress(path: Path, duration_s: float, on_progress) -> None:
    """Poll the file ffmpeg's -progress writes to and report how far through
    duration_s it is. Reads only the file's tail — it grows by a few lines
    every half second for the whole run. out_time_ms is (despite its name)
    microseconds, same as out_time_us; older ffmpeg only writes the former."""
    while True:
        await asyncio.sleep(1)
        try:
            with open(path, "rb") as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - 4096))
                tail = f.read()
        except OSError:
            continue
        matches = _FFMPEG_PROGRESS_RE.findall(tail)
        if matches:
            on_progress(min(1.0, int(matches[-1]) / 1e6 / duration_s))


def _tmp_output_for(output: Path) -> Path:
    """Where ffmpeg writes before the result is renamed to `output`. Dot-
    prefixed (so Alice_*.wav take-number globs never see it) and carrying
    "_source" (which every file listing / export / transcription filter
    already skips) — a partial file must never look like a finished track."""
    return output.with_name(f".{output.stem}_source_tmp{output.suffix}")


async def _run_ffmpeg(cmd: list[str], directory: Path, track_type: str,
                      on_progress=None, duration_s: float | None = None,
                      output: Path | None = None) -> bool:
    """Run one ffmpeg command. When `output` is given (it must be the
    command's last argument), ffmpeg writes to a temp file that is renamed
    onto `output` only after a clean exit — a timeout, kill or failure used
    to leave a truncated file under the real name, which then counted as a
    finished track (and blocked the A/V merge from ever being retried)."""
    tmp_output = None
    if output is not None:
        assert cmd[-1] == str(output), "output must be the last ffmpeg argument"
        tmp_output = _tmp_output_for(output)
        tmp_output.unlink(missing_ok=True)
        cmd = [*cmd[:-1], str(tmp_output)]
    # Progress goes to a temp file rather than a pipe so proc.communicate()
    # (which drains stdout/stderr without deadlocking) stays as it was. Not in
    # the participant directory: the dashboard lists everything there.
    progress_path = None
    watcher = None
    ok = False
    if on_progress and duration_s and duration_s > 0:
        fd, tmp = tempfile.mkstemp(prefix="pb_ffmpeg_progress_", suffix=".txt")
        os.close(fd)
        progress_path = Path(tmp)
        cmd = [cmd[0], "-progress", str(progress_path), "-nostats", *cmd[1:]]
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *niced(cmd),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        if progress_path:
            watcher = asyncio.create_task(_watch_ffmpeg_progress(progress_path, duration_s, on_progress))
        try:
            _, stderr = await asyncio.wait_for(proc.communicate(), timeout=settings.ffmpeg_timeout_s)
        except asyncio.TimeoutError:
            logger.error("ffmpeg timed out after %.0fs (%s/%s), killing it", settings.ffmpeg_timeout_s, directory.name, track_type)
            proc.kill()
            await proc.wait()
            return False
        if proc.returncode != 0:
            logger.error("ffmpeg failed (%s/%s): %s", directory.name, track_type, stderr.decode()[-2000:])
            return False
        if tmp_output is not None:
            os.replace(tmp_output, output)
        ok = True
        return True
    except Exception as e:
        logger.error("Assembly failed (%s/%s): %s", directory.name, track_type, e)
        return False
    finally:
        # A cancelled task (shutdown) used to leave ffmpeg running unattended.
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        if watcher:
            watcher.cancel()
        if progress_path:
            progress_path.unlink(missing_ok=True)
        if tmp_output is not None and not ok:
            tmp_output.unlink(missing_ok=True)
