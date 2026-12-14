"""Participant local uploads are saved with start_ms=0. Mixed with timed
recordings, that 0 used to become the timeline origin, so the audio export tried
to delay every other track by the whole Unix epoch."""
import json

import pytest

from app.routers import dashboard, export, localupload, upload

T0 = 1_797_000_000_000


def _write(recordings_dir, session, runs):
    root = recordings_dir / session.dir_name
    for r in runs:
        (root / r["participant"]).mkdir(parents=True, exist_ok=True)
        (root / r["participant"] / r["tracks"]["audio"]).write_bytes(b"x")
    (root / "recording_metadata.json").write_text(json.dumps({"runs": runs}))


def _run(who, take, start_ms):
    return {"participant": who, "slug": who, "take": take, "start_ms": start_ms,
            "tracks": {"audio": f"{who}_{take}.wav"}}


@pytest.fixture(autouse=True)
def _fixed_duration(monkeypatch):
    async def dur(path):
        return 10.0
    monkeypatch.setattr(export, "_probe_duration_s", dur)


@pytest.mark.asyncio
async def test_untimed_runs_do_not_become_the_timeline_origin(recordings_dir, session):
    _write(recordings_dir, session, [
        _run("Alice", 1, T0), _run("Bob", 1, T0 + 2000),
    ])
    groups = dict(await dashboard._collect_audio_groups(session))
    assert {n: [off for _, off, _ in takes] for n, takes in groups.items()} == {
        "Alice": [0.0], "Bob": [2.0],
    }


@pytest.mark.asyncio
async def test_local_backup_lines_up_with_the_participants_first_take(recordings_dir, session):
    _write(recordings_dir, session, [
        _run("Host", 1, T0),
        _run("Alice_Smith", 1, T0 + 5000), _run("Alice_Smith", 2, T0 + 60000),
    ])
    # Registered the way localupload does it: typed name, spaces and all.
    for who in ("Alice Smith", "Cy"):
        await localupload._register_local_upload_run(session, who, "audio", "backup.wav", 70.0)
    runs = {(r["participant"], r["take"]): r["start_ms"] for r in await export._resolve_runs(session)}
    assert runs[("Alice Smith", 3)] == T0 + 5000   # not after her takes
    assert runs[("Cy", 1)] == T0                    # no recording: session start


@pytest.mark.asyncio
@pytest.mark.parametrize("local_first", [True, False])
async def test_local_upload_and_recording_never_share_a_run(recordings_dir, session, local_first):
    part = recordings_dir / session.dir_name / "Alice"
    part.mkdir(parents=True)

    async def local():
        await localupload._register_local_upload_run(session, "Alice", "audio", "local.wav", 9.0)

    async def recorded():
        (part / "Alice_1.wav").write_bytes(b"x")
        await upload._save_run_metadata(part, T0, ("Alice", 1), "audio", "Alice_1.wav")

    for step in ([local, recorded] if local_first else [recorded, local]):
        await step()
    data = json.loads((part.parent / "recording_metadata.json").read_text())
    assert sorted((r["start_ms"], r["tracks"]["audio"]) for r in data["runs"]) == [
        (0, "local.wav"), (T0, "Alice_1.wav"),
    ]
    # Distinct take numbers once resolved, so labels and asset keys differ.
    assert sorted(r["take"] for r in await export._resolve_runs(session)) == [1, 2]


@pytest.mark.asyncio
async def test_audio_export_ignores_participant_local_uploads(recordings_dir, session):
    """A local upload is registered in the metadata but its file only goes to
    the bucket, so the audio export must use the PodBooth recordings alone."""
    _write(recordings_dir, session, [_run("Alice", 1, T0)])
    await upload._save_run_metadata(
        recordings_dir / session.dir_name / "Alice", 0, ("Alice", 2),
        "audio", "my_local.wav", expected_duration_s=999.0,
    )
    groups = await dashboard._collect_audio_groups(session)
    assert [(n, [p.name for p, _, _ in takes]) for n, takes in groups] == [("Alice", ["Alice_1.wav"])]
