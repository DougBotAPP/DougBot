"""Unit and integration tests for speech service performance optimizations."""

import http.client
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
import unittest.mock

import server

try:
    import numpy as np
except ImportError:
    np = None


class FakeModels:
    def __init__(self, words="ola mundo"):
        self.words_text = words
        self.samples = range(3 * server.RATE)

    def decode(self, audio):
        return None if audio == b"bad" else self.samples

    def silent(self, samples):
        return False

    def guess(self, samples):
        return {"pt": 0.95, "en": 0.05}

    def words(self, samples):
        return self.words_text


def multipart(fields):
    boundary = "----speech-perf-test"
    body = b""
    for name, value in fields.items():
        if name == "file":
            head = 'Content-Disposition: form-data; name="file"; filename="voice.webm"\r\nContent-Type: audio/webm'
        else:
            head, value = f'Content-Disposition: form-data; name="{name}"', value.encode()
        body += f"--{boundary}\r\n{head}\r\n\r\n".encode() + value + b"\r\n"
    return body + f"--{boundary}--\r\n".encode(), f"multipart/form-data; boundary={boundary}"


@unittest.skipIf(np is None, "needs numpy")
class MicroBatchTests(unittest.TestCase):
    def _long_audio(self, seconds):
        # Constant amplitude cuts every ~15.05 s (low=15 s): 45 s -> 3 chunks, 80 s -> 5 chunks.
        return np.ones(seconds * server.RATE, np.float32) * 0.1

    def test_single_chunk_calls_recognize_directly_without_list(self):
        calls = []

        class Parakeet:
            def recognize(self, item):
                calls.append(type(item))
                return "ola"

        models = server.Models.__new__(server.Models)
        models.parakeet = Parakeet()
        models.batch = 4
        self.assertEqual(models.words(np.ones(5 * server.RATE, np.float32)), "ola")
        self.assertEqual(calls, [np.ndarray])

    def test_multi_chunk_micro_batches_and_joins_in_order(self):
        seen_batches = []

        class Parakeet:
            def recognize(self, item):
                if isinstance(item, list):
                    seen_batches.append(len(item))
                    return [f"chunk-{len(seen_batches)}-{i}" for i in range(len(item))]
                seen_batches.append(1)
                return "tail-chunk"

        models = server.Models.__new__(server.Models)
        models.parakeet = Parakeet()
        models.batch = 4
        samples = self._long_audio(80)
        self.assertEqual(len(server.pieces(samples)), 5)
        text = models.words(samples)
        # 5 chunks with batch=4 -> one batch of 4 + one single chunk of 1
        self.assertEqual(seen_batches, [4, 1])
        self.assertEqual(text, "chunk-1-0 chunk-1-1 chunk-1-2 chunk-1-3 tail-chunk")

    def test_batch_size_one_runs_single_item_mode(self):
        calls = []

        class Parakeet:
            def recognize(self, item):
                calls.append(isinstance(item, list))
                return "part"

        models = server.Models.__new__(server.Models)
        models.parakeet = Parakeet()
        models.batch = 1
        samples = self._long_audio(45)
        self.assertEqual(len(server.pieces(samples)), 3)
        text = models.words(samples)
        self.assertEqual(len(calls), 3)
        self.assertFalse(any(calls))
        self.assertEqual(text, "part part part")

    def test_batch_error_falls_back_gracefully_to_single_item(self):
        calls = []

        class SingleOnlyParakeet:
            def recognize(self, item):
                if isinstance(item, list):
                    calls.append(("batch", len(item)))
                    raise TypeError("batch unsupported")
                calls.append(("single", len(item)))
                return "ok"

        models = server.Models.__new__(server.Models)
        models.parakeet = SingleOnlyParakeet()
        models.batch = 4
        samples = self._long_audio(45)
        self.assertEqual(len(server.pieces(samples)), 3)
        text = models.words(samples)
        self.assertEqual(calls[0], ("batch", 3))
        self.assertEqual([kind for kind, _ in calls[1:]], ["single", "single", "single"])
        self.assertEqual(text, "ok ok ok")

    def test_batch_wrong_shape_falls_back_to_single_item(self):
        calls = []

        class WeirdBatchParakeet:
            def recognize(self, item):
                if isinstance(item, list):
                    calls.append("batch")
                    return "not-a-list"
                calls.append("single")
                return "word"

        models = server.Models.__new__(server.Models)
        models.parakeet = WeirdBatchParakeet()
        models.batch = 2
        samples = self._long_audio(45)
        self.assertEqual(len(server.pieces(samples)), 3)
        text = models.words(samples)
        self.assertEqual(calls, ["batch", "single", "single", "single"])
        self.assertEqual(text, "word word word")


