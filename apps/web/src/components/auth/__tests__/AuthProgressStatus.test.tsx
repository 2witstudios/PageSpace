// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AuthProgressStatus } from '../AuthProgressStatus';

describe('AuthProgressStatus', () => {
  it('given lines, should show one paragraph each under the title', () => {
    render(<AuthProgressStatus kind="failed" title="Sign-in failed" lines={['The link expired.', 'Ask for a new one.']} />);
    const title = screen.getByRole('heading', { level: 1, name: 'Sign-in failed' });
    expect([...(title.nextElementSibling?.children ?? [])].map((line) => line.textContent)).toEqual(['The link expired.', 'Ask for a new one.']);
  });

  it('given no lines, should leave no empty body under the title', () => {
    render(<AuthProgressStatus kind="running" title="Signing you in…" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Signing you in…' }).nextElementSibling).toBeNull();
  });
});
