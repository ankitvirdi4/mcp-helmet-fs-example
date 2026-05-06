import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWithAuthContext } from "mcp-helmet";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The server module reads ROOT_DIR at import time. Set it before importing.
// Resolve to realpath here so comparisons match what the server reports
// (on macOS /tmp -> /private/tmp).
const TEST_ROOT = realpathSync(
  await fs.mkdtemp(path.join(tmpdir(), "mcp-helmet-fs-test-")),
);
process.env.ROOT_DIR = TEST_ROOT;
process.env.JWT_SECRET = "test-secret-do-not-use-in-prod";
const { server } = await import("./server.js");

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

async function connect(): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.raw.connect(a);
  const client = new Client(
    { name: "test", version: "1.0.0" },
    { capabilities: {} },
  );
  await client.connect(b);
  return {
    client,
    close: async () => {
      await client.close();
    },
  };
}

function parsed(result: ToolResult): unknown {
  return JSON.parse(result.content[0].text);
}

// Helpers run inside an auth scope so getAuthContext() returns something.
// In the real HTTP path the toolkit wraps transport.handleRequest with
// runWithAuthContext; the InMemoryTransport bypasses that wrap so we wrap
// each callTool ourselves.
async function callAs(
  scopes: string[],
  fn: (client: Client) => Promise<unknown>,
): Promise<unknown> {
  const { client, close } = await connect();
  try {
    return await runWithAuthContext({ user: "test-user", scopes }, () =>
      fn(client),
    );
  } finally {
    await close();
  }
}

beforeAll(async () => {
  await fs.writeFile(path.join(TEST_ROOT, "readme.txt"), "hello world");
  await fs.mkdir(path.join(TEST_ROOT, "sub"));
  await fs.writeFile(path.join(TEST_ROOT, "sub", "nested.txt"), "nested");
});

afterAll(async () => {
  await fs.rm(TEST_ROOT, { recursive: true, force: true });
});

describe("mcp-helmet-fs-example", () => {
  it("lists all five FS tools plus whoami", async () => {
    const { client, close } = await connect();
    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "delete_file",
      "list_dir",
      "read_file",
      "stat",
      "whoami",
      "write_file",
    ]);
    await close();
  });

  it("read_file with fs:read returns contents", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({ name: "read_file", arguments: { path: "readme.txt" } }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    expect(parsed(result)).toMatchObject({
      path: "readme.txt",
      contents: "hello world",
    });
  });

  it("read_file without fs:read returns isError", async () => {
    const result = (await callAs([], (c) =>
      c.callTool({ name: "read_file", arguments: { path: "readme.txt" } }),
    )) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires scope "fs:read"');
  });

  it("write_file with fs:write creates the file", async () => {
    const result = (await callAs(["fs:write"], (c) =>
      c.callTool({
        name: "write_file",
        arguments: { path: "new.txt", contents: "fresh" },
      }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    const onDisk = await fs.readFile(path.join(TEST_ROOT, "new.txt"), "utf8");
    expect(onDisk).toBe("fresh");
  });

  it("write_file with fs:read only is rejected", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({
        name: "write_file",
        arguments: { path: "should-not-exist.txt", contents: "nope" },
      }),
    )) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('requires scope "fs:write"');
    await expect(
      fs.access(path.join(TEST_ROOT, "should-not-exist.txt")),
    ).rejects.toThrow();
  });

  it("list_dir returns entries with types", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({ name: "list_dir", arguments: { path: "." } }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    const data = parsed(result) as {
      entries: Array<{ name: string; type: string }>;
    };
    const byName = Object.fromEntries(data.entries.map((e) => [e.name, e.type]));
    expect(byName["readme.txt"]).toBe("file");
    expect(byName["sub"]).toBe("dir");
  });

  it("path traversal via .. is rejected before any IO", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({
        name: "read_file",
        arguments: { path: "../../etc/passwd" },
      }),
    )) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Path traversal rejected");
  });

  it("path traversal via absolute path is rejected", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({ name: "read_file", arguments: { path: "/etc/passwd" } }),
    )) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Path traversal");
  });

  it("delete_file removes the file when authorized", async () => {
    await fs.writeFile(path.join(TEST_ROOT, "victim.txt"), "doomed");
    const result = (await callAs(["fs:write"], (c) =>
      c.callTool({ name: "delete_file", arguments: { path: "victim.txt" } }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    await expect(
      fs.access(path.join(TEST_ROOT, "victim.txt")),
    ).rejects.toThrow();
  });

  it("stat returns type, size, mtime for a real file", async () => {
    const result = (await callAs(["fs:read"], (c) =>
      c.callTool({ name: "stat", arguments: { path: "readme.txt" } }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    const data = parsed(result) as {
      type: string;
      size: number;
      mtime: string;
    };
    expect(data.type).toBe("file");
    expect(data.size).toBeGreaterThan(0);
    expect(data.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("whoami reports the principal and configured root", async () => {
    const result = (await callAs(["fs:read", "fs:write"], (c) =>
      c.callTool({ name: "whoami", arguments: {} }),
    )) as ToolResult;
    expect(result.isError).toBeFalsy();
    const data = parsed(result) as {
      user: string;
      scopes: string[];
      root: string;
    };
    expect(data.user).toBe("test-user");
    expect(data.scopes).toEqual(["fs:read", "fs:write"]);
    expect(data.root).toBe(TEST_ROOT);
  });
});
