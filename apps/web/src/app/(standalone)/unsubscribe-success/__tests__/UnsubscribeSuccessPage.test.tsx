// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const searchParamsState: { type: string | null } = { type: 'PAGE_SHARED' };

vi.mock('next/navigation', () => ({
  useSearchParams: () => ({
    get: (key: string) => (key === 'type' ? searchParamsState.type : null),
  }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { UnsubscribeSuccessView } from '../UnsubscribeSuccessView';

const UnsubscribeSuccessPage = ({ preferencesHref = '/account/notifications' }: { preferencesHref?: string }) => (
  <UnsubscribeSuccessView preferencesHref={preferencesHref} />
);

afterEach(() => {
  searchParamsState.type = 'PAGE_SHARED';
});

describe('UnsubscribeSuccessPage', () => {
  it.each([
    ['PAGE_SHARED', 'Page Shared'],
    ['NEW_DIRECT_MESSAGE', 'Direct Messages'],
    ['PRODUCT_UPDATE', 'Product Updates'],
  ])('given type %s, should name the %s emails it stopped', (type, label) => {
    searchParamsState.type = type;
    render(<UnsubscribeSuccessPage />);
    expect(screen.getByRole('heading', { name: 'Unsubscribed Successfully' })).toBeInTheDocument();
    expect(screen.getByText(label, { selector: 'strong' })).toBeInTheDocument();
  });

  it('should link the preferences and the way back to PageSpace', () => {
    render(<UnsubscribeSuccessPage />);
    expect(screen.getByRole('link', { name: 'Manage All Preferences' })).toHaveAttribute('href', '/account/notifications');
    expect(screen.getByRole('link', { name: 'Return to PageSpace' })).toHaveAttribute('href', '/d');
  });

  it('given a preferences address, should point Manage All Preferences at /imago/account/notifications', () => {
    render(<UnsubscribeSuccessPage preferencesHref="/imago/account/notifications" />);
    expect(screen.getByRole('link', { name: 'Manage All Preferences' })).toHaveAttribute(
      'href',
      '/imago/account/notifications',
    );
    expect(screen.getByRole('link', { name: 'Return to PageSpace' })).toBeInTheDocument();
  });
});
