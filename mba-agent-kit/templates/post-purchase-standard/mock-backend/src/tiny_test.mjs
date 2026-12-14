// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// Dependency-free test runner (works on Node 16+, which has no node:test).
// Usage: import { test, run } ...; register tests; `await run()` at the end.
const tests = [];
export const test = (name, fn) => tests.push({ name, fn });

export const run = async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      failed++;
      console.log(`not ok - ${name}`);
      console.log(String(err?.stack ?? err).replace(/^/gm, "    "));
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  if (failed) process.exitCode = 1;
};
