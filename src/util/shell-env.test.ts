import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SHELL_ENV_ALLOW, isSecretEnvName, shellChildEnv, shellEnvPassthrough } from "./shell-env.js";

describe("shellChildEnv", () => {
  it("keeps ordinary shell and user variables and drops credentials", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      MY_APP: "dev",
      AUTOPILOT_DL_FREE_TOKEN: "dummy-install-token",
      DL_INSTALL_CODE: "dummy-install-code",
      OPENROUTER_API_KEY: "dummy-openrouter",
      ANTHROPIC_API_KEY: "dummy-anthropic",
      OPENAI_API_KEY: "dummy-openai",
      GITHUB_TOKEN: "dummy-github",
      GH_TOKEN: "dummy-gh",
      AWS_SECRET_ACCESS_KEY: "dummy-aws",
      MY_API_KEY: "dummy-my-key",
      NPM_TOKEN: "dummy-npm",
      DB_PASSWORD: "dummy-db",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      LC_ALL: "C.UTF-8",
    };
    const child = shellChildEnv(env);
    for (const key of ["PATH", "HOME", "LANG", "TERM", "MY_APP", "SSH_AUTH_SOCK", "LC_ALL"]) {
      assert.equal(child[key], env[key], key);
    }
    for (const key of [
      "AUTOPILOT_DL_FREE_TOKEN",
      "DL_INSTALL_CODE",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "MY_API_KEY",
      "NPM_TOKEN",
      "DB_PASSWORD",
    ]) {
      assert.equal(key in child, false, key);
    }
    assert.notEqual(child, env);
    assert.equal(env.AUTOPILOT_DL_FREE_TOKEN, "dummy-install-token");
    assert.equal(env.MY_APP, "dev");
  });

  it("opts in per variable via AUTOPILOT_SHELL_ENV_PASSTHROUGH", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      AUTOPILOT_SHELL_ENV_PASSTHROUGH: "OPENAI_API_KEY",
      OPENAI_API_KEY: "dummy-openai",
      ANTHROPIC_API_KEY: "dummy-anthropic",
    };
    const child = shellChildEnv(env);
    assert.equal(child.OPENAI_API_KEY, "dummy-openai");
    assert.equal("ANTHROPIC_API_KEY" in child, false);
    assert.deepEqual(shellEnvPassthrough(env), ["OPENAI_API_KEY"]);
  });

  it("allows ordinary shell variables and LC_ names", () => {
    assert.ok(SHELL_ENV_ALLOW.has("PATH"));
    assert.ok(SHELL_ENV_ALLOW.has("ProgramFiles(x86)"));
    assert.equal(isSecretEnvName("LC_ALL"), false);
  });
});

describe("isSecretEnvName", () => {
  it("classifies secret-looking names and allows ordinary ones", () => {
    for (const name of [
      "PATH",
      "HOME",
      "MY_APP",
      "NODE_ENV",
      "USER",
      "TERM",
      "SSH_AUTH_SOCK",
      "XDG_CONFIG_HOME",
      "TOKENIZERS_PARALLELISM",
      "GOOGLE_CLOUD_PROJECT",
    ]) {
      assert.equal(isSecretEnvName(name), false, name);
    }
    for (const name of [
      "AUTOPILOT_DL_FREE_TOKEN",
      "DL_INSTALL_CODE",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "MY_API_KEY",
      "NPM_TOKEN",
      "DB_PASSWORD",
      "PGPASSWORD",
      "MY_SECRET",
    ]) {
      assert.equal(isSecretEnvName(name), true, name);
    }
  });
});
