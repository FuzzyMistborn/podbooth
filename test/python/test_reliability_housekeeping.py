"""Housekeeping/robustness fixes: session snapshots taken on the loop thread,
.part cleanup, per-identity chunk progress, the periodic maintenance sweep,
retention never purging live sessions, and the threaded chunk concatenation."""
import asyncio
import os
import threading
import time
from datetime import datetime, timedelta

import pytest

from app import maintenance, models
from app.config import settings
from app.routers import upload


# ── models: snapshot on the loop thread ──────────────────────────────────────

@pytest.mark.asyncio
async def test_save_snapshots_on_the_loop_thread_and_writes_in_a_worker(recordings_dir, session, monkeypatch):
    loop_thread = threading.get_ident()
    seen = {}
    real_snapshot, real_write = models._snapshot, models._save_sync

    def snap():
        seen["snapshot"] = threading.get_ident()
        return real_snapshot()

    def write(data=None):
        seen["write"] = threading.get_ident()
        return real_write(data)

    monkeypatch.setattr(models, "_snapshot", snap)
    monkeypatch.setattr(models, "_save_sync", write)

    await models._save()

    assert seen["snapshot"] == loop_thread          # dicts are only iterated where nothing mutates them
    assert seen["write"] != loop_thread             # disk I/O stays off the loop
    assert (recordings_dir / ".sessions.json").exists()


# ── .part files ──────────────────────────────────────────────────────────────

def test_a_failed_chunk_write_does_not_leave_a_part_file(client, session, recordings_dir, monkeypatch):
    # Mid-body failure that isn't an HTTPException (disk full, dropped client).
    import aiofiles
    real_open = aiofiles.open

    class FailingWrite:
        """A real temp file on disk whose first write fails, like a full disk."""
        def __init__(self, *a, **k):
            self._cm = real_open(*a, **k)
        async def __aenter__(self):
            self._f = await self._cm.__aenter__()
            return self
        async def write(self, data):
            raise OSError(28, "No space left on device")
        async def __aexit__(self, *a):
            return await self._cm.__aexit__(*a)

    monkeypatch.setattr(aiofiles, "open", FailingWrite)
    with pytest.raises(OSError):
        client.post("/api/upload/chunk", data={
            "session_id": "test-session", "participant": "Alice", "identity": "alice-id",
            "track_type": "audio", "chunk_index": 0, "ext": "raw", "epoch": "e1",
        }, files={"file": ("c", b"x")})
    pdir = recordings_dir / session.dir_name / "Alice"
    assert list(pdir.glob("*.part")) == []


@pytest.mark.asyncio
async def test_recovery_sweeps_only_stale_part_files(session, recordings_dir):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    stale, fresh = pdir / ".audio_chunk_000000.raw.aaaa.part", pdir / ".audio_chunk_000001.raw.bbbb.part"
    stale.write_bytes(b"x"); fresh.write_bytes(b"x")
    old = time.time() - upload._STALE_PART_S - 60
    os.utime(stale, (old, old))

    await upload.recover_orphaned_chunks(session)

    assert not stale.exists()
    assert fresh.exists()                           # a live upload is left alone


# ── /chunks follows display-name disambiguation ──────────────────────────────

def test_chunk_progress_for_a_second_guest_with_the_same_name_looks_in_their_own_dir(client, session, recordings_dir):
    session.identities["second-id"] = "Alice"
    base = recordings_dir / session.dir_name
    (base / "Alice").mkdir(parents=True)
    (base / "Alice" / ".identity").write_text("alice-id")
    (base / "Alice" / "audio_e1_chunk_000000.raw").write_bytes(b"first guest's chunk")

    r = client.get("/api/upload/chunks", params={
        "session_id": "test-session", "identity": "second-id", "participant": "Alice",
        "track_type": "audio", "epoch": "e1",
    })
    assert r.json().get("present_indices", []) == []   # not the first guest's chunk 0

    r = client.get("/api/upload/chunks", params={
        "session_id": "test-session", "identity": "alice-id", "participant": "Alice",
        "track_type": "audio", "epoch": "e1",
    })
    assert r.json()["present_indices"] == [0]


