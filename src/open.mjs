import { spawn } from "node:child_process";
import { loadEnv } from "./config.mjs";
import { createServer } from "./server.mjs";

loadEnv();
const port = Number(process.env.PORT || 4321);
const url = `http://127.0.0.1:${port}`;

function open() {
  const [command, args] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  spawn(command, args, { windowsHide: true, stdio: "ignore", detached: true }).unref();
}

const running = await fetch(`${url}/api/config`, { signal: AbortSignal.timeout(3000) })
  .then((r) => r.json())
  .catch(() => null);
if (running?.app === "agent-team-studio") {
  open();
} else if (running) {
  throw new Error(`Port ${port} belongs to another program. Change PORT in .env.local`);
} else {
  const { server, host } = createServer();
  server.listen(port, host, () => {
    console.log(`Studio is running at ${url}. Closing this window stops it.`);
    open();
  });
}
