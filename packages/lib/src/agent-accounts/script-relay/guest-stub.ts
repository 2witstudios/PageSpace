/**
 * The relay's guest side (ADR 0012 §Decision 2): a Python 3 standard-library
 * program the SERVER starts as the exec's process, in place of `sh -c`.
 *
 * It listens on 127.0.0.1:<random port>, runs the agent's command with
 * `PAGESPACE_ACCOUNTS_URL=http://127.0.0.1:<port>/<per-run token>`, and speaks
 * the frames in `relay-frames.ts` on its own stdout/stdin. It holds NO secret:
 * the token only keeps unrelated processes and in-guest SSRF (T6, T7) off the
 * port; the server treats everything this program sends as hostile anyway
 * (T9). Being guest code, root can replace it — which changes nothing, because
 * nothing about it is trusted.
 *
 * Shipped inline as `python3 -c` (no file written into the guest), so every run
 * uses this exact source.
 */
import { RELAY_MAX_FRAME_BYTES } from './relay-frames';

export const RELAY_ACCOUNTS_URL_ENV = 'PAGESPACE_ACCOUNTS_URL';

/** How long the stub waits for the server to answer one request before telling the script it timed out. */
export const RELAY_STUB_RESPONSE_TIMEOUT_S = 120;

/** The largest request body the stub will read, in bytes (the body limit plus envelope room). */
export const RELAY_STUB_MAX_REQUEST_BYTES = 1_100_000;

export const RELAY_GUEST_STUB = String.raw`
import base64, json, os, secrets, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

COMMAND = sys.argv[1]
TOKEN = secrets.token_urlsafe(24)
MAX_REQUEST = ${RELAY_STUB_MAX_REQUEST_BYTES}
MAX_FRAME = ${RELAY_MAX_FRAME_BYTES}
TIMEOUT = ${RELAY_STUB_RESPONSE_TIMEOUT_S}
OUT = sys.stdout.buffer
write_lock = threading.Lock()
answers = {}
answered = threading.Condition()
next_id = [0]
closed = [False]

def encode(frame):
    # Raw UTF-8 instead of escape sequences, so a non-ASCII request is not inflated up to 6x.
    return (json.dumps(frame, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")

def emit(frame):
    write(encode(frame))

def write(data):
    with write_lock:
        OUT.write(data)
        OUT.flush()

def read_answers():
    for line in sys.stdin.buffer:
        try:
            frame = json.loads(line)
        except Exception:
            continue
        if isinstance(frame, dict) and frame.get("t") == "res" and isinstance(frame.get("id"), int) and isinstance(frame.get("body"), str):
            with answered:
                answers[frame["id"]] = frame["body"]
                answered.notify_all()
    with answered:
        closed[0] = True
        answered.notify_all()

def refusal(error, message):
    return json.dumps({"ok": False, "error": error, "message": message})

class Relay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def reply(self, status, body):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def refuse(self):
        self.reply(404, refusal("not_found", "POST JSON to $${RELAY_ACCOUNTS_URL_ENV}."))

    do_GET = do_PUT = do_DELETE = do_PATCH = do_HEAD = refuse

    def do_POST(self):
        if self.path != "/" + TOKEN or self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            return self.refuse()
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = -1
        if length < 0 or length > MAX_REQUEST:
            return self.reply(413, refusal("relay_bad_request", "The request is too large."))
        body = self.rfile.read(length).decode("utf-8", "replace")
        with answered:
            next_id[0] += 1
            request_id = next_id[0]
        frame = encode({"t": "req", "id": request_id, "body": body})
        if len(frame) - 1 > MAX_FRAME:
            return self.reply(413, refusal("relay_bad_request", "The request is too large once encoded."))
        write(frame)
        with answered:
            answered.wait_for(lambda: request_id in answers or closed[0], timeout=TIMEOUT)
            answer = answers.pop(request_id, None)
        if answer is None:
            return self.reply(504, refusal("relay_timeout", "No answer from PageSpace for this request; it may or may not have been sent. Do not retry automatically."))
        self.reply(200, answer)

    def log_message(self, *args):
        pass

def pump(stream, kind):
    while True:
        chunk = stream.read1(49152)
        if not chunk:
            return
        emit({"t": kind, "d": base64.b64encode(chunk).decode()})

threading.Thread(target=read_answers, daemon=True).start()
server = ThreadingHTTPServer(("127.0.0.1", 0), Relay)
server.daemon_threads = True
threading.Thread(target=server.serve_forever, daemon=True).start()
env = dict(os.environ)
env["${RELAY_ACCOUNTS_URL_ENV}"] = "http://127.0.0.1:%d/%s" % (server.server_address[1], TOKEN)
child = subprocess.Popen(["sh", "-c", COMMAND], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
pumps = [threading.Thread(target=pump, args=(child.stdout, "out"), daemon=True), threading.Thread(target=pump, args=(child.stderr, "err"), daemon=True)]
for thread in pumps:
    thread.start()
code = child.wait()
for thread in pumps:
    thread.join(0.5)
emit({"t": "exit", "code": code})
os._exit(0)
`;

/** The exec the server opens in place of `sh -c <command>`. */
export function relayLaunch(command: string): { readonly cmd: string; readonly args: readonly string[] } {
  return { cmd: 'python3', args: ['-u', '-c', RELAY_GUEST_STUB, command] };
}
