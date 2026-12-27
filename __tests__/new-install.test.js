"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const createPlugin = require("../lib/index");

let configPath;
let file;

beforeEach(() => {
  configPath = fs.mkdtempSync(path.join(os.tmpdir(), "edge-link-options-"));
  file = path.join(configPath, "plugin-config-data", "signalk-edge-link.json");
  fs.mkdirSync(path.dirname(file));
});
afterEach(() => fs.rmSync(configPath, { recursive: true, force: true }));

const error = jest.fn();
const load = () => createPlugin({ debug: jest.fn(), error, config: { configPath } });

test("after the install, the plugin is on, without a connection", () => {
  load();
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ enabled: true, configuration: {} });
  expect(fs.readdirSync(path.dirname(file))).toHaveLength(1);
});

// Signal K's own setting for a plugin that is on after the install would empty the first two.
test.each([
  ["settings that were saved but never switched on", '{"configuration":{"connections":[]}}'],
  ["options with a syntax error", '{"enabled":true,"configuration":{"connections":[}}'],
  ["a plugin that is off", '{"enabled":false}']
])("%s: nothing is changed", (_name, options) => {
  fs.writeFileSync(file, options);
  load();
  expect(fs.readFileSync(file, "utf8")).toBe(options);
});

test("without a path to the options, the plugin works all the same", () => {
  expect(createPlugin({ debug: jest.fn(), error, config: {} })).toHaveProperty("start");
});

test("when the file cannot be written, the log says so, and the plugin works", () => {
  fs.rmSync(path.dirname(file), { recursive: true });
  expect(load()).toHaveProperty("start");
  expect(error).toHaveBeenCalledWith(expect.stringContaining("stays switched off"));
});
