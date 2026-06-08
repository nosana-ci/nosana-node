import "rpc-websockets/dist/lib/client.js";
import NodeManager from "../../../NodeManager/index.js";

export async function startNode(
  market: string,
  options: {
    [key: string]: any;
  },
): Promise<void> {
  options.provider = process.argv.some((arg) => arg === "--docker")
    ? "docker"
    : "podman";
  console.log("MARKET", market);
  const nodeManager = new NodeManager(options);

  while (true) {
    try {
      await nodeManager.init();
      await nodeManager.start(market);
    } catch (error: any) {
      if (error.name === "WSLBlockedError") {
        await nodeManager.stop();
        process.exit(1);
      }

      const formattedError = `
      ========== ERROR ==========
      Timestamp: ${new Date().toISOString()}
      Error Name: ${error.name || "Unknown Error"}
      Message: ${error.message || "No message available"}${
        options.verbose
          ? `
      Trace: ${error.stack ?? error.trace}`
          : ""
      }
      ============================
      `;

      console.error(formattedError);
      console.error("\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
      console.error("Get support in our Discord Server. Join:");
      console.error("https://nosana.com/discord");
      console.error("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");

      if (error.name == "NodeAlreadyActiveError") {
        process.exit();
      }

      if (nodeManager.inJobLoop) {
        try {
          await nodeManager.clean();
        } catch (error) {}

        await nodeManager.delay(60);
        continue;
      } else {
        await nodeManager.error();
        await nodeManager.stop();
        process.exit();
      }
    }
  }
}
