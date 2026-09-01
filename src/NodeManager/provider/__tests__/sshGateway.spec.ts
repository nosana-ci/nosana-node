import { describe, expect, it } from "vitest";

import {
  createSingleFileTar,
  createSshGatewayProxy,
  extractSshPublicKeys,
  getAuthorizedKeysFileName,
  replaceSshAuthorizedKeys,
  pushSshAuthorizedKeys,
  removeSshAuthorizedKeys,
  SSH_AUTHORIZED_KEY_OPTIONS,
  SSH_GATEWAY_GRANTS_DIR,
  SSH_GATEWAY_KEYS_DIR,
} from "../sshGateway.js";

describe("sshGateway", () => {
  const publicKeyA =
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a";
  const publicKeyB =
    "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-b";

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

  it("rejects malformed authorized_keys entries", () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: [
          "no-port-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a",
          "ssh-ed25519 not-base64 user-a",
          "ssh-ed25519 AAAAB3NzaC1yc2EAAAADAQABAAABAQDQAjcAjRCK1yuJ7O9S23qk4eWzUJhI8GAZVZh5t3IyqfggfM0wLWie6FC4wmNuIfTrMAlRoAJqNQakXTdpKQOfeu5+mQ6isMgaU9EIu0MgaU9EIu0O+xuelSwJS4xXmLb+Nbvc0awopJpPLvJ3+s0iKENJ7dzzRqOGWdROKC3rb7z9UL1A3GvLImXuRQesgjThXKmi7uUu8Fnv4A/vsWu8kGnBV8WeKZzvDv5p/rBJs6cvyyBATPpvgnCAYVUQcKAXVqHwJpZSAaHpyzjpcc73yw+D861l7mTV3s1dACTaiLF/6tdo6F4EdvxVCyuMiyTlcKv+YtuolPAcKRxBgNpyaM19VLb+v user-a",
          "ssh-dss AAAAB3NzaC1kc3MAAACBAK user-a",
          publicKeyA,
        ],
      },
    });

    expect(keys).toStrictEqual([publicKeyA]);
  });

  it("rejects oversized key sets", () => {
    const keys = extractSshPublicKeys({
      ssh: {
        public_keys: Array.from({ length: 11 }, (_, index) =>
          publicKeyA.replace("user-a", `user-${index}`)
        ),
      },
    });

    expect(keys).toStrictEqual([]);
  });

  it("derives the per-job authorized_keys file name", () => {
    expect(getAuthorizedKeysFileName("test-job")).toBe(
      "nosana-test-job.authorized_keys"
    );
  });

  it("pushes a tar with the per-job authorized_keys file into the gateway", async () => {
    let captured: { stream: unknown; options: unknown } | undefined;
    const container = {
      putArchive: async (stream: unknown, options: unknown) => {
        captured = { stream, options };
      },
    } as any;

    await pushSshAuthorizedKeys(container, "test-job", [
      publicKeyA,
      publicKeyB,
    ]);

    expect(captured?.options).toStrictEqual({ path: SSH_GATEWAY_KEYS_DIR });

    const tar = await streamToBuffer(captured!.stream as NodeJS.ReadableStream);
    const fileName = readTarFileName(tar);
    const content = readTarFileContent(tar);
    expect(fileName).toBe("nosana-test-job.authorized_keys");
    expect(content).toBe(
      `${SSH_AUTHORIZED_KEY_OPTIONS} ${publicKeyA}\n${SSH_AUTHORIZED_KEY_OPTIONS} ${publicKeyB}\n`
    );
  });

  it("does not push anything when there are no keys", async () => {
    let called = false;
    const container = {
      putArchive: async () => {
        called = true;
      },
    } as any;

    await pushSshAuthorizedKeys(container, "test-job", []);
    expect(called).toBe(false);
  });

  it("atomically replaces keys, encodes UTC expiry, and clears legacy grants", async () => {
    const commands: string[][] = [];
    let contents = "";
    const container = {
      putArchive: async (stream: NodeJS.ReadableStream) => {
        contents = readTarFileContent(await streamToBuffer(stream));
      },
      exec: async ({ Cmd }: { Cmd: string[] }) => {
        commands.push(Cmd);
        return {
          start: async () => (await import("stream")).Readable.from([]),
          inspect: async () => ({ ExitCode: 0 }),
        };
      },
    } as any;
    await replaceSshAuthorizedKeys(container, "test-job", [
      { sshPublicKey: publicKeyA },
      { sshPublicKey: publicKeyB, expiresAt: "2026-08-30T12:30:45.000Z" },
    ]);
    expect(contents).toBe(
      `restrict,pty ${publicKeyA}\nrestrict,pty,expiry-time="20260830123045Z" ${publicKeyB}\n`
    );
    expect(commands[0]).toContain(
      "/nosana-ssh/keys/nosana-test-job.authorized_keys"
    );
    expect(commands[0]).toContain("/nosana-ssh/grants/nosana-test-job");
    expect(commands[0][2]).toContain("mv -f");
    await replaceSshAuthorizedKeys(container, "test-job", []);
    expect(contents).toBe("");
  });

  it("rejects an unsuccessful gateway exec", async () => {
    const container = {
      putArchive: async () => {},
      exec: async () => ({
        start: async () => (await import("stream")).Readable.from([]),
        inspect: async () => ({ ExitCode: 1 }),
      }),
    } as any;
    await expect(
      replaceSshAuthorizedKeys(container, "test-job", [])
    ).rejects.toThrow("Failed to apply");
  });

  it("removes the per-job authorized_keys file and kills active sessions", async () => {
    let cmd: string[] | undefined;
    const container = {
      exec: async ({ Cmd }: { Cmd: string[] }) => {
        cmd = Cmd;
        return {
          inspect: async () => ({ ExitCode: 0 }),
          start: async () => {
            const { Readable } = await import("stream");
            return Readable.from([]);
          },
        };
      },
    } as any;

    await removeSshAuthorizedKeys(container, "test-job");
    expect(cmd).toStrictEqual([
      "sh",
      "-c",
      'set -e; rm -f "$1"; rm -rf "$2"; pkill -KILL -u "$3" 2>/dev/null || true',
      "--",
      `${SSH_GATEWAY_KEYS_DIR}/nosana-test-job.authorized_keys`,
      `${SSH_GATEWAY_GRANTS_DIR}/nosana-test-job`,
      "nosana-test-job",
    ]);
  });

  it("builds a valid single-file ustar archive", () => {
    const content = Buffer.from("hello\n", "utf8");
    const tar = createSingleFileTar("file.txt", content, 0o600);

    // header + one content block + 1024-byte trailer
    expect(tar.length).toBe(512 + 512 + 1024);
    expect(readTarFileName(tar)).toBe("file.txt");
    expect(tar.toString("ascii", 257, 262)).toBe("ustar");
    expect(readTarFileContent(tar)).toBe("hello\n");

    // checksum must match the recomputed value (with placeholder spaces)
    const stored = parseInt(tar.toString("ascii", 148, 154).trim(), 8);
    const header = Buffer.from(tar.subarray(0, 512));
    header.write("        ", 148, 8, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    expect(stored).toBe(sum);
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

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function readTarFileName(tar: Buffer): string {
  const raw = tar.toString("utf8", 0, 100);
  const end = raw.indexOf("\0");
  return end === -1 ? raw : raw.slice(0, end);
}

function readTarFileContent(tar: Buffer): string {
  const size = parseInt(tar.toString("ascii", 124, 135).trim(), 8);
  return tar.toString("utf8", 512, 512 + size);
}
