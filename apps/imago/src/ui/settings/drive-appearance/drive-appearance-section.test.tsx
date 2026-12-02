// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import useSWR from 'swr';
import { MARK_COLORS, markColorName } from '@pagespace/lib/avatars/avatar-core';
import { ImagoSWRProvider } from '@/api/swr-provider';
import { useDriveStore } from '@/retained/hooks/useDrive';
import { fetchWithAuth } from '@/retained/lib/auth/auth-fetch';
import { DRIVES } from '../../frame/drives/drives';
import { click, mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';
import { DriveAppearanceSection } from './drive-appearance-section';

vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn() }));

afterEach(() => {
  unmountAll();
  useDriveStore.getState().reset();
  vi.resetAllMocks();
});

const drivePath = '/api/drives/d1';
const avatarPath = drivePath + '/avatar';
const orgAvatar = '/api/orgs/o1/avatar';
const shape = '[data-drive-mark]';

type DriveAppearance = { avatarUrl: string | null; color: string | null };

function DriveListMarks() {
  const { data } = useSWR<DriveAppearance[]>(DRIVES);
  const retained = useDriveStore((state) => state.drives[0]);
  const mark = (drive?: Partial<DriveAppearance>) => drive?.avatarUrl ?? drive?.color ?? 'default';
  return (
    <>
      <output data-list="swr">{mark(data?.[0])}</output>
      <output data-list="retained">{mark(retained)}</output>
    </>
  );
}

async function settle(check: () => void) {
  await vi.waitFor(async () => {
    await act(async () => {});
    check();
  });
}

const swatch = (root: ParentNode, color: string) =>
  root.querySelector<HTMLButtonElement>(`[aria-label="Color"] button[aria-label="${color}"]`)!;
const fileInput = (root: ParentNode) => root.querySelector<HTMLInputElement>('input[type=file]')!;
const removeButton = (root: ParentNode) =>
  [...root.querySelectorAll('button')].find((button) => button.textContent === 'Remove image');
const previewImage = (root: ParentNode) => root.querySelector(`${shape} img`)?.getAttribute('src');
const expectLists = (root: ParentNode, mark: string) =>
  expect([...root.querySelectorAll('[data-list]')].map((node) => node.textContent)).toEqual([mark, mark]);

async function open({
  kind = 'STANDARD',
  role = 'ADMIN',
  refuse = false,
  avatarUrl = null,
}: { kind?: 'HOME' | 'STANDARD'; role?: 'OWNER' | 'ADMIN' | 'MEMBER'; refuse?: boolean; avatarUrl?: string | null } = {}) {
  let appearance: DriveAppearance = { avatarUrl, color: null };
  const drive = () => ({ id: 'd1', name: 'Launch', orgId: 'o1', role, kind, ...appearance });
  const driveList = () => Response.json([drive()]);
  vi.mocked(fetchWithAuth).mockImplementation(async (path) => {
    if (path === DRIVES) return driveList();
    if (path === '/api/orgs') return Response.json({ organizations: [{ id: 'o1', avatarUrl: orgAvatar }] });
    throw new Error(`Unexpected retained fetch: ${path}`);
  });
  const web = fakeWeb({
    ['GET ' + drivePath]: () => Response.json(drive()),
    ['GET ' + DRIVES]: driveList,
    ['GET ' + drivePath + '/members']: () => Response.json({ members: [] }),
    ['GET ' + drivePath + '/imago-access']: () => Response.json({ enabled: true }),
    ['POST ' + avatarPath]: () => {
      appearance = { ...appearance, avatarUrl: avatarPath + '?v=1' };
      return Response.json(appearance);
    },
    ['DELETE ' + avatarPath]: () => {
      appearance = { ...appearance, avatarUrl: null };
      return Response.json(appearance);
    },
    ['PATCH ' + drivePath]: ({ body }) => {
      if (refuse) return Response.json({ error: 'Only drive admins can change appearance' }, { status: 403 });
      appearance = { ...appearance, ...(body as { color: string | null }) };
      return Response.json(appearance);
    },
  });
  await useDriveStore.getState().fetchDrives();
  const root = mount(
    <ImagoSWRProvider client={web.client}>
      <DriveAppearanceSection driveId="d1" />
      <DriveListMarks />
    </ImagoSWRProvider>,
  );
  await settle(() => expect(web.count('GET ' + drivePath)).toBe(1));
  return { root, web };
}

