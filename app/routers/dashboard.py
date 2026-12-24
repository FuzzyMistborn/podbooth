import asyncio
import io
import json
import math
import os
import re
import queue
import tempfile
import shutil
import threading
import time
import urllib.parse
import zipfile
from collections import Counter
from pathlib import Path

import logging

from fastapi import APIRouter, Depends, Request, HTTPException
from fastapi.responses import HTMLResponse, FileResponse, JSONResponse, StreamingResponse
from fastapi.templating import Jinja2Templates

from app.models import list_sessions, get_session
from app.utils import _safe_name, _parse_take, _take_sort_key, run_subprocess, niced, video_encode_slot, PRIORITY_EXPORT, x264_args, normalize_start_ms

logger = logging.getLogger(__name__)
from app.config import settings, ASSET_VERSION, APP_VERSION
from app.auth import require_host
from app.routers.cloudsync import cloud_upload_enabled
from app.routers.export import _resolve_runs

_VALID_MEDIA_RE = re.compile(r"^[A-Za-z0-9_.-]+\.(wav|mp4|mka|txt)$")

AUDIO_EXPORT_NAME = "audio_multitrack.mka"

_export_tasks: set[str] = set()          # session IDs currently exporting
_export_task_refs: set[asyncio.Task] = set()  # keep tasks alive
_export_progress: dict[str, dict] = {}  # session_id → progress info
_export_failures: set[str] = set()       # session IDs whose last export attempt failed

router = APIRouter()
templates = Jinja2Templates(directory="app/templates")
templates.env.globals["asset_v"] = ASSET_VERSION
templates.env.globals["app_version"] = APP_VERSION


def _collect_video_groups(session) -> list[list[Path]]:
    """Return all assembled video*.mp4 per participant, grouped by participant.

    Each inner list contains one or more epoch-tagged files in chronological
    order (base-36 epoch strings sort chronologically as strings).
    """
    recordings_path = Path(settings.recordings_dir)
    session_path = recordings_path / session.dir_name
    groups = []
    if not session_path.is_dir():
        return groups
    for pdir in sorted(session_path.iterdir()):
        if not pdir.is_dir():
            continue
        vfiles = sorted([
            f for f in pdir.iterdir()
            if f.is_file()
            and f.suffix == ".mp4"
            and (f.stem == "video" or f.stem.startswith("video_") or f.stem.endswith("_video"))
            and "_noaudio" not in f.stem
            and "_source" not in f.stem
        ])
        if vfiles:
            groups.append(vfiles)
    return groups


# A disconnect shorter than this isn't padded: it's within the jitter between a
# take's wall-clock start and when capture actually began.
MIN_TAKE_GAP_S = 1.0


async def _probe_av_params(path: Path) -> dict:
    """Width/height and audio rate/channels of a take, for building a matching gap clip."""
    params = {"width": 1920, "height": 1080, "sample_rate": 48000, "channels": 2}
    try:
        cmd = ["ffprobe", "-v", "error", "-show_entries",
               "stream=codec_type,width,height,sample_rate,channels",
               "-of", "json", str(path)]
        _, stdout, _ = await run_subprocess(cmd, settings.ffmpeg_timeout_s, "probe_av_params")
        for st in json.loads(stdout.decode() or "{}").get("streams", []):
            if st.get("codec_type") == "video" and st.get("width") and st.get("height"):
                params["width"], params["height"] = int(st["width"]), int(st["height"])
            elif st.get("codec_type") == "audio":
                params["sample_rate"] = int(st.get("sample_rate") or 48000)
                params["channels"] = int(st.get("channels") or 2)
    except Exception:
        pass
    return params


async def _make_gap_clip(ref: Path, seconds: float) -> Path:
    """Black video + silent audio matching `ref`'s geometry/audio format, so it
    can be stream-copied between takes as a placeholder for time the
    participant was disconnected."""
    p = await _probe_av_params(ref)
    fd, out_path = tempfile.mkstemp(suffix=".mp4", prefix="pb_gap_")
    os.close(fd)
    cmd = [
        "ffmpeg", "-y",
        "-f", "lavfi", "-i", f"color=c=black:s={p['width']}x{p['height']}:r=30:d={seconds:.3f}",
        "-f", "lavfi", "-i", f"anullsrc=r={p['sample_rate']}:cl={'mono' if p['channels'] == 1 else 'stereo'}",
        "-t", f"{seconds:.3f}",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "35", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "64k",
        out_path,
    ]
    returncode, _, stderr = await run_subprocess(niced(cmd), settings.ffmpeg_timeout_s, "gap_clip")
    if returncode != 0:
        Path(out_path).unlink(missing_ok=True)
        raise RuntimeError(f"Gap clip failed: {stderr.decode()[-1000:]}")
    return Path(out_path)


