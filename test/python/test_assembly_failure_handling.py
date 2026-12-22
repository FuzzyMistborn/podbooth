"""Failure paths of the assembly pipeline (app/routers/upload.py): a failed
ffmpeg run leaves no partial output under the real name, a group that can't
be assembled stops reading as "still assembling", a crashing assembly task is
logged and reported instead of vanishing, and recording_metadata.json is
written atomically."""
import asyncio
import json
import os
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import Settings, insecure_defaults, settings
from app.routers import sessions, upload


@pytest.fixture(autouse=True)
def _clean_state():
    upload._assembly_progress.clear()
    upload._assembly_in_progress.clear()
    yield
    upload._assembly_progress.clear()
    upload._assembly_in_progress.clear()


class _FakeProc:
    """Stands in for ffmpeg: writes its output file (the command's last
    argument) the way ffmpeg would, then exits with `returncode`."""
    def __init__(self, cmd, returncode):
        self.returncode = returncode
        self.out = Path(cmd[-1])
        self.out.write_bytes(b"partial")

    async def communicate(self):
        return b"", b"boom"


def _fake_exec(returncode, seen):
    async def fake(*cmd, **kw):
        seen.append(cmd)
        return _FakeProc(cmd, returncode)
    return fake


# ── atomic ffmpeg output ─────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_failed_ffmpeg_leaves_nothing_under_the_real_name(monkeypatch, tmp_path):
    seen = []
    monkeypatch.setattr(upload.asyncio, "create_subprocess_exec", _fake_exec(1, seen))
    out = tmp_path / "Alice_1.wav"

    ok = await upload._run_ffmpeg(["ffmpeg", "-i", "in", str(out)], tmp_path, "audio", output=out)

    assert ok is False
    assert not out.exists()
    assert list(tmp_path.iterdir()) == []  # temp file cleaned up too
    assert Path(seen[0][-1]) != out  # ffmpeg was pointed at the temp path


@pytest.mark.asyncio
async def test_successful_ffmpeg_renames_temp_onto_the_output(monkeypatch, tmp_path):
    monkeypatch.setattr(upload.asyncio, "create_subprocess_exec", _fake_exec(0, []))
    out = tmp_path / "Alice_1.wav"

    ok = await upload._run_ffmpeg(["ffmpeg", "-i", "in", str(out)], tmp_path, "audio", output=out)

    assert ok is True
    assert out.read_bytes() == b"partial"
    assert [p.name for p in tmp_path.iterdir()] == ["Alice_1.wav"]


def test_temp_output_is_hidden_from_take_globs_and_listing_filters(tmp_path):
    tmp = upload._tmp_output_for(tmp_path / "Alice_1.wav")
    assert tmp.name.startswith(".")                       # Alice_*.wav take-number glob skips it
    assert "_source" in tmp.name                          # export/dashboard/transcribe filters skip it
    assert tmp.suffix == ".wav"                           # ffmpeg still infers the format


@pytest.mark.asyncio
async def test_timed_out_ffmpeg_leaves_no_partial_output(monkeypatch, tmp_path):
    class Hung(_FakeProc):
        returncode = None
        async def communicate(self):
            await asyncio.sleep(3600)
        def kill(self):
            self.returncode = -9
        async def wait(self):
            return self.returncode

    async def fake(*cmd, **kw):
        h = Hung.__new__(Hung)
        h.out = Path(cmd[-1]); h.out.write_bytes(b"partial")
        h.returncode = None
        return h

    monkeypatch.setattr(settings, "ffmpeg_timeout_s", 0.05)
    monkeypatch.setattr(upload.asyncio, "create_subprocess_exec", fake)
    out = tmp_path / "video_ep.mp4"
    assert await upload._run_ffmpeg(["ffmpeg", str(out)], tmp_path, "video", output=out) is False
    assert list(tmp_path.iterdir()) == []


# ── groups that can't be assembled stop reading as in-flight ────────────────

@pytest.fixture
def status_client():
    api = FastAPI()
    api.include_router(sessions.router)
    return TestClient(api)


@pytest.mark.asyncio
async def test_missing_chunk_zero_is_failed_not_assembling_forever(status_client, session, recordings_dir):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    chunk = pdir / "video_ep1_chunk_000001.webm"   # chunk 0 (container header) never arrived
    chunk.write_bytes(b"x")
    old = time.time() - upload.ORPHAN_IDLE_THRESHOLD_S - 10
    os.utime(chunk, (old, old))

    await upload.assemble_track(pdir, "video", "container", 48000, 2, "ep1", session.id, "Alice")

    assert chunk.exists()                                    # nothing thrown away
    assert upload._group_failed(pdir, "video", "ep1")
    assert not upload.has_pending_chunks(pdir)
    assert status_client.get(f"/api/session/{session.id}/assembly-status").json()["assembling"] is False
    assert [j["stage"] for j in upload._session_assembly_jobs(recordings_dir / session.dir_name)] == ["failed"]
    # …and orphan recovery doesn't re-queue it on every scan.
    assert await upload.recover_orphaned_chunks(session) == 0


