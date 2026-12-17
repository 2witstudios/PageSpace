import { KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors } from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";

/**
 * The page tree's drag sensors. Not PointerSensor: on a touch screen the browser takes a moving
 * finger for a scroll and cancels the pointer before the 8px travel is met, so the tree could not
 * be dragged by touch at all. A finger instead drags on a short press that holds still, which
 * leaves a swipe over a row to scroll the tree.
 */
export function useSortableTreeSensors() {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
}