def _take_start_times(group: list[Path]) -> list[tuple[float | None, float | None]]:
    """(client clock, server clock) start in ms of each take file, from the
    session's recording_metadata.json. None where unknown."""
    meta = group[0].parent.parent / "recording_metadata.json"
    try:
        runs = json.loads(meta.read_text()).get("runs", [])
    except Exception:
        return [(None, None)] * len(group)
    by_file = {}
    for r in runs:
        fn = r.get("tracks", {}).get("video")
        if fn:
            client = normalize_start_ms(r["start_ms"]) if r.get("start_ms") else None
            by_file[(r.get("participant"), fn)] = (client, r.get("starts", {}).get("video"))
    return [by_file.get((p.parent.name, p.name), (None, None)) for p in group]


def _participant_leads(video_groups: list[list[Path]]) -> list[float]:
    """Seconds each participant's first take started after the earliest one.

    Only server-clock starts are comparable between machines. If anyone lacks
    one (older recordings), everyone starts together."""
    starts = [_take_start_times(group)[0][1] for group in video_groups]
    if any(s is None for s in starts):
        return [0.0] * len(video_groups)
    return [(s - min(starts)) / 1000.0 for s in starts]


async def _concat_takes(paths: list[Path], gaps_s: list[float] | None = None) -> Path:
    """Stream-copy multiple mp4 takes into a single temp mp4 (no re-encode).

    gaps_s[i] > 0 inserts that many seconds of black/silence between take i and
    i+1, so a participant who dropped and rejoined stays aligned with everyone
    else instead of their later takes playing early."""
    list_fd, list_path = tempfile.mkstemp(suffix=".txt", prefix="pb_concat_list_")
    out_fd, out_path = tempfile.mkstemp(suffix=".mp4", prefix="pb_concat_")
    os.close(out_fd)
    gap_clips: list[Path] = []
    try:
        with os.fdopen(list_fd, "w") as f:
            for i, p in enumerate(paths):
                f.write(f"file '{p}'\n")
                gap = gaps_s[i] if gaps_s and i < len(gaps_s) else 0.0
                if gap >= MIN_TAKE_GAP_S and i < len(paths) - 1:
                    clip = await _make_gap_clip(p, gap)
                    gap_clips.append(clip)
                    f.write(f"file '{clip}'\n")
        cmd = [
            "ffmpeg", "-y",
            "-f", "concat", "-safe", "0",
            "-i", list_path,
            "-c", "copy",
            out_path,
        ]
        returncode, _, stderr = await run_subprocess(cmd, settings.ffmpeg_timeout_s, "concat_takes")
        if returncode != 0:
            raise RuntimeError(f"Concat failed: {stderr.decode()[-1000:]}")
        return Path(out_path)
    except Exception:
        Path(out_path).unlink(missing_ok=True)
        raise
    finally:
        Path(list_path).unlink(missing_ok=True)
        for c in gap_clips:
            c.unlink(missing_ok=True)


async def _take_gaps(group: list[Path]) -> list[float]:
    """Seconds of disconnected time between consecutive takes of one participant.
    Same client clock throughout, so unlike comparing across participants it
    isn't affected by clock skew between machines."""
    starts = _take_start_times(group)
    gaps = []
    for i in range(len(group) - 1):
        (client_a, server_a), (client_b, server_b) = starts[i], starts[i + 1]
        # Never subtract across clocks: server for both, else client for both.
        a, b = (server_a, server_b) if server_a and server_b else (client_a, client_b)
        if a is None or b is None:
            gaps.append(0.0)
            continue
        dur = await _probe_duration(group[i])
        gaps.append(max(0.0, (b - a) / 1000.0 - dur))
    return gaps


