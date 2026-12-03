import { describe, expect, test } from 'vitest';
import { stageFor } from '../stage/stage';
import { isAllDrivesContext } from './home-scope';

describe('isAllDrivesContext', () => {
  test.each(['', '/files', '/messages', '/tasks', '/calendar/view', '/agents', '/activity/view'])(
    'distinguishes Home %s from All drives in the same section',
    (section) => {
      expect(isAllDrivesContext(stageFor(`/home${section}`))).toBe(false);
      expect(isAllDrivesContext(stageFor(`/home${section}?scope=all`))).toBe(true);
    },
  );

  test.each(['settings', 'members', 'trash', 'workflows'])('keeps %s in its drive', (section) => {
    expect(isAllDrivesContext(stageFor(`/home/${section}?scope=all`))).toBe(false);
  });
});
