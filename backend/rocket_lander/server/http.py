"""A small asyncio HTTP/1.1 server with routing, gzip, static files and WebSockets.

Only the Python standard library is used, so the game runs without installing a web framework.
"""

from __future__ import annotations

import asyncio
import base64
import gzip
import hashlib
import json
import logging
import mimetypes
import re
import struct
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable

log = logging.getLogger("rocket_lander.http")

MAX_HEADER_BYTES = 64 * 1024
MAX_BODY_BYTES = 8 * 1024 * 1024
MAX_WS_MESSAGE = 1024 * 1024
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
STATUS_TEXT = {
    101: "Switching Protocols", 200: "OK", 201: "Created", 204: "No Content", 304: "Not Modified",
    400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
    413: "Payload Too Large", 500: "Internal Server Error",
}
COMPRESSIBLE = ("application/json", "text/", "application/javascript", "image/svg+xml")


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


@dataclass
class Request:
    method: str
    path: str
    query: dict[str, str]
    headers: dict[str, str]
    body: bytes = b""
    params: dict[str, str] = field(default_factory=dict)

    def json(self):
        try:
            return json.loads(self.body.decode("utf-8") or "null")
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise HttpError(400, f"invalid JSON body: {exc}") from exc


@dataclass
class Response:
    status: int = 200
    body: bytes = b""
    content_type: str = "application/json"
    headers: dict[str, str] = field(default_factory=dict)


def json_response(obj, status: int = 200) -> Response:
    return Response(status, json.dumps(obj, separators=(",", ":")).encode("utf-8"), "application/json")


def error_response(status: int, message: str) -> Response:
    return json_response({"error": message}, status)


Handler = Callable[[Request], "Response | Awaitable[Response]"]
WsHandler = Callable[["WebSocket", Request], Awaitable[None]]


class Router:
    def __init__(self):
        self.routes: list[tuple[str, re.Pattern, Handler]] = []
        self.ws_routes: dict[str, WsHandler] = {}

    def add(self, method: str, pattern: str, handler: Handler) -> None:
        regex = re.compile("^" + re.sub(r"\{(\w+)\}", r"(?P<\1>[^/]+)", pattern) + "$")
        self.routes.append((method.upper(), regex, handler))

    def websocket(self, path: str, handler: WsHandler) -> None:
        self.ws_routes[path] = handler

    def match(self, method: str, path: str) -> tuple[Handler, dict] | None:
        allowed = False
        for m, regex, handler in self.routes:
            found = regex.match(path)
            if found:
                if m == method:
                    return handler, {k: urllib.parse.unquote(v) for k, v in found.groupdict().items()}
                allowed = True
        if allowed:
            raise HttpError(405, "method not allowed")
        return None


