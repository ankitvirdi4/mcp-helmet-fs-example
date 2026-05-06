// Production-shaped filesystem MCP server built on mcp-helmet.
//
// Five tools: read_file, write_file, list_dir, delete_file, stat.
// Bearer-JWT auth with two scopes: fs:read (read-only) and fs:write
// (mutation). All paths are resolved against ROOT_DIR; anything that
// escapes the root via .. or symlinks is rejected before any IO runs.

import {
  bearerAuth,
  createServer,
  getAuthContext,
  gracefulShutdown,
  healthCheck,
  rateLimiter,
  requestLog,
} from "mcp-helmet";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { promises as fs } from "node:fs";
import { realpathSync } from "node:fs";
import * as path from "node:path";

// Resolve ROOT_DIR to its realpath at startup so symlink-aware checks
// downstream compare like-with-like. On macOS `/tmp -> /private/tmp`,
// so the literal ROOT_DIR string and realpath(ROOT_DIR) can differ
// even when the configured root is on a perfectly normal filesystem.
const ROOT_DIR = realpathSync(
  path.resolve(process.env.ROOT_DIR ?? process.cwd()),
);

// Resolve `relativePath` against ROOT_DIR and reject anything that escapes
// the root (.. traversal, absolute paths, symlinks pointing outside).
// Returns the absolute path if safe; throws otherwise.
function resolveSafe(relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error("Path is required");
  }
  const candidate = path.resolve(ROOT_DIR, relativePath);
  if (candidate !== ROOT_DIR && !candidate.startsWith(ROOT_DIR + path.sep)) {
    throw new Error("Path traversal rejected");
  }
  // For existing paths, also resolve symlinks so a symlink inside ROOT_DIR
  // can't redirect outside. Non-existent paths skip this check (write/create).
  try {
    const real = realpathSync(candidate);
    if (real !== ROOT_DIR && !real.startsWith(ROOT_DIR + path.sep)) {
      throw new Error("Path traversal via symlink rejected");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return candidate;
}

function requireScope(scope: string): void {
  const auth = getAuthContext();
  if (!auth?.scopes?.includes(scope)) {
    throw new Error(`Forbidden: requires scope "${scope}"`);
  }
}

export const server = createServer({
  name: "mcp-helmet-fs-example",
  version: "0.0.1",
});

server.use(healthCheck());

server.use(
  requestLog({
    extra: (req) => ({
      request_id: (req.headers["x-request-id"] as string) ?? crypto.randomUUID(),
    }),
  }),
);

server.use(rateLimiter({ max: 100, windowMs: 60_000 }));

const JWKS = process.env.JWKS_URL
  ? createRemoteJWKSet(new URL(process.env.JWKS_URL))
  : null;
const SECRET = process.env.JWT_SECRET
  ? new TextEncoder().encode(process.env.JWT_SECRET)
  : null;

server.use(
  bearerAuth({
    verify: async (token) => {
      try {
        const key = JWKS ?? SECRET;
        if (!key) throw new Error("Set JWKS_URL or JWT_SECRET");
        const { payload } = await jwtVerify(token, key as never, {
          issuer: process.env.JWT_ISSUER,
          audience: process.env.JWT_AUDIENCE,
        });
        return {
          user: payload.sub as string,
          scopes:
            typeof payload.scope === "string" ? payload.scope.split(" ") : [],
        };
      } catch {
        return null;
      }
    },
  }),
);

server.use(gracefulShutdown());

// Returns the authenticated principal and the configured root.
server.tool(
  "whoami",
  {},
  async () => {
    const auth = getAuthContext();
    return {
      user: auth?.user ?? null,
      scopes: auth?.scopes ?? null,
      root: ROOT_DIR,
    };
  },
  "Return the authenticated principal and configured filesystem root.",
);

server.tool(
  "read_file",
  { path: z.string() },
  async ({ path: p }: { path: string }) => {
    requireScope("fs:read");
    const abs = resolveSafe(p);
    const buf = await fs.readFile(abs);
    return { path: p, size: buf.length, contents: buf.toString("utf8") };
  },
  "Read a UTF-8 file. Requires fs:read scope.",
);

server.tool(
  "write_file",
  {
    path: z.string(),
    contents: z.string(),
    create: z.boolean().optional(),
  },
  async ({
    path: p,
    contents,
    create,
  }: {
    path: string;
    contents: string;
    create?: boolean;
  }) => {
    requireScope("fs:write");
    const abs = resolveSafe(p);
    if (create !== false) {
      await fs.mkdir(path.dirname(abs), { recursive: true });
    }
    await fs.writeFile(abs, contents, "utf8");
    return { path: p, bytes: Buffer.byteLength(contents, "utf8") };
  },
  "Write a UTF-8 file. Requires fs:write scope. Creates parent dirs unless create=false.",
);

server.tool(
  "list_dir",
  { path: z.string() },
  async ({ path: p }: { path: string }) => {
    requireScope("fs:read");
    const abs = resolveSafe(p);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    return {
      path: p,
      entries: entries.map((e) => ({
        name: e.name,
        type: e.isDirectory() ? "dir" : e.isFile() ? "file" : "other",
      })),
    };
  },
  "List a directory's entries. Requires fs:read scope.",
);

server.tool(
  "delete_file",
  { path: z.string() },
  async ({ path: p }: { path: string }) => {
    requireScope("fs:write");
    const abs = resolveSafe(p);
    await fs.unlink(abs);
    return { path: p, deleted: true };
  },
  "Delete a file. Requires fs:write scope.",
);

server.tool(
  "stat",
  { path: z.string() },
  async ({ path: p }: { path: string }) => {
    requireScope("fs:read");
    const abs = resolveSafe(p);
    const s = await fs.stat(abs);
    return {
      path: p,
      type: s.isDirectory() ? "dir" : s.isFile() ? "file" : "other",
      size: s.size,
      mtime: s.mtime.toISOString(),
    };
  },
  "Stat a path. Requires fs:read scope.",
);
