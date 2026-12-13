#!/usr/bin/env python3
"""Start PhotoRobot Web on a local HTTP server and open the browser.

Opening index.html directly via file:// works for preview, but Chromium taints
the canvas for locally loaded images, so "Скачать PNG" would fail.  A local
server fixes the origin problem and works on Windows, macOS and Linux.

Usage:
    py start.py
    python3 start.py
"""
from __future__ import annotations

import functools
import http.server
import os
import socket
import socketserver
import sys
import threading
import webbrowser

ROOT = os.path.dirname(os.path.abspath(__file__))
START_PORT = 8765


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt: str, *args) -> None:  # noqa: A003
        sys.stdout.write("  " + fmt % args + "\n")


def free_port(start: int) -> int:
    for port in range(start, start + 50):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise RuntimeError("no free port")


def main() -> None:
    port = free_port(START_PORT)
    handler = functools.partial(Handler, directory=ROOT)
    url = f"http://127.0.0.1:{port}/"

    with socketserver.ThreadingTCPServer(("127.0.0.1", port), handler) as server:
        server.daemon_threads = True
        print(f"PhotoRobot Web: {url}")
        print("Ctrl+C — остановить сервер.")
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nОстановлено.")


if __name__ == "__main__":
    main()
