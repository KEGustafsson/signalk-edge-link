"use strict";

/** Minimal router/request/response doubles for driving route handler chains. */

function makeRouter() {
  const routes = new Map();
  const add =
    (method) =>
    (path, ...handlers) =>
      routes.set(`${method} ${path}`, handlers);
  return {
    routes,
    get: add("GET"),
    post: add("POST"),
    put: add("PUT"),
    delete: add("DELETE")
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: undefined,
    headers: {},
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.headersSent = true;
      return this;
    },
    send(payload) {
      this.body = payload;
      this.headersSent = true;
      return this;
    },
    set(key, value) {
      this.headers[String(key).toLowerCase()] = value;
      return this;
    },
    contentType(type) {
      this.headers["content-type"] = type;
      return this;
    },
    end() {}
  };
}

/** Run handlers in order, stopping at the first one that does not call next(). */
async function invoke(handlers, req) {
  if (!handlers) {
    throw new Error("route not registered");
  }
  const res = makeRes();
  for (const handler of handlers) {
    let nextCalled = false;
    await handler(req, res, () => {
      nextCalled = true;
    });
    if (!nextCalled) {
      break;
    }
  }
  return res;
}

function makeReq(body = {}, overrides = {}) {
  return {
    headers: { "content-type": "application/json" },
    body,
    params: {},
    query: {},
    socket: { remoteAddress: "127.0.0.1" },
    ...overrides
  };
}

/** A method for `pluginRef`, like signalk-server's: it stores the configuration and stops the plugin. */
function makeRestart(store = () => undefined) {
  return jest.fn(function restart(configuration) {
    store(configuration);
    this._currentOptions = null;
    this._restartPlugin = null;
  });
}

module.exports = { makeRouter, makeRes, invoke, makeReq, makeRestart };
