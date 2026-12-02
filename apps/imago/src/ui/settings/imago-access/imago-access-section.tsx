'use client';

// The viewer's Assistant access switch (IMG-10.10). No board draws it, so it stays on General as a
// section of its own: the e2e 28-imago-settings spec still asserts it, and it is a real control.
// The write goes through the shared drive settings hook, so a refusal rolls the switch back and says why.

import { useState, type ReactNode } from 'react';
import { homeDriveActionError } from '@pagespace/lib/services/drive-guards';
import { renderErrorState, renderLoadingState } from '../../frame/edge-state/edge-state.render';
import { settingsNoticeClass } from '../settings-screen/settings-screen-class';
import { switchClass, switchKnobClass } from './imago-access-class';
import { SettingsGroup, SettingsRow, SettingsSection } from '../settings-screen/settings-screen';
import { useDriveSettings } from '../use-drive-settings/use-drive-settings';

export function ImagoAccessSection({ driveId }: { readonly driveId: string }): ReactNode {
  const settings = useDriveSettings(driveId);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const { drive, actions, access } = settings;

  if (drive === undefined || actions === null) return null;

  const homeReason = homeDriveActionError(drive, 'imago-access');
  const body = (): ReactNode => {
    if (homeReason !== null) return <p className="m-0 text-sm text-ink-muted">{homeReason}</p>;
    if (access === undefined) {
      return settings.accessError === undefined
        ? renderLoadingState('Loading Assistant access…')
        : renderErrorState({ title: 'Could not load Assistant access', retry: settings.retryAccess });
    }
    return (
      <SettingsGroup>
        <SettingsRow label="Assistants can work in this drive">
          <button
            type="button"
            role="switch"
            aria-label="Assistant access"
            aria-checked={access.enabled}
            disabled={pending}
            className={switchClass(access.enabled)}
            onClick={() => {
              setPending(true);
              void settings
                .setImagoAccess(!access.enabled)
                .then((result) => setRefusal(result.ok ? null : result.refusal))
                .finally(() => setPending(false));
            }}
          >
            <span aria-hidden="true" className={switchKnobClass(access.enabled)} />
          </button>
        </SettingsRow>
      </SettingsGroup>
    );
  };

  return (
    <SettingsSection
      title="Assistant access"
      description="Allow Imago and the Classic Global Assistant to use this drive’s pages, search results, integrations, and environments with your access."
    >
      {body()}
      {refusal === null ? null : (
        <p role="alert" className={settingsNoticeClass}>
          {refusal}
        </p>
      )}
    </SettingsSection>
  );
}
