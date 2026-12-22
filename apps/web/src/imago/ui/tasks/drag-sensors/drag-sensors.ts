import { KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type KeyboardSensorOptions } from '@dnd-kit/core';

/** A click on a handle stays a click; a mouse drag starts once the pointer travels. */
export const MOUSE_ACTIVATION = { distance: 4 } as const;

/**
 * A finger drags after a short press that holds still, so a swipe that starts on a handle still
 * scrolls the board or the outline (dnd-kit gives up the press once it moves past the tolerance).
 */
export const TOUCH_ACTIVATION = { delay: 250, tolerance: 5 } as const;

/**
 * The task views' drag sensors: mouse, touch and keyboard. Not PointerSensor: on a touch screen
 * the browser takes a moving finger for a scroll and cancels the pointer before a distance
 * constraint is met, unless the handle refuses touch scrolling outright.
 */
export function useTaskDragSensors(keyboard: KeyboardSensorOptions) {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: MOUSE_ACTIVATION }),
    useSensor(TouchSensor, { activationConstraint: TOUCH_ACTIVATION }),
    useSensor(KeyboardSensor, keyboard),
  );
}