@unittest.skipIf(np is None, "needs numpy")
class StreamableDecodeTests(unittest.TestCase):
    def test_is_streamable_magic_detection(self):
        self.assertTrue(server.is_streamable(b"OggS\x00\x02"))
        self.assertTrue(server.is_streamable(b"\x1aE\xdf\xa3\x9fB"))
        self.assertTrue(server.is_streamable(b"fLaC\x00\x00"))
        self.assertTrue(server.is_streamable(b"RIFF\x24\x00\x00\x00WAVEfmt "))
        self.assertFalse(server.is_streamable(b"RIFF\x24\x00\x00\x00AVI "))
        self.assertFalse(server.is_streamable(b"\x00\x00\x00\x1cftypM4A "))
        self.assertFalse(server.is_streamable(b"short"))
        self.assertFalse(server.is_streamable(b""))

    @unittest.skipIf(shutil.which("ffmpeg") is None, "needs ffmpeg")
    def test_streamable_formats_decode_via_pipe_with_zero_tempfiles(self):
        tone = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"]
        formats = {
            "a.ogg": ["-c:a", "libopus", "-ar", "48000"],
            "a.webm": ["-c:a", "libopus", "-ar", "48000"],
            "a.flac": ["-c:a", "flac", "-ar", "16000"],
            "a.wav": ["-c:a", "pcm_s16le", "-ar", "16000"],
        }
        with tempfile.TemporaryDirectory() as folder:
            payloads = {}
            for name, codec in formats.items():
                path = os.path.join(folder, name)
                subprocess.run([*tone, *codec, path], check=True)
                with open(path, "rb") as f:
                    payloads[name] = f.read()

        with unittest.mock.patch.object(
            server.tempfile, "NamedTemporaryFile", side_effect=AssertionError("tempfile must not be used for pipe:0")
        ):
            for name, raw in payloads.items():
                samples = server.decode(raw)
                self.assertIsNotNone(samples, name)
                self.assertAlmostEqual(len(samples) / server.RATE, 1.0, delta=0.1, msg=name)

    @unittest.skipIf(shutil.which("ffmpeg") is None, "needs ffmpeg")
    def test_mp4_skips_pipe_and_uses_tempfile_directly(self):
        tone = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1"]
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "voice.m4a")
            subprocess.run([*tone, "-c:a", "aac", "-ar", "22050", path], check=True)
            with open(path, "rb") as f:
                m4a = f.read()

        srcs = []
        real_decode = server._ffmpeg_decode

        def spy(src, data=None):
            srcs.append(src)
            return real_decode(src, data)

        with unittest.mock.patch.object(server, "_ffmpeg_decode", side_effect=spy):
            samples = server.decode(m4a)
        self.assertIsNotNone(samples)
        self.assertAlmostEqual(len(samples) / server.RATE, 1.0, delta=0.15)
        self.assertEqual(len(srcs), 1)
        self.assertNotEqual(srcs[0], "pipe:0")

    def test_failed_pipe_falls_back_to_tempfile(self):
        calls = []
        pcm = np.ones(160, np.float32).tobytes()

        def fake_ffmpeg(src, data=None):
            calls.append((src, data is not None))
            if src == "pipe:0":
                return subprocess.CompletedProcess([], 1, b"", b"seek required")
            return subprocess.CompletedProcess([], 0, pcm, b"")

        with unittest.mock.patch.object(server, "_ffmpeg_decode", side_effect=fake_ffmpeg):
            samples = server.decode(b"OggSfake-stream")
        self.assertEqual(calls[0], ("pipe:0", True))
        self.assertEqual(len(calls), 2)
        self.assertNotEqual(calls[1][0], "pipe:0")
        self.assertEqual(len(samples), 160)

    def test_pipe_timeout_returns_none_without_second_try(self):
        calls = []

        def fake_ffmpeg(src, data=None):
            calls.append(src)
            return None

        with unittest.mock.patch.object(server, "_ffmpeg_decode", side_effect=fake_ffmpeg):
            self.assertIsNone(server.decode(b"OggSfake-timeout"))
        self.assertEqual(calls, ["pipe:0"])