def _build_export_cmd(
    video_paths: list[Path],
    output_path: Path,
    speakers: list[str] | None = None,
    durations: list[float] | None = None,
    leads: list[float] | None = None,
) -> list[str]:
    n = len(video_paths)
    if speakers is None:
        speakers = [vp.parent.name for vp in video_paths]
    # Longest participant sets the output length; everyone shorter gets padded
    # up to it instead of the output being cut short with -shortest, which
    # would otherwise truncate every speaker's track (mixed audio, individual
    # audio, and the video grid) to whoever left first.
    leads = leads or [0.0] * n
    max_duration = max((d + l for d, l in zip(durations, leads)), default=0.0) if durations else 0.0
    cmd = ["ffmpeg", "-y"]
    for vp in video_paths:
        cmd += ["-i", str(vp)]

    if n == 1:
        cmd += [
            "-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black",
            *x264_args(settings.video_encode_crf + 2),
            "-c:a", "aac", "-b:a", "320k",
            "-metadata:s:a:0", f"title={speakers[0]}",
            "-movflags", "+faststart",
            str(output_path),
        ]
        return cmd

    # Grid geometry: target 1920 wide, 16:9 cells
    cols = math.ceil(math.sqrt(n))
    rows = math.ceil(n / cols)
    cell_w = 1920 // cols
    cell_h = (cell_w * 9) // 16
    total_tiles = cols * rows
    n_blank = total_tiles - n

    fc = []

    # Normalize timing first: browser recordings are variable-frame-rate
    # (e.g. 29.26 fps avg vs 59.94 tbr), and xstack with mismatched/VFR inputs
    # lets tiles drift apart. fps=30 makes every tile constant-rate and
    # setpts/aresample re-zero each input and fill audio gaps so audio and
    # video stay locked to the same clock.
    # Scale each real video into its cell, preserving aspect ratio with black
    # bars, then freeze its last frame for the remainder of max_duration so a
    # speaker who left early doesn't end the whole grid.
    for i in range(n):
        dur = durations[i] if durations and i < len(durations) else 0.0
        # Black until this speaker started, frozen last frame after they left.
        tpad = []
        if leads[i] > 0:
            tpad.append(f"start_duration={leads[i]:.3f}")
        if dur > 0 and max_duration - leads[i] - dur > 0.001:
            tpad.append(f"stop_mode=clone:stop_duration={max_duration - leads[i] - dur:.3f}")
        pad_clause = f",tpad={':'.join(tpad)}" if tpad else ""
        fc.append(
            f"[{i}:v]fps=30,setpts=PTS-STARTPTS,scale={cell_w}:{cell_h}:force_original_aspect_ratio=decrease,"
            f"pad={cell_w}:{cell_h}:(ow-iw)/2:(oh-ih)/2:black{pad_clause}[v{i}]"
        )

    # Blank filler tiles get an explicit duration matching the real tiles
    # (rather than running infinitely) so the grid ends at max_duration
    # without needing a global -shortest.
    for i in range(n_blank):
        fc.append(f"color=black:size={cell_w}x{cell_h}:rate=30:duration={max_duration:.3f}[blank{i}]")

    tile_refs = "".join(f"[v{i}]" for i in range(n)) + "".join(f"[blank{i}]" for i in range(n_blank))
    layout = "|".join(
        f"{(idx % cols) * cell_w}_{(idx // cols) * cell_h}"
        for idx in range(total_tiles)
    )
    fc.append(f"{tile_refs}xstack=inputs={total_tiles}:layout={layout}[xstacked]")
    fc.append("[xstacked]pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black[vout]")

    # Pad each speaker's audio up to max_duration before mixing/mapping, same
    # reasoning as the video tpad above.
    for i in range(n):
        # asplit: a filter label can only be consumed once, and each padded
        # track is used both in the mix and as its own output track.
        delay = f"adelay={leads[i] * 1000:.0f}:all=1," if leads[i] > 0 else ""
        fc.append(
            f"[{i}:a]aresample=async=1:first_pts=0,{delay}apad=whole_dur={max_duration:.3f},asplit=2[a{i}][m{i}]"
        )

    # Track 0: mixed audio from all speakers
    audio_refs = "".join(f"[m{i}]" for i in range(n))
    # The limiter catches peaks where voices (or everyone's sync beep) add up.
    fc.append(f"{audio_refs}amix=inputs={n}:normalize=0,alimiter=limit=0.9:level=false[aout]")

    cmd += ["-filter_complex", ";".join(fc)]
    cmd += ["-map", "[vout]", "-map", "[aout]"]
    # Tracks 1..n: per-speaker audio (padded, not the raw input stream)
    for i in range(n):
        cmd += ["-map", f"[a{i}]"]

    cmd += x264_args(settings.video_encode_crf + 2)
    cmd += ["-c:a", "aac", "-b:a", "320k"]
    cmd += ["-metadata:s:a:0", "title=Mixed"]
    for i, name in enumerate(speakers):
        cmd += [f"-metadata:s:a:{i + 1}", f"title={name}"]
    cmd += ["-movflags", "+faststart"]
    cmd += [str(output_path)]
    return cmd


