import { dispatch, transactions } from '@/imago/ui/store/transactions';
import { useRetainedChatSelection, type RetainedChatSelection } from './session-selection';

/** Closes the narrow pane sheet and the phone drawer: a change that keeps the address closes neither. */
export function uncoverStage(): void {
  dispatch(transactions.closePaneSheet, undefined);
  dispatch(transactions.closePhoneDrawer, undefined);
}

/** Shows a conversation in Imago's own chat, on its thread even when the chat was on History. */
export function openInImagoChat(selection: RetainedChatSelection): void {
  useRetainedChatSelection.getState().select(selection);
  dispatch(transactions.showChatThread, undefined);
}
