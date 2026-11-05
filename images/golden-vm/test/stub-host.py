#!/usr/bin/env python3
"""A node-less stand-in for the node's end of a job's host.sock.

    python3 stub-host.py /tmp/golden-vm-test/host.sock

Serves the socket the guest's job runtime reaches through the vsock bridge
(docs/job-runtime-sidecar.md, "The socket"):

- GET /stop       held open for good: the stub never stops the job.
- PUT /status     printed (phase, status, ops; the result whole when it comes)
                  and kept as status.json beside the socket; answered 204.
- GET /sign-auth  answered 501: the stub has no wallet (an inline run never
                  asks).
"""
import json
import os
import socketserver
import sys
import threading
from http.server import BaseHTTPRequestHandler

SOCKET = sys.argv[1] if len(sys.argv) > 1 else "/tmp/golden-vm-test/host.sock"
STATUS_FILE = os.path.join(os.path.dirname(SOCKET), "status.json")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def address_string(self):  # a unix socket has no peer address
        return "guest"

    def reply(self, code, body=b""):
        self.send_response(code)
        if code != 204:
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        if self.path == "/stop":
            threading.Event().wait()  # never answered
        elif self.path == "/sign-auth":
            self.reply(501, b'{"error":"the stub host has no wallet"}')
        else:
            self.reply(404, b'{"error":"not found"}')

    def do_PUT(self):
        if self.path != "/status":
            self.reply(404, b'{"error":"not found"}')
            return
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        try:
            status = json.loads(body)
        except ValueError:
            self.reply(400, b'{"error":"not json"}')
            return
        ops = ", ".join(
            f"{op.get('operationId')}={op.get('status')}/{op.get('exitCode')}"
            for op in status.get("opStates", [])
        )
        print(f"PUT /status: phase={status.get('phase')} status={status.get('status')} "
              f"ops=[{ops}] errors={status.get('errors')}", flush=True)
        if "result" in status:
            print("FINAL STATUS, result:", json.dumps(status["result"], indent=2), flush=True)
        tmp = STATUS_FILE + ".tmp"
        with open(tmp, "wb") as f:
            f.write(body)
        os.replace(tmp, STATUS_FILE)
        self.reply(204)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


if os.path.exists(SOCKET):
    os.unlink(SOCKET)
server = Server(SOCKET, Handler)
os.chmod(SOCKET, 0o666)
print(f"stub host serving {SOCKET}", flush=True)
server.serve_forever()