async def _probe_duration(path: Path) -> float:
    try:
        cmd = [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(path),
        ]
        _, stdout, _ = await run_subprocess(cmd, settings.ffmpeg_timeout_s, "probe_duration")
        return float(stdout.decode().strip() or 0)
    except Exception:
        return 0.0


async def _run_grid_export(session_id: str, video_groups: list[list[Path]], output_path: Path):
    progress_file = Path(f"/tmp/pb_progress_{session_id}")
    tmp_files: list[Path] = []
    # ffmpeg writes here, not directly to output_path — export-status only
    # ever sees a fully-written file this way, never a partial one left by a
    # killed/failed run.
    tmp_output_path = output_path.with_name(output_path.stem + ".tmp" + output_path.suffix)
    _export_failures.discard(session_id)
    ok = False
    try:
        resolved: list[Path] = []
        speaker_names: list[str] = []
        for group in video_groups:
            speaker_names.append(group[0].parent.name)
            if len(group) == 1:
                resolved.append(group[0])
            else:
                logger.info("Concatenating %d takes for %s", len(group), group[0].parent.name)
                gaps = await _take_gaps(group)
                if any(g >= MIN_TAKE_GAP_S for g in gaps):
                    logger.info("Padding take gaps for %s: %s", group[0].parent.name,
                                [round(g, 1) for g in gaps])
                tmp = await _concat_takes(group, gaps)
                tmp_files.append(tmp)
                resolved.append(tmp)

        durations = [await _probe_duration(p) for p in resolved]
        leads = _participant_leads(video_groups)
        total_duration = max((d + l for d, l in zip(durations, leads)), default=0.0)

        cmd = _build_export_cmd(resolved, tmp_output_path, speakers=speaker_names, durations=durations, leads=leads)
        # Insert -progress flag right after 'ffmpeg -y'
        cmd = [cmd[0], cmd[1], "-progress", str(progress_file)] + cmd[2:]

        # Shares the video encode slots with track transcodes (see
        # max_concurrent_video_encodes) — a grid export on top of several
        # transcodes is exactly the pile-up that slowed the container to a
        # crawl. Progress (and its start time) only begins once it's running.
        async with video_encode_slot(PRIORITY_EXPORT):
            _export_progress[session_id] = {
                "start": time.time(),
                "total": total_duration,
                "file": str(progress_file),
            }
            returncode, _, stderr = await run_subprocess(niced(cmd), settings.ffmpeg_timeout_s, "grid_export")
        if returncode != 0:
            logger.error("Grid export failed (%s): %s", session_id, stderr.decode()[-2000:])
        elif not tmp_output_path.exists() or tmp_output_path.stat().st_size == 0:
            logger.error("Grid export produced no output (%s)", session_id)
        else:
            tmp_output_path.replace(output_path)
            ok = True
    except Exception as e:
        logger.error("Grid export error (%s): %s", session_id, e)
    finally:
        for f in tmp_files:
            f.unlink(missing_ok=True)
        tmp_output_path.unlink(missing_ok=True)
        progress_file.unlink(missing_ok=True)
        _export_progress.pop(session_id, None)
        _export_tasks.discard(session_id)
        if not ok:
            _export_failures.add(session_id)


def _parse_progress_file(progress_path: Path) -> tuple[float, float]:
    """(out_time_us, speed) from an ffmpeg `-progress` file; zeros if unreadable."""
    out_time_us = 0.0
    speed = 0.0
    try:
        if progress_path.exists():
            for line in progress_path.read_text().splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip()
                    if k == "out_time_us":
                        try:
                            out_time_us = float(v)
                        except ValueError:
                            pass
                    elif k == "speed":
                        try:
                            speed = float(v.rstrip("x"))
                        except ValueError:
                            pass
    except Exception:
        pass
    return out_time_us, speed


