# mcp-helmet-fs-example

A production-shaped filesystem MCP server built with [`mcp-helmet`](https://github.com/ankitvirdi4/mcp-helmet).

This is a reference implementation. It exists primarily as an end-to-end validation of mcp-helmet ("does the package actually work for someone who didn't build it?") and secondarily as a starting point anyone can clone for a multi-tenant filesystem bridge.

What's in here:

- **5 filesystem tools** — `read_file`, `write_file`, `list_dir`, `delete_file`, `stat`, plus a `whoami` introspection tool.
- **Bearer-JWT auth** with two scopes — `fs:read` (read-only operations) and `fs:write` (mutations). Tokens are verified via [`jose`](https://github.com/panva/jose) against a JWKS endpoint or a shared secret.
- **Path-traversal protection** — any path that escapes `ROOT_DIR` via `..`, an absolute path, or a symlink pointing outside is rejected before any IO runs.
- **Audit logging** — one JSON line per HTTP request on stderr with method, url, status, duration, request id, and the verified user/scopes.
- **Health check, rate limit, graceful shutdown** — same defaults the `mcp-helmet init` scaffolder produces.
- **11 vitest tests** covering the read/write paths, scope enforcement, and traversal protection.

## Run

```bash
npm install
npm run build

# Pick a directory the server is allowed to touch.
ROOT_DIR=/tmp/fs-root JWT_SECRET=dev-secret PORT=3000 node dist/index.js
```

## Sign a token and make a tool call

```bash
TOKEN=$(node -e "
const { SignJWT } = require('jose');
(async () => {
  const secret = new TextEncoder().encode('dev-secret');
  const t = await new SignJWT({ scope: 'fs:read fs:write' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('alice')
    .setExpirationTime('1h')
    .sign(secret);
  process.stdout.write(t);
})();
")

# Initialize an MCP session.
curl -s -X POST http://localhost:3000/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "content-type: application/json" \
  -H "accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"c","version":"1"}}}'
```

The MCP Inspector and any compliant Streamable HTTP client (the SDK's `StreamableHTTPClientTransport`) will work the same way, with `Authorization: Bearer <token>` set in `requestInit.headers`.

## Tools

| Tool | Scope | Returns |
|---|---|---|
| `whoami` | (any auth) | The verified principal and configured root |
| `read_file` | `fs:read` | UTF-8 contents + size |
| `list_dir` | `fs:read` | Entries with type (`file` / `dir` / `other`) |
| `stat` | `fs:read` | type, size, mtime |
| `write_file` | `fs:write` | bytes written; creates parent dirs by default |
| `delete_file` | `fs:write` | confirms deletion |

Tokens lacking the required scope get an `isError: true` response carrying `Forbidden: requires scope "fs:read"` (or `fs:write`). The transport stays healthy; subsequent calls work.

## Configuration

| Env var | Default | Purpose |
|---|---|---|
| `ROOT_DIR` | `process.cwd()` | The only directory the server can touch. Resolved to its realpath at startup. |
| `JWT_SECRET` | (none) | Shared HMAC secret for HS256 self-issued tokens. |
| `JWKS_URL` | (none) | Remote JWKS endpoint. Wins if both `JWT_SECRET` and `JWKS_URL` are set. |
| `JWT_ISSUER` | (none) | Optional. Enforces `iss` claim if set. |
| `JWT_AUDIENCE` | (none) | Optional. Enforces `aud` claim if set. |
| `PORT` | `3000` | HTTP listen port. |
| `HOST` | `0.0.0.0` | HTTP bind host. |

## Tests

```bash
npm run test:run
```

11 vitest tests exercise:

- All five FS tools advertised in `tools/list`
- `read_file` succeeds with `fs:read`, fails without
- `write_file` succeeds with `fs:write`, fails with `fs:read`-only
- Path traversal via `..` and absolute paths are rejected before IO
- `delete_file`, `list_dir`, `stat` honour scopes and return expected shapes
- `whoami` reports the principal and configured root

Tests use `InMemoryTransport` from the SDK paired with `runWithAuthContext` from mcp-helmet to inject auth scopes without going through HTTP. That's the same pattern any user of mcp-helmet should adopt for unit-testing tools that depend on `getAuthContext()`.

## Docker

```bash
docker build -t mcp-helmet-fs-example .
docker run -p 3000:3000 \
  -e ROOT_DIR=/data \
  -e JWT_SECRET=$JWT_SECRET \
  -v /path/to/share:/data \
  mcp-helmet-fs-example
```

The Dockerfile is the multistage Node 20-alpine template the `mcp-helmet init` scaffolder produces. Runs as the unprivileged `node` user, exposes port 3000, runs `HEALTHCHECK` against `/healthz`.

## Why this exists

`@modelcontextprotocol/servers` ships a basic [filesystem MCP server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem) that's perfect for local hello-world but lacks anything you'd need to put it on the open web: no auth, no audit log, no rate limiting, no scope-based authz, no path-traversal hardening. This repo is the production-ready version, written entirely on top of mcp-helmet's middleware so the actual filesystem code stays small (~150 lines).

If you want to extend it: drop new tools into `src/server.ts` next to the existing five, add a scope to the `requireScope` check, write a test that exercises both authorized and unauthorized paths.

## License

MIT.
