"""Run both proxy templates on temporary loopback ports against a local echo server."""
import argparse
from contextlib import ExitStack
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import socket
import subprocess
import tempfile
from threading import Thread
import time

ROOT = Path(__file__).resolve().parents[1]
MIB = 1024**2


class Echo(BaseHTTPRequestHandler):
    def do_POST(self):
        size = len(self.rfile.read(int(self.headers["Content-Length"])))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(f"{self.path} {size}".encode())

    def log_message(self, *args):
        pass


def local_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def check(nginx, prefix):
    with ExitStack() as resources:
        upstream = resources.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Echo))
        Thread(target=upstream.serve_forever, daemon=True).start()
        resources.callback(upstream.shutdown)
        inner, outer = local_port(), local_port()
        site = (ROOT/"nginx/default.conf.template").read_text().replace("${NOTEFLOW_BASE_PATH}", prefix)
        site = site.replace("listen 80;", f"listen 127.0.0.1:{inner};").replace("backend:8080", f"127.0.0.1:{upstream.server_port}")
        # Exercise the HTTPS server's location and size rules without TLS, root or port 443.
        edge = (ROOT/"deploy/nginx-https.conf").read_text().split("server {")[-1]
        edge = re.sub(r"^  (?:listen |ssl_|http2 |server_name ).*$", "", edge, flags=re.M)
        edge = "server { listen 127.0.0.1:%d; " % outer + edge.replace("127.0.0.1:3000", f"127.0.0.1:{inner}")
        tmp = Path(resources.enter_context(tempfile.TemporaryDirectory()))
        (tmp/"logs").mkdir()
        config = tmp/"nginx.conf"
        config.write_text("daemon off; master_process off; events {} http {\n" + site + edge + "\n}")
        proc = subprocess.Popen([nginx, "-p", str(tmp)+"/", "-c", str(config)])
        resources.callback(proc.wait, timeout=5)
        resources.callback(proc.terminate)
        for _ in range(150):
            if proc.poll() is not None:
                raise RuntimeError((tmp/"logs/error.log").read_text())
            try:
                socket.create_connection(("127.0.0.1", outer), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.02)
        for path, mb in [("attachments", 10), ("knowledge-backup/import", 25), ("notes", 1)]:
            for size in (mb*MIB, mb*MIB+1):
                conn = HTTPConnection("127.0.0.1", outer, timeout=10)
                try:
                    conn.request("POST", prefix+"api/"+path, body=b"a"*size)
                except (ConnectionResetError, BrokenPipeError):
                    pass  # nginx can reject from Content-Length before the last write
                response = conn.getresponse()
                body = response.read()
                conn.close()
                print(prefix+path, size, response.status, flush=True)
                if size == mb*MIB:
                    if response.status != 200 or body != f"/api/{path} {size}".encode():
                        raise AssertionError("Expected the complete request at the original API route")
                elif response.status != 413:
                    raise AssertionError("Expected 413 above the route limit")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--nginx", default="nginx")
    args = parser.parse_args()
    for base in ("/", "/noteflow/"):
        check(args.nginx, base)
