import { run } from "../scripts/gate.mjs";

run().catch((error) => {
  console.error(`opencode-pr-review gate: ${error?.message ?? error}`);
  process.exitCode = 1;
});
