import { chmod, mkdir, mkdtemp, readFile, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { describe, expect, it } from "vitest";

const attachScript = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/nosana-attach"
);

const forceCommandScript = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/nosana-into-container"
);

const syncUsersScript = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/nosana-sync-users"
);

const keysScript = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/nosana-keys"
);

const sshdConfig = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/sshd_config"
);

const publicKeyA =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB0XqCL4vLIsYRvd5VmtbOJ8IEKDJpjaVWQ5lmxWVTq5 user-a";

const dockerfile = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/Dockerfile"
);

describe("ssh-gateway Dockerfile", () => {
  it("healthchecks the sshd port", async () => {
    const contents = await readFile(dockerfile, "utf8");

    expect(contents).toContain("HEALTHCHECK");
    expect(contents).toContain("nc -z 127.0.0.1 22");
  });
});

describe("sshd_config", () => {
  it("disables forwarding and limits authentication abuse", async () => {
    const config = await readFile(sshdConfig, "utf8");

    expect(config).toContain("AuthenticationMethods publickey");
    expect(config).toContain(
      "AuthorizedKeysCommand /usr/local/bin/nosana-keys %u %t %k"
    );
    expect(config).toContain(
      "HostKey /nosana-ssh/host-keys/ssh_host_ed25519_key"
    );
    expect(config).toContain(
      "HostKey /nosana-ssh/host-keys/ssh_host_rsa_key"
    );
    expect(config).toContain("AllowUsers nosana-*");
    expect(config).toContain("DisableForwarding yes");
    expect(config).toContain("PermitUserEnvironment no");
    expect(config).toContain("PermitUserRC no");
    expect(config).toContain("LoginGraceTime 30");
    expect(config).toContain("MaxAuthTries 3");
    expect(config).toContain("MaxStartups 10:30:30");
    expect(config).toContain("MaxSessions 2");
  });
});

describe("nosana-attach", () => {
  it("requires an operation selector when a job has multiple containers", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-a\ncontainer-b\n",
    });

    const result = runAttach(binDir, { SUDO_USER: "nosana-test-job" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reason=multiple-containers");
  });

  it("uses the operation selector argument to attach", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-web\n",
    });

    const result = runAttach(binDir, { SUDO_USER: "nosana-test-job" }, "web");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("EXEC:-it container-web sh");
  });

  it("derives the identity from SUDO_USER and rejects non-nosana callers", async () => {
    const binDir = await createFakeRuntime({ psOutput: "container-web\n" });

    const result = runAttach(binDir, { SUDO_USER: "root" }, "web");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reason=non-nosana-user");
  });

  it("rejects unsafe operation selectors", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-web\n",
    });

    const result = runAttach(binDir, { SUDO_USER: "nosana-test-job" }, "web;sh");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reason=unsafe-selector");
  });

  it("rejects containers whose inspected metadata does not match the job", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-web\n",
      inspectJobLabel: "other-job",
    });

    const result = runAttach(binDir, { SUDO_USER: "nosana-test-job" }, "web");

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reason=metadata-mismatch");
  });
});