class WebSocket:
    """Server side of an RFC 6455 WebSocket (text and binary messages)."""

    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        self.reader = reader
        self.writer = writer
        self.closed = False
        self._lock = asyncio.Lock()

    @classmethod
    async def accept(cls, request: Request, reader, writer) -> "WebSocket":
        key = request.headers.get("sec-websocket-key")
        if not key:
            raise HttpError(400, "missing Sec-WebSocket-Key")
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        writer.write(
            (
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode()
        )
        await writer.drain()
        return cls(reader, writer)

    async def recv(self) -> str | bytes | None:
        """Next complete message, or None once the connection is closed."""
        fragments: list[bytes] = []
        first_opcode = None
        try:
            while True:
                head = await self.reader.readexactly(2)
                fin = head[0] & 0x80
                opcode = head[0] & 0x0F
                masked = head[1] & 0x80
                length = head[1] & 0x7F
                if length == 126:
                    length = struct.unpack(">H", await self.reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack(">Q", await self.reader.readexactly(8))[0]
                if length > MAX_WS_MESSAGE:
                    await self.close(1009)
                    return None
                mask = await self.reader.readexactly(4) if masked else b""
                payload = await self.reader.readexactly(length)
                if mask and length:
                    key = (mask * (length // 4 + 1))[:length]
                    payload = (int.from_bytes(payload, "big") ^ int.from_bytes(key, "big")).to_bytes(length, "big")
                if opcode == 0x8:
                    if not self.closed:
                        await self._send_frame(0x8, payload[:2])
                    self.closed = True
                    return None
                if opcode == 0x9:
                    await self._send_frame(0xA, payload)
                    continue
                if opcode == 0xA:
                    continue
                if opcode in (0x1, 0x2):
                    first_opcode = opcode
                    fragments = [payload]
                elif opcode == 0x0:
                    fragments.append(payload)
                if fin:
                    data = b"".join(fragments)
                    return data.decode("utf-8") if first_opcode == 0x1 else data
        except (asyncio.IncompleteReadError, ConnectionError):
            self.closed = True
            return None

    async def send_text(self, text: str) -> None:
        await self._send_frame(0x1, text.encode("utf-8"))

    async def send_json(self, obj) -> None:
        await self.send_text(json.dumps(obj, separators=(",", ":")))

    async def close(self, code: int = 1000) -> None:
        if not self.closed:
            self.closed = True
            try:
                await self._send_frame(0x8, struct.pack(">H", code))
            except ConnectionError:
                pass

    async def _send_frame(self, opcode: int, payload: bytes) -> None:
        n = len(payload)
        if n < 126:
            header = bytes([0x80 | opcode, n])
        elif n < 65536:
            header = bytes([0x80 | opcode, 126]) + struct.pack(">H", n)
        else:
            header = bytes([0x80 | opcode, 127]) + struct.pack(">Q", n)
        async with self._lock:
            self.writer.write(header + payload)
            await self.writer.drain()


class HttpServer:
    def __init__(self, router: Router, static_dir: Path | None = None):
        self.router = router
        self.static_dir = static_dir.resolve() if static_dir and static_dir.exists() else None

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while True:
                request = await self._read_request(reader)
                if request is None:
                    break
                if request.headers.get("upgrade", "").lower() == "websocket":
                    handler = self.router.ws_routes.get(request.path)
                    if handler is None:
                        await self._write(writer, request, error_response(404, "no such websocket"))
                        break
                    ws = await WebSocket.accept(request, reader, writer)
                    try:
                        await handler(ws, request)
                    finally:
                        await ws.close()
                    break
                response = await self._dispatch(request)
                await self._write(writer, request, response)
                if request.headers.get("connection", "").lower() == "close":
                    break
        except HttpError as exc:
            try:
                await self._write(writer, None, error_response(exc.status, exc.message))
            except ConnectionError:
                pass
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        except Exception:  # pragma: no cover - last-resort logging
            log.exception("connection handler crashed")
        finally:
            try:
                writer.close()
            except Exception:
                pass

    async def _read_request(self, reader: asyncio.StreamReader) -> Request | None:
        try:
            head = await reader.readuntil(b"\r\n\r\n")
        except asyncio.IncompleteReadError:
            return None
        except asyncio.LimitOverrunError as exc:
            raise HttpError(413, "headers too large") from exc
        if len(head) > MAX_HEADER_BYTES:
            raise HttpError(413, "headers too large")
        lines = head.decode("latin-1").split("\r\n")
        try:
            method, target, _ = lines[0].split(" ", 2)
        except ValueError as exc:
            raise HttpError(400, "bad request line") from exc
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        url = urllib.parse.urlsplit(target)
        query = dict(urllib.parse.parse_qsl(url.query))
        length = int(headers.get("content-length", "0") or 0)
        if length > MAX_BODY_BYTES:
            raise HttpError(413, "body too large")
        body = await reader.readexactly(length) if length else b""
        return Request(method.upper(), urllib.parse.unquote(url.path), query, headers, body)

    async def _dispatch(self, request: Request) -> Response:
        try:
            found = self.router.match(request.method, request.path)
            if found is None:
                if request.method in ("GET", "HEAD") and not request.path.startswith("/api/"):
                    return self._static(request.path)
                return error_response(404, "not found")
            handler, params = found
            request.params = params
            result = handler(request)
            if asyncio.iscoroutine(result):
                result = await result
            return result
        except HttpError as exc:
            return error_response(exc.status, exc.message)
        except Exception as exc:
            from ..models import ValidationError

            if isinstance(exc, (ValidationError, ValueError, KeyError, TypeError)):
                return error_response(400, str(exc))
            if isinstance(exc, FileNotFoundError):
                return error_response(404, f"not found: {exc}")
            log.exception("handler failed")
            return error_response(500, "internal server error")

    def _static(self, path: str) -> Response:
        if self.static_dir is None:
            html = (
                "<!doctype html><title>Rocket Lander</title><body style='font-family:sans-serif'>"
                "<h1>Rocket Lander server is running</h1><p>The front end has not been built yet. "
                "Run <code>npm run build</code> in the <code>frontend</code> folder (or use "
                "<code>run.ps1</code>), or start the dev server with <code>npm run dev</code>.</p></body>"
            )
            return Response(200, html.encode(), "text/html; charset=utf-8")
        rel = path.lstrip("/") or "index.html"
        target = (self.static_dir / rel).resolve()
        if self.static_dir not in target.parents and target != self.static_dir:
            return error_response(403, "forbidden")
        if not target.is_file():
            target = self.static_dir / "index.html"  # single-page app fallback
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if target.suffix == ".js":
            ctype = "application/javascript"
        headers = {"Cache-Control": "public, max-age=31536000, immutable"} if "/assets/" in target.as_posix() else {"Cache-Control": "no-cache"}
        return Response(200, target.read_bytes(), ctype, headers)

    async def _write(self, writer: asyncio.StreamWriter, request: Request | None, response: Response) -> None:
        body = response.body
        headers = {"Content-Type": response.content_type, **response.headers}
        accepts_gzip = request is not None and "gzip" in request.headers.get("accept-encoding", "")
        if accepts_gzip and len(body) > 1024 and response.content_type.startswith(COMPRESSIBLE):
            body = gzip.compress(body, compresslevel=5)
            headers["Content-Encoding"] = "gzip"
            headers["Vary"] = "Accept-Encoding"
        if request is not None and request.method == "HEAD":
            headers["Content-Length"] = str(len(body))
            body = b""
        else:
            headers["Content-Length"] = str(len(body))
        status = f"HTTP/1.1 {response.status} {STATUS_TEXT.get(response.status, 'OK')}\r\n"
        head = status + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n"
        writer.write(head.encode("latin-1") + body)
        await writer.drain()


async def serve(server: HttpServer, host: str, port: int) -> asyncio.base_events.Server:
    return await asyncio.start_server(server.handle, host, port, limit=MAX_HEADER_BYTES)
