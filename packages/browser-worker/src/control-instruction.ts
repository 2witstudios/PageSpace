/**
 * The signed instruction the browser worker obeys, and nothing else.
 *
 * WHY SIGNED (S3 §3.2 last row, §3.3 round-4 amendment): the worker listens
 * on one port that the substrate's edge relays to. The edge strips
 * `Authorization`, and page JavaScript in the worker's own Chromium, or any
 * other process on the substrate, can reach that port too. So a request's
 * origin proves nothing. The worker instead accepts a request only when it
 * carries an Ed25519 signature, by the one server key it was provisioned
 * with, over claims that bind:
 *
 *  - the session (`sid`): an instruction for session A is refused by B;
 *  - the actor (`actor`): the agent and a human are different principals
 *    with different permitted commands (`decideActionAdmission`);
 *  - the time (`iat`/`exp`, at most {@link CONTROL_INSTRUCTION_MAX_TTL_MS});
 *  - a single-use `nonce`: a captured instruction cannot be replayed.
 *
 * The private key never leaves the web server; the worker holds only the
 * public half, so a compromised worker cannot mint instructions for another
 * session.
 */
import type { BrowserOperation } from './browser-operation.ts';

export const CONTROL_INSTRUCTION_VERSION = 1;
export const CONTROL_INSTRUCTION_AUDIENCE = 'pagespace-browser-worker';
/** An instruction authorizes one request; a minute covers relay latency and a cold wake. */
export const CONTROL_INSTRUCTION_MAX_TTL_MS = 60_000;
/** Tolerated clock difference between the web server and the worker. */
export const CONTROL_INSTRUCTION_MAX_CLOCK_SKEW_MS = 30_000;
/**
 * The encoded instruction travels as the request BODY of `POST /control`
 * (a header would cap typed text at the relay's header limit). A body larger
 * than this is refused unread: the largest legal instruction — 10k characters
 * of non-ASCII text — encodes well under it.
 */
export const CONTROL_INSTRUCTION_MAX_BYTES = 128 * 1024;

export type ControlActor =
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'human'; readonly userId: string }
  /**
   * The web process itself, acting on no one's behalf in the browser (delta N3): it may only sign a browser out. Its
   * own kind, so no person's command — through the live pane or otherwise — can ever carry it.
   */
  | { readonly kind: 'web' };

/** A human's input through the live pane — pixels and keys, never a DOM query. */
export type HumanInput =
  | { readonly kind: 'click'; readonly x: number; readonly y: number }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'key'; readonly key: HumanKey };

export const HUMAN_KEYS = ['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const;
export type HumanKey = (typeof HUMAN_KEYS)[number];

export type ControlCommand =
  | { readonly type: 'operation'; readonly operation: BrowserOperation }
  | { readonly type: 'take-over' }
  | { readonly type: 'release' }
  | { readonly type: 'view-frame' }
  | { readonly type: 'human-input'; readonly input: HumanInput }
  | { readonly type: 'audit' }
  /** A one-time X25519 key for ONE website login (slice 4): answered `{ fillId, publicKey }`; the private half never leaves. */
  | { readonly type: 'fill-key' }
  /**
   * Seal this browser's signed-in state for a login's sites to the PLANE's capture key (slice 4c), for the saved
   * sign-in `accountId`. Answered `{ sealed }` — only the plane can open it. Only after a login (or a restore) on
   * that site in this browser; the sites and the person are the ones the PLANE sealed into that login.
   */
  | {
      readonly type: 'capture';
      readonly accountId: string;
      readonly origin: string;
      /** The sign-in to save (a login or restore result's `signInId`): refused once a later sign-in replaced it. */
      readonly signInId: string;
      readonly captureKey: { readonly keyId: string; readonly publicKey: string };
      /** When the saved sign-in ends (epoch ms): the browser starts fresh rather than stay signed in past it. */
      readonly until?: number;
    }
  /**
   * End this browser's sign-in with one login (review #3054): the person signed out, or the login was revoked, edited
   * or detached. The `web` actor's only command. If the browser holds, or held, a sign-in from that login (typed, or
   * restored from one of its saved sign-ins) it starts fresh before the next agent action; answered `{ signedOut }`.
   */
  | { readonly type: 'sign-out'; readonly loginAccountId: string };

export type ControlCommandType = ControlCommand['type'];

export type ControlClaims = {
  readonly v: typeof CONTROL_INSTRUCTION_VERSION;
  readonly aud: typeof CONTROL_INSTRUCTION_AUDIENCE;
  readonly sid: string;
  readonly iat: number;
  readonly exp: number;
  readonly nonce: string;
  readonly actor: ControlActor;
  readonly command: ControlCommand;
};

/** The wire form: `<base64url(payload JSON)>.<base64url(signature)>`. */
export type EncodedControlInstruction = string;

/** Ed25519 over raw bytes, injected so the decision stays free of `node:crypto`. */
export type Ed25519Sign = (message: Uint8Array) => Uint8Array;
export type Ed25519Verify = (message: Uint8Array, signature: Uint8Array) => boolean;
