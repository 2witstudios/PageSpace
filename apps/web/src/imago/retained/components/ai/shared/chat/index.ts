/**
 * Shared chat components - used by both Agent engine and Global Assistant engine
 */

// Chat infrastructure
export { ChatMessagesArea, type ChatMessagesAreaRef } from './ChatMessagesArea';
export { StreamingIndicator } from './StreamingIndicator';
export { VirtualizedMessageList, type VirtualizedMessageListProps } from '@/components/ai/shared/chat/VirtualizedMessageList';
export { VirtualizedConversationList, type VirtualizedConversationListProps } from '@/components/ai/shared/chat/VirtualizedConversationList';

// Message rendering
export { MessageRenderer } from './MessageRenderer';
export { CompactMessageRenderer } from './CompactMessageRenderer';
export { StreamingMarkdown } from './StreamingMarkdown';
export { TodoListMessage } from '@/components/ai/shared/chat/TodoListMessage';
export { CompactTodoListMessage } from '@/components/ai/shared/chat/CompactTodoListMessage';
export { MessageEditor } from '@/components/ai/shared/chat/MessageEditor';
export { DeleteMessageDialog } from '@/components/ai/shared/chat/DeleteMessageDialog';
export { UndoAiChangesDialog } from './UndoAiChangesDialog';

// Tool call rendering
export * from './tool-calls';
