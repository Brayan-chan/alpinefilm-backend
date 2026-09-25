import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import jwt, { type SignOptions } from "jsonwebtoken";
import { config } from "./config.js";
import { db } from "./db.js";
export type AuthUser = {
  sub: string;
  username: string;
  role: "admin" | "viewer";
  sid: string;
};
declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      requestId: string;
    }
  }
}
const scrypt = (value: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    crypto.scrypt(value, salt, 64, (e, key) => (e ? reject(e) : resolve(key))),
  );
export async function hashPassword(value: string) {
  const salt = crypto.randomBytes(16);
  return `scrypt:${salt.toString("hex")}:${(await scrypt(value, salt)).toString("hex")}`;
}
export async function verifyPassword(value: string, stored: string) {
  const [, s, k] = stored.split(":");
  if (!s || !k) return false;
  const a = await scrypt(value, Buffer.from(s, "hex")),
    b = Buffer.from(k, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export const tokenHash = (token: string) =>
  crypto.createHash("sha256").update(token).digest("hex");
export const accessToken = (user: AuthUser) =>
  jwt.sign(user, config.JWT_ACCESS_SECRET, {
    algorithm: "HS256",
    expiresIn: config.ACCESS_TOKEN_TTL as SignOptions["expiresIn"],
  });
export const playbackToken = (user: AuthUser, movieId: string) =>
  jwt.sign(
    { sub: user.sub, sid: user.sid, movieId, scope: "playback" },
    config.JWT_PLAYBACK_SECRET,
    {
      algorithm: "HS256",
      expiresIn: config.PLAYBACK_TOKEN_TTL as SignOptions["expiresIn"],
    },
  );
export function liveSession(sid: unknown, sub: unknown): AuthUser | null {
  if (typeof sid !== "string" || typeof sub !== "string") return null;
  const u = db
    .prepare(
      "SELECT u.id AS sub,u.username,u.role,s.id AS sid FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND u.id=? AND s.revoked_at IS NULL AND s.expires_at>? AND u.active=1",
    )
    .get(sid, sub, new Date().toISOString());
  return u ?? null;
}
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw new Error();
    const p = jwt.verify(header.slice(7), config.JWT_ACCESS_SECRET, {
      algorithms: ["HS256"],
    }) as jwt.JwtPayload;
    const u = liveSession(p.sid, p.sub);
    if (!u) throw new Error();
    req.user = u;
    next();
  } catch {
    res
      .status(401)
      .json(error("UNAUTHORIZED", "Sesión inválida o vencida.", req.requestId));
  }
}
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== "admin")
    return res
      .status(403)
      .json(error("FORBIDDEN", "Se requiere administrador.", req.requestId));
  next();
}
export const error = (
  code: string,
  message: string,
  requestId: string,
  details: unknown = null,
) => ({ error: { code, message, details, requestId } });
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details: unknown = null,
  ) {
    super(message);
  }
}
export function revokeUser(userId: string) {
  const stamp = new Date().toISOString();
  db.prepare("UPDATE sessions SET revoked_at=? WHERE user_id=?").run(
    stamp,
    userId,
  );
  db.prepare("UPDATE refresh_tokens SET revoked_at=? WHERE user_id=?").run(
    stamp,
    userId,
  );
}
