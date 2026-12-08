"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { main } = require("../lib/bin/edge-link-cli");

const BASE = "http://localhost:3000/plugins/signalk-edge-link";

describe("edge-link-cli instance id parsing", () => {
  let log;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
  });

  test.each([
    [["instances", "show", "--token=SECRET", "alpha"]],
    [["instances", "show", "--token", "SECRET", "alpha"]],
    [["instances", "show", "--format", "table", "--token", "SECRET", "alpha"]],
    [["instances", "show", "alpha", "--token=SECRET"]]
  ])("%j requests /instances/alpha and never puts the token in the path", async (argv) => {
    const requestJson = jest.fn(() => ({ id: "alpha" }));
    await expect(main(argv, { requestJson })).resolves.toBe(0);
    expect(requestJson).toHaveBeenCalledWith(BASE, "/instances/alpha", { token: "SECRET" });
  });

  test("update and delete skip flags before the id", async () => {
    const requestJson = jest.fn(() => ({ success: true }));
    await main(["instances", "update", "--patch", '{"name":"b"}', "--token=T", "alpha"], {
      requestJson
    });
    await main(["instances", "delete", "--token", "T", "alpha"], { requestJson });
    expect(requestJson.mock.calls.map((c) => [c[1], c[2].method])).toEqual([
      ["/instances/alpha", "PUT"],
      ["/instances/alpha", "DELETE"]
    ]);
  });

  test("a command with only flags reports the missing id", async () => {
    const requestJson = jest.fn();
    await expect(main(["instances", "show", "--token=SECRET"], { requestJson })).rejects.toThrow(
      "instances show requires <id>"
    );
    expect(requestJson).not.toHaveBeenCalled();
  });

  test("an invalid --format is rejected before any request", async () => {
    const requestJson = jest.fn();
    await expect(
      main(["instances", "show", "alpha", "--format=xml"], { requestJson })
    ).rejects.toThrow("--format must be 'json' or 'table'");
    await expect(main(["bonding", "status", "--format=xml"], { requestJson })).rejects.toThrow(
      "--format must be 'json' or 'table'"
    );
    expect(requestJson).not.toHaveBeenCalled();
  });
});

describe("edge-link-cli token sources", () => {
  test("--token-file reads and trims the file", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "edge-link-cli-token-"));
    const file = path.join(dir, "token");
    await fs.writeFile(file, "  file-token\n");
    try {
      const requestJson = jest.fn(() => []);
      await main(["instances", "list", "--token-file", file], { requestJson });
      expect(requestJson).toHaveBeenCalledWith(BASE, "/instances", { token: "file-token" });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("--token - reads standard input", async () => {
    const requestJson = jest.fn(() => []);
    const readStdin = jest.fn(() => Promise.resolve("stdin-token\n"));
    await main(["instances", "list", "--token", "-"], { requestJson, readStdin });
    expect(readStdin).toHaveBeenCalled();
    expect(requestJson).toHaveBeenCalledWith(BASE, "/instances", { token: "stdin-token" });
  });

  test("an empty token file is an error, not an unauthenticated request", async () => {
    const requestJson = jest.fn();
    await expect(
      main(["instances", "list", "--token-file=/x"], {
        requestJson,
        readFile: () => Promise.resolve("\n")
      })
    ).rejects.toThrow("--token-file is empty");
    expect(requestJson).not.toHaveBeenCalled();
  });

  test("--token and --token-file together are rejected", async () => {
    await expect(
      main(["status", "--token=a", "--token-file=/x"], { requestJson: jest.fn() })
    ).rejects.toThrow("Use only one of --token and --token-file");
  });

  describe("an option without a value", () => {
    const ENV = "SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN";
    let savedEnv;
    beforeEach(() => {
      savedEnv = process.env[ENV];
      process.env[ENV] = "env-token";
    });
    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env[ENV];
      } else {
        process.env[ENV] = savedEnv;
      }
    });

    test.each([
      [["instances", "list", "--token-file"], "--token-file requires a path"],
      [["instances", "list", "--token-file", ""], "--token-file requires a path"],
      [["instances", "list", "--token-file="], "--token-file requires a path"],
      [["instances", "list", "--token-file", "--format=json"], "--token-file requires a path"],
      [["status", "--token"], "--token requires a token"],
      [["status", "--token="], "--token requires a token"],
      [["bonding", "status", "--token", ""], "--token requires a token"],
      [["status", "--token", "--token-file", "/x"], "Use only one of --token and --token-file"],
      [["status", "--token-file=/x", "--token"], "Use only one of --token and --token-file"]
    ])("%j is a usage error, not a request", async (argv, message) => {
      const requestJson = jest.fn();
      const readFile = jest.fn(() => Promise.resolve("file-token"));
      await expect(main(argv, { requestJson, readFile })).rejects.toThrow(message);
      expect(requestJson).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    });

    test("the environment variable is used when neither option is given", async () => {
      const requestJson = jest.fn().mockResolvedValue([]);
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        await main(["instances", "list"], { requestJson });
      } finally {
        log.mockRestore();
      }
      expect(requestJson).toHaveBeenCalledWith(BASE, "/instances", { token: "env-token" });
    });
  });

  test("help recommends the environment variable", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    await main(["help"]);
    const output = String(log.mock.calls[0][0]);
    log.mockRestore();
    expect(output).toContain("Prefer the SIGNALK_EDGE_LINK_MANAGEMENT_TOKEN environment variable");
    expect(output).toContain("--token-file <path>");
    expect(output).toContain("--token -");
  });
});

describe("edge-link-cli status exit code", () => {
  let log;
  beforeEach(() => {
    log = jest.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
  });

  test("exits 2 when an instance is unhealthy", async () => {
    const requestJson = jest.fn(() => ({ healthyInstances: 1, totalInstances: 2, instances: [] }));
    await expect(main(["status"], { requestJson })).resolves.toBe(2);
  });

  test("exits 0 when every instance is healthy", async () => {
    const requestJson = jest.fn(() => ({ healthyInstances: 2, totalInstances: 2, instances: [] }));
    await expect(main(["status"], { requestJson })).resolves.toBe(0);
  });
});
