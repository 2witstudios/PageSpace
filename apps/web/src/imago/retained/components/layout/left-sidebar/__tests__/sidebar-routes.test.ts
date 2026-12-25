// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, test, expect } from 'vitest';
import { resolveSidebarVariant } from '@/imago/retained/components/layout/left-sidebar/sidebar-routes';

describe('resolveSidebarVariant', () => {
  test("does not swallow a drive's ordinary page route", () => {
    expect(resolveSidebarVariant('/dashboard/drive-1/page-1')).toBe('default');
  });

  test('routes both Agents shapes to the Agents sidebar', () => {
    expect(resolveSidebarVariant('/dashboard/agents')).toBe('agents');
    expect(resolveSidebarVariant('/dashboard/drive-1/agents')).toBe('agents');
  });

  // An Agents selection is `?agent=&c=`, which `usePathname` never carries — so
  // the pathname this resolves from is byte-identical before and after every
  // selection, which is the same fact as "selecting remounts nothing".

  test('does not swallow a page whose id merely starts with the segment', () => {
    expect(resolveSidebarVariant('/dashboard/drive-1/agents-archive')).toBe('default');
    expect(resolveSidebarVariant('/dashboard/agentsx')).toBe('default');
  });

  test('leaves the existing swaps alone', () => {
    expect(resolveSidebarVariant('/dashboard/dms')).toBe('dms');
    expect(resolveSidebarVariant('/dashboard/dms/thread-1')).toBe('dms');
    expect(resolveSidebarVariant('/dashboard/channels')).toBe('channels');
    expect(resolveSidebarVariant('/dashboard/drive-1/channels')).toBe('channels');
    expect(resolveSidebarVariant('/dashboard')).toBe('default');
  });
});
