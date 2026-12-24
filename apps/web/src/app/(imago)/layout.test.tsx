import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { isValidElement, type ReactNode } from 'react';
import { ThemeProvider, useThemePreference } from '@/imago/lib/theme/theme-provider';
import { TextSizeProvider, useTextSize } from '@/imago/lib/text-size/text-size-provider';
import { findElement } from '@/imago/ui/test-support/find-element';

// Request-scoped Next APIs have no request outside a server; the layout's own
// logic (cookie → data-theme) runs for real against these request stand-ins.
const request = vi.hoisted(() => ({ cookie: undefined as string | undefined, textSize: undefined as string | undefined }));

vi.mock('server-only', () => ({}));
vi.mock('@/imago/lib/native/deep-links/deep-link-handler', () => ({ DeepLinkHandler: () => <i data-opens-tapped-links="" /> }));
vi.mock('next/server', () => ({ connection: async () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === 'theme' && request.cookie !== undefined
        ? { name, value: request.cookie }
        : name === 'imago-text-size' && request.textSize !== undefined
          ? { name, value: request.textSize }
          : undefined,
  }),
  headers: async () => new Headers({ 'x-nonce': 'test-nonce' }),
}));
vi.mock('next/font/google', () => ({
  Geist: () => ({ variable: 'font-sans-var' }),
  Geist_Mono: () => ({ variable: 'font-mono-var' }),
}));

const renderHtml = async (
  cookie: string | undefined,
  children: React.ReactNode = null,
): Promise<string> => {
  request.cookie = cookie;
  const { default: RootLayout } = await import('./layout');
  return renderToStaticMarkup(await RootLayout({ children }));
};

function ThemeProbe() {
  return <p>{useThemePreference().preference}</p>;
}

const dataTheme = (html: string): string | undefined =>
  html.match(/<html[^>]*\sdata-theme="([^"]*)"/)?.[1];

describe('RootLayout theme', () => {
  beforeEach(() => {
    request.cookie = undefined;
  });

  test('the classic theme cookie', async () => {
    assert({
      given: 'theme=light, theme=dark and theme=system',
      should: 'render <html data-theme> in the served HTML, before any script runs',
      actual: [
        dataTheme(await renderHtml('light')),
        dataTheme(await renderHtml('dark')),
        dataTheme(await renderHtml('system')),
      ],
      expected: ['light', 'dark', 'system'],
    });
  });

  test('no or an unknown cookie', async () => {
    assert({
      given: 'no theme cookie and an unknown value',
      should: 'render the system theme, as classic does',
      actual: [
        dataTheme(await renderHtml(undefined)),
        dataTheme(await renderHtml('sepia')),
      ],
      expected: ['system', 'system'],
    });
  });

  test('the theme switcher state', async () => {
    const probed = async (cookie: string | undefined) =>
      /<p>([^<]*)<\/p>/.exec(await renderHtml(cookie, <ThemeProbe />))?.[1];

    assert({
      given: 'each theme cookie and none',
      should: "seed the page's theme state with the same preference as data-theme",
      actual: [
        await probed('light'),
        await probed('dark'),
        await probed('system'),
        await probed(undefined),
      ],
      expected: ['light', 'dark', 'system', 'system'],
    });
  });
});

describe('RootLayout deployment mode', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('the server’s runtime mode', async () => {
    const served = async (mode: string | undefined) => {
      vi.stubEnv('DEPLOYMENT_MODE', mode);
      return (await renderHtml(undefined)).match(/<html[^>]*\sdata-deployment-mode="([^"]*)"/)?.[1];
    };

    assert({
      given: 'one image run as a tenant, on-prem and with no mode set',
      should: 'tell the browser which it is, so tenants see no cloud billing (IMX-3.10)',
      actual: [await served('tenant'), await served('onprem'), await served(undefined)],
      expected: ['tenant', 'onprem', 'cloud'],
    });
  });
});

function TextSizeProbe() {
  return <p>{useTextSize().size}</p>;
}

const dataTextSize = (html: string): string | undefined =>
  html.match(/<html[^>]*\sdata-text-size="([^"]*)"/)?.[1];

