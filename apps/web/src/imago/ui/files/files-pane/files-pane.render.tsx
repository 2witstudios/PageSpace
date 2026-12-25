import type { ReactNode } from 'react';
import { renderIconButton } from '../../components/icon-button/icon-button.render';

export type NewPageButtonRenderProps = {
  /** Creates a document where the selection says, anchoring the palette under the button that asked. */
  readonly create: (anchor: HTMLElement) => void;
  /** Off until the drive's tree loads (nowhere to put it) and while a create is in flight. */
  readonly disabled: boolean;
  /** Names the drive where there are several to make one in. */
  readonly label?: string;
};

/** + in the pane header: a new document in the selected folder. */
export function renderNewPageButton({ create, disabled, label = 'New page' }: NewPageButtonRenderProps): ReactNode {
  return renderIconButton({ name: 'plus', label, disabled, onClick: (event) => create(event.currentTarget) });
}
