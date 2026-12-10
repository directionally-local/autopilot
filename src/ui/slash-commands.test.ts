import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { builtinHandlerNames } from "./slash-commands.js";
import { BUILTIN_HANDLER_NAMES } from "../commands/builtins.js";

describe("built-in command names", () => {
  it("lists every command the dispatcher answers, so no skill can shadow one (ENG-520)", () => {
    const handled = new Set(builtinHandlerNames());
    for (const name of handled) {
      assert.ok(BUILTIN_HANDLER_NAMES.has(name), `/${name} is dispatched but missing from BUILTIN_HANDLER_NAMES`);
    }
    // The set may be larger: /now is answered by the input layer before dispatch.
    assert.deepEqual([...BUILTIN_HANDLER_NAMES].filter((name) => !handled.has(name)), ["now"]);
  });
});
