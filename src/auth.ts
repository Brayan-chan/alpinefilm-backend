import crypto from "node:crypto";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { db, transaction } from "./db.js";
import { config } from "./config.js";
import {
  accessToken,
  ApiError,
  hashPassword,
  requireAdmin,
  requireAuth,
  revokeUser,
  tokenHash,
  verifyPassword,
} from "./security.js";
export const auth = Router();
const password = z.string().min(8).max(200);
const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.-]{3,40}$/);
const userInput = z.object({
  username,
  displayName: z.string().trim().min(1).max(100),
  password,
  role: z.enum(["admin", "viewer"]).default("viewer"),
});
const publicUser = (u: any) => ({
  id: u.id,
  username: u.username,
  displayName: u.display_name,
  role: u.role,
  active: !!u.active,
});
const now = () => new Date().toISOString();
function tokens(u: any, sid: string) {
  const refreshToken = crypto.randomBytes(48).toString("base64url"),
    stamp = now(),
    s = db.prepare("SELECT expires_at FROM sessions WHERE id=?").get(sid);
  db.prepare(
    "INSERT INTO refresh_tokens(id,user_id,token_hash,expires_at,created_at,session_id) VALUES(?,?,?,?,?,?)",
  ).run(
    crypto.randomUUID(),
    u.id,
    tokenHash(refreshToken),
    s.expires_at,
    stamp,
    sid,
  );
  return {
    accessToken: accessToken({
      sub: u.id,
      username: u.username,
      role: u.role,
      sid,
    }),
    refreshToken,
    user: publicUser(u),
  };
}
function session(u: any) {
  return transaction(() => {
    const sid = crypto.randomUUID();
    db.prepare("INSERT INTO sessions VALUES(?,?,?,NULL)").run(
      sid,
      u.id,
      new Date(
        Date.now() + config.REFRESH_TOKEN_TTL_DAYS * 86400_000,
      ).toISOString(),
    );
    return tokens(u, sid);
  });
}
const limiter = () =>
  rateLimit({
    windowMs: 15 * 60_000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: "RATE_LIMITED",
        message: "Demasiados intentos. Intenta más tarde.",
      },
    },
  });
