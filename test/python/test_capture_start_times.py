"""Server-clock track starts: stored from /finalize, carried into the run
metadata (even though the A/V merge deletes the sidecar), and used by exports."""
import json
import shutil
import subprocess
from datetime import datetime, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import settings
from app.models import Session, _sessions
from app.routers import export, upload

# Decodes to a time unrelated to the server-clock starts below.
EPOCH = "mrv3jq9abcd"
T0 = 1_800_000_000_000


@pytest.fixture
def session(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "recordings_dir", str(tmp_path))
    s = Session(id="clock-session", title="Clock", host_token="h",
                created_at=datetime.now(timezone.utc), dir_name="clock-session")
    _sessions[s.id] = s
    yield s
    _sessions.pop(s.id, None)


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")
@pytest.mark.asyncio
async def test_each_track_keeps_its_captured_at_through_the_av_merge(session, tmp_path):
    directory = tmp_path / session.dir_name / "Alice"
    directory.mkdir(parents=True)
    video = directory / f"video_{EPOCH}_source.webm"
    audio = directory / f"audio_{EPOCH}_source.webm"
    for path, args in [(video, ["testsrc=size=64x64:rate=30:duration=1", "-c:v", "libvpx"]),
                       (audio, ["sine=duration=1", "-c:a", "libopus"])]:
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", *args, str(path)], check=True)
    for track, at in [("video", T0), ("audio", T0 + 250)]:
        (directory / f"{track}_{EPOCH}_start.json").write_text(
            json.dumps({"start_time_ms": 10.0, "captured_at_ms": at}))

    nametake = ("Alice", 1)
    for track, source in [("video", video), ("audio", audio)]:
        await upload._transcode_source(directory, track, "container", 48000, 2, EPOCH, nametake, source, [], 1.0)

    run = json.loads((directory.parent / "recording_metadata.json").read_text())["runs"][0]
    assert run["starts"] == {"video": T0, "audio": T0 + 250}


def test_finalize_stores_captured_at_and_ignores_nonsense(session, tmp_path, monkeypatch):
    monkeypatch.setattr(upload, "_require_joined_participant", lambda *a: None)
    base = {"session_id": session.id, "participant": "Alice", "track_type": "screen", "epoch": EPOCH}
    sidecar = tmp_path / session.dir_name / "Alice" / f"screen_{EPOCH}_start.json"

    upload._parse_finalize({**base, "captured_at_ms": T0})
    assert json.loads(sidecar.read_text()) == {"captured_at_ms": T0}

    sidecar.unlink()
    upload._parse_finalize({**base, "captured_at_ms": 12})
    assert not sidecar.exists()


def test_time_endpoint(monkeypatch):
    monkeypatch.setattr(upload.time, "time", lambda: T0 / 1000)
    api = FastAPI()
    api.include_router(upload.router)
    r = TestClient(api).get("/api/upload/time")
    assert r.json() == {"server_ms": T0}
    assert r.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_export_places_each_track_at_its_own_start(session, tmp_path, monkeypatch):
    async def ten_seconds(_path):
        return 10.0
    monkeypatch.setattr(export, "_probe_duration_s", ten_seconds)
    root = tmp_path / session.dir_name
    runs = []
    # Bob's computer clock (start_ms) is a minute fast; the server saw him start
    # 2s after Alice, and his screen share began 30s after that.
    for name, start_ms, starts in [
        ("Alice", T0, {"audio": T0}),
        ("Bob", T0 + 60_000, {"audio": T0 + 2_000, "screen": T0 + 32_000}),
    ]:
        (root / name).mkdir(parents=True)
        tracks = {t: f"{name}_1.wav" if t == "audio" else f"{name}_1_{t}.mp4" for t in starts}
        for filename in tracks.values():
            (root / name / filename).write_bytes(b"x")
        runs.append({"participant": name, "slug": name, "take": 1,
                     "start_ms": start_ms, "tracks": tracks, "starts": starts})
    (root / "recording_metadata.json").write_text(json.dumps({"runs": runs}))

    rpp = export._build_reaper_rpp("Clock", await export._resolve_runs(session))
    assert [line.split()[1] for line in rpp.splitlines() if "POSITION" in line] == ["0.000000", "2.000000"]

    otio = json.loads(export._build_otio_json("Clock", await export._resolve_runs(session)))
    gaps = {t["name"]: sum(c["source_range"]["duration"]["value"] for c in t["children"]
                           if c["OTIO_SCHEMA"] == "Gap.1") / export.RATE
            for t in otio["tracks"]["children"]}
    assert gaps == {"Alice": 0, "Bob": 2.0, "Bob (screen)": 32.0}
