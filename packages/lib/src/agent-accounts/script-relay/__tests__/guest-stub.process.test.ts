/**
 * ADR 0012 — the REAL guest stub under a local `python3`, driven by the real
 * `runRelaySession`. A script inside the run calls `PAGESPACE_ACCOUNTS_URL`
 * exactly as an agent-written script would; the server side answers through a
 * fake `forward` (the account authority is wired in apps/web). This proves the
 * two halves of the wire agree, the endpoint is loopback-only and token-gated
 * (T6, T7), and the command's own output and exit code survive the relay.
 */
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { HttpRequestToolResult } from '../../to-http-request-tool-result';
import { relayLaunch } from '../guest-stub';
import { runRelaySession, type DuplexExec } from '../run-relay-session';
import type { RelayRequest } from '../decide-relay-request';

function localExec(command: string): DuplexExec {
  const { cmd, args } = relayLaunch(command);
  const child = spawn(cmd, [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  return {
    write: (data) => child.stdin.write(data),
    onStdout: (listener) => child.stdout.on('data', listener),
    onStderr: (listener) => child.stderr.on('data', listener),
    onExit: (listener) => child.on('close', (code) => listener(code ?? -1)),
    onError: (listener) => child.on('error', listener),
    kill: () => child.kill('SIGKILL'),
  };
}

const SCRIPT = String.raw`
import json, os, urllib.request, urllib.error
url = os.environ["PAGESPACE_ACCOUNTS_URL"]
def call(payload, target=url, content_type="application/json"):
    req = urllib.request.Request(target, data=json.dumps(payload).encode(), headers={"Content-Type": content_type}, method="POST")
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())
print("url-is-loopback", url.startswith("http://127.0.0.1:"))
print("token-chars", len(url.rsplit("/", 1)[1]) >= 32)
status, body = call({"accountId": "acct_gmail", "method": "GET", "url": "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=2"})
print("first", status, body["ok"], body["status"], json.loads(body["body"])["messages"][0]["id"])
status, body = call({"accountId": "acct_other", "method": "GET", "url": "https://example.com/"})
print("undeclared", status, body["ok"], body["error"])
status, body = call({"accountId": "acct_gmail", "method": "GET", "url": "https://x.example/"}, target=url.rsplit("/", 1)[0] + "/wrong-token")
print("wrong-token", status)
status, body = call({"accountId": "acct_gmail", "method": "GET", "url": "https://x.example/"}, content_type="text/plain")
print("wrong-type", status)
import sys
sys.stderr.write("done\n")
sys.exit(3)
`;

describe('guest stub (real python3)', () => {
  it('given a script that calls the relay, should round-trip each request through forward and keep the command output and exit code', async () => {
    const forwarded: RelayRequest[] = [];
    const forward = async (request: RelayRequest): Promise<HttpRequestToolResult> => {
      forwarded.push(request);
      return { ok: true, accountId: request.accountId, status: 200, headers: {}, body: JSON.stringify({ messages: [{ id: 'm1' }, { id: 'm2' }] }), bodyOmitted: null, truncated: false, redacted: false };
    };
    const command = `python3 -c '${SCRIPT.replace(/'/g, `'"'"'`)}'`;
    const result = await runRelaySession({ exec: localExec(command), declaredAccountIds: ['acct_gmail'], forward, timeoutMs: 90_000, maxOutputBytes: 100_000 });
    const actual = { outcome: result.outcome, exitCode: result.exitCode, stdout: result.stdout.trim().split('\n'), stderr: result.stderr, forwarded, recorded: result.requests.length };
    const expected = {
      outcome: 'exited',
      exitCode: 3,
      stdout: ['url-is-loopback True', 'token-chars True', 'first 200 True 200 m1', 'undeclared 200 False relay_account_not_declared', 'wrong-token 404', 'wrong-type 404'],
      stderr: 'done\n',
      forwarded: [{ accountId: 'acct_gmail', method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=2', headers: {}, body: '' }],
      recorded: 2,
    };
    expect(actual).toEqual(expected);
  }, 120_000);

  it('given requests near the size limit, should relay a large non-ASCII body and refuse locally one whose frame would exceed the limit, without ending the run', async () => {
    const BIG = String.raw`
import json, os, urllib.request, urllib.error
url = os.environ["PAGESPACE_ACCOUNTS_URL"]
def call(body):
    data = json.dumps({"accountId": "a", "method": "POST", "url": "https://x.example/", "body": body}, ensure_ascii=False).encode()
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())
status, body = call("\u00e9" * 350000)
print("unicode", status, body["ok"])
status, body = call('"' * 525000)
print("escaped", status, body["error"])
`;
    const forwarded: number[] = [];
    const forward = async (request: RelayRequest): Promise<HttpRequestToolResult> => {
      forwarded.push(request.body.length);
      return { ok: true, accountId: request.accountId, status: 200, headers: {}, body: '{}', bodyOmitted: null, truncated: false, redacted: false };
    };
    const command = `python3 -c '${BIG.replace(/'/g, `'"'"'`)}'`;
    const result = await runRelaySession({ exec: localExec(command), declaredAccountIds: ['a'], forward, timeoutMs: 90_000, maxOutputBytes: 100_000 });
    const actual = { outcome: result.outcome, exitCode: result.exitCode, stdout: result.stdout.trim().split('\n'), forwarded };
    expect(actual).toEqual({ outcome: 'exited', exitCode: 0, stdout: ['unicode 200 True', 'escaped 413 relay_bad_request'], forwarded: [350_000] });
  }, 120_000);

  it('given a command that prints nothing and fails, should still report its exit code', async () => {
    const result = await runRelaySession({ exec: localExec('exit 7'), declaredAccountIds: ['a'], forward: async () => Promise.reject(new Error('unused')), timeoutMs: 90_000, maxOutputBytes: 1_000 });
    expect({ outcome: result.outcome, exitCode: result.exitCode, neverStarted: result.relayNeverStarted }).toEqual({ outcome: 'exited', exitCode: 7, neverStarted: false });
  }, 120_000);
});
