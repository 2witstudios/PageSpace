// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { render, screen } from '@testing-library/react';
import { Command, CommandInput } from '../command';

describe('CommandInput', () => {
  test('the search never draws a halo', () => {
    render(<Command><CommandInput placeholder="Search drives…" /></Command>);

    assert({
      given: 'a cmdk search box (the drive selector, the page, agent and environment pickers, quick create)',
      should: 'drop the global focus halo, which the dialog around it clips into an uneven border, as the ⌘K palette does',
      actual: screen.getByPlaceholderText('Search drives…').className.split(' ').includes('focus-visible:shadow-none'),
      expected: true,
    });
  });
});
