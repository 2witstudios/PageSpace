import { describe, expect, it } from 'vitest';
import { findUnownedPublishedFiles, type PublishRecord, type SiteRecord } from '../unowned-published-files';

const sites: SiteRecord[] = [
  { driveId: 'd1', prefix: 'acme', rootPageId: 'home', notFoundInTrash: false },
  { driveId: 'd1', prefix: 'docs.example.com', rootPageId: 'about', notFoundInTrash: true },
  { driveId: 'd2', prefix: 'empty', rootPageId: 'unpublished', notFoundInTrash: false },
];
const published: PublishRecord[] = [
  { pageId: 'home', driveId: 'd1', path: 'home', artifactKey: 'published/acme/home/index.html', inTrash: false },
  { pageId: 'about', driveId: 'd1', path: 'team/about', artifactKey: 'published/earlier/team/about/index.html', inTrash: false },
  { pageId: 'binned', driveId: 'd1', path: 'binned', artifactKey: 'published/acme/binned/index.html', inTrash: true },
];

describe('findUnownedPublishedFiles', () => {
  it('leaves out everything a site serves: pages, roots, copies, site files, paused files', () => {
    expect(findUnownedPublishedFiles([
      'published/acme/home/index.html',
      'published/acme/index.html',
      'published/acme/robots.txt',
      'published/acme/sitemap.xml',
      'published/acme/404.html',
      'published/docs.example.com/home/index.html',
      'published/docs.example.com/team/about/index.html',
      'published/docs.example.com/index.html',
      'published/earlier/team/about/index.html',
      'suspended/acme/home/index.html',
      'assets/abc',
    ], sites, published)).toEqual([]);
  });

  it('lists files without a published page and files of an address nobody has', () => {
    expect(findUnownedPublishedFiles([
      'published/acme/old/index.html',
      'suspended/acme/old/index.html',
      'published/acme/old/robots.txt',
      'published/empty/index.html',
      'published/gone/index.html',
      'published/gone/robots.txt',
    ], sites, published)).toEqual([
      { key: 'published/acme/old/index.html', reason: 'no_page' },
      { key: 'suspended/acme/old/index.html', reason: 'no_page' },
      { key: 'published/acme/old/robots.txt', reason: 'no_page' },
      { key: 'published/empty/index.html', reason: 'no_page' },
      { key: 'published/gone/index.html', reason: 'no_site' },
      { key: 'published/gone/robots.txt', reason: 'no_site' },
    ]);
  });

  it('lists files whose page is in the trash, copies and a 404 page made from one included', () => {
    expect(findUnownedPublishedFiles([
      'published/acme/binned/index.html',
      'published/docs.example.com/binned/index.html',
      'published/docs.example.com/404.html',
      'published/acme/404.html',
    ], sites, published)).toEqual([
      { key: 'published/acme/binned/index.html', reason: 'in_trash' },
      { key: 'published/docs.example.com/binned/index.html', reason: 'in_trash' },
      { key: 'published/docs.example.com/404.html', reason: 'in_trash' },
    ]);
  });
});
