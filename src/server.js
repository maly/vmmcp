import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fileURLToPath } from "node:url";
import { runCommand } from "./commandRunner.js";
import { findConfigPath, loadConfig, loadConfigFile } from "./config.js";
import { registerTools } from "./tools.js";
import { createLifecycle } from "./lifecycle.js";
import { createProcessPool } from "./processPool.js";

export function createServer({ config = loadConfig(), runner = runCommand, runTool } = {}) {
  const server = new Server(
    {
      name: "vm-mcp-devtools",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  registerTools(server, { config, runner, runTool });
  return server;
}

export async function main() {
  const configPath = findConfigPath(process.argv, process.cwd());
  const config = await loadConfigFile(configPath);
  const pool = createProcessPool({ configPath, maxProcesses: config.maxProcesses });
  let lifecycle;
  const server = createServer({
    config,
    runTool: (handler) => lifecycle.runTool(handler)
  });
  lifecycle = createLifecycle({ server, pool });
  const transport = new StdioServerTransport();
  transport.onmessage = () => lifecycle.message();
  try {
    await pool?.start();
    await server.connect(transport);
  } catch (error) {
    console.error(error);
    await lifecycle.shutdown("startup-error", 1);
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
