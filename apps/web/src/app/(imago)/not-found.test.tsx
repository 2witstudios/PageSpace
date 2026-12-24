// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/imago/lib/native/push/push-taps', () => ({ PushTapHandler: () => <i data-opens-tapped-pushes="" /> }));

import NotFoundPage from './not-found';

describe('the not-found page', () => {
  it('offers home, back and where to report it, as classic\'s did', () => {
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => undefined);
    const { container } = render(<NotFoundPage />);
    // In the native app a tapped notification opens from here too.
    expect(container.querySelector('[data-opens-tapped-pushes]')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
    // Imago's own path for home; its Link writes the browser address (routing/link.test.tsx).
    expect(screen.getByRole('link', { name: 'Go to PageSpace' }).getAttribute('href')).toBe('/');
    expect(screen.getByRole('link', { name: 'report it' }).getAttribute('href')).toBe('https://github.com/2witstudios/PageSpace/issues');
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(back).toHaveBeenCalledTimes(1);
  });
});
