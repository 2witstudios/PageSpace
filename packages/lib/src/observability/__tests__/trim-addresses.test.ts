import { describe, expect, it } from 'vitest';
import { trimAddress, trimAddresses, trimReport } from '../trim-addresses';

describe('trimAddress', () => {
  it.each([
    ['/d/drive1/page1', '/d/drive1/page1'],
    ['https://example.com/d/drive1?tab=chat&note=abc#part', 'https://example.com/d/drive1?tab=chat'],
    ['/d/drive1?note=abc', '/d/drive1'],
    ['/d/drive1#part=abc', '/d/drive1'],
    ['/d/drive1#part?tab=chat', '/d/drive1'],
    ['/d/drive1?tab=' + 'x'.repeat(40), '/d/drive1'],
    ['/d/drive1?tab=a%20b&page=2', '/d/drive1?page=2'],
    ['/invite/abc123', '/invite/[token]'],
    ['https://example.com/s/abc123/more?x=1', 'https://example.com/s/[token]/more'],
    ['/api/share/abc123/accept', '/api/share/[token]/accept'],
    ['/account/local-envs/connect/ABCD-EFGH', '/account/local-envs/connect/[code]'],
    ['https://name:word@example.com/a', 'https://example.com/a'],
    ['/s/abc123.', '/s/[token]'],
    ['//s//abc123', '//s//[token]'],
    ['/%73/abc123', '/%73/[token]'],
    ['/S/abc123', '/S/[token]'],
    ['/s', '/s'],
    ['/api/auth/magic-link/send', '/api/auth/magic-link/send'],
    ['/a?tab=chat=free%20text', '/a'],
    ['https://n:a@b@example.com/x', 'https://example.com/x'],
    ['/imago/account/local-envs/connect/ABCD-EFGH', '/imago/account/local-envs/connect/[code]'],
    ['/d/drive1/s/notes', '/d/drive1/s/notes'],
    ['localhost:3000/s/abc123', 'localhost:3000/s/[token]'],
    ['/any/ps_kind_abcdefghijklmnop1234', '/any/[hidden]'],
  ])('given %s, should give %s', (address, expected) => {
    expect(trimAddress(address)).toBe(expected);
  });

  it.each([
    '/d/tz4a98xxat96iws9zmbrgj3a/k3m9q2v7x1c5b8n4p6w0r2t9',
    '/api/jobs/3f2b8c1e-9d4a-4e6f-8b7c-1a2b3c4d5e6f',
    '/a-long-name-for-a-page-with-many-words-in-it',
    `/files/${'a1'.repeat(32)}/original`,
    '/_next/static/chunks/4bd1b696c80f35ca1f2d3e4a5b6c7d8e9f.js',
  ])('given %s, which is no secret, should keep it', (address) => {
    expect(trimAddress(address)).toBe(address);
  });

  it.each([
    ['/unknown/Zk3v9QmT1xWb7RfY2nLp', '/unknown/[hidden]'],
    [`/unknown/${'a1'.repeat(32)}/more`, '/unknown/[hidden]/more'],
    ['/unknown/before.Zk3v9QmT1xWb7RfY2nLp', '/unknown/before.[hidden]'],
    ['/unknown/Zk3v9QmT1%78Wb7RfY2nLp', '/unknown/[hidden]'],
  ])('given no known route in %s, should hide the long random part', (address, expected) => {
    expect(trimAddress(address)).toBe(expected);
  });

  it('given a route pattern, should keep the name of the part', () => {
    expect(trimAddress('/s/[token]')).toBe('/s/[token]');
    expect(trimAddress('/s/:token')).toBe('/s/[token]');
  });
});

