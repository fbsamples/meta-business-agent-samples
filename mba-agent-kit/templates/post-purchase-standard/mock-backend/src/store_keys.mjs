// Copyright (c) Meta Platforms, Inc. and affiliates.
// All rights reserved.
//
// This source code is licensed under the license found in the
// LICENSE file in the root directory of this source tree.

// Key checks shared by store_aurora.mjs and store_memory.mjs. Both stores
// reject an empty key or a key over 1024 bytes before any query runs, so the
// tests catch any code path that would send a bad order number to the store
// (the handler answers such a number with a plain 404 before it gets here).
export const MAX_KEY_BYTES = 1024;

export const checkKey = (name, value) => {
  if (typeof value !== "string" || value === "" || Buffer.byteLength(value, "utf8") > MAX_KEY_BYTES) {
    throw new Error(`ValidationException: invalid ${name} key`);
  }
};
