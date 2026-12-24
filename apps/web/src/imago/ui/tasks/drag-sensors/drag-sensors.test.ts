// @vitest-environment jsdom
import { KeyboardSensor, MouseSensor, PointerSensor, TouchSensor, type SensorDescriptor, type SensorOptions } from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { renderHook } from '@testing-library/react';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { useTaskDragSensors } from './drag-sensors';

const sensorsOf = () =>
  renderHook(() => useTaskDragSensors({ coordinateGetter: sortableKeyboardCoordinates })).result.current as SensorDescriptor<SensorOptions>[];

/** A sensor's activation constraint, which only the pointer-like sensors' options carry. */
const constraintOf = (descriptor: SensorDescriptor<SensorOptions> | undefined): unknown =>
  (descriptor?.options as { readonly activationConstraint?: unknown } | undefined)?.activationConstraint;

describe('useTaskDragSensors', () => {
  test('a mouse, a finger and the keyboard can each drag', () => {
    const sensors = sensorsOf();
    assert({
      given: 'the task views’ drag sensors',
      should: 'take the mouse, touch and the keyboard, not the pointer sensor a touch scroll cancels',
      actual: sensors.map((descriptor) => descriptor.sensor),
      expected: [MouseSensor, TouchSensor, KeyboardSensor],
    });
    assert({
      given: 'PointerSensor',
      should: 'not be among them',
      actual: sensors.some((descriptor) => descriptor.sensor === PointerSensor),
      expected: false,
    });
  });

  test('a click stays a click and a swipe stays a scroll', () => {
    const [mouse, touch] = sensorsOf();
    assert({
      given: 'the mouse sensor',
      should: 'start once the pointer travels 4px, so a click on the handle stays a click',
      actual: constraintOf(mouse),
      expected: { distance: 4 },
    });
    assert({
      given: 'the touch sensor',
      should: 'start on a 250ms press that holds within 5px, so a swipe over a handle scrolls the view',
      actual: constraintOf(touch),
      expected: { delay: 250, tolerance: 5 },
    });
  });
});
