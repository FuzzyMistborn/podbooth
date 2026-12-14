"""Multitrack audio export (`dashboard._build_audio_export_cmd` / `_run_audio_export`):
one FLAC stream per participant, all the same length, each take placed at its
timeline offset (a rejoin gap becomes silence), no mixed track. Runs the real
ffmpeg on short generated tones, plus the failure-reporting paths."""
import asyncio
import shutil
import subprocess
from pathlib import Path

import pytest

from app.routers import dashboard

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")


@pytest.fixture(autouse=True)
def _clean_export_state():
    for s in (dashboard._export_failures, dashboard._export_tasks, dashboard._export_progress):
        s.clear()
    yield
    for s in (dashboard._export_failures, dashboard._export_tasks, dashboard._export_progress):
        s.clear()


def _tone(path: Path, seconds: float, freq: int = 440, channels: int = 1):
    layout = "mono" if channels == 1 else "stereo"
    subprocess.run(
        ["ffmpeg", "-y", "-f", "lavfi", "-i", f"sine=frequency={freq}:duration={seconds}:sample_rate=48000",
         "-ac", str(channels), "-channel_layout", layout, "-c:a", "pcm_s16le", str(path)],
        check=True, capture_output=True,
    )


def _streams(path: Path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,channels:stream_tags=title",
         "-of", "csv=p=0", str(path)],
        check=True, capture_output=True, text=True,
    ).stdout.split()
    return out


def _onset(path: Path, stream: int) -> float:
    """Seconds of leading silence on one stream."""
    r = subprocess.run(
        ["ffmpeg", "-i", str(path), "-map", f"0:a:{stream}", "-af", "silencedetect=n=-50dB:d=0.05",
         "-f", "null", "-"],
        capture_output=True, text=True,
    )
    start = end = None
    for line in r.stderr.splitlines():
        if "silence_start" in line and start is None:
            start = float(line.split("silence_start:")[1].split()[0])
        elif "silence_end" in line and end is None:
            end = float(line.split("silence_end:")[1].split()[0])
    # Only leading silence counts; a first silence that starts later is the tail pad.
    return end if start is not None and start < 0.05 and end is not None else 0.0


