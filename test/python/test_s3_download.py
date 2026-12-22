"""app.s3.download_object_to_path: lands in a .part file and is renamed only
when the size matches the bucket's, so a truncated download is never left
under the real name."""
import pytest

from app import s3

KEY = "PodBooth/raw-uploads/sess/Alice/audio_ep1.raw"


class FakeClient:
    def __init__(self, size, write=None, raises=None):
        self.size, self.write, self.raises = size, write, raises
        self.progress = []

    def head_object(self, Bucket, Key):
        return {"ContentLength": self.size}

    def download_fileobj(self, bucket, key, fileobj, Callback=None, Config=None):
        self.target = fileobj.name
        if self.raises:
            fileobj.write(b"half")
            raise self.raises
        data = self.write if self.write is not None else b"x" * self.size
        fileobj.write(data)
        for i in range(0, len(data), 4):
            Callback(min(4, len(data) - i))


@pytest.fixture
def patched(monkeypatch):
    monkeypatch.setattr(s3, "_validate_key", lambda k: None)
    monkeypatch.setattr(s3, "_bucket", lambda: "bkt")

    def use(client):
        monkeypatch.setattr(s3, "get_client", lambda: client)
        return client
    return use


def test_successful_download_is_renamed_into_place_with_progress(patched, tmp_path):
    patched(FakeClient(10))
    seen = []
    dest = tmp_path / "audio_ep1_source.raw"

    assert s3.download_object_to_path(KEY, dest, seen.append) == 10

    assert dest.read_bytes() == b"x" * 10
    assert [p.name for p in tmp_path.iterdir()] == ["audio_ep1_source.raw"]
    assert seen[-1] == pytest.approx(1.0)


def test_size_mismatch_is_rejected_and_leaves_nothing(patched, tmp_path):
    patched(FakeClient(10, write=b"short"))
    dest = tmp_path / "audio_ep1_source.raw"

    with pytest.raises(IOError):
        s3.download_object_to_path(KEY, dest)

    assert list(tmp_path.iterdir()) == []


def test_transfer_error_cleans_up_the_partial_file(patched, tmp_path):
    patched(FakeClient(10, raises=ConnectionError("reset")))
    dest = tmp_path / "audio_ep1_source.raw"

    with pytest.raises(ConnectionError):
        s3.download_object_to_path(KEY, dest)

    assert list(tmp_path.iterdir()) == []


def test_client_config_sets_timeouts_and_adaptive_retries():
    cfg = s3.client_config()
    assert cfg.connect_timeout == 10 and cfg.read_timeout == 60
    assert cfg.retries["mode"] == "adaptive"


def test_download_stages_in_our_own_part_file_not_a_random_one(patched, tmp_path):
    """s3transfer's download_file would stage in "<dest>.part.<random>", which
    the stale-file sweep can't recognise after a kill."""
    client = patched(FakeClient(10))
    dest = tmp_path / "audio_ep1_source.raw"
    s3.download_object_to_path(KEY, dest)
    assert client.target == str(dest) + ".part"
