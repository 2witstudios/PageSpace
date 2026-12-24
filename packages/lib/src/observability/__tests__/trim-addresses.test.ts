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
    ['/invite/abc123', '/invite/[hidden]'],
    ['https://example.com/s/abc123/more?x=1', 'https://example.com/s/[hidden]/more'],
    ['/api/share/abc123/accept', '/api/share/[hidden]/accept'],
    ['/account/local-envs/connect/ABCD-EFGH', '/account/local-envs/connect/[hidden]'],
    ['https://name:word@example.com/a', 'https://example.com/a'],
    ['/any/ps_kind_abcdefghijklmnop1234', '/any/[hidden]'],
  ])('given %s, should give %s', (address, expected) => {
    expect(trimAddress(address)).toBe(expected);
  });

  it('given a route pattern, should keep the name of the part', () => {
    expect(trimAddress('/s/[token]')).toBe('/s/[token]');
    expect(trimAddress('/s/:token')).toBe('/s/:token');
  });
});

describe('trimAddresses', () => {
  it.each([
    ['GET /api/share/abc123?x=1 failed', 'GET /api/share/[hidden] failed'],
    ['at run (https://example.com/_next/a.js?v=1:10:5)', 'at run (https://example.com/_next/a.js:10:5)'],
    ['Visit "https://example.com/invite/abc#x" now', 'Visit "https://example.com/invite/[hidden]" now'],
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

describe('trimReport', () => {
  it('should reach every depth and leave the original alone', () => {
    const report = { request: { url: '/s/abc?x=1', headers: { Referer: 'https://example.com/invite/abc' } }, spans: [{ data: { 'http.url': '/a?x=1' } }], count: 3, none: null };
    expect(trimReport(report)).toEqual({ request: { url: '/s/[hidden]', headers: { Referer: 'https://example.com/invite/[hidden]' } }, spans: [{ data: { 'http.url': '/a' } }], count: 3, none: null });
    expect(report.request.url).toBe('/s/abc?x=1');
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
