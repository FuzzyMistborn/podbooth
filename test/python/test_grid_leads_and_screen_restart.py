"""Grid export offsets participants by their server-clock starts, and a screen
share restarted mid-take still reaches the run metadata."""
import asyncio
import json
import re
import shutil
import subprocess

import pytest

from app.routers import dashboard, upload

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg not installed")
T0 = 1_800_000_000_000


def _groups(tmp_path, starts):
    """One video take per participant; starts = {name: (client_ms, server_ms)}."""
    groups, runs = [], []
    for name, (client, server) in starts.items():
        d = tmp_path / name
        d.mkdir(parents=True, exist_ok=True)
        f = d / f"{name}_1_video.mp4"
        groups.append([f])
        run = {"participant": name, "slug": name, "take": 1, "start_ms": client, "tracks": {"video": f.name}}
        if server:
            run["starts"] = {"video": server}
        runs.append(run)
    (tmp_path / "recording_metadata.json").write_text(json.dumps({"runs": runs}))
    return groups


def test_leads_come_from_server_clock(tmp_path):
    groups = _groups(tmp_path, {"Alice": (T0, T0), "Bob": (T0 + 60_000, T0 + 2_000)})
    assert dashboard._participant_leads(groups) == [0.0, 2.0]


def test_no_leads_unless_everyone_has_a_server_start(tmp_path):
    groups = _groups(tmp_path, {"Alice": (T0, T0), "Bob": (T0 + 60_000, None)})
    assert dashboard._participant_leads(groups) == [0.0, 0.0]


def test_take_gap_never_mixes_clocks(tmp_path, monkeypatch):
    d = tmp_path / "Alice"
    d.mkdir()
    takes = [d / "Alice_1_video.mp4", d / "Alice_2_video.mp4"]
    # The second take has no server start, and the client clock is a minute off.
    runs = [{"participant": "Alice", "start_ms": T0 + 60_000, "starts": {"video": T0},
             "tracks": {"video": takes[0].name}},
            {"participant": "Alice", "start_ms": T0 + 80_000, "tracks": {"video": takes[1].name}}]
    (tmp_path / "recording_metadata.json").write_text(json.dumps({"runs": runs}))

    async def ten_seconds(_path):
        return 10.0
    monkeypatch.setattr(dashboard, "_probe_duration", ten_seconds)

    assert asyncio.run(dashboard._take_gaps(takes)) == [10.0]


@needs_ffmpeg
def test_late_starter_is_black_and_silent_until_they_join(tmp_path):
    clips = []
    for name in ("a", "b"):
        (tmp_path / name).mkdir()
        clip = tmp_path / name / f"{name}_1_video.mp4"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "color=white:size=320x180:rate=30:duration=2",
             "-f", "lavfi", "-i", "sine=duration=2", "-c:v", "libx264", "-c:a", "aac", "-shortest", str(clip)],
            check=True)
        clips.append(clip)
    out = tmp_path / "grid.mp4"
    cmd = dashboard._build_export_cmd(clips, out, durations=[2.0, 2.0], leads=[0.0, 2.0])
    subprocess.run(cmd, check=True, capture_output=True)

    def brightness(x, at):
        raw = subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", str(at), "-i", str(out), "-frames:v", "1",
             "-vf", f"crop=2:2:{x}:540,format=gray", "-f", "rawvideo", "-"],
            check=True, capture_output=True).stdout
        return raw[0]

    assert brightness(480, 0.5) > 200 and brightness(1440, 0.5) < 40   # only A yet
    assert brightness(1440, 3.0) > 200                                  # B has started

    # B's own audio track (0 is the mix, 1 is A) is silent for the first 2s.
    log = subprocess.run(
        ["ffmpeg", "-i", str(out), "-map", "0:a:2", "-t", "1.8", "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True, text=True).stderr
    assert float(re.search(r"max_volume: (-?[\d.]+)", log).group(1)) < -60


@needs_ffmpeg
@pytest.mark.asyncio
async def test_restarted_screen_share_is_in_run_metadata(tmp_path):
    part = tmp_path / "Alice"
    part.mkdir()
    epoch = "mrv3jq9abcd-s1"
    source = part / f"screen_{epoch}_source.webm"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:duration=1",
                    "-c:v", "libvpx", str(source)], check=True)
    (part / f"screen_{epoch}_start.json").write_text(json.dumps({"captured_at_ms": T0}))

    await upload._transcode_source(part, "screen", "container", 48000, 2, epoch, ("Alice", 2), source, [], 1.0)

    run = json.loads((tmp_path / "recording_metadata.json").read_text())["runs"][0]
    assert run["tracks"] == {"screen": "Alice_2_screen.mp4"}
    assert run["starts"] == {"screen": T0}
    assert run["start_ms"] == upload._decode_epoch_ms("mrv3jq9abcd")