describe('RootLayout text size', () => {
  beforeEach(() => {
    request.cookie = undefined;
    request.textSize = undefined;
  });

  afterEach(() => {
    request.textSize = undefined;
  });

  const served = async (textSize: string | undefined, children: React.ReactNode = null) => {
    request.textSize = textSize;
    return renderHtml(undefined, children);
  };

  test('the imago-text-size cookie', async () => {
    assert({
      given: 'each text-size cookie',
      should: 'render <html data-text-size> in the served HTML, so nothing flashes',
      actual: [
        dataTextSize(await served('small')),
        dataTextSize(await served('default')),
        dataTextSize(await served('large')),
        dataTextSize(await served('larger')),
      ],
      expected: ['small', 'default', 'large', 'larger'],
    });
  });

  test('no or an unknown cookie', async () => {
    assert({
      given: 'no text-size cookie and an unknown value',
      should: 'render the default size',
      actual: [dataTextSize(await served(undefined)), dataTextSize(await served('huge'))],
      expected: ['default', 'default'],
    });
  });

  test('the text-size control state', async () => {
    assert({
      given: 'a larger cookie and none',
      should: "seed the page's text-size state with the same size as data-text-size",
      actual: [
        /<p>([^<]*)<\/p>/.exec(await served('larger', <TextSizeProbe />))?.[1],
        /<p>([^<]*)<\/p>/.exec(await served(undefined, <TextSizeProbe />))?.[1],
      ],
      expected: ['larger', 'default'],
    });
  });
});

describe('RootLayout nonce', () => {
  test('the webpack nonce script', async () => {
    assert({
      given: 'a request',
      should: 'render the page with the request nonce on the webpack nonce script',
      actual: (await renderHtml(undefined)).includes('<script nonce="test-nonce">'),
      expected: true,
    });
  });
});

// The not-found page below this layout answers signed-out visitors, so nothing here may need a
// viewer: the API client and the realtime socket are the (shell) layout's (routes.test.tsx).
describe('RootLayout providers', () => {
  test('their nesting', async () => {
    request.cookie = undefined;
    const { default: RootLayout } = await import('./layout');
    const page = <main data-page="" />;
    const theme = findElement(await RootLayout({ children: page }), (element) => element.type === ThemeProvider);
    const textSize = theme?.props.children;

    assert({
      given: 'the root layout',
      should: 'nest ThemeProvider > TextSizeProvider > the page, and nothing between',
      actual: isValidElement<{ children?: ReactNode }>(textSize) && [textSize.type === TextSizeProvider, textSize.props.children === page],
      expected: [true, true],
    });
  });
});

describe('RootLayout viewport', () => {
  test('safe areas', async () => {
    const { viewport } = await import('./layout');

    assert({
      given: 'the root viewport',
      should: 'cover the notch and home indicator so env(safe-area-inset-*) reports them',
      actual: [viewport.width, viewport.initialScale, viewport.viewportFit],
      expected: ['device-width', 1, 'cover'],
    });
  });

  test('on-screen keyboard', async () => {
    const { viewport } = await import('./layout');

    assert({
      given: 'the root viewport',
      should: 'let the on-screen keyboard resize the layout viewport (Chrome/Firefox Android), so 100dvh ends at the keyboard there',
      actual: viewport.interactiveWidget,
      expected: 'resizes-content',
    });
  });

  test('pinch zoom', async () => {
    const { viewport } = await import('./layout');

    assert({
      given: 'the root viewport',
      should: 'not cap the zoom level, so users can enlarge any page',
      actual: 'maximumScale' in viewport,
      expected: false,
    });
  });
});

describe('RootLayout native pre-paint', () => {
  beforeEach(() => {
    request.cookie = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('the first script stamps touch and the iOS app before paint', async () => {
    const { NATIVE_PREPAINT_SCRIPT } = await import('@/imago/lib/native/native-prepaint');
    const html = await renderHtml(undefined);
    const firstScript = html.match(/<body[^>]*><script nonce="test-nonce">([\s\S]*?)<\/script>/)?.[1];

    assert({
      given: 'the served document',
      should: 'open <body> with the nonce-carrying pre-paint script (data-pointer, capacitor-ios), as classic’s root layout does',
      actual: firstScript,
      expected: NATIVE_PREPAINT_SCRIPT,
    });
  });
});

describe('RootLayout: links tapped in the native app', () => {
  test('any page, the not-found page included', async () => {
    assert({
      given: 'a page outside the signed-in shell',
      should: 'mount the handler that opens a tapped link, once',
      actual: (await renderHtml(undefined)).split('data-opens-tapped-links').length - 1,
      expected: 1,
    });
  });
});
