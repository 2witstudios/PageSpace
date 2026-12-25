// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('framer-motion', () => ({}));

import OfflinePage from '../page';

describe('OfflinePage', () => {
  it('given the app is offline, should say so and offer Try again', () => {
    render(<OfflinePage />);
    expect(screen.getByRole('heading', { name: "You're offline" })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('should render the secondary Try again button', () => {
    render(<OfflinePage />);
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveClass('border-auth-border-strong');
  });
});
