import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SHELL_ENV_ALLOW,
  isSecretEnvName,
  onShellEnvHeldBack,
  resetShellEnvNoticeForTesting,
  shellChildEnv,
  shellEnvNotice,
  shellEnvPassthrough,
} from "./shell-env.js";

describe("shellChildEnv", () => {
  beforeEach(() => resetShellEnvNoticeForTesting());

  it("keeps ordinary shell and user variables and drops credentials", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      MY_APP: "dev",
      AWS_PROFILE: "work",
      AWS_REGION: "eu-west-1",
      KUBECONFIG: "/home/u/.kube/config",
      GITHUB_ACTIONS: "true",
      GITHUB_WORKSPACE: "/repo",
      NPM_CONFIG_REGISTRY: "https://registry.example.com",
      CLOUDFLARE_ACCOUNT_ID: "abc123",
      BYPASS: "1",
      COMPASS: "1",
      DL_FREE_MODEL: "x",
      CLAUDE_MODEL: "y",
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
    for (const key of [
      "PATH", "HOME", "LANG", "TERM", "MY_APP", "SSH_AUTH_SOCK", "LC_ALL",
      "AWS_PROFILE", "AWS_REGION", "KUBECONFIG", "GITHUB_ACTIONS", "GITHUB_WORKSPACE",
      "NPM_CONFIG_REGISTRY", "CLOUDFLARE_ACCOUNT_ID", "BYPASS", "COMPASS", "DL_FREE_MODEL", "CLAUDE_MODEL",
    ]) {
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
      "AWS_SESSION_TOKEN",
      "MY_API_KEY",
      "NPM_TOKEN",
      "DB_PASSWORD",
      "PGPASSWORD",
      "GH_PAT",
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

  it("shows a one-time notice with only the count the first time variables are held back", () => {
    const seen: number[] = [];
    onShellEnvHeldBack((count) => seen.push(count));
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: "dummy-openai",
      ANTHROPIC_API_KEY: "dummy-anthropic",
      AWS_SECRET_ACCESS_KEY: "dummy-aws",
      AWS_PROFILE: "work",
    };
    shellChildEnv(env);
    shellChildEnv(env);
    assert.deepEqual(seen, [3]);
    assert.equal(shellEnvNotice(3), "held back 3 credential variables from shell commands; pass one through with AUTOPILOT_SHELL_ENV_PASSTHROUGH=NAME");
    resetShellEnvNoticeForTesting();
  });

  it("writes the notice to stderr when no UI listener is registered, and never the values", () => {
    const writes: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      shellChildEnv({ PATH: "/usr/bin", OPENAI_API_KEY: "dummy-secret-a", MY_TOKEN: "dummy-secret-b" });
      shellChildEnv({ PATH: "/usr/bin", OPENAI_API_KEY: "dummy-secret-a", MY_TOKEN: "dummy-secret-b" });
    } finally {
      process.stderr.write = original;
    }
    assert.deepEqual(writes, ["held back 2 credential variables from shell commands; pass one through with AUTOPILOT_SHELL_ENV_PASSTHROUGH=NAME\n"]);
    assert.ok(!writes.join("").includes("dummy-secret-a") && !writes.join("").includes("dummy-secret-b"));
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
      "AWS_PROFILE",
      "AWS_REGION",
      "KUBECONFIG",
      "GITHUB_ACTIONS",
      "GITHUB_WORKSPACE",
      "NPM_CONFIG_REGISTRY",
      "CLOUDFLARE_ACCOUNT_ID",
      "BYPASS",
      "COMPASS",
      "DL_FREE_MODEL",
      "CLAUDE_MODEL",
      "AUTOPILOT_PROVIDER",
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
      "AWS_SESSION_TOKEN",
      "GH_PAT",
      "GH_ENTERPRISE_TOKEN",
      "AUTOPILOT_DL_FREE_TOKEN",
      "AUTOPILOT_API_KEY",
      "AUTOPILOT_SERVER_PASSWORD",
      "AUTOPILOT_REMOTE_TOKEN",
      "CLOUDFLARE_API_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "STRIPE_SECRET_KEY",
    ]) {
      assert.equal(isSecretEnvName(name), true, name);
    }
  });
});
