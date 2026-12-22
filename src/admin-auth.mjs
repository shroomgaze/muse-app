// Dashboard admin password (SQLite, password-only login). First run
// seeds the default password "admin" flagged must_change so the
// dashboard can warn until it is changed in Settings; it never blocks.
// Passwords are scrypt-hashed;
// sessions are random tokens stored only as SHA-256 hashes.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { openDb } from "./db.mjs";

export const DEFAULT_ADMIN = { username: "admin", password: "admin" };
export const SESSION_COOKIE = "muse_admin";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const hashToken = (token) => createHash("sha256").update(String(token)).digest("hex");

export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(password), salt, 64);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const expected = Buffer.from(parts[2], "hex");
  const actual = scryptSync(String(password), Buffer.from(parts[1], "hex"), expected.length);
  return timingSafeEqual(expected, actual);
}

/** Seed the default admin once; returns true when it was created. */
export function ensureDefaultAdmin(db = openDb()) {
  const count = db.prepare("SELECT COUNT(*) AS n FROM admin_users").get().n;
  if (count > 0) return false;
  db.prepare("INSERT INTO admin_users (username, password_hash, must_change, created_at) VALUES (?, ?, 1, ?)")
    .run(DEFAULT_ADMIN.username, hashPassword(DEFAULT_ADMIN.password), Date.now());
  return true;
}

export function login(password, db = openDb()) {
  ensureDefaultAdmin(db);
  const user = db.prepare("SELECT * FROM admin_users ORDER BY created_at LIMIT 1").get();
  if (!user || !verifyPassword(password ?? "", user.password_hash)) return null;
  const token = randomBytes(32).toString("hex");
  db.prepare("INSERT INTO admin_sessions (token_hash, username, expires_at) VALUES (?, ?, ?)")
    .run(hashToken(token), user.username, Date.now() + SESSION_TTL_MS);
  return { token, username: user.username, mustChangePassword: user.must_change !== 0 };
}

export function sessionUser(token, db = openDb()) {
  if (!token) return null;
  const row = db.prepare(
    `SELECT u.username, u.must_change FROM admin_sessions s
     JOIN admin_users u ON u.username = s.username
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).get(hashToken(token), Date.now());
  return row ? { username: row.username, mustChangePassword: row.must_change !== 0 } : null;
}

export function logout(token, db = openDb()) {
  if (token) db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(hashToken(token));
}

export function changePassword(username, currentPassword, newPassword, db = openDb()) {
  const user = db.prepare("SELECT * FROM admin_users WHERE username = ?").get(String(username ?? ""));
  if (!user || !verifyPassword(currentPassword ?? "", user.password_hash)) {
    return { ok: false, error: "Current password is incorrect." };
  }
  if (typeof newPassword !== "string" || newPassword.length < 8) {
    return { ok: false, error: "New password must be at least 8 characters." };
  }
  if (newPassword === DEFAULT_ADMIN.password) {
    return { ok: false, error: "Choose a password different from the default." };
  }
  db.prepare("UPDATE admin_users SET password_hash = ?, must_change = 0 WHERE username = ?")
    .run(hashPassword(newPassword), user.username);
  // Invalidate other sessions; the caller re-issues its own cookie.
  db.prepare("DELETE FROM admin_sessions WHERE username = ?").run(user.username);
  return { ok: true };
}

export function sessionCookie(token, { secure = false } = {}) {
  return `${SESSION_COOKIE}=${token}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie({ secure = false } = {}) {
  return `${SESSION_COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function cookieToken(req) {
  const header = req.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=");
  }
  return "";
}

/** Reset the dashboard password from the local CLI and revoke sessions. */
export function resetPassword(newPassword, db = openDb()) {
  if (typeof newPassword !== "string" || newPassword.length < 8) return { ok: false, error: "New password must be at least 8 characters." };
  if (newPassword === DEFAULT_ADMIN.password) return { ok: false, error: "Choose a password different from the default." };
  ensureDefaultAdmin(db);
  const user = db.prepare("SELECT * FROM admin_users ORDER BY created_at LIMIT 1").get();
  db.prepare("UPDATE admin_users SET password_hash = ?, must_change = 0 WHERE username = ?").run(hashPassword(newPassword), user.username);
  db.prepare("DELETE FROM admin_sessions WHERE username = ?").run(user.username);
  return { ok: true, username: user.username };
}
