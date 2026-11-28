#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMacosControlServer } from "./server.js";

async function main() {
  const server = createMacosControlServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error in macos-computer-use-mcp:", err);
  process.exit(1);
});
