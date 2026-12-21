"""Host-only /wrap-up-status: who is mid-upload or still processing, so the
End Session buttons can warn before ending."""
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.routers import sessions, upload


@pytest.fixture
def client():
    api = FastAPI()
    api.include_router(sessions.router)
    return TestClient(api, follow_redirects=False)


@pytest.fixture(autouse=True)
def _state(monkeypatch):
    from app.config import settings
    from app.limiter import limiter
    from app.models import _sessions
    monkeypatch.setattr(settings, "api_key", "k")
    limiter.reset()
    upload._upload_activity.clear()
    yield
    upload._upload_activity.clear()
    _sessions.clear()


def _make(client, recordings_dir):
    from app.models import get_session
    r = client.post("/api/session", json={"title": "wrap"}, headers={"X-API-Key": "k"})
    assert r.status_code == 200, r.text
    d = r.json()
    pdir = recordings_dir / get_session(d["id"]).dir_name / "Alice"
    pdir.mkdir(parents=True)
    return d, pdir


def _status(client, d, token=None):
    return client.get(f"/api/session/{d['id']}/wrap-up-status",
                      headers={"X-Host-Token": d["host_token"] if token is None else token})


def test_requires_host_token(client, recordings_dir):
    d, _ = _make(client, recordings_dir)
    assert _status(client, d, token="nope").status_code == 403
    assert _status(client, d, token="").status_code == 403


def test_idle_when_nothing_in_flight(client, recordings_dir):
    d, _ = _make(client, recordings_dir)
    body = _status(client, d).json()
    assert body["busy"] is False
    assert body["participants"] == [{"participant": "Alice", "state": "idle"}]


def test_recent_upload_reports_uploading_then_goes_idle(client, recordings_dir):
    d, pdir = _make(client, recordings_dir)
    upload._touch_upload(pdir)
    body = _status(client, d).json()
    assert body["busy"] is True
    assert body["participants"][0]["state"] == "uploading"

    upload._upload_activity[str(pdir)] = time.monotonic() - upload._UPLOAD_ACTIVE_WINDOW_S - 1
    assert _status(client, d).json()["busy"] is False


def test_leftover_chunks_report_processing(client, recordings_dir):
    d, pdir = _make(client, recordings_dir)
    (pdir / "audio_1_chunk_0.part").write_bytes(b"x")
    body = _status(client, d).json()
    assert body["participants"][0]["state"] == "processing"
    assert body["busy"] is True


def test_uploading_outranks_processing(client, recordings_dir):
    d, pdir = _make(client, recordings_dir)
    (pdir / "audio_1_chunk_0.part").write_bytes(b"x")
    upload._touch_upload(pdir)
    assert _status(client, d).json()["participants"][0]["state"] == "uploading"
