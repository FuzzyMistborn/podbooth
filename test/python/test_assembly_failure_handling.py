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

@pytest.mark.asyncio
async def test_crashing_assembly_task_is_logged_marked_failed_and_released(tmp_path, caplog):
    (tmp_path / "audio_ep1_chunk_000000.raw").write_bytes(b"x")

    async def explode():
        raise OSError(28, "No space left on device")

    with caplog.at_level("ERROR"):
        task = upload._spawn_assembly(tmp_path, "audio", "ep1", explode())
        assert (str(tmp_path), "audio", "ep1") in upload._assembly_in_progress
        await task
        await asyncio.sleep(0)

    assert "crashed" in caplog.text and "No space left" in caplog.text
    assert upload._group_failed(tmp_path, "audio", "ep1")
    assert not upload.has_pending_chunks(tmp_path)
    assert (str(tmp_path), "audio", "ep1") not in upload._assembly_in_progress
    (entry,) = upload._assembly_progress.values()
    assert entry["stage"] == "failed"


@pytest.mark.asyncio
async def test_crashing_cloud_pull_reports_failed_without_blocking_retry(tmp_path):
    async def explode():
        raise RuntimeError("bucket exploded")

    await upload._spawn_assembly(tmp_path, "audio", "ep1", explode(), mark_failed=False)

    assert not upload._group_failed(tmp_path, "audio", "ep1")   # marker file kept for restart recovery
    (entry,) = upload._assembly_progress.values()
    assert entry["stage"] == "failed"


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

def test_insecure_defaults_flags_each_well_known_default():
    s = Settings(_env_file=None)
    text = " ".join(insecure_defaults(s))
    assert "SECRET_KEY" in text and "devkey" in text and "HOST_PASSWORD" in text


def test_insecure_defaults_quiet_when_configured():
    s = Settings(_env_file=None, secret_key="x" * 32, livekit_api_key="k", livekit_api_secret="s" * 32,
                 host_password="pw")
    assert insecure_defaults(s) == []
