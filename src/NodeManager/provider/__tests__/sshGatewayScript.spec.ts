import { chmod, mkdtemp, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";
import { describe, expect, it } from "vitest";

const scriptPath = path.resolve(
  process.cwd(),
  "containers/ssh-gateway/nosana-into-container"
);

describe("nosana-into-container", () => {
  it("requires an operation selector when a job has multiple containers", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-a\ncontainer-b\n",
    });

    const result = runGatewayScript(binDir);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("multiple containers found");
  });

  it("uses SSH_ORIGINAL_COMMAND as the operation selector", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-web\n",
    });

    const result = runGatewayScript(binDir, {
      SSH_ORIGINAL_COMMAND: "web",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("EXEC:-it container-web sh");
  });

  it("rejects unsafe operation selectors", async () => {
    const binDir = await createFakeRuntime({
      psOutput: "container-web\n",
    });

    const result = runGatewayScript(binDir, {
      SSH_ORIGINAL_COMMAND: "web;sh",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("rejected unsafe operation selector");
  });
});

async function createFakeRuntime({ psOutput }: { psOutput: string }) {
  const binDir = await mkdtemp(path.join(os.tmpdir(), "nosana-ssh-bin-"));

  await writeExecutable(
    path.join(binDir, "id"),
    `#!/bin/sh
if [ "$1" = "-un" ]; then
  echo nosana-test-job
  exit 0
fi
exec /usr/bin/id "$@"
`
  );

  await writeExecutable(
    path.join(binDir, "logger"),
    `#!/bin/sh
shift 2
echo "$*" >&2
`
  );

  await writeExecutable(
    path.join(binDir, "docker"),
    `#!/bin/sh
if [ "$1" = "ps" ]; then
  printf '%s' '${psOutput}'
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

function runGatewayScript(binDir: string, env: Record<string, string> = {}) {
  return spawnSync("sh", [scriptPath], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      RUNTIME: "docker",
      ...env,
    },
    encoding: "utf8",
  });
}

async function writeExecutable(filePath: string, contents: string) {
  await writeFile(filePath, contents);
  await chmod(filePath, 0o755);
}
