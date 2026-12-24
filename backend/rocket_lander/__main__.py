"""Start the Rocket Lander server:  python -m rocket_lander [--port 8000] [--open]"""

from __future__ import annotations

import argparse
import asyncio
import logging
import webbrowser
from pathlib import Path

from .server.app import create_server
from .server.http import serve

DEFAULT_STATIC = Path(__file__).resolve().parents[2] / "frontend" / "dist"


def main() -> None:
    parser = argparse.ArgumentParser(description="Rocket Lander simulation server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--static", type=Path, default=DEFAULT_STATIC, help="built front end (frontend/dist)")
    parser.add_argument("--open", action="store_true", help="open the game in the default browser")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    async def run() -> None:
        server = create_server(args.static)
        srv = await serve(server, args.host, args.port)
        url = f"http://{args.host}:{args.port}/"
        print(f"Rocket Lander running at {url}  (Ctrl+C to stop)", flush=True)
        if server.static_dir is None:
            print("Front end not built yet: run 'npm run build' in frontend/ or use run.ps1", flush=True)
        if args.open:
            webbrowser.open(url)
        async with srv:
            await srv.serve_forever()

    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
