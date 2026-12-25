/**
 * Socket.IO Test Mocks
 * Utilities for testing socket-related functionality
 */

import { vi } from 'vitest';

type MockSocket = {
  connected: boolean;
  id: string;
  auth: Record<string, unknown>;
  io: { opts: { reconnection: boolean } };
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  // Event handlers storage for testing
  _handlers: Map<string, ((...args: unknown[]) => void)[]>;
  // Helper to trigger events in tests
  _trigger: (event: string, ...args: unknown[]) => void;
};

/**
 * Creates a mock Socket.IO client for testing
 */
export const createMockSocket = (): MockSocket => {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();

  const mockSocket: MockSocket = {
    connected: false,
    id: 'test-socket-id',
    auth: {},
    io: { opts: { reconnection: true } },
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const existing = handlers.get(event) || [];
      handlers.set(event, [...existing, handler]);
      return mockSocket;
    }),
    off: vi.fn((event: string, handler?: (...args: unknown[]) => void) => {
      if (handler) {
        const existing = handlers.get(event) || [];
        handlers.set(event, existing.filter(h => h !== handler));
      } else {
        handlers.delete(event);
      }
      return mockSocket;
    }),
    connect: vi.fn(() => {
      mockSocket.connected = true;
      return mockSocket;
    }),
    disconnect: vi.fn(() => {
      mockSocket.connected = false;
      return mockSocket;
    }),
    emit: vi.fn(),
    _handlers: handlers,
    _trigger: (event: string, ...args: unknown[]) => {
      const eventHandlers = handlers.get(event) || [];
      eventHandlers.forEach(handler => handler(...args));
    },
  };

  return mockSocket;
};
