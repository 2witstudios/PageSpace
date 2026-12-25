// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import EmailVerified from '../page';

describe('EmailVerified page', () => {
  it('should show the status card and send "Go to Dashboard" to /d', () => {
    render(<EmailVerified />);

    expect(screen.getByRole('heading', { level: 1, name: 'Email Verified!' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Dashboard' })).toHaveAttribute('href', '/d');
  });
});