def test_other_groups_still_count_as_pending(tmp_path):
    (tmp_path / "video_ep1_chunk_000001.webm").write_bytes(b"x")
    (tmp_path / "video_ep1_source.aborted.failed").write_text("gone")
    assert not upload.has_pending_chunks(tmp_path)
    (tmp_path / "audio_ep1_chunk_000000.raw").write_bytes(b"x")
    assert upload.has_pending_chunks(tmp_path)


# ── crashing assembly tasks ──────────────────────────────────────────────────

async def _crash(tmp_path):
    async def explode():
        raise OSError(28, "No space left on device")
    await upload._spawn_assembly(tmp_path, "audio", "ep1", explode())
    await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_a_crash_is_logged_and_retried_not_parked_on_the_first_failure(tmp_path, caplog):
    (tmp_path / "audio_ep1_chunk_000000.raw").write_bytes(b"x")
    (tmp_path / "audio_ep1_source.raw").write_bytes(b"half-written copy")

    with caplog.at_level("ERROR"):
        await _crash(tmp_path)

    assert "crashed" in caplog.text and "No space left" in caplog.text
    assert not upload._group_failed(tmp_path, "audio", "ep1")      # recovery may retry it
    assert upload.has_pending_chunks(tmp_path)
    assert not (tmp_path / "audio_ep1_source.raw").exists()        # partial copy dropped
    assert json.loads((tmp_path / "audio_ep1_crash.json").read_text())["attempts"] == 1
    assert (str(tmp_path), "audio", "ep1") not in upload._assembly_in_progress
    (entry,) = upload._assembly_progress.values()
    assert entry["stage"] == "failed"


@pytest.mark.asyncio
async def test_repeated_crashes_park_the_group_as_failed(tmp_path):
    (tmp_path / "audio_ep1_chunk_000000.raw").write_bytes(b"x")
    for _ in range(upload._MAX_CRASH_ATTEMPTS):
        await _crash(tmp_path)

    assert upload._group_failed(tmp_path, "audio", "ep1")
    assert not upload.has_pending_chunks(tmp_path)
    assert upload.has_failed_group(tmp_path)


def test_wrap_up_reports_a_parked_group_as_failed_not_idle(session, recordings_dir):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    (pdir / "audio_ep1_chunk_000000.raw").write_bytes(b"x")
    (pdir / "audio_ep1_source.aborted.failed").write_text("gave up")
    assert upload.session_wrap_up_state(session) == [{"participant": "Alice", "state": "failed"}]


@pytest.mark.asyncio
async def test_a_late_tail_never_overwrites_an_already_assembled_take(tmp_path, monkeypatch):
    out = tmp_path / "Alice_1.wav"
    out.write_bytes(b"the first half, already assembled")
    called = []

    async def no_ffmpeg(*a, **k):
        called.append(a)
        return True

    monkeypatch.setattr(upload, "_run_ffmpeg", no_ffmpeg)
    source = tmp_path / "audio_ep1_source.raw"
    source.write_bytes(b"tail")

    ok = await upload._transcode_source(tmp_path, "audio", "pcm", 48000, 2, "ep1", ("Alice", 1), source, [], None)

    assert ok is False and called == []
    assert out.read_bytes() == b"the first half, already assembled"
    assert upload._group_failed(tmp_path, "audio", "ep1")


@pytest.mark.asyncio
async def test_every_ffmpeg_call_site_writes_atomically(tmp_path, monkeypatch):
    seen = {}

    async def fake(cmd, directory, track_type, on_progress=None, duration_s=None, output=None):
        seen[track_type, cmd[-1].rsplit("/", 1)[-1]] = output
        Path(cmd[-1]).write_bytes(b"x")
        return True

    async def codec(_p): return "vp9"
    async def has_video(_p): return True
    async def no_merge(*a, **k): return None
    monkeypatch.setattr(upload, "_run_ffmpeg", fake)
    monkeypatch.setattr(upload, "_probe_video_codec", codec)
    monkeypatch.setattr(upload, "_probe_has_video", has_video)
    monkeypatch.setattr(upload, "_try_merge_av", no_merge)

    for track in ("audio", "video", "screen"):
        src = tmp_path / f"{track}_ep1_source.webm"
        src.write_bytes(b"x")
        await upload._transcode_source(tmp_path, track, "container", 48000, 2, "ep1", ("Alice", 1), src, [], 1.0)

    assert seen and all(out is not None for out in seen.values())   # none of them bypassed _tmp_output_for
    assert len(seen) == 3