describe('DriveAppearanceSection', () => {
  test.each([
    ['STANDARD', 'ADMIN'],
    ['STANDARD', 'OWNER'],
    ['HOME', 'OWNER'],
    ['HOME', 'ADMIN'],
  ] as const)('shows the drive preview and palette to a %s drive %s', async (kind, role) => {
    const { root } = await open({ kind, role });
    await settle(() => expect(previewImage(root)).toBe(orgAvatar));
    const section = root.querySelector('section[aria-label="Appearance"]');
    expect(section?.querySelector('h2')?.textContent).toBe('Appearance');
    expect(fileInput(root).labels?.[0].textContent).toContain('Upload image');
    expect(removeButton(root)).toBeUndefined();
    expect([...root.querySelectorAll('[aria-label="Color"] button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['Default', ...MARK_COLORS.map(markColorName)]);
    expect(swatch(root, 'Default').getAttribute('aria-pressed')).toBe('true');
  });

  test('hides appearance from members even when the drive has an image', async () => {
    const { root } = await open({ role: 'MEMBER', avatarUrl: avatarPath });
    expect(root.querySelector('section[aria-label="Appearance"]')).toBeNull();
  });

  test('uploads and removes a drive image, refreshing both drive lists after each write', async () => {
    const { root, web } = await open();
    const image = new File(['image'], 'mark.png', { type: 'image/png' });
    const input = fileInput(root);
    Object.defineProperty(input, 'files', { value: [image] });
    act(() => input.dispatchEvent(new Event('change', { bubbles: true })));

    const uploadedUrl = avatarPath + '?v=1';
    await settle(() => {
      expectLists(root, uploadedUrl);
      expect(previewImage(root)).toBe(uploadedUrl);
      expect(removeButton(root)?.disabled).toBe(false);
    });
    const [upload] = web.writes();
    expect(upload).toMatchObject({ method: 'POST', url: avatarPath, csrf: 'tok-1' });
    expect(upload.body).toBeInstanceOf(FormData);
    expect((upload.body as FormData).get('file')).toMatchObject({ name: 'mark.png', type: 'image/png' });
    expect(fileInput(root).labels?.[0].textContent).toContain('Change image');

    click(removeButton(root)!);
    await settle(() => {
      expectLists(root, 'default');
      expect(previewImage(root)).toBe(orgAvatar);
      expect(removeButton(root)).toBeUndefined();
    });
    expect(web.writes()[1]).toMatchObject({ method: 'DELETE', url: avatarPath, csrf: 'tok-1' });
  });

  test('updates the preview and both drive lists on color changes and skips the current color', async () => {
    const { root, web } = await open();
    await settle(() => expectLists(root, 'default'));
    click(swatch(root, 'Default'));
    expect(web.writes()).toEqual([]);
    click(swatch(root, 'Teal'));
    expect(swatch(root, 'Teal').disabled).toBe(true);

    await settle(() => {
      expectLists(root, 'teal');
      expect(root.querySelector(shape)?.classList.contains('bg-mark-teal')).toBe(true);
      expect(previewImage(root)).toBeUndefined();
      expect(swatch(root, 'Teal').getAttribute('aria-pressed')).toBe('true');
      expect(swatch(root, 'Teal').disabled).toBe(false);
    });
    click(swatch(root, 'Teal'));
    expect(web.writes()).toHaveLength(1);
    click(swatch(root, 'Default'));
    await settle(() => {
      expectLists(root, 'default');
      expect(previewImage(root)).toBe(orgAvatar);
      expect(swatch(root, 'Default').getAttribute('aria-pressed')).toBe('true');
    });
    expect(web.writes()).toEqual([
      { method: 'PATCH', url: drivePath, csrf: 'tok-1', body: { color: 'teal' } },
      { method: 'PATCH', url: drivePath, csrf: 'tok-1', body: { color: null } },
    ]);
  });

  test('shows server refusals inline and re-enables the controls', async () => {
    const { root } = await open({ refuse: true });
    click(swatch(root, 'Teal'));
    expect(fileInput(root).disabled).toBe(true);
    await settle(() => {
      expect(root.querySelector('[role="alert"]')?.textContent).toBe('Only drive admins can change appearance');
      expect(fileInput(root).disabled).toBe(false);
      expect(swatch(root, 'Teal').disabled).toBe(false);
      expect(swatch(root, 'Default').getAttribute('aria-pressed')).toBe('true');
    });
  });
});
