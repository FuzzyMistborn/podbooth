"""Transcoded camera and screen tracks must be constant 30 fps: browser
recordings are variable-rate, which editors flag. Real ffmpeg."""
import shutil
import subprocess

import pytest

from app.routers import upload

pytestmark = pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg not installed")


def _rates(path) -> str:
    return subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=r_frame_rate,avg_frame_rate", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout.strip()


@pytest.mark.asyncio
@pytest.mark.parametrize("track_type,output", [
    ("video", "video_e1_noaudio.mp4"),
    ("screen", "screen_e1.mp4"),
])
async def test_variable_rate_recording_becomes_constant_30fps(tmp_path, track_type, output):
    source = tmp_path / f"{track_type}_e1_source.webm"
    # 60 fps with most frames dropped in the second half: variable rate, and
    # ffmpeg left to itself would pick 60 for the output.
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=64x64:rate=60:duration=2",
         "-vf", "select='lt(t,1)+not(mod(n,5))'", "-fps_mode", "vfr", "-c:v", "libvpx", str(source)],
        check=True,
    )

    await upload._transcode_source(tmp_path, track_type, "container", 48000, 1, "e1", None, source, [], 2.0)

    assert _rates(tmp_path / output) == "30/1,30/1"
