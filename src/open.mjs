import { spawn } from "node:child_process";
import { createServer } from "./server.mjs";

const { server, port, host } = createServer();
const url = "http://" + host + ":" + port;
function open() {
  spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
    windowsHide: true,
    stdio: "ignore",
  }).unref();
}
server.on("error", async (error) => {
  if (error.code !== "EADDRINUSE") throw error;
  const response = await fetch(url + "/api/config", {
    signal: AbortSignal.timeout(3000),
  });
  if (!(await response.json()).teamSpecsByTemplate)
    throw Error("Port is occupied. Change PORT in .env.local");
  open();
});
server.listen(port, host, () => {
  console.log("Studio running at " + url + ". Press Ctrl+C to stop.");
  open();
});
