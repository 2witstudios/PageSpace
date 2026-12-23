import { describe, expect, it } from 'vitest';
import { PAGE_ADDRESS_SOURCE, PAGE_LINK_SOURCE } from '../page-address';
import { extractPageUrls, parsePageUrl } from '../page-url-parser';

const groups = (source: string, text: string): readonly string[] | null => new RegExp(source).exec(text)?.slice(1) ?? null;

const ADDRESSES = ['/dashboard/d1/p1', '/imago/d1/files/p1', '/d/d1/files/p1', '/d/d1/messages/p1', '/d/d1/tasks/p1'];

describe('the address of a page', () => {
  it.each(ADDRESSES)('given %s, should read the drive and the page', (address) => {
    for (const source of [PAGE_ADDRESS_SOURCE, PAGE_LINK_SOURCE]) expect(groups(source, address)).toEqual(['d1', 'p1']);
    expect(groups(PAGE_LINK_SOURCE, `${address}/?x=1#part`)).toEqual(['d1', 'p1']);
    expect(parsePageUrl(address)).toEqual({ driveId: 'd1', pageId: 'p1' });
    expect(parsePageUrl(`https://pagespace.ai${address}?x=1`)).toEqual({ driveId: 'd1', pageId: 'p1' });
    expect(extractPageUrls(`see ${address} now`)).toEqual([{ driveId: 'd1', pageId: 'p1' }]);
  });

  it.each([
    ['a drive', '/d/d1'],
    ['a drive’s files', '/d/d1/files'],
    ['a tool’s screen', '/d/d1/tasks/view'],
    ['a folder', '/d/d1/files/browse/f1'],
    ['a drive’s settings', '/d/d1/settings/general'],
    ['an account page', '/account/plan'],
  ])('given %s, should read no page', (_name, address) => {
    for (const source of [PAGE_ADDRESS_SOURCE, PAGE_LINK_SOURCE]) expect(groups(source, address)).toBeNull();
    expect(parsePageUrl(address)).toBeNull();
  });

  it('given a page whose id starts like a screen’s name, should still read it', () => {
    expect(parsePageUrl('/d/d1/files/viewpoint')).toEqual({ driveId: 'd1', pageId: 'viewpoint' });
  });

  it('given the address of a file’s bytes, should not read it as a link to the page', () => {
    for (const address of ADDRESSES) expect(groups(PAGE_LINK_SOURCE, `${address}/view`)).toBeNull();
  });
});
