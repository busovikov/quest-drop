#!/usr/bin/env python3
"""Real TCP integration checks; no third-party Python packages required."""
import concurrent.futures
from contextlib import closing
import http.client
import json
import os
import pathlib
import random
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
        pointer_sample = 'XRAY [250,"quad","main",6,-1,290,[],[],null]'
        report = {'bufferSec': 0.2, 'downloadMbps': 180, 'stalls': 3,
                  'verdict': pointer_sample + '\n' + 'Test ' * 200, 'paused': False, 'untrustedPath': '/private/file'}
        self.request('POST', '/api/sync', {'revision': revision, 'diagnostics': report, 'lastCommand': 0}, cookie=self.cookie)
        code, _, body = self.request('GET', '/api/diagnostics')
        self.assertEqual(code, 200)
        receiver = next(r for r in json.loads(body)['receivers'] if r['id'] == self.device)
        self.assertEqual(receiver['measurements']['bufferSec'], 0.2)
        self.assertEqual(receiver['measurements']['verdict'].splitlines()[0], pointer_sample)
        self.assertLessEqual(len(receiver['measurements']['verdict']), 600)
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

    def test_external_subtitles_keep_media_identity_and_assignment(self):
        _, headers, _ = self.request('POST', '/api/pair', {'code': self.code, 'name': 'Subtitles'})
        cookie = headers['set-cookie'].split(';')[0]
        def sync(**values):
            return json.loads(self.request('POST', '/api/sync', values, cookie=cookie)[2])
        device = sync()['device']['id']
        movie = pathlib.Path(self.temp.name) / 'with sidecar.mp4'
        movie.write_bytes(b'fixture')
        movie.with_suffix('.srt').write_text(
            '1\r\n00:00:01,000 --> 00:00:03,000\r\n<i>Привет</i> & <script>\r\n', encoding='utf-8-sig')
        selected = movie.with_name('explicit.srt')
        selected.write_text('1\n00:00:02,000 --> 00:00:03,000\nReplacement\n', encoding='utf-16')
        try:
            self.command(action='select', path=str(movie))
            self.command(action='send', device=device)
            state = sync()
            media_id, revision = state['media']['id'], state['revision']
            caption = state['media']['subtitles'][0]['url']
            self.assertEqual(self.request('GET', caption)[0], 401)
            self.assertEqual(self.request('GET', caption, cookie=self.cookie)[0], 404)
            status, headers, contents = self.request('GET', caption, cookie=cookie)
            self.assertEqual(status, 200)
            self.assertIn('text/vtt', headers['content-type'])
            self.assertIn('00:00:01.000 --> 00:00:03.000\n<i>Привет</i> &amp; &lt;script&gt;', contents.decode())
            self.assertEqual(self.request('HEAD', caption, cookie=cookie)[2], b'')
            sync(protocol=2, sessionID=state['sessionID'], revision=revision, mediaID=media_id,
                 status='paused', position=42, duration=120, lastCommand=state['command']['id'])
            self.command(action='select', path=str(movie), subtitlePath=str(selected))
            self.assertEqual(sync()['media']['subtitles'][0]['url'], caption)
            self.command(action='send', device=device)
            resent = sync()
            self.assertEqual((resent['media']['id'], resent['revision'], resent['resumeAt']), (media_id, revision, 42))
            self.assertTrue(resent['playback']['paused'])
            new_caption = resent['media']['subtitles'][0]['url']
            self.assertIn(b'Replacement', self.request('GET', new_caption, cookie=cookie)[2])
            self.assertEqual(self.request('GET', caption, cookie=cookie)[0], 404)
            self.command(action='stop', device=device)
            self.assertEqual(self.request('GET', new_caption, cookie=cookie)[0], 404)
        finally:
            self.command(action='forget', device=device)
            self.command(action='select', path=str(self.fixture))

    def test_https_stream_with_verified_certificate(self):
        code, headers, data = self.request("GET", self.video, cookie=self.cookie, secure=True,
                                           headers={"Range": "bytes=100000-199999"})
        self.assertEqual(code, 206)
        self.assertEqual(data, self.payload[100000:200000])
        self.assertEqual(headers["content-range"], f"bytes 100000-199999/{len(self.payload)}")

    def test_https_relay_checks_the_tcp_peer_for_local_diagnostics(self):
        # A UDP connect selects the local address without sending a packet.
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            try:
                route.connect(("192.0.2.1", 9))
            except OSError:
                self.skipTest("no LAN IPv4 address")
            lan = route.getsockname()[0]
        if lan.startswith("127."):
            self.skipTest("no LAN IPv4 address")
        self.assertEqual(self.request("GET", "/api/diagnostics", secure=True)[0], 200)
        with closing(http.client.HTTPSConnection("127.0.0.1", self.tls_port, timeout=5,
                                                 context=self.tls_context)) as conn:
            conn._create_connection = lambda _address, *args: socket.create_connection((lan, self.tls_port), *args)
            conn.request("GET", "/api/diagnostics", headers={"X-Forwarded-For": "127.0.0.1"})
            self.assertEqual(conn.getresponse().status, 403)

    def test_https_refills_video_while_controls_and_another_range_are_served(self):
        movie = pathlib.Path(self.temp.name) / "refill.mp4"
        payload = random.Random(2026).randbytes(7 * 1024 * 1024 + 153)
        movie.write_bytes(payload)
        origin = f"https://127.0.0.1:{self.tls_port}"
        self.command(action="select", path=str(movie))
        device = None
        try:
            code, headers, _ = self.request("POST", "/api/pair",
                {"code": self.code, "name": "Slow HTTPS receiver"}, secure=True)
            self.assertEqual(code, 200)
            cookie = headers["set-cookie"].split(";")[0]
            state = json.loads(self.request("POST", "/api/sync", {}, cookie=cookie, secure=True)[2])
            device = state["device"]["id"]
            url = state["media"]["url"]
            offset = 91317
            with closing(http.client.HTTPSConnection("127.0.0.1", self.tls_port, timeout=10,
                                                     context=self.tls_context)) as conn:
                conn.request("GET", url, headers={"Origin": origin, "Cookie": cookie, "Range": f"bytes={offset}-"})
                with conn.getresponse() as response:
                    self.assertEqual(response.status, 206)
                    result = bytearray()
                    for _ in range(11):
                        result.extend(response.read(64 * 1024))
                        time.sleep(0.01)
                    self.command(action="seek", device=device, position=27)
                    code, _, reply = self.request("POST", "/api/sync", {}, cookie=cookie, secure=True)
                    self.assertEqual(code, 200)
                    self.assertEqual(json.loads(reply)["playback"]["seek"]["position"], 27)
                    start = 3 * 1024 * 1024 + 25
                    code, _, data = self.request("GET", url, cookie=cookie, secure=True,
                                                headers={"Range": f"bytes={start}-{start+8191}"})
                    self.assertEqual(code, 206)
                    self.assertEqual(data, payload[start:start+8192])
                    while chunk := response.read(73 * 1024):
                        result.extend(chunk)
                    self.assertEqual(result, payload[offset:])
        finally:
            if device is not None:
                self.command(action="forget", device=device)
            self.command(action="select", path=str(self.fixture))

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