describe("nosana-into-container", () => {
  it("rejects unsafe operation selectors before invoking sudo", async () => {
    const binDir = await createFakeRuntime({ psOutput: "container-web\n" });

    const result = runForceCommand(binDir, {
      SSH_ORIGINAL_COMMAND: "web;sh",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Invalid operation selector.");
  });

  it("forwards the selector to nosana-attach via sudo", async () => {
    const binDir = await createFakeRuntime({ psOutput: "container-web\n" });

    const result = runForceCommand(binDir, {
      SSH_ORIGINAL_COMMAND: "web",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("EXEC:-it container-web sh");
  });

  it("forwards the SSH source address for audit logging", async () => {
    const binDir = await createFakeRuntime({ psOutput: "container-web\n" });

    const result = runForceCommand(binDir, {
      SSH_ORIGINAL_COMMAND: "web",
      SSH_CONNECTION: "203.0.113.10 60123 10.0.0.2 22",
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("source=203.0.113.10");
  });
});

describe("nosana-sync-users", () => {
  it("reserves runtime socket gids during each sync pass", async () => {
    const sshRoot = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-root-"));
    const socketRoot = await mkdtemp(path.join(os.tmpdir(), "nosana-sock-"));
    const socketPath = path.join(socketRoot, "runtime.sock");
    await writeFile(socketPath, "");
    await mkdir(path.join(sshRoot, "keys"));
    const binDir = await createFakeUserTools({ socketGid: "4242" });

    const result = spawnSync("sh", [syncUsersScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        NOSANA_ALLOW_REGULAR_RUNTIME_SOCKET: "true",
        NOSANA_RUNTIME_SOCKETS: socketPath,
        NOSANA_SSH_ROOT: sshRoot,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("reserved runtime socket gid");
  });

  it("removes stale dynamic ssh users after their key file is gone", async () => {
    const sshRoot = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-root-"));
    await mkdir(path.join(sshRoot, "keys"));
    const binDir = await createFakeUserTools();

    const result = spawnSync("sh", [syncUsersScript], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        NOSANA_SSH_ROOT: sshRoot,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("removed stale ssh user nosana-stale");
  });
});

describe("nosana-keys", () => {
  it("prints unexpired grant keys when no static authorized_keys file exists", async () => {
    const sshRoot = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-root-"));
    await mkdir(path.join(sshRoot, "keys"));
    await mkdir(path.join(sshRoot, "grants", "nosana-test-job"), {
      recursive: true,
    });
    const grantKey = `restrict,pty ${publicKeyA}`;
    await writeFile(
      path.join(sshRoot, "grants", "nosana-test-job", "grant-a.grant"),
      `${Math.floor(Date.now() / 1000) + 60}\n${grantKey}\n`
    );

    const result = spawnSync("sh", [keysScript, "nosana-test-job"], {
      env: {
        ...process.env,
        NOSANA_SSH_ROOT: sshRoot,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${grantKey}\n`);
  });

  it("removes expired grant keys and rejects when no keys remain", async () => {
    const sshRoot = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-root-"));
    const grantsDir = path.join(sshRoot, "grants", "nosana-test-job");
    await mkdir(path.join(sshRoot, "keys"));
    await mkdir(grantsDir, { recursive: true });
    await writeFile(
      path.join(grantsDir, "expired.grant"),
      `1\nrestrict,pty ${publicKeyA}\n`
    );

    const result = spawnSync("sh", [keysScript, "nosana-test-job"], {
      env: {
        ...process.env,
        NOSANA_SSH_ROOT: sshRoot,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(await fileExists(path.join(grantsDir, "expired.grant"))).toBe(false);
  });
});

async function createFakeRuntime({
  psOutput,
  inspectJobLabel = "test-job",
  inspectOpLabel = "web",
  inspectOpIndex = "0",
  inspectName = "/test-job-0",
  inspectRunning = "true",
}: {
  psOutput: string;
  inspectJobLabel?: string;
  inspectOpLabel?: string;
  inspectOpIndex?: string;
  inspectName?: string;
  inspectRunning?: string;
}) {
  const binDir = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-bin-"));

  await writeExecutable(
    path.join(binDir, "logger"),
    `#!/bin/sh
shift 2
echo "$*" >&2
`
  );

  // Stand in for sudo: it strips the leading -n flag, remaps the wrapper's
  // hardcoded attach path to the real script under test, and preserves
  // SUDO_USER so the helper can derive identity.
  await writeExecutable(
    path.join(binDir, "sudo"),
    `#!/bin/sh
while [ "$1" = "-n" ]; do shift; done
cmd="$1"; shift
if [ "$cmd" = "/usr/local/bin/nosana-attach" ]; then
  cmd="\$ATTACH_SCRIPT"
fi
export SUDO_USER="\${SUDO_USER:-nosana-test-job}"
exec sh "$cmd" "$@"
`
  );

  await writeExecutable(
    path.join(binDir, "docker"),
    `#!/bin/sh
if [ "$1" = "ps" ]; then
  printf '%s' '${psOutput}'
  exit 0
fi

if [ "$1" = "inspect" ]; then
  case "$4" in
    *com.nosana.job*) printf '%s' '${inspectJobLabel}' ;;
    *com.nosana.opIndex*) printf '%s' '${inspectOpIndex}' ;;
    *com.nosana.op*) printf '%s' '${inspectOpLabel}' ;;
    *.Name*) printf '%s' '${inspectName}' ;;
    *.State.Running*) printf '%s' '${inspectRunning}' ;;
    *) exit 1 ;;
  esac
  exit 0
fi

if [ "$1" = "exec" ]; then
  if [ "$3" = "sh" ] && [ "$4" = "-lc" ]; then
    exit 1
  fi
  shift
  echo "EXEC:$*"
  exit 0
fi

exit 1
`
  );

  return binDir;
}

async function createFakeUserTools({
  socketGid,
}: {
  socketGid?: string;
} = {}) {
  const binDir = await mkdtemp(path.join(os.tmpdir(), "nosana-users-bin-"));

  if (socketGid) {
    await writeExecutable(
      path.join(binDir, "stat"),
      `#!/bin/sh
if [ "$1" = "-c" ] && [ "$2" = "%g" ]; then
  printf '%s\\n' '${socketGid}'
  exit 0
fi
exit 1
`
    );
  }

  await writeExecutable(
    path.join(binDir, "getent"),
    `#!/bin/sh
if [ "$1" = "group" ]; then
  if [ "$2" = "nosana-ssh" ]; then
    exit 0
  fi
  exit 1
fi
if [ "$1" = "passwd" ]; then
  printf '%s\\n' 'root:x:0:0:root:/root:/bin/sh'
  printf '%s\\n' 'nosana-stale:x:1000:1000::/home/nosana-stale:/bin/sh'
  exit 0
fi
exit 1
`
  );

  await writeExecutable(
    path.join(binDir, "groupadd"),
    `#!/bin/sh
exit 0
`
  );

  await writeExecutable(
    path.join(binDir, "addgroup"),
    `#!/bin/sh
  exit 0
`
  );

  await writeExecutable(
    path.join(binDir, "pgrep"),
    `#!/bin/sh
exit 1
`
  );

  await writeExecutable(
    path.join(binDir, "deluser"),
    `#!/bin/sh
echo "DELUSER:$*"
exit 0
`
  );

  await writeExecutable(
    path.join(binDir, "logger"),
    `#!/bin/sh
shift 2
echo "$*"
exit 0
`
  );

  return binDir;
}

function runAttach(
  binDir: string,
  env: Record<string, string> = {},
  selector?: string
) {
  const args =
    selector === undefined ? [attachScript] : [attachScript, selector];
  return spawnSync("sh", args, {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      RUNTIME: "docker",
      ...env,
    },
    encoding: "utf8",
  });
}

function runForceCommand(binDir: string, env: Record<string, string> = {}) {
  return spawnSync("sh", [forceCommandScript], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      RUNTIME: "docker",
      SUDO_USER: "nosana-test-job",
      ATTACH_SCRIPT: attachScript,
      ...env,
    },
    encoding: "utf8",
  });
}

async function writeExecutable(filePath: string, contents: string) {
  await writeFile(filePath, contents);
  await chmod(filePath, 0o755);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await readFile(filePath);
    return true;
  } catch {
    return false;
  }
}
