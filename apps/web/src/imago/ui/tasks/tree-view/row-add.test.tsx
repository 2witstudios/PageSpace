// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { InlineAdd } from '../../components/inline-add/inline-add';
import { click, mount, press, typeInto, unmountAll } from '../../test-support/dom';
import { RowAdd } from './row-add';

afterEach(unmountAll);

/** A row that opens when told to, as one does once its new subtask is in the tree. */
function Row() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-open="" onClick={() => setOpen(true)} />
      <button type="button" data-elsewhere="" />
      <ul>
        <li>
          {open ? null : <RowAdd add={() => {}} />}
          {open ? (
            <ul>
              <li data-add-under="">
                <InlineAdd label="Add subtask" placeholder="Subtask title" add={() => {}} />
              </li>
            </ul>
          ) : null}
        </li>
      </ul>
    </>
  );
}

const added = () => {
  const container = mount(<Row />);
  const get = (selector: string) => container.querySelector(selector) as HTMLElement;
  click(get('button[aria-label="Add subtask"]'));
  const field = get('input') as HTMLInputElement;
  typeInto(field, 'One');
  press(field, 'Enter');
  return get;
};

describe('RowAdd', () => {
  test('the row opening after an add', () => {
    const get = added();
    click(get('[data-open]'));
    assert({
      given: 'a subtask added, then the row opening',
      should: 'put the caret in the opened row’s field',
      actual: document.activeElement === get('[data-add-under] input'),
      expected: true,
    });
  });

  test('leaving before the row opens', () => {
    const get = added();
    act(() => get('[data-elsewhere]').focus());
    click(get('[data-open]'));
    assert({
      given: 'a subtask added, then focus moved elsewhere before the row opened',
      should: 'leave focus there and the opened row’s field at rest',
      actual: { stayed: document.activeElement === get('[data-elsewhere]'), field: get('[data-add-under] input') },
      expected: { stayed: true, field: null },
    });
  });
});
