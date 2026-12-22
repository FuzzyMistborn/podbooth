"""/download-zip streams the archive as it is built (no temp copy of the
recordings, bytes flowing before the zip is finished)."""
import io
import zipfile

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.auth import require_host
from app.routers import dashboard


def _entries(tmp_path, spec):
    out = []
    for arc, data in spec.items():
        p = tmp_path / arc.replace("/", "_")
        p.write_bytes(data)
        out.append((p, arc))
    return out


async def _collect(entries):
    return b"".join([block async for block in dashboard._stream_zip(entries)])


@pytest.mark.asyncio
async def test_stream_is_a_valid_zip_with_every_file_intact(tmp_path):
    big = bytes(range(256)) * 50_000          # 12.8 MB — spans several copy buffers
    spec = {"Alice/Alice_1.wav": big, "Bob/Bob_1.wav": b"bob", "markers.txt": b"- [0:05] hi\n"}

    blob = await _collect(_entries(tmp_path, spec))

    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        assert zf.testzip() is None
        assert {n: zf.read(n) for n in zf.namelist()} == spec


@pytest.mark.asyncio
async def test_empty_file_and_unreadable_file(tmp_path):
    (tmp_path / "empty.wav").write_bytes(b"")
    blob = await _collect([(tmp_path / "empty.wav", "A/empty.wav")])
    assert zipfile.ZipFile(io.BytesIO(blob)).read("A/empty.wav") == b""

    with pytest.raises(FileNotFoundError):    # aborts the stream rather than ending it "cleanly"
        await _collect([(tmp_path / "gone.wav", "A/gone.wav")])


@pytest.mark.asyncio
async def test_abandoning_the_download_stops_the_producer(tmp_path):
    big = b"x" * (40 * 1024 * 1024)
    gen = dashboard._stream_zip(_entries(tmp_path, {"A/big.wav": big}))
    await gen.__anext__()                      # client reads one block, then disconnects
    await gen.aclose()                         # must not hang on the blocked producer


def test_endpoint_streams_without_a_content_length(tmp_path, session, recordings_dir):
    d = recordings_dir / session.dir_name / "Alice"
    d.mkdir(parents=True)
    (d / "Alice_1.wav").write_bytes(b"RIFFdata")
    api = FastAPI()
    api.include_router(dashboard.router)
    api.dependency_overrides[require_host] = lambda: None

    r = TestClient(api).get(f"/download-zip/{session.id}")

    assert r.status_code == 200
    assert "content-length" not in r.headers
    assert r.headers["content-disposition"].startswith("attachment; filename*=UTF-8''")
    assert zipfile.ZipFile(io.BytesIO(r.content)).read("Alice/Alice_1.wav") == b"RIFFdata"


@pytest.mark.asyncio
async def test_cancelling_while_the_consumer_waits_on_an_empty_queue_frees_its_thread(tmp_path, monkeypatch):
    """The producer is slow (slow disk/NAS), the queue is empty, the client goes
    away: the executor thread blocked in q.get() must not be stranded."""
    import asyncio
    import threading
    release = threading.Event()

    def slow_zip(sink, entries):
        release.wait(5)          # produces nothing for a while

    monkeypatch.setattr(dashboard, "_zip_into", slow_zip)
    baseline = {t.ident for t in threading.enumerate()}

    async def consume():
        async for _ in dashboard._stream_zip([(tmp_path / "x", "x")]):
            pass

    task = asyncio.create_task(consume())
    await asyncio.sleep(0.3)             # consumer is parked in get_block
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    release.set()

    for _ in range(40):                  # executor + producer threads wind down
        await asyncio.sleep(0.1)
        extra = [t for t in threading.enumerate() if t.ident not in baseline and t.name != "asyncio_0"
                 and not t.name.startswith("ThreadPoolExecutor")]
        if not extra:
            break
    assert not extra, extra
    # …and the default executor still has room to work.
    assert await asyncio.wait_for(asyncio.to_thread(lambda: 1), 2) == 1
