// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../LeaveClassic', () => ({ LeaveClassic: () => <p>leaving</p> }));

import { ClassicGate } from '../ClassicGate';

afterEach(() => vi.unstubAllEnvs());

describe('ClassicGate', () => {
  it('never renders classic in a deployment', () => {
    render(<ClassicGate><p>classic</p></ClassicGate>);
    expect(screen.queryByText('classic')).toBeNull();
    expect(screen.getByText('leaving')).toBeTruthy();
  });

  it('renders classic for its own end-to-end tests', () => {
    vi.stubEnv('E2E_SERVE_CLASSIC', 'true');
    render(<ClassicGate><p>classic</p></ClassicGate>);
    expect(screen.getByText('classic')).toBeTruthy();
  });
});
