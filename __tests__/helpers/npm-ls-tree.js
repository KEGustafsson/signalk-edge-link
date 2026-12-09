"use strict";

/**
 * Read the installed dependency tree for one package with `npm ls --json`.
 *
 * `npm ls` exits non-zero for an extraneous or invalid dependency but still
 * prints the whole tree, so that stdout is used. Anything that leaves the tree
 * unknown (a timeout, no output, output that is not JSON) throws instead of
 * returning an empty tree: the caller uses the tree to decide whether an
 * advisory reaches the shipped bundle, and an unknown tree must not read as
 * "not bundled".
 *
 * @param {string} pkg package name
 * @param {{ exec: Function, cwd: string, timeout: number }} opts
 * @returns {object} the parsed `npm ls` tree
 */
function readNpmLsTree(pkg, { exec, cwd, timeout }) {
  let stdout;
  try {
    stdout = exec(`npm ls ${pkg} --all --json`, { cwd, encoding: "utf8", timeout });
  } catch (err) {
    if (err && (err.code === "ETIMEDOUT" || err.signal)) {
      throw new Error(
        `npm ls ${pkg} did not finish (${err.code || err.signal}); bundle reachability unknown`
      );
    }
    if (!err || !err.stdout) {
      throw new Error(
        `npm ls ${pkg} failed without output (${err && err.message}); bundle reachability unknown`
      );
    }
    stdout = err.stdout;
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`npm ls ${pkg} printed no JSON tree; bundle reachability unknown`);
  }
}

module.exports = { readNpmLsTree };
