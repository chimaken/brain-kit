/** Observe the real cron boundary wiring; startup acquisition alone uses the fixture double. */
import "./cron-native-startup-preload.js";
import { spyOn } from "bun:test";
import * as hostExecution from "../../src/brain/host-execution.js";
const create = hostExecution.createHostExecution;
const witness = spyOn(hostExecution, "createHostExecution").mockImplementation(options => {
  const execution = create(options);
  process.stderr.write(JSON.stringify({ googleServerMasks: execution.boundary.maintenance?.serverMaskPaths ?? [] }) + "\n");
  return execution;
});
process.on("exit", () => witness.mockRestore());