describe('trimAddresses', () => {
  it.each([
    ['GET /api/share/abc123?x=1 failed', 'GET /api/share/[token] failed'],
    ['at run (https://example.com/_next/a.js?v=1:10:5)', 'at run (https://example.com/_next/a.js:10:5)'],
    ['Visit "https://example.com/invite/abc#x" now', 'Visit "https://example.com/invite/[token]" now'],
    ['Failed (see /invite/abc123).', 'Failed (see /invite/[token]).'],
    ['GET localhost:3000/s/abc123: 404', 'GET localhost:3000/s/[token]: 404'],
    ["/a?note=it's%20mine", '/a'],
    ["/a/it's?note=mine", "/a/it's"],
    ["Could not load '/a?note=abc'.", "Could not load '/a'."],
    ['next=%2Finvite%2Fabc123&x', 'next=/invite/[token]&x'],
    ['next=https%3A%2F%2Fexample.com%2Fa%3Fnote%3Dabc', 'next=https://example.com/a'],
    ['next=%2Fd%2Fdrive1', 'next=%2Fd%2Fdrive1'],
    ['%22ps_kind_abcdefghijklmnop1234%22', '%22[hidden]%22'],
    ['example.com?note=abc', 'example.com'],
    ['fixed owner/repo#123 now', 'fixed owner/repo#123 now'],
    [`read files/${'a1'.repeat(32)}/original`, `read files/${'a1'.repeat(32)}/original`],
    ['?note=abc&tab=chat', '?tab=chat'],
    ['#note=abc', ''],
    ['value ps_kind_abcdefghijklmnop1234 here', 'value [hidden] here'],
    ['Nothing to do: 3 of 4', 'Nothing to do: 3 of 4'],
    ['div > button.a[type="button"][aria-label="Actions for My plan"][title="My plan"]', 'div > button.a[type="button"][aria-label][title]'],
    ['button[aria-label="Open "My" plan"]', 'button[aria-label]'],
    ['button[aria-label="Open [draft] plan"]', 'button[aria-label]'],
    ['button[aria-label="cut short', 'button[aria-label]'],
  ])('given %s, should give %s', (text, expected) => {
    expect(trimAddresses(text)).toBe(expected);
  });
});

// Longer than two of the limits below: a slow runner must meet the limit, not the test's own timeout.
describe('time on long text', { timeout: 30_000 }, () => {
  const quickly = (run: () => void) => {
    const start = performance.now();
    run();
    expect(performance.now() - start).toBeLessThan(10_000);
  };

  it.each(['a', '/', 'a1', 'a.1-', '/s', ':1', '[title="', 'ps_a_', '%41', 'https://', '%2f', "'a", 'a?b=', 'files/'])('given %s many times over, should read each run once', (part) => {
    const text = part.repeat(1_000_000 / part.length);
    quickly(() => trimAddresses(text));
    quickly(() => trimReport({ message: text, items: [{ url: text }] }));
  });

  it('given a token prefix and a long run of letters, should read the run once', () => {
    const text = `ps_${'a'.repeat(1_000_000)}`;
    quickly(() => trimAddresses(text));
    quickly(() => trimReport({ message: text, items: [{ url: text }] }));
  });
});

describe('trimReport', () => {
  it('should reach every depth and leave the original alone', () => {
    const report = { request: { url: '/s/abc?x=1', headers: { Referer: 'https://example.com/invite/abc' } }, spans: [{ data: { 'http.url': '/a?x=1' } }], count: 3, none: null };
    expect(trimReport(report)).toEqual({ request: { url: '/s/[token]', headers: { Referer: 'https://example.com/invite/[token]' } }, spans: [{ data: { 'http.url': '/a' } }], count: 3, none: null });
    expect(report.request.url).toBe('/s/abc?x=1');
  });

  it('should keep only the request headers on the list, wherever a report holds them', () => {
    const report = { headers: { 'User-Agent': 'x', 'some-state': '%22abc%22' }, data: { 'http.request.header.some_state': 'abc', 'http.request.header.user_agent': 'x' } };
    expect(trimReport(report)).toEqual({ headers: { 'User-Agent': 'x' }, data: { 'http.request.header.user_agent': 'x' } });
  });

  it('given a field that holds one address, should read it as one, and should shorten a field name too', () => {
    expect(trimReport({ url: '/a?note=two "words" here', '/s/abc': 1 })).toEqual({ url: '/a', '/s/[token]': 1 });
  });

  it('given a query or fragment held on its own, should keep only what the list allows', () => {
    expect(trimReport({ query_string: 'note=abc&tab=chat', 'http.query': '?note=abc', 'url.fragment': 'note=abc' })).toEqual({ query_string: 'tab=chat', 'http.query': '', 'url.fragment': '' });
    expect(trimReport({ query_string: { note: 'abc' } })).toEqual({ query_string: undefined });
  });

  it('should leave program text, styles and binary data as they are', () => {
    const bytes = new Uint8Array([1]);
    const report = { context_line: 'const a = b / c?.d', _cssText: 'a{background:url(/x.png)}b{color:#fff}', bytes };
    expect(trimReport(report)).toEqual(report);
    expect(trimReport(report).bytes).toBe(bytes);
  });

  it('given a report that contains itself, should still end', () => {
    const report: Record<string, unknown> = { url: '/a?x=1' };
    report.self = report;
    const trimmed = trimReport(report);
    expect(trimmed.self).toBe(trimmed);
  });
});
