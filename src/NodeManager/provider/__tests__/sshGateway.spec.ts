import { mkdtemp, readFile, stat } from "fs/promises";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";

import {
  createSshGatewayProxy,
  extractSshPublicKeys,
  getAuthorizedKeysPath,
  getSshGatewayKeyPaths,
  removeSshAuthorizedKeys,
  writeSshAuthorizedKeys,
} from "../sshGateway.js";

describe("sshGateway", () => {
  const publicKeyA = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyA user-a";
  const publicKeyB = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCTestKeyB user-b";

  it("extracts SSH public keys from supported job definition fields", () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [publicKeyA, "not-a-key"],
      },
      global: {
        ssh: {
          authorized_keys: `${publicKeyB}\n${publicKeyA}`,
        },
      },
    });

    expect(keys).toStrictEqual([publicKeyA, publicKeyB]);
  });

  it("writes and removes per-job authorized_keys files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-"));
    const keysPath = await writeSshAuthorizedKeys(dir, "test-job", [
      publicKeyA,
      publicKeyB,
    ]);

    expect(keysPath).toBe(getAuthorizedKeysPath(dir, "test-job"));
    await expect(readFile(keysPath!, "utf8")).resolves.toBe(
      `${publicKeyA}\n${publicKeyB}\n`
    );

    const keysStat = await stat(keysPath!);
    expect(keysStat.mode & 0o777).toBe(0o600);

    await removeSshAuthorizedKeys(dir, "test-job");
    await expect(stat(keysPath!)).rejects.toThrow();
  });

  it("uses the node config path for SSH keys by default", () => {
    expect(getSshGatewayKeyPaths("/home/alice/.nosana")).toStrictEqual({
      keysDir: "/home/alice/.nosana/ssh",
      hostKeysDir: "/home/alice/.nosana/ssh",
    });
  });

  it("uses the host config path for the gateway mount when provided", () => {
    expect(
      getSshGatewayKeyPaths("/root/.nosana", "", "/home/alice/.nosana")
    ).toStrictEqual({
      keysDir: "/root/.nosana/ssh",
      hostKeysDir: "/home/alice/.nosana/ssh",
    });
  });

  it("lets NOSANA_SSH_GATEWAY_KEYS_DIR override config-derived SSH paths", () => {
    expect(
      getSshGatewayKeyPaths("/root/.nosana", "/var/lib/nosana-ssh")
    ).toStrictEqual({
      keysDir: "/var/lib/nosana-ssh",
      hostKeysDir: "/var/lib/nosana-ssh",
    });
  });

  it("generates the tcpmux/httpconnect FRP proxy for SSH", () => {
    expect(
      createSshGatewayProxy("node-id", "node.k8s.dev.nos.ci")
    ).toStrictEqual({
      name: "ssh-gateway-node-id",
      type: "tcpmux",
      multiplexer: "httpconnect",
      localIp: "nosana-ssh-gateway",
      localPort: 22,
      customDomain: "node-id-ssh.node.k8s.dev.nos.ci",
    });
  });
});
