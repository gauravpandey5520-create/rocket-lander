"""End-to-end test of the HTTP API and a WebSocket flight against a live server."""

import asyncio
import base64
import json
import os
import struct
import threading
import unittest
import urllib.request

from helpers import planet, scenario, ship
from rocket_lander.server.app import create_server
from rocket_lander.server.http import serve


class LiveServer:
    def __init__(self):
        self.loop = asyncio.new_event_loop()
        self.port = None
        self.ready = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        asyncio.set_event_loop(self.loop)

        async def start():
            self.srv = await serve(create_server(None), "127.0.0.1", 0)
            self.port = self.srv.sockets[0].getsockname()[1]
            self.ready.set()

        self.loop.run_until_complete(start())
        self.loop.run_forever()

    def __enter__(self):
        self.thread.start()
        self.ready.wait(10)
        return self

    def __exit__(self, *exc):
        async def stop():
            self.srv.close()
            for task in asyncio.all_tasks():
                if task is not asyncio.current_task():
                    task.cancel()

        asyncio.run_coroutine_threadsafe(stop(), self.loop).result(5)
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)
        self.loop.close()


class WsClient:
    def __init__(self, port):
        import socket

        self.sock = socket.create_connection(("127.0.0.1", port), timeout=20)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(
            f"GET /ws/sim HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode()
        )
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(1)
        self.status_line = head.split(b"\r\n")[0]
        self.buf = b""

    def send(self, obj):
        data = json.dumps(obj).encode()
        mask = os.urandom(4)
        n = len(data)
        if n < 126:
            hdr = bytes([0x81, 0x80 | n])
        elif n < 65536:
            hdr = bytes([0x81, 0x80 | 126]) + struct.pack(">H", n)
        else:
            hdr = bytes([0x81, 0x80 | 127]) + struct.pack(">Q", n)
        self.sock.sendall(hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _need(self, k):
        while len(self.buf) < k:
            self.buf += self.sock.recv(65536)

    def recv(self):
        self._need(2)
        n = self.buf[1] & 0x7F
        off = 2
        if n == 126:
            self._need(4)
            n = struct.unpack(">H", self.buf[2:4])[0]
            off = 4
        elif n == 127:
            self._need(10)
            n = struct.unpack(">Q", self.buf[2:10])[0]
            off = 10
        self._need(off + n)
        payload = self.buf[off:off + n]
        self.buf = self.buf[off + n:]
        return json.loads(payload)

    def close(self):
        mask = os.urandom(4)
        payload = struct.pack(">H", 1000)
        self.sock.sendall(bytes([0x88, 0x80 | len(payload)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
        self.sock.close()


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = LiveServer().__enter__()
        cls.base = f"http://127.0.0.1:{cls.server.port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.__exit__()

    def get_json(self, path):
        with urllib.request.urlopen(self.base + path, timeout=20) as r:
            return json.loads(r.read())

    def post_json(self, path, obj):
        req = urllib.request.Request(self.base + path, data=json.dumps(obj).encode(), method="POST")
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read())

    def test_catalog_and_stats(self):
        cat = self.get_json("/api/catalog")
        self.assertGreaterEqual(len(cat["parts"]), 40)
        self.assertEqual({p["id"] for p in cat["planets"]}, {"earth", "moon", "mars", "venus", "titan"})
        st = self.post_json("/api/ship/stats", {"ship": ship("hopper").to_dict(), "planet": planet("earth").to_dict()})
        self.assertTrue(st["ok"])
        self.assertGreater(st["stages"][0]["twr_surface"], 1.5)

    def test_terrain_grid_is_binary_float32(self):
        url = "/api/terrain?type=hills&amplitude=100&roughness=0.5&seed=1&pad_radius=20&x0=0&z0=0&step=4&n=16"
        with urllib.request.urlopen(self.base + url, timeout=20) as r:
            body = r.read()
        self.assertEqual(len(body), 17 * 17 * 4)

    def test_bad_requests_are_rejected(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.post_json("/api/planet/derived", {"planet": {"surface_gravity": "heavy"}})
        self.assertEqual(ctx.exception.code, 400)
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self.get_json("/api/saves/secrets")
        self.assertEqual(ctx.exception.code, 404)

    def test_websocket_flight_to_landing(self):
        ws = WsClient(self.server.port)
        self.assertIn(b"101", ws.status_line)
        ws.send({
            "type": "start", "autopilot": True,
            "planet": planet("earth").to_dict(), "ship": ship("hopper").to_dict(),
            "scenario": scenario("hover_test", start_altitude=20.0).to_dict(),
        })
        init = ws.recv()
        self.assertEqual(init["type"], "init")
        self.assertEqual(len(init["indices"]["legs"]), 4)
        ws.send({"type": "time", "warp": 4})
        result = None
        for _ in range(3000):
            msg = ws.recv()
            if msg["type"] == "end":
                result = msg["result"]
                break
        self.assertIsNotNone(result)
        self.assertTrue(result["success"])
        replay = self.get_json(f"/api/replay/{init['session']}")
        self.assertGreater(len(replay["frames"]), 10)
        self.assertEqual(replay["result"]["status"], "landed")
        ws.close()


if __name__ == "__main__":
    unittest.main()