auth.post("/auth/login", limiter(), async (req, res) => {
  const input = z
    .object({ username: z.string().trim().min(1).max(40), password })
    .parse(req.body);
  const u = db
    .prepare("SELECT * FROM users WHERE username=? COLLATE NOCASE AND active=1")
    .get(input.username);
  if (!u || !(await verifyPassword(input.password, u.password_hash)))
    throw new ApiError(
      401,
      "INVALID_CREDENTIALS",
      "Usuario o contraseña incorrectos.",
    );
  res.json({ data: session(u) });
});
auth.post("/auth/register", limiter(), async (req, res) => {
  if (!config.REGISTRATION_ENABLED)
    throw new ApiError(404, "NOT_FOUND", "Ruta no encontrada.");
  const input = userInput
    .omit({ role: true })
    .extend({ inviteCode: z.string().max(200) })
    .parse(req.body);
  if (
    !crypto.timingSafeEqual(
      Buffer.from(tokenHash(input.inviteCode)),
      Buffer.from(tokenHash(config.REGISTRATION_INVITE_CODE)),
    )
  )
    throw new ApiError(
      403,
      "INVALID_INVITE_CODE",
      "Código de invitación inválido.",
    );
  const u = await createUser({ ...input, role: "viewer" });
  res.status(201).json({ data: session(u) });
});
auth.post("/auth/refresh", limiter(), (req, res) => {
  const { refreshToken } = z
    .object({ refreshToken: z.string().min(20).max(200) })
    .parse(req.body);
  const data = transaction(() => {
    const r = db
      .prepare(
        "SELECT rt.id AS token_id,rt.session_id,u.* FROM refresh_tokens rt JOIN sessions s ON s.id=rt.session_id JOIN users u ON u.id=rt.user_id WHERE token_hash=? AND rt.revoked_at IS NULL AND rt.expires_at>? AND s.revoked_at IS NULL AND s.expires_at>? AND u.active=1",
      )
      .get(tokenHash(refreshToken), now(), now());
    if (!r) throw new ApiError(401, "REFRESH_TOKEN_INVALID", "Sesión vencida.");
    db.prepare("UPDATE refresh_tokens SET revoked_at=? WHERE id=?").run(
      now(),
      r.token_id,
    );
    return tokens(r, r.session_id);
  });
  res.json({ data });
});
auth.post("/auth/logout", (req, res) => {
  const { refreshToken } = z
    .object({ refreshToken: z.string().min(20).max(200) })
    .parse(req.body);
  transaction(() => {
    const r = db
      .prepare("SELECT session_id FROM refresh_tokens WHERE token_hash=?")
      .get(tokenHash(refreshToken));
    if (r?.session_id) {
      db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(
        now(),
        r.session_id,
      );
      db.prepare(
        "UPDATE refresh_tokens SET revoked_at=? WHERE session_id=?",
      ).run(now(), r.session_id);
    }
  });
  res.status(204).end();
});
auth.post("/auth/logout-all", requireAuth, (req, res) => {
  transaction(() => revokeUser(req.user!.sub));
  res.status(204).end();
});
auth.get("/auth/me", requireAuth, (req, res) =>
  res.json({
    data: publicUser(
      db.prepare("SELECT * FROM users WHERE id=?").get(req.user!.sub),
    ),
  }),
);
auth.patch("/auth/password", requireAuth, limiter(), async (req, res) => {
  const input = z
      .object({ currentPassword: password, newPassword: password })
      .parse(req.body),
    u = db.prepare("SELECT * FROM users WHERE id=?").get(req.user!.sub);
  if (!(await verifyPassword(input.currentPassword, u.password_hash)))
    throw new ApiError(401, "INVALID_CREDENTIALS", "Contraseña incorrecta.");
  const hash = await hashPassword(input.newPassword);
  transaction(() => {
    db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, u.id);
    revokeUser(u.id);
  });
  res.status(204).end();
});
async function createUser(input: z.infer<typeof userInput>) {
  const hash = await hashPassword(input.password);
  return transaction(() => {
    if (
      db
        .prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE")
        .get(input.username)
    )
      throw new ApiError(409, "USERNAME_EXISTS", "El usuario ya existe.");
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
      id,
      input.username,
      input.displayName,
      hash,
      input.role,
      1,
      now(),
    );
    return db.prepare("SELECT * FROM users WHERE id=?").get(id);
  });
}
auth.use("/admin/users", requireAuth, requireAdmin);
auth.get("/admin/users", (_req, res) =>
  res.json({
    data: db
      .prepare("SELECT * FROM users ORDER BY created_at DESC")
      .all()
      .map(publicUser),
  }),
);
auth.post("/admin/users", async (req, res) =>
  res
    .status(201)
    .json({ data: publicUser(await createUser(userInput.parse(req.body))) }),
);
auth.param("id", (_req, _res, next, value) => {
  try {
    z.string().uuid().parse(value);
    next();
  } catch (e) {
    next(e);
  }
});
function getUser(id: string) {
  const u = db.prepare("SELECT * FROM users WHERE id=?").get(id);
  if (!u) throw new ApiError(404, "USER_NOT_FOUND", "Usuario no encontrado.");
  return u;
}
function protectLastAdmin(u: any, next: { role?: string; active?: boolean }) {
  if (
    u.role === "admin" &&
    u.active &&
    (next.role === "viewer" || next.active === false) &&
    db
      .prepare(
        "SELECT count(*) AS n FROM users WHERE role='admin' AND active=1",
      )
      .get().n <= 1
  )
    throw new ApiError(
      409,
      "LAST_ADMIN",
      "Debe quedar un administrador activo.",
    );
}
auth.get("/admin/users/:id", (req, res) =>
  res.json({ data: publicUser(getUser(String(req.params.id))) }),
);
auth.patch("/admin/users/:id", (req, res) => {
  const input = userInput
    .omit({ password: true, role: true })
    .partial()
    .extend({
      active: z.boolean().optional(),
      role: z.enum(["admin", "viewer"]).optional(),
    })
    .parse(req.body);
  transaction(() => {
    const u = getUser(String(req.params.id));
    protectLastAdmin(u, input);
    if (
      input.username &&
      db
        .prepare(
          "SELECT id FROM users WHERE username=? COLLATE NOCASE AND id!=?",
        )
        .get(input.username, u.id)
    )
      throw new ApiError(409, "USERNAME_EXISTS", "El usuario ya existe.");
    db.prepare(
      "UPDATE users SET username=?,display_name=?,role=?,active=? WHERE id=?",
    ).run(
      input.username ?? u.username,
      input.displayName ?? u.display_name,
      input.role ?? u.role,
      input.active === undefined ? u.active : Number(input.active),
      u.id,
    );
    if ((input.role && input.role !== u.role) || input.active === false)
      revokeUser(u.id);
  });
  res.json({ data: publicUser(getUser(String(req.params.id))) });
});
auth.delete("/admin/users/:id", (req, res) => {
  transaction(() => {
    const u = getUser(String(req.params.id));
    protectLastAdmin(u, { active: false });
    db.prepare("UPDATE users SET active=0 WHERE id=?").run(u.id);
    revokeUser(u.id);
  });
  res.status(204).end();
});
auth.post("/admin/users/:id/reset-password", async (req, res) => {
  const input = z.object({ password }).parse(req.body),
    u = getUser(String(req.params.id)),
    hash = await hashPassword(input.password);
  transaction(() => {
    db.prepare("UPDATE users SET password_hash=? WHERE id=?").run(hash, u.id);
    revokeUser(u.id);
  });
  res.status(204).end();
});
