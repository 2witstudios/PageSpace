import type { Drive } from '@pagespace/lib/types';

/** Whether to offer a drive's published-site settings. A cached drive may predate `canPublish`; it is offered them. */
export const drivePublishes = (drive: Pick<Drive, 'kind' | 'canPublish'> | undefined): boolean =>
  drive !== undefined && drive.kind !== 'HOME' && drive.canPublish !== false;
