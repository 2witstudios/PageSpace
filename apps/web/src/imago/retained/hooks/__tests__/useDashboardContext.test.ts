// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useParams, usePathname } from '@/imago/routing/navigation';
import { useDashboardContext } from '@/imago/retained/hooks/useDashboardContext';

const at = (pathname: string, params: Record<string, string>) => {
  vi.mocked(usePathname).mockReturnValue(pathname);
  vi.mocked(useParams).mockReturnValue(params);
  return renderHook(() => useDashboardContext()).result.current.isDashboardContext;
};
const inDrive = { driveId: 'drive-123' };

describe('useDashboardContext', () => {
  it.each([
    ['the home screen', '/', {}],
    ['a drive', '/drive-123', inDrive],
  ])('is true at %s, where Imago holds the middle', (_name, pathname, params) => {
    expect(at(pathname, params)).toBe(true);
  });

  it.each([
    ['a page', '/drive-123/files/page-456', { ...inDrive, pageId: 'page-456' }],
    ['a drive’s settings', '/drive-123/settings', inDrive],
    ['a drive’s calendar', '/drive-123/calendar/view', inDrive],
    ['a drive’s tasks', '/drive-123/tasks', inDrive],
    ['a drive’s channels', '/drive-123/messages', inDrive],
    ['a channel', '/drive-123/messages/page-1', { ...inDrive, pageId: 'page-1' }],
    ['a direct message', '/dm/conv-789', { conversationId: 'conv-789' }],
    ['the account pages', '/account', {}],
  ])('is false on %s', (_name, pathname, params) => {
    expect(at(pathname, params)).toBe(false);
  });
});