@unittest.skipIf(np is None, "needs numpy")
class ParallelLoadTests(unittest.TestCase):
    def test_parakeet_and_whisper_load_and_warmup_in_parallel(self):
        barrier = threading.Barrier(2, timeout=2.0)
        events = []
        lock = threading.Lock()

        def record(name):
            with lock:
                events.append((name, threading.get_ident()))

        class FakeSessionOptions:
            def add_session_config_entry(self, key, val):
                pass

        class FakeSession:
            def __init__(self, path, opts, providers=None):
                self.path = path
                if "encoder" in path:
                    record("whisper_load")
                    barrier.wait()

            def run(self, names, feeds):
                if "input_features" in feeds:
                    return [np.zeros((1, 1500, 384), np.float32)]
                logits = np.zeros((1, 1, 51865), np.float32)
                logits[0, 0, 50260] = 5.0
                record("whisper_warmup")
                return [logits]

        class FakeParakeet:
            def recognize(self, samples):
                record("parakeet_warmup")
                return ""

        fake_onnx_asr = types.ModuleType("onnx_asr")

        def load_model(*args, **kwargs):
            record("parakeet_load")
            barrier.wait()
            return FakeParakeet()

        fake_onnx_asr.load_model = load_model

        fake_preproc_pkg = types.ModuleType("onnx_asr.preprocessors")
        fake_preproc_mod = types.ModuleType("onnx_asr.preprocessors.numpy_preprocessor")

        class FakeWhisperPreprocessor:
            def __init__(self, kind):
                self.kind = kind

            def __call__(self, clip, lens):
                return np.zeros((1, 80, 3000), np.float32), lens

        fake_preproc_mod.WhisperPreprocessorNumpy = FakeWhisperPreprocessor

        fake_ort = types.ModuleType("onnxruntime")
        fake_ort.SessionOptions = FakeSessionOptions
        fake_ort.InferenceSession = FakeSession

        with tempfile.TemporaryDirectory() as folder:
            os.makedirs(os.path.join(folder, "whisper"), exist_ok=True)
            tokens = {
                "<|startoftranscript|>": 50258,
                "<|en|>": 50259,
                "<|pt|>": 50260,
                "<|translate|>": 50358,
            }
            with open(os.path.join(folder, "whisper", "added_tokens.json"), "w", encoding="utf-8") as f:
                json.dump(tokens, f)

            modules = {
                "onnx_asr": fake_onnx_asr,
                "onnx_asr.preprocessors": fake_preproc_pkg,
                "onnx_asr.preprocessors.numpy_preprocessor": fake_preproc_mod,
                "onnxruntime": fake_ort,
            }
            with (
                unittest.mock.patch.dict(sys.modules, modules),
                unittest.mock.patch.object(server, "MODELS", folder),
            ):
                models = server.Models(2)

        by_name = dict(events)
        self.assertEqual(set(by_name), {"parakeet_load", "whisper_load", "parakeet_warmup", "whisper_warmup"})
        self.assertNotEqual(by_name["parakeet_load"], by_name["whisper_load"])
        self.assertEqual(models.codes, ["en", "pt"])


class Http11Tests(unittest.TestCase):
    def setUp(self):
        self.logged = []
        self._patch = unittest.mock.patch.object(server, "log", lambda **fields: self.logged.append(fields))
        self._patch.start()
        self.addCleanup(self._patch.stop)
        self.speech = server.Speech(FakeModels(), server.Gate(2, 4, 3.0), 0.7, key="secret")
        self.httpd = server.SpeechHTTPServer(("127.0.0.1", 0), server.Handler)
        self.httpd.speech = self.speech
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.host, self.port = self.httpd.server_address

    def test_protocol_version_and_daemon_threads(self):
        self.assertEqual(server.Handler.protocol_version, "HTTP/1.1")
        self.assertTrue(server.Handler.disable_nagle_algorithm)
        self.assertTrue(server.SpeechHTTPServer.daemon_threads)

    def test_keep_alive_reuses_same_tcp_socket_with_accurate_content_length(self):
        conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
        self.addCleanup(conn.close)

        conn.request("GET", "/health")
        r1 = conn.getresponse()
        b1 = r1.read()
        sock1 = conn.sock.getsockname()
        self.assertEqual(r1.version, 11)
        self.assertEqual(r1.status, 200)
        self.assertEqual(int(r1.getheader("Content-Length")), len(b1))

        conn.request("POST", "/v1/warm", headers={"Authorization": "Bearer secret", "Content-Length": "0"})
        r2 = conn.getresponse()
        b2 = r2.read()
        sock2 = conn.sock.getsockname()
        self.assertEqual(r2.status, 204)
        self.assertEqual(b2, b"")
        self.assertEqual(sock1, sock2)

        body, ctype = multipart({"file": b"\x00\x01audio", "response_format": "json"})
        conn.request(
            "POST",
            "/v1/audio/transcriptions",
            body=body,
            headers={"Authorization": "Bearer secret", "Content-Type": ctype, "Content-Length": str(len(body))},
        )
        r3 = conn.getresponse()
        b3 = r3.read()
        sock3 = conn.sock.getsockname()
        self.assertEqual(r3.status, 200)
        self.assertEqual(json.loads(b3), {"text": "ola mundo"})
        self.assertEqual(int(r3.getheader("Content-Length")), len(b3))
        self.assertEqual(sock1, sock3)

    def test_unread_early_rejected_posts_send_connection_close(self):
        cases = [
            ("POST", "/unknown", {"Content-Length": "10"}, 404),
            ("POST", "/v1/audio/transcriptions", {"Authorization": "Bearer wrong", "Content-Length": "10"}, 401),
            ("POST", "/v1/audio/transcriptions", {"Authorization": "Bearer secret"}, 411),
            (
                "POST",
                "/v1/audio/transcriptions",
                {"Authorization": "Bearer secret", "Content-Length": str(server.MAX_BODY + 1)},
                413,
            ),
        ]
        for method, path, headers, expected_status in cases:
            conn = http.client.HTTPConnection(self.host, self.port, timeout=5)
            try:
                conn.putrequest(method, path)
                for k, v in headers.items():
                    conn.putheader(k, v)
                conn.endheaders()
                res = conn.getresponse()
                data = res.read()
                self.assertEqual(res.status, expected_status, path)
                self.assertEqual(res.getheader("Connection"), "close", (path, expected_status))
                self.assertEqual(int(res.getheader("Content-Length")), len(data))
                self.assertTrue(res.will_close)
            finally:
                conn.close()


if __name__ == "__main__":
    unittest.main()
