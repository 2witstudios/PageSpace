// @vitest-environment jsdom
import { KeyboardSensor, MouseSensor, TouchSensor, type SensorDescriptor, type SensorOptions } from '@dnd-kit/core';
import { renderHook } from '@testing-library/react';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { useSortableTreeSensors } from './sortable-tree-sensors';

describe('useSortableTreeSensors', () => {
  test('the page tree drags by mouse, by a finger’s long press, and by keyboard', () => {
    const sensors = renderHook(() => useSortableTreeSensors()).result.current as SensorDescriptor<SensorOptions>[];
    assert({
      given: 'the page tree’s drag sensors',
      should: 'take mouse (8px travel), touch (a 250ms press within 5px, so a swipe still scrolls) and keyboard',
      actual: sensors.map((descriptor) => [descriptor.sensor, (descriptor.options as { readonly activationConstraint?: unknown }).activationConstraint ?? null]),
      expected: [
        [MouseSensor, { distance: 8 }],
        [TouchSensor, { delay: 250, tolerance: 5 }],
        [KeyboardSensor, null],
      ],
    });
  });
});
