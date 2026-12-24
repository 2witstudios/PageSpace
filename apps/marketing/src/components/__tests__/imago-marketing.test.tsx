import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ThemeToggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/components/sections/landing/HeroBackdrop', () => ({ HeroBackdrop: () => null }));

import { APP_STORE_URL } from '@/lib/app-store';
import { pageMetadata } from '@/lib/metadata';
import { callRows, type ImagoToolCall } from '../imago/ImagoWindow';
import { SiteFooter } from '../SiteFooter';
import { HeroSection } from '../sections/HeroSection';
import { HomeschoolAITutorSection, HomeschoolHeroSection } from '../sections/HomeschoolSections';
import { MockCard, PAGE_TYPES } from '../sections/landing/mocks';
import DownloadsPage from '@/app/downloads/page';

const count = (html: string, pattern: RegExp) => (html.match(pattern) ?? []).length;

describe('product pictures show Imago', () => {
  const pictures = {
    hero: () => <HeroSection />,
    'homeschool hero': () => <HomeschoolHeroSection />,
    'homeschool tutor': () => <HomeschoolAITutorSection />,
    'page-type cards': () => <>{PAGE_TYPES.map((t) => <MockCard type={t} key={t.id} />)}</>,
  };
  it.each(Object.entries(pictures))('%s has no model picker and no classic chat tabs', (_, render) => {
    const html = renderToStaticMarkup(render());
    expect(html).toContain('class="imw');
    expect(html).not.toMatch(/Opus|Anthropic|>Activity<|Drive Home/);
  });

  it('keeps the hero to one heading, with the demo parts HeroDemo plays', () => {
    const html = renderToStaticMarkup(<HeroSection />);
    expect(count(html, /<h[1-6]/g)).toBe(1);
    expect(count(html, /data-demo-part="tool"/g)).toBe(3);
    for (const part of ['prompt', 'reply', 'tasks-count']) {
      expect(count(html, new RegExp(`data-demo-part="${part}"`, 'g'))).toBe(1);
    }
  });
});

it('homeschool: the document shows what Imago says it added', () => {
  const doc = renderToStaticMarkup(<HomeschoolHeroSection />).split('class="imw-doc"')[1].split('class="imw-chat"')[0];
  for (const added of ['The Witch of Blackbird Pond', 'Ben and Me', 'copywork']) expect(doc).toContain(added);
});

it('the Imago drawing does not need light-dark(), which older Safari lacks', () => {
  const css = readFileSync(path.resolve(__dirname, '../imago/imago-window.css'), 'utf8');
  expect(css).not.toMatch(/: [^;]*light-dark\(/);
});

describe("Imago's orb is the app's own, not a drawing of it", () => {
  const css = readFileSync(path.resolve(__dirname, '../imago/imago-window.css'), 'utf8');

  it('uses captured frames that exist, under the one marketing prefix the proxy routes', () => {
    const files = [...css.matchAll(/url\("(\/_marketing\/orb\/[^"]+)"\)/g)].map((m) => m[1]);
    expect(files).toHaveLength(6);
    for (const file of files) expect(existsSync(path.resolve(__dirname, '../../../public', `.${file}`))).toBe(true);
  });
});

describe('tool calls read as the app words them', () => {
  it('folds back-to-back reads and creates, but never an edit or a task', () => {
    const titles = (calls: ImagoToolCall[]) => callRows(calls).map((row) => row.title);
    expect(titles([{ tool: 'read', target: 'Spec' }, { tool: 'read', target: 'Brief' }, { tool: 'create', target: 'Plan' }])).toEqual([
      'Ran 3 commands (Read ×2, Create ×1)',
    ]);
    expect(titles([{ tool: 'read', target: 'Spec' }, { tool: 'replace', target: 'Plan' }, { tool: 'createTask', target: 'Brief support' }])).toEqual([
      'Read: "Spec"',
      'Replace: "Plan"',
      'Created task: "Brief support"',
    ]);
  });
});

describe('the iPhone app', () => {
  it('serves its badge from the one marketing prefix the proxy routes', () => {
    const sources = [...renderToStaticMarkup(<SiteFooter />).matchAll(/src="([^"]*app-store[^"]*)"/g)].map((m) => m[1]);
    expect(sources).toHaveLength(2);
    for (const src of sources) {
      expect(src).toMatch(/^\/_marketing\//);
      expect(existsSync(path.resolve(__dirname, '../../../public', `.${src}`))).toBe(true);
    }
  });

  it('is linked to the App Store from the hero, the footer and downloads', () => {
    for (const el of [<HeroSection key="h" />, <SiteFooter key="f" />, <DownloadsPage key="d" />]) {
      expect(renderToStaticMarkup(el)).toContain(`href="${APP_STORE_URL}"`);
    }
  });

  it('is offered in Safari on the home and downloads pages only, never on the legal pages the app opens', () => {
    expect(pageMetadata.home.itunes).toEqual({ appId: '6758412300' });
    expect(pageMetadata.downloads.itunes).toEqual({ appId: '6758412300' });
    expect(pageMetadata.pricing.itunes).toBeUndefined();
  });
});

it('links the new-interface post and the "Where did X go?" page from the hero and the footer', () => {
  for (const html of [renderToStaticMarkup(<HeroSection />), renderToStaticMarkup(<SiteFooter />)]) {
    expect(html).toContain('href="/blog/the-new-pagespace"');
    expect(html).toContain('href="/docs/where-did-it-go"');
  }
});

/** WCAG luminance of an `oklch(L C H)` colour. */
function luminance(token: string): number {
  const css = readFileSync(path.resolve(__dirname, '../../app/globals.css'), 'utf8');
  const [, l, c, h] = css.match(new RegExp(`--${token}: oklch\\(([\\d.]+) ([\\d.]+) ([\\d.]+)\\)`))!.map(Number);
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const [L, M, S] = [
    l + 0.3963377774 * a + 0.2158037573 * b,
    l - 0.1055613458 * a - 0.0638541728 * b,
    l - 0.0894841775 * a - 1.291485548 * b,
  ].map((v) => v ** 3);
  const rgb = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ].map((v) => Math.min(1, Math.max(0, v)));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

it.each(['cta', 'cta-hover'])('filled buttons meet WCAG AA on --%s', (ground) => {
  expect((luminance('cta-foreground') + 0.05) / (luminance(ground) + 0.05)).toBeGreaterThanOrEqual(4.5);
});
