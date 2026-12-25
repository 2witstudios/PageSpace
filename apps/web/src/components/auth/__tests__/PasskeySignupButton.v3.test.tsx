// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/hooks/useWebAuthnSupport', () => ({
  useWebAuthnSupport: () => true,
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

import { PasskeySignupButton } from '../PasskeySignupButton';

const LOCK_HINT = 'Locked to the address the invitation was sent to.';

async function expand() {
  await userEvent.click(screen.getByRole('button', { name: /create with passkey/i }));
}

describe('PasskeySignupButton — invite email lock hint', () => {
  it('given an invite that locks the email, should show the lock hint', async () => {
    render(
      <PasskeySignupButton csrfToken="csrf" lockedEmail="lena@studio.example" />,
    );
    await expand();

    expect(await screen.findByLabelText(/email/i)).toBeDisabled();
    expect(screen.getByText(LOCK_HINT)).toBeInTheDocument();
  });
});