@router.get("/api/session/{session_id}/export-progress")
async def grid_export_progress(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    if session_id not in _export_tasks:
        return JSONResponse({"active": False})

    info = _export_progress.get(session_id)
    if not info:
        return JSONResponse({"active": True, "pct": 0, "elapsed_s": 0, "speed": 0, "remaining_s": None})

    elapsed_s = time.time() - info["start"]
    total_duration = info["total"]
    progress_path = Path(info["file"])

    out_time_us, speed = _parse_progress_file(progress_path)

    out_time_s = out_time_us / 1_000_000
    pct = 0.0
    remaining_s = None
    if total_duration > 0:
        pct = min(99.0, out_time_s / total_duration * 100)
        if speed > 0:
            remaining_s = (total_duration - out_time_s) / speed

    return JSONResponse({
        "active": True,
        "pct": round(pct, 1),
        "elapsed_s": round(elapsed_s, 1),
        "speed": round(speed, 2),
        "remaining_s": round(remaining_s, 0) if remaining_s is not None else None,
    })


@router.get("/dashboard", response_class=HTMLResponse)
async def dashboard(request: Request, _: None = Depends(require_host)):
    sessions = list_sessions()
    session_files = await asyncio.to_thread(
        lambda: {s.id: _get_session_files(s) for s in sessions}
    )
    from app.routers.upload import session_wrap_up_state
    wrap_up = {s.id: session_wrap_up_state(s) for s in sessions if s.ended}
    return templates.TemplateResponse(
        request, "dashboard.html",
        {
            "wrap_up": wrap_up,
            # Locked (files hidden) only while something is still moving. Stalled
            # and failed uploads may never resolve, so they only keep the panel up.
            "wrap_locked": {sid: any(p["state"] in ("uploading", "processing") for p in ps)
                            for sid, ps in wrap_up.items()},
            "wrap_pending": {sid: any(p["state"] != "idle" for p in ps) for sid, ps in wrap_up.items()},
            "sessions": sessions,
            "session_files": session_files,
            "retention_days": settings.retention_days,
            "whisperx_enabled": bool(settings.whisperx_api_url),
            "cloud_upload_enabled": cloud_upload_enabled(),
            "base_url": settings.base_url,
            "s3_enabled": bool(settings.s3_bucket_name or settings.r2_bucket or settings.b2_bucket),
            "editor_portal_url": settings.editor_portal_url,
        },
    )


@router.post("/api/session/{session_id}/export-grid")
async def start_grid_export(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    if session_id in _export_tasks:
        return JSONResponse({"status": "processing"})

    video_groups = _collect_video_groups(session)
    if len(video_groups) < 2:
        raise HTTPException(status_code=400, detail="Need at least 2 participants with video for grid export")

    output_path = Path(settings.recordings_dir) / session.dir_name / "video_grid.mp4"
    output_path.unlink(missing_ok=True)

    _export_tasks.add(session_id)
    task = asyncio.create_task(_run_grid_export(session_id, video_groups, output_path))
    _export_task_refs.add(task)
    task.add_done_callback(_export_task_refs.discard)

    return JSONResponse({"status": "processing"})


@router.get("/api/session/{session_id}/export-status")
async def grid_export_status(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    recordings_path = Path(settings.recordings_dir)
    output_path = recordings_path / session.dir_name / "video_grid.mp4"

    if session_id in _export_tasks:
        return JSONResponse({"status": "processing"})
    if session_id in _export_failures:
        return JSONResponse({"status": "failed"})
    if output_path.exists():
        size_mb = round(output_path.stat().st_size / (1024 * 1024), 1)
        return JSONResponse({
            "status": "ready",
            "path": str(output_path.relative_to(recordings_path)),
            "size_mb": size_mb,
        })
    return JSONResponse({"status": "idle"})


# ── Multitrack audio export ───────────────────────────────────────────────────
# One lossless FLAC stream per participant in a Matroska file, all the same
# length and positioned on the shared session timeline (take start times from
# recording_metadata.json, the same source the Reaper/OTIO/FCPXML exports use),
# so the host can drop it into a DAW and only nudge residual clock skew.

def _audio_key(session_id: str) -> str:
    # Own key so an audio export and a grid export don't block each other.
    return f"{session_id}:audio"


async def _collect_audio_groups(session) -> list[tuple[str, list[tuple[Path, float, float]]]]:
    """[(participant, [(wav_path, offset_s, duration_s), ...]), ...]

    offset_s is the take's start relative to the earliest take in the session.
    Participants with no audio on disk are skipped."""
    runs = await _resolve_runs(session)
    audio_runs = [r for r in runs if "audio" in r["tracks"] and r["tracks"]["audio"]["path"].exists()]
    if not audio_runs:
        return []
    base_ms = min(r["start_ms"] for r in audio_runs)
    by_participant: dict[str, list[tuple[Path, float, float]]] = {}
    for r in audio_runs:
        t = r["tracks"]["audio"]
        offset_s = max(0.0, (r["start_ms"] - base_ms) / 1000.0) + t.get("delay_s", 0.0)
        by_participant.setdefault(r["participant"], []).append((t["path"], offset_s, t["duration_s"]))
    groups = []
    for name, takes in by_participant.items():
        takes.sort(key=lambda t: t[1])
        groups.append((name, takes))
    return groups


def _build_audio_export_cmd(
    groups: list[tuple[str, list[tuple[Path, float, float]]]],
    output_path: Path,
) -> tuple[list[str], float]:
    """ffmpeg command writing one FLAC stream per participant, plus the total
    duration. Each take is delayed to its timeline offset; a participant's takes
    are summed (they don't overlap, so a rejoin gap is just silence), and every
    track is padded to the same length."""
    total = max((off + dur for _, takes in groups for _, off, dur in takes), default=0.0)
    cmd = ["ffmpeg", "-y"]
    for _, takes in groups:
        for path, _, _ in takes:
            cmd += ["-i", str(path)]

    fc = []
    idx = 0
    for g, (_, takes) in enumerate(groups):
        labels = []
        for _, off, _ in takes:
            chain = "aresample=48000:async=1:first_pts=0"
            ms = round(off * 1000)
            if ms > 0:
                chain += f",adelay={ms}:all=1"
            fc.append(f"[{idx}:a]{chain}[t{idx}]")
            labels.append(f"[t{idx}]")
            idx += 1
        if len(labels) == 1:
            src = labels[0]
            fc.append(f"{src}apad=whole_dur={total:.3f}[a{g}]")
        else:
            fc.append(
                f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:dropout_transition=0:duration=longest,"
                f"apad=whole_dur={total:.3f}[a{g}]"
            )

    cmd += ["-filter_complex", ";".join(fc)]
    for g in range(len(groups)):
        cmd += ["-map", f"[a{g}]"]
    cmd += ["-t", f"{total:.3f}", "-c:a", "flac", "-sample_fmt", "s16"]
    for g, (name, _) in enumerate(groups):
        cmd += [f"-metadata:s:a:{g}", f"title={name}"]
    cmd += [str(output_path)]
    return cmd, total


async def _run_audio_export(session_id: str, groups, output_path: Path):
    key = _audio_key(session_id)
    progress_file = Path(f"/tmp/pb_progress_{session_id}_audio")
    tmp_output_path = output_path.with_name(output_path.stem + ".tmp" + output_path.suffix)
    _export_failures.discard(key)
    ok = False
    try:
        cmd, total = _build_audio_export_cmd(groups, tmp_output_path)
        cmd = [cmd[0], cmd[1], "-progress", str(progress_file)] + cmd[2:]
        _export_progress[key] = {"start": time.time(), "total": total, "file": str(progress_file)}
        returncode, _, stderr = await run_subprocess(niced(cmd), settings.ffmpeg_timeout_s, "audio_export")
        if returncode != 0:
            logger.error("Audio export failed (%s): %s", session_id, stderr.decode()[-2000:])
        elif not tmp_output_path.exists() or tmp_output_path.stat().st_size == 0:
            logger.error("Audio export produced no output (%s)", session_id)
        else:
            tmp_output_path.replace(output_path)
            ok = True
    except Exception as e:
        logger.error("Audio export error (%s): %s", session_id, e)
    finally:
        tmp_output_path.unlink(missing_ok=True)
        progress_file.unlink(missing_ok=True)
        _export_progress.pop(key, None)
        _export_tasks.discard(key)
        if not ok:
            _export_failures.add(key)


@router.post("/api/session/{session_id}/export-audio")
async def start_audio_export(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    key = _audio_key(session_id)
    if key in _export_tasks:
        return JSONResponse({"status": "processing"})

    # Claimed before the await below: probing durations can take seconds, and a
    # second request in that window would write the same temp file.
    _export_tasks.add(key)
    try:
        groups = await _collect_audio_groups(session)
        if not groups:
            raise HTTPException(status_code=400, detail="No audio recordings to export")
        output_path = Path(settings.recordings_dir) / session.dir_name / AUDIO_EXPORT_NAME
        output_path.unlink(missing_ok=True)
    except BaseException:
        _export_tasks.discard(key)
        raise

    task = asyncio.create_task(_run_audio_export(session_id, groups, output_path))
    _export_task_refs.add(task)
    task.add_done_callback(_export_task_refs.discard)
    return JSONResponse({"status": "processing"})


@router.get("/api/session/{session_id}/export-audio-status")
async def audio_export_status(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    key = _audio_key(session_id)
    recordings_path = Path(settings.recordings_dir)
    output_path = recordings_path / session.dir_name / AUDIO_EXPORT_NAME

    if key in _export_tasks:
        pct = 0.0
        info = _export_progress.get(key)
        if info and info["total"] > 0:
            out_time_us, _speed = _parse_progress_file(Path(info["file"]))
            pct = round(min(99.0, out_time_us / 1_000_000 / info["total"] * 100), 1)
        return JSONResponse({"status": "processing", "pct": pct})
    if key in _export_failures:
        return JSONResponse({"status": "failed"})
    if output_path.exists():
        return JSONResponse({
            "status": "ready",
            "path": str(output_path.relative_to(recordings_path)),
            "size_mb": round(output_path.stat().st_size / (1024 * 1024), 1),
        })
    return JSONResponse({"status": "idle"})


def _get_session_files(session) -> list[dict]:
    """Find assembled files for a session — includes epoch-named files from reconnection runs."""
    recordings_path = Path(settings.recordings_dir)
    session_path = recordings_path / session.dir_name
    files = []

    if not session_path.is_dir():
        return files

    # .txt files in the session root: transcript.txt or topic markers
    for fpath in sorted(session_path.glob("*.txt")):
        if not fpath.is_file():
            continue
        ftype = "transcript" if fpath.name == "transcript.txt" else "marker"
        files.append({
            "participant": "",
            "type": ftype,
            "take": None,
            "filename": fpath.name,
            "path": str(fpath.relative_to(recordings_path)),
            "size_mb": round(fpath.stat().st_size / (1024 * 1024), 2) if ftype == "transcript" else None,
        })

    for participant_dir in sorted(session_path.iterdir()):
        if not participant_dir.is_dir():
            continue
        # Natural sort by take number — plain lexicographic order would put
        # Alice_10.wav before Alice_2.wav once a session passes 9 takes.
        for fpath in sorted(participant_dir.iterdir(), key=lambda f: _take_sort_key(f.name)):
            if not fpath.is_file() or fpath.suffix not in (".wav", ".mp4"):
                continue
            stem = fpath.stem
            # Skip intermediate and raw files
            if "_noaudio" in stem or "_source" in stem or "_chunk_" in fpath.name:
                continue
            # Old epoch names: audio_<epoch>.wav, video_<epoch>.mp4, screen_<epoch>.mp4
            # New slug names:  <Slug>_<take>.wav, <Slug>_<take>_video.mp4, <Slug>_<take>_screen.mp4
            if fpath.suffix == ".wav":
                ftype = "audio"
            elif stem == "video" or stem.startswith("video_") or stem.endswith("_video"):
                ftype = "video"
            elif stem == "screen" or stem.startswith("screen_") or stem.endswith("_screen"):
                ftype = "screen"
            else:
                continue
            size_mb = fpath.stat().st_size / (1024 * 1024)
            files.append({
                "participant": participant_dir.name,
                "type": ftype,
                "take": _parse_take(stem, ftype),
                "filename": fpath.name,
                "path": str(fpath.relative_to(recordings_path)),
                "size_mb": round(size_mb, 1),
            })
    return files


@router.get("/download/{file_path:path}")
async def download_file(file_path: str, _: None = Depends(require_host)):
    base = Path(settings.recordings_dir).resolve()
    full_path = (base / file_path).resolve()

    # Path traversal guard
    if base != full_path and base not in full_path.parents:
        raise HTTPException(status_code=403, detail="Access denied")
    # Allow audio*.wav, video*.mp4, screen*.mp4 — covers epoch-named files from reconnection runs
    if not _VALID_MEDIA_RE.match(full_path.name):
        raise HTTPException(status_code=403, detail="Access denied")
    if not full_path.is_file():
        raise HTTPException(status_code=404, detail="File not found")

    return FileResponse(full_path, filename=full_path.name)


class _QueueWriter(io.RawIOBase):
    """File-like sink handing every written block to a bounded queue, so a
    zip can be produced in a worker thread while the response consumes it
    (backpressure: write() blocks once the consumer falls behind)."""

    def __init__(self, q: "queue.Queue", stop: threading.Event):
        self._q, self._stop = q, stop

    def writable(self) -> bool:
        return True

    def write(self, b) -> int:
        data = bytes(b)
        while not self._stop.is_set():
            try:
                self._q.put(data, timeout=0.5)
                return len(data)
            except queue.Full:
                continue
        raise BrokenPipeError("zip download abandoned")


def _zip_into(sink: _QueueWriter, entries: list[tuple[Path, str]]) -> None:
    # Unseekable sink: zipfile switches to data descriptors, so nothing needs
    # to seek back to patch headers. ZIP_STORED because the media is already
    # compressed; force_zip64 because a file's size isn't known up front.
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as zf:
        for path, arcname in entries:
            info = zipfile.ZipInfo.from_file(path, arcname)
            info.compress_type = zipfile.ZIP_STORED
            with open(path, "rb") as src, zf.open(info, "w", force_zip64=True) as dest:
                shutil.copyfileobj(src, dest, 4 * 1024 * 1024)


async def _stream_zip(entries: list[tuple[Path, str]]):
    """Yield a zip of `entries` [(path, arcname)] as it's built. The old
    version built the whole archive in a temp file first: it duplicated
    multi-GB of recordings on the container's own disk, and the browser got
    nothing until it finished (long enough to trip a proxy timeout).

    The producer runs on its own thread (not the shared default executor — it
    is held for the whole, client-paced transfer), and the consumer polls with
    a timeout and is woken by a sentinel on shutdown, so an abandoned download
    can never leave an executor thread blocked in q.get() forever."""
    q: queue.Queue = queue.Queue(maxsize=8)
    stop = threading.Event()
    failure: list[BaseException] = []

    def produce():
        try:
            _zip_into(_QueueWriter(q, stop), entries)
        except BaseException as e:  # noqa: BLE001 — surfaced to the consumer below
            failure.append(e)
        finally:
            while not stop.is_set():
                try:
                    q.put(None, timeout=0.5)
                    break
                except queue.Full:
                    continue

    def get_block():
        while True:
            try:
                return q.get(timeout=1)
            except queue.Empty:
                if stop.is_set():
                    return None

    producer = threading.Thread(target=produce, name="pb-zip", daemon=True)
    producer.start()
    try:
        while True:
            block = await asyncio.to_thread(get_block)
            if block is None:
                break
            yield block
        if failure and not isinstance(failure[0], BrokenPipeError):
            # Aborting the stream (rather than ending it cleanly) is how the
            # client learns the archive is incomplete.
            raise failure[0]
    finally:
        stop.set()
        # Wake a consumer thread that is blocked on an empty queue right now.
        try:
            q.put_nowait(None)
        except queue.Full:
            pass


def _zip_entries(files: list[dict]) -> list[tuple[Path, str]]:
    """[(path, arcname)] for the session zip. Flat, so the NLE/DAW project
    files (which use bare filenames) find their media. A name two participants
    share gets the participant prefixed rather than overwriting on extract."""
    base = Path(settings.recordings_dir)
    counts = Counter(f["filename"] for f in files)
    return [
        (base / f["path"],
         f"{f['participant']}_{f['filename']}"
         if counts[f["filename"]] > 1 and f["participant"] else f["filename"])
        for f in files
    ]


@router.get("/download-zip/{session_id}")
async def download_session_zip(session_id: str, _: None = Depends(require_host)):
    session = get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    files = await asyncio.to_thread(_get_session_files, session)
    if not files:
        raise HTTPException(status_code=404, detail="No recordings available yet")

    entries = _zip_entries(files)
    filename = f"{_safe_name(session.title)}.zip"
    return StreamingResponse(
        _stream_zip(entries),
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{urllib.parse.quote(filename)}"},
    )
