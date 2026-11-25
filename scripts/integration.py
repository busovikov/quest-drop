#!/usr/bin/env python3
"""Real TCP integration checks; no third-party Python packages required."""
import concurrent.futures
import http.client
import json
import os
import pathlib
import shutil
import socket
import ssl
import subprocess
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class StreamingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.fixture = pathlib.Path(cls.temp.name) / "big sample.mp4"
        cls.payload = bytes(range(256)) * 8192
        cls.fixture.write_bytes(cls.payload)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
            with socket.socket() as tls_sock:
                tls_sock.bind(("127.0.0.1", 0))
                cls.tls_port = tls_sock.getsockname()[1]
        cls.tls_folder = pathlib.Path(cls.temp.name) / "tls"
        cls.web_root = pathlib.Path(cls.temp.name) / "Web"
        shutil.copytree(ROOT / "Sources/QuestDropCore/Web", cls.web_root)
        cls.origin = f"http://127.0.0.1:{cls.port}"
        cls.process = subprocess.Popen(
            [str(ROOT / ".build/debug/QuestDrop"), "--test-server", str(cls.fixture), str(cls.port),
             "--tls", str(cls.tls_port), str(cls.tls_folder), "--web-root", str(cls.web_root)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        info = json.loads(cls.process.stdout.readline())
        cls.code = info["code"]
        cls.tls_context = ssl.create_default_context(cafile=str(cls.tls_folder / "certificate.pem"))
        status, headers, _ = cls.request("POST", "/api/pair", {"code": cls.code, "name": "Test Quest"})
        assert status == 200, status
        cls.cookie = headers["set-cookie"].split(";")[0]
        status, _, body = cls.request("POST", "/api/sync", {}, cookie=cls.cookie)
        cls.state = json.loads(body)
        cls.video = cls.state["media"]["url"]
        cls.device = cls.state["device"]["id"]

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        cls.process.communicate(timeout=10)
        cls.temp.cleanup()

    @classmethod
    def request(cls, method, path, body=None, cookie=None, headers=None, secure=False):
        connection = (http.client.HTTPSConnection("127.0.0.1", cls.tls_port, timeout=10, context=cls.tls_context)
                      if secure else http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10))
        origin = f"https://127.0.0.1:{cls.tls_port}" if secure else cls.origin
        merged = {"Origin": origin, "Content-Type": "application/json"}
        if cookie: merged["Cookie"] = cookie
        if headers: merged.update(headers)
        connection.request(method, path, body=None if body is None else json.dumps(body), headers=merged)
        response = connection.getresponse()
        data = response.read()
        result = response.status, dict(response.getheaders()), data
        connection.close()
        return result[0], {k.lower(): v for k, v in result[1].items()}, result[2]

    @classmethod
    def command(cls, **values):
        cls.process.stdin.write(json.dumps(values) + "\n")
        cls.process.stdin.flush()
        time.sleep(0.08)

    def test_diagnostics_are_local_bounded_and_match_media_revision(self):
        revision = self.state['revision']
        report = {'bufferSec': 0.2, 'downloadMbps': 180, 'stalls': 3,
                  'verdict': 'Test', 'paused': False, 'untrustedPath': '/private/file'}
        self.request('POST', '/api/sync', {'revision': revision, 'diagnostics': report, 'lastCommand': 0}, cookie=self.cookie)
        code, _, body = self.request('GET', '/api/diagnostics')
        self.assertEqual(code, 200)
        receiver = next(r for r in json.loads(body)['receivers'] if r['id'] == self.device)
        self.assertEqual(receiver['measurements']['bufferSec'], 0.2)
        self.assertNotIn('untrustedPath', receiver['measurements'])
        self.assertNotIn(self.cookie.split('=', 1)[1], body.decode())
        self.request('POST', '/api/sync', {'revision': revision + 100, 'diagnostics': {'bufferSec': 100}}, cookie=self.cookie)
        _, _, body = self.request('GET', '/api/diagnostics')
        receiver = next(r for r in json.loads(body)['receivers'] if r['id'] == self.device)
        self.assertEqual(receiver['measurements']['bufferSec'], 0.2)
        self.assertEqual(self.request('POST', '/api/diagnostics', {})[0], 405)

    def test_assets(self):
        for path, kind in [("/", "text/html"), ("/app.js", "text/javascript"), ("/style.css", "text/css")]:
            code, headers, data = self.request("GET", path)
            self.assertEqual(code, 200)
            self.assertIn(kind, headers["content-type"])
            self.assertGreater(len(data), 500)

    def test_player_identity_repeated_send_and_independent_controls(self):
        _, headers, _ = self.request('POST', '/api/pair', {'code': self.code, 'name': 'Control tests'})
        cookie = headers['set-cookie'].split(';')[0]
        def sync(**values):
            return json.loads(self.request('POST', '/api/sync', values, cookie=cookie)[2])
        state = sync()
        device = state['device']['id']
        identity = dict(protocol=2, sessionID=state['sessionID'], revision=state['revision'], mediaID=state['media']['id'])
        sync(**identity, status='playing', position=45, duration=120, lastCommand=0)
        self.command(action='send', device=device)
        resent = sync()
        self.assertEqual(resent['revision'], state['revision'])
        self.assertEqual(resent['resumeAt'], 45)
        self.command(action='select', path=str(self.fixture))
        self.command(action='send', device=device)
        self.assertEqual(sync()['media']['id'], state['media']['id'])
        self.command(action='seek', device=device, position=10, relative=True)
        self.command(action='seek', device=device, position=10, relative=True)
        self.command(action='pause', device=device)
        pending = sync()
        self.assertEqual(pending['playback']['seek']['position'], 65)
        self.assertTrue(pending['playback']['paused'])
        seek_id = pending['playback']['seek']['id']
        # Receiving commands isn't the same as having applied a deferred seek.
        waiting = sync(**identity, lastCommand=pending['command']['id'], status='seeking', position=45)
        self.assertEqual(waiting['playback']['seek']['id'], seek_id)
        applied = sync(**identity, lastCommand=pending['command']['id'], seekAppliedID=seek_id, position=65, status='paused')
        self.assertIsNone(applied['playback']['seek'])
        self.assertEqual(applied['resumeAt'], 65)
        stale = {**identity, 'sessionID': 'old-boot'}
        self.assertEqual(sync(**stale, position=999, status='error')['resumeAt'], 65)
        stale = {**identity, 'mediaID': 'old-file'}
        self.assertEqual(sync(**stale, position=888)['resumeAt'], 65)
        # Swap files while an old seek and pause are pending.
        self.command(action='seek', device=device, position=99)
        other = pathlib.Path(self.temp.name) / 'switch-control.mp4'
        other.write_bytes(b'next file')
        self.command(action='select', path=str(other))
        self.command(action='send', device=device)
        switched = sync(**identity, position=110, status='ended')
        self.assertNotEqual(switched['media']['id'], state['media']['id'])
        self.assertGreater(switched['revision'], state['revision'])
        self.assertEqual(switched['resumeAt'], 0)
        self.assertFalse(switched['playback']['paused'])
        self.assertIsNone(switched['playback']['seek'])
        self.command(action='forget', device=device)
        self.command(action='select', path=str(self.fixture))

    def test_disconnect_during_transfer_does_not_leak_or_reuse_live_socket(self):
        for _ in range(20):
            client = socket.create_connection(('127.0.0.1', self.port), timeout=3)
            request = f'GET {self.video} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nCookie: {self.cookie}\r\n\r\n'
            client.sendall(request.encode()); client.recv(256); client.close()
        code, _, data = self.request('GET', self.video, cookie=self.cookie, headers={'Range':'bytes=12345-54321'})
        self.assertEqual(code,206); self.assertEqual(data,self.payload[12345:54322])

    def test_auth_and_cross_origin(self):
        self.assertEqual(self.request("GET", self.video)[0], 401)
        self.assertEqual(self.request("POST", "/api/pair", {"code": "wrong"})[0], 403)
        self.assertEqual(self.request("POST", "/api/sync", {}, cookie=self.cookie,
                                      headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.request("GET", "/", headers={"Host": f"evil.example:{self.port}"})[0], 403)
        self.assertEqual(self.request("GET", self.video, cookie=self.cookie,
                                      headers={"Sec-Fetch-Site": "cross-site"})[0], 403)

    def test_full_video_and_head(self):
        code, headers, data = self.request("GET", self.video, cookie=self.cookie)
        self.assertEqual(code, 200); self.assertEqual(data, self.payload)
        self.assertEqual(headers["accept-ranges"], "bytes")
        code, headers, data = self.request("HEAD", self.video, cookie=self.cookie)
        self.assertEqual(code, 200); self.assertEqual(data, b"")
        self.assertEqual(int(headers["content-length"]), len(self.payload))

    def test_https_stream_with_verified_certificate(self):
        code, headers, data = self.request("GET", self.video, cookie=self.cookie, secure=True,
                                           headers={"Range": "bytes=100000-199999"})
        self.assertEqual(code, 206)
        self.assertEqual(data, self.payload[100000:200000])
        self.assertEqual(headers["content-range"], f"bytes 100000-199999/{len(self.payload)}")

    def test_https_player_and_origin(self):
        code, _, source = self.request("GET", "/vr.js", secure=True)
        self.assertEqual(code, 200)
        self.assertIn(b"XRMediaBinding", source)
        code, _, data = self.request("POST", "/api/sync", {}, cookie=self.cookie, secure=True)
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(data)["secureURL"], f"https://127.0.0.1:{self.tls_port}/")
        self.assertEqual(self.request("POST", "/api/sync", {}, cookie=self.cookie, secure=True,
                                     headers={"Origin": self.origin})[0], 403)

    def test_seek_ranges(self):
        for header, expected in [("bytes=0-1023", self.payload[:1024]),
                                  ("bytes=1000000-1000999", self.payload[1000000:1001000]),
                                  ("bytes=-128", self.payload[-128:]),
                                  (f"bytes={len(self.payload)-100}-", self.payload[-100:]),
                                  (f"bytes={len(self.payload)-10}-99999999", self.payload[-10:])]:
            code, headers, data = self.request("GET", self.video, cookie=self.cookie, headers={"Range": header})
            self.assertEqual(code, 206, header); self.assertEqual(data, expected)
            self.assertEqual(int(headers["content-length"]), len(expected))
            self.assertIn("content-range", headers)

    def test_invalid_range(self):
        for header in ["bytes=9999999999-", "bytes=10-5", "bytes=-0"]:
            code, headers, _ = self.request("GET", self.video, cookie=self.cookie, headers={"Range": header})
            self.assertEqual(code, 416)
            self.assertEqual(headers["content-range"], f"bytes */{len(self.payload)}")

    def test_multiple_ranges_fall_back_to_full_response(self):
        code, _, data = self.request("GET", self.video, cookie=self.cookie, headers={"Range": "bytes=0-1,5-6"})
        self.assertEqual(code, 200); self.assertEqual(data, self.payload)

    def test_parallel_seeks(self):
        def fetch(i):
            start = i * 16000
            code, _, data = self.request("GET", self.video, cookie=self.cookie, headers={"Range": f"bytes={start}-{start+7999}"})
            return code == 206 and data == self.payload[start:start+8000]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            self.assertTrue(all(pool.map(fetch, range(18))))

    def test_path_traversal(self):
        for path in ["/video/../../etc/passwd", "/video/%2e%2e/secret", "/etc/passwd"]:
            self.assertEqual(self.request("GET", path, cookie=self.cookie)[0], 404)

    def test_reconnect_and_status(self):
        status, _, body = self.request("POST", "/api/sync", {"revision": self.state["revision"], "status": "playing", "position": 42.5, "duration": 120}, cookie=self.cookie)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["device"]["id"], self.device)
        self.assertEqual(json.loads(body)["resumeAt"], 42.5)

    def test_remote_controls(self):
        for action in ["pause", "play", "seek"]:
            self.command(action=action, device=self.device, position=73)
            code, _, body = self.request("POST", "/api/sync", {}, cookie=self.cookie)
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(body)["command"]["action"], action)
            if action == 'seek': self.assertEqual(json.loads(body)["command"]["position"], 73)

    def test_z_switch_stop_and_revoke(self):
        other_file = pathlib.Path(self.temp.name) / "next_180_sbs.mp4"
        other_file.write_bytes(b"another video" * 100)
        self.command(action="select", path=str(other_file))
        # Selecting a new local file does not interrupt the current receiver.
        self.assertEqual(self.request("GET", self.video, cookie=self.cookie)[0], 200)
        self.command(action="send", device=self.device, projection="vr180", stereo="sbs")
        _, _, body = self.request("POST", "/api/sync", {}, cookie=self.cookie)
        state = json.loads(body)
        self.assertEqual(state["media"]["projection"], "vr180")
        self.assertEqual(state["media"]["stereo"], "sbs")
        self.assertNotEqual(state["media"]["url"], self.video)
        self.assertEqual(self.request("GET", self.video, cookie=self.cookie)[0], 404)
        self.assertEqual(self.request("GET", state["media"]["url"], cookie=self.cookie)[2], other_file.read_bytes())
        self.command(action="stop", device=self.device)
        _, _, body = self.request("POST", "/api/sync", {}, cookie=self.cookie)
        self.assertIsNone(json.loads(body)["media"])
        self.assertEqual(self.request("GET", state["media"]["url"], cookie=self.cookie)[0], 404)
        self.command(action="forget", device=self.device)
        self.assertEqual(self.request("POST", "/api/sync", {}, cookie=self.cookie)[0], 401)

    def test_web_hot_update_keeps_process_auth_media_and_old_generation(self):
        pid = self.process.pid
        code, _, body = self.request("GET", "/api/web-version")
        self.assertEqual(code, 200)
        old_version = json.loads(body)["version"]
        _, _, old_js = self.request("GET", f"/app.js?v={old_version}")
        path = self.web_root / "app.js"
        modified = old_js + b"\n// integration-hot-update\n"
        staged = path.with_suffix(".staged")
        staged.write_bytes(modified)
        os.replace(staged, path)
        new_version = old_version
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            _, _, body = self.request("GET", "/api/web-version")
            new_version = json.loads(body)["version"]
            if new_version != old_version: break
            time.sleep(0.2)
        self.assertNotEqual(new_version, old_version)
        self.assertIsNone(self.process.poll())
        self.assertEqual(self.process.pid, pid)
        _, headers, page = self.request("GET", "/")
        self.assertEqual(headers["x-questdrop-web-version"], new_version)
        self.assertIn(f'content="{new_version}"'.encode(), page)
        for filename in ["hot.js", "app.js", "vr.js", "style.css"]:
            self.assertIn(f'/{filename}?v={new_version}'.encode(), page)
        self.assertEqual(self.request("GET", f"/app.js?v={old_version}")[2], old_js)
        self.assertEqual(self.request("GET", f"/app.js?v={new_version}")[2], modified)
        self.assertEqual(self.request("GET", "/app.js?v=unknown")[0], 409)
        self.assertEqual(self.request("GET", "/hot.js")[0], 200)
        code, _, state = self.request("POST", "/api/sync", {}, cookie=self.cookie)
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(state)["device"]["id"], self.device)
        self.assertEqual(json.loads(state)["media"]["url"], self.video)
        self.assertEqual(self.request("GET", self.video, cookie=self.cookie, headers={"Range": "bytes=0-99"})[2], self.payload[:100])
        # A temporarily truncated file must not replace the working page.
        path.write_bytes(b"")
        _, _, body = self.request("GET", "/api/web-version")
        self.assertEqual(json.loads(body)["version"], new_version)
        path.write_bytes(modified)


if __name__ == "__main__":
    unittest.main(verbosity=2)
