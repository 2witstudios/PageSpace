/**
 * Kick Handler
 * Handles permission revocation by removing users from Socket.IO rooms.
 *
 * Supports multiple revocation scenarios:
 * - Drive member removal: kick from the drive-scoped rooms
 * - Page permission revocation: kick from specific page room
 * - Ended sessions (`session_revoked`): close the connections made from them
 *
 * Requests arrive via POST /api/kick from the centralized revocation hook
 * (@pagespace/lib/permissions/revocation-kick). Kicks are a BEST-EFFORT
 * delivery optimization: the authoritative permission fact lives in Postgres,
 * enforced at join time and re-checked per sensitive event
 * (./per-event-auth.ts). A missed or failed kick therefore only widens the
 * stale fan-out window; it never grants authority.
 */

import { Server, Socket } from 'socket.io';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { KICK_REASONS, type KickPayload, type KickResult, type SessionEndKickPayload } from '@pagespace/lib/realtime/kick-client';
import { closeEndedSessions } from './ended-sessions';
import { socketRegistry } from './socket-registry';

export type { KickPayload, KickResult };

interface ParseResult {
  success: boolean;
  payload?: KickPayload | SessionEndKickPayload;
  error?: string;
}

interface ValidationResult {
  valid: boolean;
  error?: string;
}

/**
 * Parse the kick request body from JSON
 */
export function parseKickRequest(body: string): ParseResult {
  try {
    const payload = JSON.parse(body) as KickPayload | SessionEndKickPayload;
    return { success: true, payload };
  } catch {
    return { success: false, error: 'Invalid JSON' };
  }
}

/** Whether this asks for the connections of ended sessions: it names no room. */
function isSessionEndKick(payload: KickPayload | SessionEndKickPayload): payload is SessionEndKickPayload {
  return payload.reason === 'session_revoked' && !('roomPattern' in payload);
}

/**
 * Validate the kick payload has required fields
 */
export function validateKickPayload(payload: KickPayload | SessionEndKickPayload): ValidationResult {
  if (!payload.userId || typeof payload.userId !== 'string' || payload.userId.trim() === '') {
    return { valid: false, error: 'Missing or invalid userId' };
  }

  if (isSessionEndKick(payload)) return { valid: true };

  if (!payload.roomPattern || typeof payload.roomPattern !== 'string' || payload.roomPattern.trim() === '') {
    return { valid: false, error: 'Missing or invalid roomPattern' };
  }

  if (!payload.reason || !KICK_REASONS.includes(payload.reason)) {
    return { valid: false, error: 'Missing or invalid reason' };
  }

  return { valid: true };
}

/**
 * Check if a room matches the given kick pattern.
 *
 * Every real caller (the revocation→kick hook,
 * @pagespace/lib/permissions/revocation-kick) builds `roomPattern` from the
 * shared room grammar (@pagespace/lib/realtime/rooms), which only ever emits
 * concrete room names — never a prefix pattern — so exact match is the only
 * case this needs to handle.
 */
export function roomMatchesPattern(room: string, pattern: string): boolean {
  return room === pattern;
}

/**
 * Room-wide kick (`userId: '*'`): evict every socket currently in the room,
 * except `exceptUserId`'s sockets. Exists for conversation un-share, where
 * the caller cannot enumerate which collaborators had joined the room but
 * the room's own membership can. Same best-effort contract as the targeted
 * kick — join-time authz is the real gate.
 */
function executeRoomWideKick(io: Server, payload: KickPayload): KickResult {
  const { roomPattern, reason, metadata, exceptUserId } = payload;
  const memberSocketIds = io.sockets.adapter.rooms.get(roomPattern);
  if (!memberSocketIds || memberSocketIds.size === 0) {
    return { success: true, kickedCount: 0, rooms: [] };
  }

  let kickedCount = 0;
  for (const socketId of [...memberSocketIds]) {
    const socket = io.sockets.sockets.get(socketId) as
      | (Socket & { data: { user?: { id: string } } })
      | undefined;
    if (!socket) continue;
    if (exceptUserId && socket.data.user?.id === exceptUserId) continue;

    socket.leave(roomPattern);
    socketRegistry.trackRoomLeave(socketId, roomPattern);
    kickedCount++;
    socket.emit('access_revoked', { room: roomPattern, reason, metadata });
  }

  loggers.realtime.info('Room-wide kick executed', {
    roomPattern,
    reason,
    kickedCount,
  });

  return { success: true, kickedCount, rooms: kickedCount > 0 ? [roomPattern] : [] };
}

/**
 * Execute the kick operation - remove user's sockets from matching rooms
 */
export function executeKick(
  io: Server,
  payload: KickPayload
): KickResult {
  const { userId, roomPattern, reason, metadata } = payload;

  if (userId === '*') {
    return executeRoomWideKick(io, payload);
  }

  // Get all sockets for this user
  const userSocketIds = socketRegistry.getSocketsForUser(userId);

  if (userSocketIds.length === 0) {
    loggers.realtime.debug('No sockets found for user during kick', {
      userId,
      roomPattern,
      reason,
    });
    return {
      success: true,
      kickedCount: 0,
      rooms: [],
    };
  }

  const kickedRooms = new Set<string>();
  let kickedCount = 0;

  for (const socketId of userSocketIds) {
    const socket = io.sockets.sockets.get(socketId);
    if (!socket) continue;

    // Get rooms this socket is in
    const socketRooms = socketRegistry.getRoomsForSocket(socketId);

    for (const room of socketRooms) {
      if (roomMatchesPattern(room, roomPattern)) {
        // Remove socket from room
        socket.leave(room);
        socketRegistry.trackRoomLeave(socketId, room);
        kickedRooms.add(room);
        kickedCount++;

        // Emit revocation event to the socket so client can handle gracefully
        socket.emit('access_revoked', {
          room,
          reason,
          metadata,
        });
      }
    }
  }

  const rooms = Array.from(kickedRooms);

  loggers.realtime.info('User kicked from rooms', {
    userId,
    roomPattern,
    reason,
    kickedCount,
    rooms,
    socketCount: userSocketIds.length,
  });

  return {
    success: true,
    kickedCount,
    rooms,
  };
}

/**
 * Handle the kick API request
 * Called from the HTTP server when POST /api/kick is received
 */
export function handleKickRequest(
  io: Server,
  body: string
): { status: number; body: KickResult | { error: string } } {
  // Parse request
  const parseResult = parseKickRequest(body);
  if (!parseResult.success || !parseResult.payload) {
    return {
      status: 400,
      body: { error: parseResult.error || /* c8 ignore next */ 'Parse error' },
    };
  }

  // Validate payload
  const validationResult = validateKickPayload(parseResult.payload);
  if (!validationResult.valid) {
    return {
      status: 400,
      body: { error: validationResult.error || /* c8 ignore next */ 'Validation error' },
    };
  }

  const { payload } = parseResult;
  if (isSessionEndKick(payload)) {
    // Answered at once; the check goes on by itself and never throws.
    void closeEndedSessions(io, socketRegistry.getSocketsForUser(payload.userId));
    return { status: 200, body: { success: true, kickedCount: 0, rooms: [] } };
  }

  // Execute kick
  const result = executeKick(io, payload);

  return {
    status: 200,
    body: result,
  };
}
