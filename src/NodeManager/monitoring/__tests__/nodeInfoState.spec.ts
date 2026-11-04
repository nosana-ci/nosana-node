import { describe, expect, it, vi } from "vitest";

import { createLoggingProxy } from "@nosana/common";
import { NodeState } from "../state/NodeState.js";

describe("what /node/info says about the node", () => {
  it("reports the wait for SOL and for the registration, with details and history", async () => {
    const nodeState = new NodeState("node");
    let funded!: () => void;
    const balance = createLoggingProxy(
      {
        waitForSol: vi.fn(
          () =>
            new Promise<{ sol: number; required: number }>(
              (resolve) =>
                (funded = () => resolve({ sol: 0.01, required: 0.005 }))
            )
        ),
      },
      "BalanceHandler"
    );
    const waiting = balance.waitForSol();
    let info = nodeState.getNodeInfo();
    expect(info.state).toBe("WAITING_FOR_SOL");
    expect(info.status).toBe("waiting-for-sol");
    expect(info.details).toMatchObject({ node: "node" });
    expect(info.since).toMatch(/^\d{4}-/);

    funded();
    await waiting;
    info = nodeState.getNodeInfo();
    expect(info.state).toBe("STARTING");
    expect(info.details).toMatchObject({ sol: 0.01 });
    expect(info.history.map((h) => h.status)).toEqual([
      "waiting-for-sol",
      "sol-funded",
    ]);
    expect(info.history[0]).toMatchObject({ state: "WAITING_FOR_SOL" });

    const register = createLoggingProxy(
      { register: vi.fn(() => Promise.resolve()) },
      "RegisterHandler"
    );
    const registering = register.register();
    expect(nodeState.getNodeInfo().state).toBe("WAITING_FOR_REGISTRATION");
    await registering;
    expect(nodeState.getNodeInfo().status).toBe("registered");
  });

  it("says when a restart fires", async () => {
    const nodeState = new NodeState("node");
    const node = createLoggingProxy(
      { restartDelay: vi.fn((_seconds: number) => Promise.resolve()) },
      "BasicNode"
    );
    const before = Date.now();
    await node.restartDelay(60);
    const restarting = nodeState
      .getNodeInfo()
      .history.find((h) => h.status === "node-restarting");
    expect(restarting?.details.delay).toBe('60');
    expect(new Date(restarting!.details.at).getTime()).toBeGreaterThanOrEqual(
      before + 60_000
    );
    expect(nodeState.getNodeInfo().status).toBe("node-restarted");
  });
});
