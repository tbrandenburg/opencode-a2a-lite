import { fileURLToPath } from "node:url";
import { launchGateway } from "../../src/server.js";
import { reportStartupError } from "../../src/startup-error.js";

const peer = fileURLToPath(new URL("./acp-peer.ts", import.meta.url));
const [mode, port, prompt] = process.argv.slice(2);
await launchGateway({
  workspace: process.cwd(),
  port: Number(port),
  ...(prompt ? { systemPromptFile: prompt } : {}),
  acp: {
    executable: process.execPath,
    args: [peer, mode!],
    versionArgs: [peer, mode!, "--version"],
    env: { ...process.env },
    startupTimeoutMs: 6_000,
    closeTimeoutMs: 600,
  },
}).catch(reportStartupError);
