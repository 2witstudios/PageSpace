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
export { TodoListMessage } from './TodoListMessage';
export { CompactTodoListMessage } from './CompactTodoListMessage';
export { MessageEditor } from './MessageEditor';
export { DeleteMessageDialog } from './DeleteMessageDialog';
export { UndoAiChangesDialog } from './UndoAiChangesDialog';

// Tool call rendering
export * from './tool-calls';
