import type { Stage } from '../stage/stage';
import { hasScope, scopeDriveOf } from './section-scope';

/** All-drives surfaces give chat aggregate context when there is no specific object to resolve. */
export const isAllDrivesContext = (stage: Stage): boolean =>
  hasScope(stage.section) && scopeDriveOf(stage) === null;
