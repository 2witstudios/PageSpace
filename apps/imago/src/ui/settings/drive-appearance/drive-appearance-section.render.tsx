import type { ReactNode } from 'react';
import { AVATAR_ACCEPT, MARK_COLORS, isMarkColor, markColorName, type MarkColor } from '@pagespace/lib/avatars/avatar-core';
import { renderButton } from '../../components/button/button.render';
import { buttonClass } from '../../components/button/button-class';
import { renderDriveMark } from '../../components/drive-mark/drive-mark.render';
import { markFillClass } from '../../components/drive-mark/drive-mark-class';
import { renderIcon } from '../../components/icon/icon.render';
import { settingsNoticeClass } from '../settings-screen/settings-screen-class';
import type { DriveSettings } from '../settings-model/settings-model';
import { SettingsGroup, SettingsSection } from '../settings-screen/settings-screen';
import {
  appearanceControlsClass,
  appearanceGroupClass,
  appearancePreviewFillClass,
  appearancePreviewShapeClass,
  appearanceRowClass,
  appearanceUploadFocusClass,
  swatchClass,
  swatchesClass,
} from './drive-appearance-class';

type AppearanceProps = {
  readonly drive: DriveSettings;
  readonly orgAvatarUrl: string | null;
  readonly pending: boolean;
  readonly refusal: string | null;
  readonly upload: (file: File) => void;
  readonly remove: () => void;
  readonly setColor: (color: MarkColor | null) => void;
};

const swatch = (label: string, fill: string, selected: boolean, pending: boolean, pick: () => void): ReactNode => (
  <li key={label}>
    <button
      type="button"
      aria-label={label}
      aria-pressed={selected}
      title={label}
      disabled={pending}
      className={`${swatchClass(selected)} ${fill}`}
      onClick={pick}
    >
      {selected ? renderIcon({ name: 'check', size: 14 }) : null}
    </button>
  </li>
);

export function renderDriveAppearance({
  drive, orgAvatarUrl, pending, refusal, upload, remove, setColor,
}: AppearanceProps): ReactNode {
  const color = isMarkColor(drive.color) ? drive.color : null;
  return (
    <SettingsSection title="Appearance" description="Shown in the spine and drive switcher.">
      <SettingsGroup>
        <div className={appearanceGroupClass}>
          <div className={appearanceRowClass}>
            {renderDriveMark({
              drive: { ...drive, orgAvatarUrl },
              shape: appearancePreviewShapeClass,
              fill: appearancePreviewFillClass,
            })}
            <div className={appearanceControlsClass}>
              <label className={`${buttonClass('secondary')} ${appearanceUploadFocusClass}`} data-disabled={pending ? '' : undefined}>
                {drive.avatarUrl ? 'Change image' : 'Upload image'}
                <input
                  type="file"
                  accept={AVATAR_ACCEPT}
                  className="sr-only"
                  aria-label={drive.avatarUrl ? 'Change drive image' : 'Upload drive image'}
                  disabled={pending}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) upload(file);
                  }}
                />
              </label>
              {drive.avatarUrl
                ? renderButton({ variant: 'ghost', disabled: pending, children: 'Remove image', onClick: remove })
                : null}
            </div>
          </div>
          <p className="m-0 text-sm text-ink-muted">JPEG, PNG, GIF or WebP, up to 5 MB.</p>
          <ul aria-label="Color" className={swatchesClass}>
            {swatch('Default', appearancePreviewFillClass, color === null, pending, () => {
              if (color !== null) setColor(null);
            })}
            {MARK_COLORS.map((option) =>
              swatch(markColorName(option), markFillClass[option], color === option, pending, () => {
                if (color !== option) setColor(option);
              }),
            )}
          </ul>
          {refusal === null ? null : <p role="alert" className={settingsNoticeClass}>{refusal}</p>}
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}
