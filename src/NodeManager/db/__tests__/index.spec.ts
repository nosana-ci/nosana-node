import fs from "fs";

import { DB } from "../index.js";

vi.mock("fs");
vi.mock("os", () => ({
  default: {
    homedir: () => "homedir",
  },
}));
vi.mock("../../../static/index.js", () => ({
  pkg: {
    version: "0.0.0_TEST",
  },
}));

describe("DB", () => {
  const mock_mkdirSync = vi.fn();

  beforeEach(() => {
    (fs.mkdirSync as any).mockImplementation((args1: unknown, args2: unknown) =>
      mock_mkdirSync(args1, args2)
    );
  });

  afterEach(() => {
    mock_mkdirSync.mockReset();
  });

  it("should create db directory and return a DB instance", () => {
    const result = new DB("test");

    expect(mock_mkdirSync).toHaveBeenCalledTimes(1);
    expect(mock_mkdirSync).toHaveBeenCalledWith("test", { recursive: true });

    expect(result.db.data).toEqual({
      resources: {
        images: {},
        volumes: {},
        containers: {},
        vms: {},
      },
      info: {
        gpus: {
          devices: [],
          runtime_version: 0,
          cuda_driver_version: 0,
          nvml_driver_version: "0.0.0",
        },
      },
    });
  });

  test("when configLocation starts with ~ should replace with os.homedir", () => {
    new DB("~/test");

    expect(mock_mkdirSync).toHaveBeenCalledWith("homedir/test", {
      recursive: true,
    });
  });
});
