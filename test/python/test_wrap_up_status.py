"""Host-only /wrap-up-status: who is mid-upload or still processing, so the
End Session buttons can warn before ending."""
import re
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
    (pdir / "audio_1_chunk_000000.raw").write_bytes(b"x")
    body = _status(client, d).json()
    assert body["participants"][0]["state"] == "processing"
    assert body["busy"] is True


def test_uploading_outranks_processing(client, recordings_dir):
    d, pdir = _make(client, recordings_dir)
    (pdir / "audio_1_chunk_000000.raw").write_bytes(b"x")
    upload._touch_upload(pdir)
    assert _status(client, d).json()["participants"][0]["state"] == "uploading"


# ── Guest-reported progress (POST /api/upload/progress) ─────────────────────

def _joined(d, name="Alice", identity="alice-id"):
    from app.models import get_session
    s = get_session(d["id"])
    s.participants[name] = "2026-01-01T00:00:00"
    s.identities[identity] = name
    return s


@pytest.fixture
def full_client():
    api = FastAPI()
    api.include_router(sessions.router)
    api.include_router(upload.router)
    return TestClient(api, follow_redirects=False)


def _report(c, d, state, **kw):
    return c.post("/api/upload/progress", json={
        "session_id": d["id"], "participant": "Alice", "identity": "alice-id",
        "state": state, "fraction": 0.4, "bytes_done": 40, "bytes_total": 100, **kw})


def test_reported_progress_shows_fraction(full_client, recordings_dir):
    d, _ = _make(full_client, recordings_dir)
    _joined(d)
    assert _report(full_client, d, "uploading").status_code == 200
    row = _status(full_client, d).json()["participants"][0]
    assert row["state"] == "uploading" and row["fraction"] == 0.4 and row["bytes_total"] == 100


def test_reported_done_goes_idle(full_client, recordings_dir):
    d, _ = _make(full_client, recordings_dir)
    _joined(d)
    _report(full_client, d, "uploading")
    _report(full_client, d, "idle")
    assert _status(full_client, d).json()["busy"] is False


def test_silent_after_uploading_is_stalled(full_client, recordings_dir):
    d, pdir = _make(full_client, recordings_dir)
    _joined(d)
    _report(full_client, d, "uploading")
    upload._client_upload_state[str(pdir)]["seen"] -= upload._CLIENT_HEARTBEAT_STALE_S + 1
    body = _status(full_client, d).json()
    assert body["participants"][0]["state"] == "stalled"
    assert body["busy"] is True


def test_reported_error_is_failed(full_client, recordings_dir):
    d, _ = _make(full_client, recordings_dir)
    _joined(d)
    _report(full_client, d, "error")
    assert _status(full_client, d).json()["participants"][0]["state"] == "failed"


def test_progress_rejects_strangers_and_bad_state(full_client, recordings_dir):
    d, _ = _make(full_client, recordings_dir)
    _joined(d)
    assert _report(full_client, d, "uploading", identity="someone-else").status_code == 403
    assert _report(full_client, d, "bogus").status_code == 400


# ── Re-opening the post-end upload window ───────────────────────────────────

def test_reopen_requires_host_and_ended_session(full_client, recordings_dir):
    d, _ = _make(full_client, recordings_dir)
    url = f"/api/session/{d['id']}/reopen-uploads"
    assert full_client.post(url, json={"host_token": d["host_token"]}).status_code == 409  # not ended
    full_client.post(f"/api/session/{d['id']}/end", json={"host_token": d["host_token"]})
    assert full_client.post(url, json={"host_token": "bad"}).status_code == 403
    assert full_client.post(url, json={"host_token": d["host_token"]}).status_code == 200


def test_reopen_restarts_expired_grace_window(full_client, recordings_dir):
    from datetime import datetime, timedelta
    d, _ = _make(full_client, recordings_dir)
    session = _joined(d)
    full_client.post(f"/api/session/{d['id']}/end", json={"host_token": d["host_token"]})
    session.ended_at = (datetime.now() - upload._POST_END_UPLOAD_GRACE - timedelta(minutes=5)).isoformat()

    from fastapi import HTTPException
    with pytest.raises(HTTPException) as e:
        upload._require_joined_participant(session, "Alice", "alice-id")
    assert e.value.status_code == 403

    full_client.post(f"/api/session/{d['id']}/reopen-uploads", json={"host_token": d["host_token"]})
    upload._require_joined_participant(session, "Alice", "alice-id")  # now allowed
    assert _status(full_client, d).json()["uploads_open"] is True

def test_heartbeat_alone_lists_a_guest_with_no_chunks_yet(full_client, recordings_dir):
    from app.models import get_session
    d, _ = _make(full_client, recordings_dir)
    _joined(d, name="Gus", identity="gus-id")
    assert _report(full_client, d, "uploading", participant="Gus", identity="gus-id").status_code == 200
    rows = {p["participant"]: p["state"] for p in _status(full_client, d).json()["participants"]}
    assert rows["Gus"] == "uploading"
    assert (recordings_dir / get_session(d["id"]).dir_name / "Gus" / ".identity").read_text() == "gus-id"


def test_idle_report_does_not_create_a_directory(full_client, recordings_dir):
    from app.models import get_session
    d, _ = _make(full_client, recordings_dir)
    _joined(d, name="Gus", identity="gus-id")
    _report(full_client, d, "idle", participant="Gus", identity="gus-id")
    assert not (recordings_dir / get_session(d["id"]).dir_name / "Gus").exists()


# ── Dashboard rendering of an ended session ─────────────────────────────────

def _dashboard_card(full_client, d):
    """The class list and HTML of the session's card on the real dashboard."""
    from app.routers import dashboard
    full_client.app.include_router(dashboard.router)
    full_client.post(f"/api/session/{d['id']}/end", json={"host_token": d["host_token"]})
    r = full_client.get("/dashboard")
    assert r.status_code == 200
    classes = re.search(r'<div class="(session-card[^"]*)"\s+id="card-' + re.escape(d["id"]), r.text).group(1)
    return classes.split(), r.text


def test_dashboard_renders_upload_known_only_from_chunk_activity(full_client, recordings_dir):
    d, pdir = _make(full_client, recordings_dir)
    upload._touch_upload(pdir)  # no heartbeat, so the row has no "fraction" key
    classes, html = _dashboard_card(full_client, d)
    assert "wrapping" in classes and ">Uploading<" in html


@pytest.mark.parametrize("state", ["stalled", "failed"])
def test_dashboard_does_not_lock_files_for_an_upload_that_stopped(full_client, recordings_dir, state):
    d, pdir = _make(full_client, recordings_dir)
    _joined(d)
    _report(full_client, d, "error" if state == "failed" else "uploading")
    if state == "stalled":
        upload._client_upload_state[str(pdir)]["seen"] -= upload._CLIENT_HEARTBEAT_STALE_S + 1
    classes, html = _dashboard_card(full_client, d)
    assert "wrapping" not in classes and "unfinished" in classes
    assert "other files are available" in html
