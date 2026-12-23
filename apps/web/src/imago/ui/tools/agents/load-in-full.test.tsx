// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LoadInFull } from './load-in-full';

afterEach(() => vi.unstubAllGlobals());

it('loads the address as a new document, under Imago\'s own path', () => {
  const replace = vi.fn();
  vi.stubGlobal('location', { replace });
  render(<LoadInFull address="/c/c1?drive=d1" />);
  expect(replace.mock.calls).toEqual([['/imago/c/c1?drive=d1']]);
  expect(screen.getByText('Opening conversation…')).toBeTruthy();
});
