import { server } from "./server.js";

// HTTP transport for production.
const port = Number(process.env.PORT ?? 3000);
const handle = await server.start({ transport: "http", port });
console.error(`mcp server listening on http://${handle.host}:${handle.port}`);