@pytest.mark.asyncio
async def test_success_clears_earlier_crash_and_parking_state(tmp_path, monkeypatch):
    (tmp_path / "audio_ep1_crash.json").write_text('{"attempts": 2}')
    (tmp_path / "audio_ep1_source.aborted.failed").write_text("old")

    async def ok_ffmpeg(cmd, *a, **k):
        Path(cmd[-1]).write_bytes(b"x")
        return True

    async def no_merge(*a, **k): return None
    monkeypatch.setattr(upload, "_run_ffmpeg", ok_ffmpeg)
    monkeypatch.setattr(upload, "_try_merge_av", no_merge)
    src = tmp_path / "audio_ep1_source.raw"
    src.write_bytes(b"x")

    assert await upload._transcode_source(tmp_path, "audio", "pcm", 48000, 2, "ep1", ("Alice", 1), src, [], None)

    assert not (tmp_path / "audio_ep1_crash.json").exists()
    assert not upload._group_failed(tmp_path, "audio", "ep1")


@pytest.mark.asyncio
async def test_crashing_cloud_pull_reports_failed_without_blocking_retry(tmp_path):
    async def explode():
        raise RuntimeError("bucket exploded")

    marker = upload._cloudpull_marker(tmp_path, "audio", "ep1")
    marker.write_text("{}")

    await upload._spawn_assembly(tmp_path, "audio", "ep1", explode(), mark_failed=False)

    assert not upload._group_failed(tmp_path, "audio", "ep1")
    assert marker.exists()                                       # kept: restart recovery may retry
    (entry,) = upload._assembly_progress.values()
    assert entry["stage"] == "failed"

    for _ in range(upload._MAX_CRASH_ATTEMPTS - 1):
        await upload._spawn_assembly(tmp_path, "audio", "ep1", explode(), mark_failed=False)
    assert not marker.exists()                                   # stop re-downloading every sweep


# ── recording_metadata.json ──────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_metadata_corruption_is_set_aside_not_silently_dropped(tmp_path):
    pdir = tmp_path / "Alice"
    pdir.mkdir()
    meta = tmp_path / "recording_metadata.json"
    meta.write_text('{"runs": [{"slug": "Bob", "tak')          # truncated by a crash

    await upload._save_run_metadata(pdir, 1000, ("Alice", 1), "audio", "Alice_1.wav")

    assert [r["slug"] for r in json.loads(meta.read_text())["runs"]] == ["Alice"]
    (aside,) = tmp_path.glob("recording_metadata.corrupt-*.json")
    assert "Bob" in aside.read_text()                           # evidence preserved
    assert not list(tmp_path.glob(".recording_metadata.json.tmp"))


@pytest.mark.asyncio
async def test_metadata_write_goes_through_a_temp_file(tmp_path, monkeypatch):
    pdir = tmp_path / "Alice"
    pdir.mkdir()
    replaced = []
    real = os.replace
    monkeypatch.setattr(upload.os, "replace", lambda a, b: (replaced.append((Path(a).name, Path(b).name)), real(a, b))[1])

    await upload._save_run_metadata(pdir, 1000, ("Alice", 1), "audio", "Alice_1.wav")

    assert replaced == [(".recording_metadata.json.tmp", "recording_metadata.json")]


# ── insecure-default warnings ────────────────────────────────────────────────

@pytest.fixture
def clean_env(monkeypatch):
    """Settings() also reads real environment variables — don't let the
    developer's shell (HOST_PASSWORD, SECRET_KEY, LIVEKIT_*) change the result."""
    for name in list(os.environ):
        if name.upper() in {f.upper() for f in Settings.model_fields}:
            monkeypatch.delenv(name, raising=False)


def test_insecure_defaults_flags_each_well_known_default(clean_env):
    s = Settings(_env_file=None)
    text = " ".join(insecure_defaults(s))
    assert "SECRET_KEY" in text and "devkey" in text and "HOST_PASSWORD" in text


@pytest.mark.parametrize("key", ["change-this", "change-me", "change-me-generate-with-openssl-rand-base64-32", "short"])
def test_shipped_example_keys_and_short_keys_are_flagged(clean_env, key):
    s = Settings(_env_file=None, secret_key=key, livekit_api_key="k", livekit_api_secret="s" * 32, host_password="pw")
    assert any("SECRET_KEY" in w for w in insecure_defaults(s))


def test_insecure_defaults_quiet_when_configured(clean_env):
    s = Settings(_env_file=None, secret_key="x" * 32, livekit_api_key="k", livekit_api_secret="s" * 32,
                 host_password="pw")
    assert insecure_defaults(s) == []