def _duration(path: Path, stream: int) -> float:
    """Decoded length of one stream (Matroska stores no per-stream duration)."""
    r = subprocess.run(
        ["ffmpeg", "-i", str(path), "-map", f"0:a:{stream}", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    h, m, sec = [l for l in r.stderr.replace("\r", "\n").splitlines() if "time=" in l][-1].split("time=")[1].split()[0].split(":")
    return int(h) * 3600 + int(m) * 60 + float(sec)


def _groups(tmp_path):
    a1 = tmp_path / "Alice_1.wav"; _tone(a1, 2.0, 440)
    b1 = tmp_path / "Bob_1.wav"; _tone(b1, 2.0, 660)
    b2 = tmp_path / "Bob_2.wav"; _tone(b2, 1.0, 660)
    c1 = tmp_path / "Cy_1.wav"; _tone(c1, 1.5, 880, channels=2)
    return [
        ("Alice", [(a1, 0.0, 2.0)]),
        ("Bob", [(b1, 0.5, 2.0), (b2, 4.0, 1.0)]),   # rejoined: 1.5s gap between takes
        ("Cy", [(c1, 1.0, 1.5)]),
    ]


# ── command shape ───────────────────────────────────────────────────────────

def test_cmd_has_one_flac_stream_per_participant_and_no_mix(tmp_path):
    groups = [
        ("Alice", [(Path("a.wav"), 0.0, 2.0)]),
        ("Bob", [(Path("b1.wav"), 0.5, 2.0), (Path("b2.wav"), 4.0, 1.0)]),
    ]
    cmd, total = dashboard._build_audio_export_cmd(groups, tmp_path / "out.mka")
    joined = " ".join(cmd)
    assert total == pytest.approx(5.0)
    assert cmd.count("-map") == 2
    assert "title=Alice" in cmd and "title=Bob" in cmd
    assert "title=Mixed" not in joined
    assert cmd[cmd.index("-c:a") + 1] == "flac"
    assert "adelay=500:all=1" in joined and "adelay=4000:all=1" in joined
    # amix only for the participant with more than one take
    assert joined.count("amix=") == 1
    # every track padded to the same total length
    assert joined.count("apad=whole_dur=5.000") == 2


def test_cmd_skips_adelay_for_a_take_at_zero(tmp_path):
    cmd, _ = dashboard._build_audio_export_cmd([("A", [(Path("a.wav"), 0.0, 1.0)])], tmp_path / "o.mka")
    assert "adelay" not in " ".join(cmd[:-1])  # last arg is the output path


# ── real ffmpeg ─────────────────────────────────────────────────────────────

@needs_ffmpeg
def test_real_export_aligns_tracks_and_equalizes_length(tmp_path):
    groups = _groups(tmp_path)
    out = tmp_path / "out.mka"
    cmd, total = dashboard._build_audio_export_cmd(groups, out)
    subprocess.run(cmd, check=True, capture_output=True)

    streams = _streams(out)
    assert len(streams) == 3
    assert all(s.startswith("flac") for s in streams)
    assert [s.split(",")[-1] for s in streams] == ["Alice", "Bob", "Cy"]
    # Cy was stereo and stays stereo; the mono participants stay mono.
    assert [s.split(",")[1] for s in streams] == ["1", "1", "2"]

    assert total == pytest.approx(5.0)
    for i in range(3):
        assert _duration(out, i) == pytest.approx(total, abs=0.15)

    assert _onset(out, 0) == pytest.approx(0.0, abs=0.1)
    assert _onset(out, 1) == pytest.approx(0.5, abs=0.1)
    assert _onset(out, 2) == pytest.approx(1.0, abs=0.1)


@needs_ffmpeg
def test_real_export_places_a_rejoin_take_after_its_gap(tmp_path):
    groups = _groups(tmp_path)
    out = tmp_path / "out.mka"
    cmd, _ = dashboard._build_audio_export_cmd(groups, out)
    subprocess.run(cmd, check=True, capture_output=True)

    # Bob: tone 0.5-2.5, silence 2.5-4.0, tone 4.0-5.0.
    r = subprocess.run(
        ["ffmpeg", "-i", str(out), "-map", "0:a:1", "-af", "silencedetect=n=-50dB:d=0.5", "-f", "null", "-"],
        capture_output=True, text=True,
    )
    starts = [float(l.split("silence_start:")[1].split()[0]) for l in r.stderr.splitlines() if "silence_start" in l]
    ends = [float(l.split("silence_end:")[1].split()[0]) for l in r.stderr.splitlines() if "silence_end" in l]
    assert any(s == pytest.approx(2.5, abs=0.15) for s in starts)
    assert any(e == pytest.approx(4.0, abs=0.15) for e in ends)


# ── run/failure reporting ───────────────────────────────────────────────────

class _FakeProc:
    def __init__(self, returncode):
        self.returncode = returncode

    async def communicate(self):
        return b"", b""


async def _run(monkeypatch, tmp_path, *, returncode, write_output):
    async def fake_exec(*cmd, **kwargs):
        if write_output and returncode == 0:
            Path(cmd[-1]).write_bytes(b"fake mka")
        return _FakeProc(returncode)

    monkeypatch.setattr(dashboard.asyncio, "create_subprocess_exec", fake_exec)
    out = tmp_path / dashboard.AUDIO_EXPORT_NAME
    await dashboard._run_audio_export("sess", [("A", [(Path("a.wav"), 0.0, 1.0)])], out)
    return out


@pytest.mark.asyncio
async def test_failed_run_is_flagged_failed_and_leaves_nothing(monkeypatch, tmp_path):
    out = await _run(monkeypatch, tmp_path, returncode=1, write_output=False)
    assert not out.exists()
    assert dashboard._audio_key("sess") in dashboard._export_failures
    assert dashboard._audio_key("sess") not in dashboard._export_tasks


@pytest.mark.asyncio
async def test_exit_zero_with_no_output_is_still_a_failure(monkeypatch, tmp_path):
    out = await _run(monkeypatch, tmp_path, returncode=0, write_output=False)
    assert not out.exists()
    assert dashboard._audio_key("sess") in dashboard._export_failures


@pytest.mark.asyncio
async def test_successful_run_renames_into_place(monkeypatch, tmp_path):
    out = await _run(monkeypatch, tmp_path, returncode=0, write_output=True)
    assert out.read_bytes() == b"fake mka"
    assert dashboard._audio_key("sess") not in dashboard._export_failures
    assert not out.with_name(out.stem + ".tmp" + out.suffix).exists()


# ── endpoints ───────────────────────────────────────────────────────────────

def test_endpoint_400_with_no_audio_and_download_allows_mka(session, recordings_dir, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.auth import require_host

    api = FastAPI()
    api.include_router(dashboard.router)
    api.dependency_overrides[require_host] = lambda: None
    c = TestClient(api)

    (recordings_dir / session.dir_name).mkdir(exist_ok=True)
    assert c.post(f"/api/session/{session.id}/export-audio").status_code == 400
    assert c.get(f"/api/session/{session.id}/export-audio-status").json() == {"status": "idle"}

    (recordings_dir / session.dir_name / dashboard.AUDIO_EXPORT_NAME).write_bytes(b"x" * 10)
    st = c.get(f"/api/session/{session.id}/export-audio-status").json()
    assert st["status"] == "ready"
    r = c.get("/download/" + st["path"])
    assert r.status_code == 200 and r.content == b"x" * 10


@pytest.mark.asyncio
async def test_second_start_while_the_first_is_still_probing_does_not_run_twice(
    session, recordings_dir, monkeypatch,
):
    """Probing durations takes seconds; a second click in that window used to
    start another ffmpeg writing the same temp file."""
    gate, runs = asyncio.Event(), []

    async def slow_collect(_session):
        await gate.wait()
        return [("A", [(Path("a.wav"), 0.0, 1.0)])]

    async def fake_run(*args):
        runs.append(args)

    monkeypatch.setattr(dashboard, "_collect_audio_groups", slow_collect)
    monkeypatch.setattr(dashboard, "_run_audio_export", fake_run)
    (recordings_dir / session.dir_name).mkdir(exist_ok=True)

    first = asyncio.create_task(dashboard.start_audio_export(session.id, None))
    second = asyncio.create_task(dashboard.start_audio_export(session.id, None))
    await asyncio.sleep(0)
    gate.set()
    await asyncio.gather(first, second)
    await asyncio.sleep(0)
    assert len(runs) == 1


@pytest.mark.asyncio
async def test_start_that_finds_no_audio_releases_the_claim(session, recordings_dir):
    (recordings_dir / session.dir_name).mkdir(exist_ok=True)
    with pytest.raises(dashboard.HTTPException):
        await dashboard.start_audio_export(session.id, None)
    assert dashboard._audio_key(session.id) not in dashboard._export_tasks
