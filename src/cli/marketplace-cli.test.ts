import { Command } from "commander";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliRuntimeCapture } from "./test-runtime-capture.js";

const { defaultRuntime, runtimeErrors, resetRuntimeCapture } = createCliRuntimeCapture();

vi.mock("../runtime.js", () => ({
  defaultRuntime,
}));

let registerMarketplaceCli: typeof import("./marketplace-cli.js").registerMarketplaceCli;

function createProgram() {
  const program = new Command();
  program.exitOverride();
  registerMarketplaceCli(program);
  return program;
}

async function runCommand(program: Command, args: string[]) {
  await program.parseAsync(args, { from: "user" });
}

describe("marketplace provider daemon cli", () => {
  beforeAll(async () => {
    ({ registerMarketplaceCli } = await import("./marketplace-cli.js"));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetRuntimeCapture();
  });

  it("registers provider daemon subcommands", () => {
    const program = createProgram();
    const provider = program.commands.find((command) => command.name() === "provider");
    expect(provider).toBeTruthy();

    const providerSubcommands = provider?.commands.map((command) => command.name()) ?? [];
    expect(providerSubcommands).toEqual(expect.arrayContaining(["run", "start", "daemon"]));

    const daemon = provider?.commands.find((command) => command.name() === "daemon");
    expect(daemon).toBeTruthy();
    const daemonSubcommands = daemon?.commands.map((command) => command.name()) ?? [];
    expect(daemonSubcommands).toEqual(
      expect.arrayContaining(["status", "install", "start", "stop", "restart", "uninstall"]),
    );
  });

  it("rejects provider daemon install when --all and --agent are combined", async () => {
    const program = createProgram();
    await expect(
      runCommand(program, [
        "provider",
        "daemon",
        "install",
        "--all",
        "--agent",
        "default",
        "--runtime",
        "node",
      ]),
    ).rejects.toThrow("Do not combine --all with --agent");
  });

  it("rejects provider daemon install when --agent and --all are both missing", async () => {
    const program = createProgram();
    await expect(
      runCommand(program, ["provider", "daemon", "install", "--runtime", "node"]),
    ).rejects.toThrow("provider daemon install requires --agent (or use --all)");
  });

  it("rejects provider daemon install when --runtime is invalid", async () => {
    const program = createProgram();
    await expect(
      runCommand(program, [
        "provider",
        "daemon",
        "install",
        "--agent",
        "default",
        "--runtime",
        "python",
      ]),
    ).rejects.toThrow("__exit__:1");

    expect(runtimeErrors.join("\n")).toContain('Invalid --runtime (use "node" or "bun")');
  });
});
