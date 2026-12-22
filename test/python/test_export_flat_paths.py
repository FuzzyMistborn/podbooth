"""Editor-portal downloads and the dashboard zip put every file in one folder,
so project files must reference media by bare filename, and two participants
must not produce the same filename."""
import asyncio
import json
import re
from pathlib import Path

from app.routers import dashboard, export, upload


def _runs():
    return [{
        "participant": "Alice", "slug": "Alice", "take": 1, "start_ms": 1000,
        "tracks": {"audio": {"path": Path("/srv/rec/s/Alice/Alice_1.wav"),
                             "filename": "Alice_1.wav", "duration_s": 5.0}},
    }]


def test_otio_references_bare_filename():
    timeline = json.loads(export._build_otio_json("Show", _runs()))
    clip = timeline["tracks"]["children"][0]["children"][-1]
    assert clip["media_reference"]["target_url"] == "Alice_1.wav"


def test_reaper_references_bare_filename():
    assert 'FILE "Alice_1.wav"' in export._build_reaper_rpp("Show", _runs())


def test_fcpxml_references_bare_filename_not_server_path():
    xml = export._build_fcpxml("Show", _runs())
    assert re.findall(r' src="([^"]*)"', xml) == ["Alice_1.wav"]


def test_same_display_name_guests_get_distinct_filenames(tmp_path):
    first, second = tmp_path / "Alex", tmp_path / "Alex_ab12cd"
    first.mkdir()
    second.mkdir()

    async def assign():
        return (await upload._assign_take(first, "e1", "Alex"),
                await upload._assign_take(second, "e1", "Alex"))

    a, b = asyncio.run(assign())
    assert a == ("Alex", 1)
    assert b == ("Alex_ab12cd", 1)


def test_zip_is_flat_and_keeps_shared_names_apart():
    files = [
        {"participant": p, "filename": n, "path": f"s/{p}/{n}"}
        for p, n in [("Alice", "Alice_1.wav"), ("Alex", "Alex_1.wav"), ("Alex_2", "Alex_1.wav")]
    ] + [{"participant": "", "filename": "markers.txt", "path": "s/markers.txt"}]
    assert [name for _, name in dashboard._zip_entries(files)] == [
        "Alice_1.wav", "Alex_Alex_1.wav", "Alex_2_Alex_1.wav", "markers.txt",
    ]