# ── maintenance ──────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_sweep_requeues_a_group_that_went_quiet_after_startup(session, recordings_dir, monkeypatch):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    chunk = pdir / "audio_e1_chunk_000000.raw"
    chunk.write_bytes(b"\0" * 64)
    old = time.time() - upload.ORPHAN_IDLE_THRESHOLD_S - 5
    os.utime(chunk, (old, old))
    queued = []

    async def fake_assemble(*a, **k):
        queued.append(a[1])

    monkeypatch.setattr(upload, "assemble_track", fake_assemble)

    assert await maintenance.sweep_orphans() == 1
    await asyncio.gather(*upload._tasks)
    assert queued == ["audio"]


@pytest.mark.asyncio
async def test_one_failing_session_does_not_stop_the_sweep(session, monkeypatch):
    calls = []

    async def flaky(s):
        calls.append(s.id)
        raise RuntimeError("boom")

    monkeypatch.setattr(maintenance, "recover_orphaned_chunks", flaky)
    assert await maintenance.sweep_orphans() == 0
    assert calls == ["test-session"]


@pytest.mark.asyncio
async def test_loop_sweeps_each_interval_and_purges_on_its_own_schedule(monkeypatch):
    sweeps, purges = [], []

    async def sweep():
        sweeps.append(1)
        return 0

    async def purge():
        purges.append(1)

    monkeypatch.setattr(maintenance, "sweep_orphans", sweep)
    monkeypatch.setattr(maintenance, "purge", purge)
    task = asyncio.create_task(maintenance.maintenance_loop(0.01, 0.05))
    await asyncio.sleep(0.2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert len(sweeps) >= 5 and 1 <= len(purges) < len(sweeps)


@pytest.fixture
def old_session(session, recordings_dir, monkeypatch):
    """A session well past retention, with S3 stubbed out so the purge never
    reaches a bucket configured in the developer's environment."""
    from app import s3
    monkeypatch.setattr(s3, "s3_upload_configured", lambda: False)
    monkeypatch.setattr(settings, "retention_days", 1)
    session.created_at = datetime.now() - timedelta(days=30)
    (recordings_dir / session.dir_name / "Alice").mkdir(parents=True)
    return session


@pytest.mark.asyncio
async def test_retention_purge_skips_recording_and_assembling_sessions(old_session, recordings_dir):
    old_session.recording = True
    assert await models.purge_expired() == []

    old_session.recording = False
    key = (str(recordings_dir / old_session.dir_name / "Alice"), "audio", "e1")
    upload._assembly_in_progress.add(key)
    try:
        assert await models.purge_expired() == []
    finally:
        upload._assembly_in_progress.discard(key)

    assert await models.purge_expired() == [old_session.id]


@pytest.mark.asyncio
async def test_retention_purge_leaves_a_session_ended_inside_the_upload_grace_window(old_session):
    old_session.ended = True
    old_session.ended_at = (datetime.now() - timedelta(minutes=10)).isoformat()
    assert await models.purge_expired() == []

    old_session.ended_at = (datetime.now() - timedelta(days=29)).isoformat()   # long past the grace window,
    assert await models.purge_expired() == [old_session.id]                    # but also past retention


@pytest.mark.asyncio
async def test_retention_purge_counts_the_end_time_not_just_creation(old_session):
    old_session.ended = True
    old_session.ended_at = (datetime.now() - timedelta(hours=5)).isoformat()   # created 30 d ago, ended 5 h ago
    assert await models.purge_expired() == []


@pytest.mark.asyncio
async def test_retention_purge_leaves_a_session_with_chunks_or_a_live_uploader(old_session, recordings_dir):
    pdir = recordings_dir / old_session.dir_name / "Alice"
    (pdir / "audio_e1_chunk_000000.raw").write_bytes(b"x")
    assert await models.purge_expired() == []
    (pdir / "audio_e1_chunk_000000.raw").unlink()

    upload._touch_upload(pdir)
    assert await models.purge_expired() == []
    upload._upload_activity.clear()

    assert await models.purge_expired() == [old_session.id]


# ── the sweep never assembles under a live uploader ──────────────────────────

def _quiet_chunk(session, recordings_dir):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    chunk = pdir / "audio_e1_chunk_000000.raw"
    chunk.write_bytes(b"\0" * 64)
    old = time.time() - upload.ORPHAN_IDLE_THRESHOLD_S - 5
    os.utime(chunk, (old, old))
    return pdir


@pytest.fixture
def queued(monkeypatch):
    calls = []

    async def fake_assemble(*a, **k):
        calls.append(a[1])

    monkeypatch.setattr(upload, "assemble_track", fake_assemble)
    return calls


@pytest.mark.asyncio
async def test_sweep_leaves_a_guest_whose_heartbeat_says_uploading(session, recordings_dir, queued):
    pdir = _quiet_chunk(session, recordings_dir)
    upload._client_upload_state[str(pdir)] = {"state": "uploading", "seen": time.monotonic(),
                                              "fraction": 0.5, "bytes_done": 1, "bytes_total": 2}
    try:
        assert await upload.recover_orphaned_chunks(session) == 0
    finally:
        upload._client_upload_state.clear()
    assert queued == []


@pytest.mark.asyncio
async def test_sweep_leaves_a_guest_with_a_fresh_part_file(session, recordings_dir, queued):
    pdir = _quiet_chunk(session, recordings_dir)
    (pdir / ".audio_e1_chunk_000001.raw.abcd.part").write_bytes(b"in flight")
    assert await upload.recover_orphaned_chunks(session) == 0


@pytest.mark.asyncio
async def test_sweep_leaves_a_guest_with_recent_upload_requests(session, recordings_dir, queued):
    pdir = _quiet_chunk(session, recordings_dir)
    upload._touch_upload(pdir)
    try:
        assert await upload.recover_orphaned_chunks(session) == 0
    finally:
        upload._upload_activity.clear()


@pytest.mark.asyncio
async def test_sweep_still_recovers_a_genuinely_abandoned_group(session, recordings_dir, queued):
    _quiet_chunk(session, recordings_dir)
    assert await upload.recover_orphaned_chunks(session) == 1
    await asyncio.gather(*upload._tasks)
    assert queued == ["audio"]


def test_the_idle_threshold_outlasts_the_clients_retry_budget():
    assert upload.ORPHAN_IDLE_THRESHOLD_S >= 10 * 60       # CHUNK_RETRY_BUDGET_MS in upload.js


@pytest.mark.asyncio
async def test_sweep_clears_every_kind_of_stale_temp_file(session, recordings_dir):
    pdir = recordings_dir / session.dir_name / "Alice"
    pdir.mkdir(parents=True)
    names = [".audio_e1_chunk_000000.raw.aa.part", "audio_e1_source.mp4.part", ".Alice_1_source_tmp.wav"]
    old = time.time() - upload._STALE_PART_S - 60
    for n in names:
        (pdir / n).write_bytes(b"x")
        os.utime(pdir / n, (old, old))
    await upload.recover_orphaned_chunks(session)
    assert [p.name for p in pdir.iterdir()] == []


@pytest.mark.asyncio
async def test_sweep_yields_to_the_loop_between_sessions(monkeypatch):
    from datetime import timezone
    ids = []
    for n in ("a", "b"):
        s = models.Session(id=n, title=n, host_token="t", created_at=datetime.now(timezone.utc), dir_name=n)
        models._sessions[n] = s
    ticks = []

    async def ticker():
        while True:
            ticks.append(1)
            await asyncio.sleep(0)

    async def fake(s):
        return 0

    monkeypatch.setattr(maintenance, "recover_orphaned_chunks", fake)
    t = asyncio.create_task(ticker())
    try:
        await maintenance.sweep_orphans()
    finally:
        t.cancel()
        models._sessions.pop("a", None); models._sessions.pop("b", None)
    assert len(ticks) >= 2


def test_identity_suffix_in_a_collision_path_cannot_climb_out_of_the_session_dir(session, recordings_dir):
    base = recordings_dir / session.dir_name
    (base / "Alice").mkdir(parents=True)
    (base / "Alice" / ".identity").write_text("first")
    path = upload._resolve_participant_dir(session, "Alice", "x/../..")
    assert path.parent == base and ".." not in path.name and "/" not in path.name


# ── chunk concatenation ──────────────────────────────────────────────────────

def test_concat_files_joins_parts_in_order_and_reports_progress(tmp_path, monkeypatch):
    monkeypatch.setattr(upload, "_CONCAT_BUFFER", 7)       # force several reads per part
    parts = []
    for i, data in enumerate([b"A" * 20, b"B" * 3, b"", b"C" * 15]):
        p = tmp_path / f"c{i}"
        p.write_bytes(data)
        parts.append(p)
    seen = []

    n = upload._concat_files(parts, tmp_path / "out", seen.append)

    assert (tmp_path / "out").read_bytes() == b"A" * 20 + b"B" * 3 + b"C" * 15
    assert n == 38 and seen == [20, 23, 23, 38]
