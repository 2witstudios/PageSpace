// The push token this device registered with the server, so sign-out can take it back
// (classic: usePushNotifications' unregisterToken).
//
// usePushNotifications (lib/native/push) calls setRegisteredPushToken() once the server has
// accepted a token, and with null when it unregisters one. Sign-out (imago-ios-auth) reads it to
// DELETE the token while the session still authorises the request. This module is only that
// seam. Until something registers, there is no token and sign-out sends nothing.

let registered: string | null = null;

/** Record the token the server now holds for this device, or null for none. */
export function setRegisteredPushToken(token: string | null): void {
  registered = token;
}

export function registeredPushToken(): string | null {
  return registered;
}
