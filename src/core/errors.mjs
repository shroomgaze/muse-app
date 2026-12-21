// Shared-core error types. Credential storage (cookies) lives in the
// gateway/CLI layer, so the auth error it shares with transport is
// defined here, inside the core boundary.
export class MuseAuthError extends Error {}
