// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { ChoiceMenu } from '../../components/popover/menu';
import { Popover } from '../../components/popover/popover';
import { openTaskField } from './task-row-fields';

HTMLElement.prototype.scrollIntoView ??= () => {};

afterEach(cleanup);

const fields = () =>
  render(
    <div data-card="">
      <ChoiceMenu
        label="Priority"
        value="medium"
        options={[{ value: 'high', label: 'High' }, { value: 'medium', label: 'Medium' }]}
        choose={() => undefined}
        trigger={<button type="button" data-field="priority">Priority</button>}
      />
      <Popover label="Due date" trigger={<button type="button" data-field="due">Due</button>}>
        {() => <p>Calendar</p>}
      </Popover>
    </div>,
  ).container.querySelector('[data-card]');

describe('openTaskField() (IMX-6.13)', () => {
  test('opens the priority menu and the due-date popover', () => {
    const card = fields();
    act(() => openTaskField(card, 'priority'));
    const menu = screen.queryByRole('menu', { name: 'Priority' }) !== null;
    const focusedPriority = document.activeElement?.getAttribute('role') === 'menuitemradio' || document.activeElement?.getAttribute('data-field') === 'priority';
    cleanup();
    const again = fields();
    act(() => openTaskField(again, 'due'));
    assert({
      given: 'a card’s priority menu and due-date popover, each opened by name',
      should: 'open each control, with focus inside or on it',
      actual: [menu, focusedPriority, screen.queryByRole('dialog', { name: 'Due date' })?.textContent],
      expected: [true, true, 'Calendar'],
    });
  });

  test('a field the card does not draw', () => {
    const card = fields();
    act(() => openTaskField(card, 'assignees'));
    assert({
      given: 'no people control on the card',
      should: 'open nothing',
      actual: [screen.queryByRole('menu'), screen.queryByRole('dialog')],
      expected: [null, null],
    });
  });
});