class TrustedTLSTests(unittest.TestCase):
    def test_configured_hostname_serves_tls_chain_and_rejects_unrelated_hosts(self):
        hostname = "quest.example.test"
        with tempfile.TemporaryDirectory() as temp:
            folder = pathlib.Path(temp)
            (folder / "hostname").write_text(hostname)
            (folder / "password").write_text("test-password")
            (folder / "sample.mp4").write_bytes(b"synthetic media")
            (folder / "root.conf").write_text(
                "[req]\ndistinguished_name=subject\nprompt=no\nx509_extensions=root\n"
                "[subject]\nCN=Test Root\n"
                "[root]\nbasicConstraints=critical,CA:TRUE,pathlen:1\n"
                "keyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n"
            )
            (folder / "intermediate.ext").write_text(
                "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
                "subjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid:always\n"
            )
            (folder / "leaf.ext").write_text(
                f"subjectAltName=DNS:{hostname}\nextendedKeyUsage=serverAuth\n"
                "authorityKeyIdentifier=keyid:always\n"
            )

            def openssl(*args):
                subprocess.run(["/usr/bin/openssl", *args], cwd=folder, check=True, capture_output=True)

            openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-config", "root.conf",
                    "-keyout", "root.key", "-out", "root.pem", "-days", "1")
            for name, subject, issuer in [
                ("intermediate", "Test Intermediate", "root"), ("leaf", hostname, "intermediate")
            ]:
                openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", f"/CN={subject}",
                        "-keyout", f"{name}.key", "-out", f"{name}.csr")
                openssl("x509", "-req", "-in", f"{name}.csr", "-CA", f"{issuer}.pem",
                        "-CAkey", f"{issuer}.key", "-CAcreateserial", "-out", f"{name}.pem",
                        "-extfile", f"{name}.ext", "-days", "1")
            openssl("pkcs12", "-export", "-inkey", "leaf.key", "-in", "leaf.pem",
                    "-certfile", "intermediate.pem", "-out", "identity.p12", "-passout", "file:password")
            with socket.socket() as http_socket, socket.socket() as tls_socket:
                http_socket.bind(("127.0.0.1", 0))
                tls_socket.bind(("127.0.0.1", 0))
                port = http_socket.getsockname()[1]
                tls_port = tls_socket.getsockname()[1]
            process = subprocess.Popen(
                [str(ROOT / ".build/debug/QuestDrop"), "--test-server", str(folder / "sample.mp4"),
                 str(port), "--tls", str(tls_port), str(folder / "unused"), "--trusted-tls", str(folder)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                ready = process.stdout.readline()
                if not ready:
                    self.fail(process.stderr.read())
                context = ssl.create_default_context(cafile=str(folder / "root.pem"))
                conn = http.client.HTTPSConnection(hostname, tls_port, timeout=5, context=context)
                conn._create_connection = lambda _address, *args: socket.create_connection(("127.0.0.1", tls_port), *args)
                for requested_host, expected_status in [(hostname, 200), ("other.example.test", 403)]:
                    with self.subTest(host=requested_host):
                        conn.request("GET", "/", headers={"Host": f"{requested_host}:{tls_port}"})
                        response = conn.getresponse()
                        self.assertEqual(response.status, expected_status)
                        response.read()
                navigation = {"Host": f"{hostname}:{tls_port}", "Sec-Fetch-Site": "cross-site",
                              "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document"}
                for path, headers, expected in [
                    ("/", navigation, 200),
                    ("/", {**navigation, "Sec-Fetch-Dest": "iframe"}, 403),
                    ("/api/connection-qr.png", navigation, 403),
                ]:
                    conn.request("GET", path, headers=headers)
                    response = conn.getresponse()
                    self.assertEqual(response.status, expected)
                    response.read()
                conn.request("GET", "/api/connection-qr.png", headers={"Host": f"{hostname}:{tls_port}"})
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader("Content-Type"), "image/png")
                self.assertTrue(response.read().startswith(b"\x89PNG\r\n\x1a\n"))

                pairing = json.dumps({"code": json.loads(ready)["code"], "name": "Test Quest"})
                trusted_origin = f"https://{hostname}:{tls_port}"
                conn.request("POST", "/api/pair", pairing,
                             {"Origin": trusted_origin, "Content-Type": "application/json"})
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                set_cookie = response.getheader("Set-Cookie")
                self.assertIn("; Secure", set_cookie)
                cookie = set_cookie.split(";", 1)[0]
                response.read()
                conn.request("POST", "/api/sync", "{}", {"Origin": trusted_origin, "Cookie": cookie})
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                assignment = json.loads(response.read())["media"]
                self.assertIsNotNone(assignment)

                with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as legacy:
                    legacy.request("GET", "/")
                    response = legacy.getresponse()
                    self.assertEqual(response.status, 200)
                    page = response.read().decode()
                    self.assertIn(f'href="{trusted_origin}/"', page)
                    self.assertNotIn("<video", page)
                    for method, path, body in [
                        ("POST", "/api/pair", pairing),
                        ("POST", "/api/sync", "{}"),
                        ("GET", assignment["url"], None),
                    ]:
                        legacy.request(method, path, body, {"Origin": f"http://127.0.0.1:{port}",
                                       "Content-Type": "application/json", "Cookie": cookie})
                        response = legacy.getresponse()
                        self.assertEqual(response.status, 410)
                        response.read()
                    legacy.request("GET", "/api/diagnostics")
                    response = legacy.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(len(json.loads(response.read())["receivers"]), 1)
                conn.close()

                def connect_tls():
                    sock = socket.create_connection(("127.0.0.1", tls_port), timeout=2)
                    return context.wrap_socket(sock, server_hostname=hostname)

                openssl("x509", "-req", "-in", "leaf.csr", "-CA", "intermediate.pem",
                        "-CAkey", "intermediate.key", "-CAcreateserial", "-out", "replacement.pem",
                        "-extfile", "leaf.ext", "-days", "1")
                openssl("pkcs12", "-export", "-inkey", "leaf.key", "-in", "replacement.pem",
                        "-certfile", "intermediate.pem", "-out", "replacement.p12", "-passout", "file:password")
                expected = ssl.PEM_cert_to_DER_cert((folder / "replacement.pem").read_text())
                with connect_tls() as in_flight:
                    old = in_flight.getpeercert(binary_form=True)
                    self.assertNotEqual(old, expected)
                    os.replace(folder / "replacement.p12", folder / "identity.p12")
                    deadline = time.monotonic() + 8
                    actual = old
                    while time.monotonic() < deadline and actual != expected:
                        try:
                            with connect_tls() as candidate:
                                actual = candidate.getpeercert(binary_form=True)
                        except (ConnectionRefusedError, ConnectionResetError):
                            pass
                        if actual != expected:
                            time.sleep(0.2)
                    self.assertEqual(actual, expected, "the listener kept presenting the old certificate")
                    in_flight.sendall(f"GET / HTTP/1.1\r\nHost: {hostname}:{tls_port}\r\n\r\n".encode())
                    self.assertIn(b"200", in_flight.recv(256).split(b"\r\n", 1)[0])
                    self.assertIsNone(process.poll())
            finally:
                process.terminate()
                process.communicate(timeout=10)


class MKVTests(unittest.TestCase):
    def test_mkv_generates_decodable_segments_and_text_subtitles_on_demand(self):
        configured = os.environ.get('QUESTDROP_FFMPEG_DIR')
        ffmpeg = str(pathlib.Path(configured) / 'ffmpeg') if configured else shutil.which('ffmpeg')
        ffprobe = str(pathlib.Path(configured) / 'ffprobe') if configured else shutil.which('ffprobe')
        available = ffmpeg and ffprobe and all(
            subprocess.run([tool, '-version'], capture_output=True, timeout=5).returncode == 0
            for tool in (ffmpeg, ffprobe)
        )
        if not available:
            if configured:
                self.fail('QUESTDROP_FFMPEG_DIR must contain working ffmpeg and ffprobe')
            self.skipTest('FFmpeg and FFprobe are required for the MKV integration test')
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            embedded = root / 'embedded.srt'
            embedded.write_text('1\n00:00:05,000 --> 00:00:06,000\nEmbedded subtitle\n', encoding='utf-8')
            movie = root / 'sample.mkv'
            subprocess.run([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
                            '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-i', str(embedded),
                            '-t', '9', '-map', '0:v', '-map', '1:a', '-map', '2:s', '-c:v', 'mpeg4',
                            '-c:a', 'ac3', '-c:s', 'srt', '-metadata:s:s:0', 'language=eng', str(movie)],
                           check=True, timeout=20)
            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                port = listener.getsockname()[1]
            origin = f'http://127.0.0.1:{port}'
            env = {**os.environ, 'QUESTDROP_FFMPEG_DIR': str(pathlib.Path(ffmpeg).parent)}
            process = subprocess.Popen([str(ROOT / '.build/debug/QuestDrop'), '--test-server', str(movie), str(port)],
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
            try:
                announced = json.loads(process.stdout.readline())
                def request(method, path, body=None, cookie=None):
                    headers = {'Origin': origin, 'Content-Type': 'application/json'}
                    if cookie:
                        headers['Cookie'] = cookie
                    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=20)) as client:
                        client.request(method, path, body=None if body is None else json.dumps(body), headers=headers)
                        response = client.getresponse()
                        return response.status, response.headers, response.read()
                _, headers, _ = request('POST', '/api/pair', {'code': announced['code'], 'name': 'MKV test'})
                cookie = headers['Set-Cookie'].split(';')[0]
                state = json.loads(request('POST', '/api/sync', {}, cookie)[2])
                device_id = state['device']['id']
                media = state['media']
                stream = media['mkv']
                self.assertEqual(stream['segmentCount'], 3)
                self.assertFalse(stream['fullStereoPacking'])
                self.assertEqual(request('GET', stream['url'] + '0')[0], 401)
                self.assertEqual(request('GET', stream['url'] + '3', cookie=cookie)[0], 404)
                self.assertEqual(request('GET', media['url'], cookie=cookie)[0], 404)
                frames = []
                for index in (1, 0):
                    status, headers, segment = request('GET', stream['url'] + str(index), cookie=cookie)
                    self.assertEqual(status, 200)
                    self.assertEqual(headers['Content-Type'], 'video/mp4')
                    info = subprocess.run([ffprobe, '-v', 'error', '-show_entries', 'stream=codec_name',
                                           '-of', 'json', 'pipe:0'], input=segment, capture_output=True, check=True, timeout=20)
                    self.assertEqual([track['codec_name'] for track in json.loads(info.stdout)['streams']], ['h264', 'aac'])
                    decoded = subprocess.run([ffmpeg, '-v', 'error', '-i', 'pipe:0', '-map', '0:v',
                                              '-frames:v', '1', '-f', 'framemd5', 'pipe:1'],
                                             input=segment, capture_output=True, check=True, timeout=20)
                    frames.append(decoded.stdout.splitlines()[-1])
                self.assertNotEqual(*frames)
                subtitle = media['subtitles'][0]
                self.assertEqual(subtitle['language'], 'eng')
                status, _, data = request('GET', subtitle['url'], cookie=cookie)
                self.assertEqual(status, 200)
                self.assertTrue(data.startswith(b'WEBVTT'))
                self.assertIn(b'Embedded subtitle', data)
                packs = [('sample.Half.OU.mkv', 'tb', 320, 360, '2:1'), ('sample.HSBS.mkv', 'sbs', 640, 180, '1:2')]
                for filename, stereo, width, height, sar in packs:
                    packed = root / filename
                    shutil.copyfile(movie, packed)
                    for command in [{'action': 'select', 'path': str(packed)}, {'action': 'send', 'device': device_id, 'stereo': stereo}]:
                        process.stdin.write(json.dumps(command) + '\n')
                    process.stdin.flush()
                    for _ in range(40):
                        media = json.loads(request('POST', '/api/sync', {}, cookie)[2])['media']
                        if media['name'] == filename:
                            break
                        time.sleep(0.05)
                    self.assertEqual(media['name'], filename)
                    self.assertTrue(media['mkv']['fullStereoPacking'])
                    self.assertAlmostEqual(media['mkv']['eyeAspectRatio'], 16 / 9)
                    status, _, segment = request('GET', media['mkv']['url'] + '1', cookie=cookie)
                    self.assertEqual(status, 200)
                    info = subprocess.run([ffprobe, '-v', 'error', '-select_streams', 'v:0',
                                           '-show_entries', 'stream=width,height,sample_aspect_ratio,display_aspect_ratio', '-of', 'json', 'pipe:0'],
                                          input=segment, capture_output=True, check=True, timeout=20)
                    track = json.loads(info.stdout)['streams'][0]
                    self.assertEqual((track['width'], track['height'], track['sample_aspect_ratio']), (width, height, sar))
                    self.assertEqual(track['display_aspect_ratio'], '16:9')
            finally:
                process.terminate()
                process.communicate(timeout=10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
