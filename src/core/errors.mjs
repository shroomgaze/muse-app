// Shared-core error types. Credential storage (cookies) lives in the
// gateway/CLI layer, so the auth error it shares with transport is
// defined here, inside the core boundary.
export class MuseAuthError extends Error {}

/** A Muse reply that stayed unusable after bounded repair attempts. */
export class MuseReplyError extends Error {
  constructor(message, { code = "invalid_muse_reply", status = 502 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
  }
}
