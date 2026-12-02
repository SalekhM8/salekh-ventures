import { ControlError } from "../errors.js";
import type { Connector } from "./connector.js";

/**
 * The connector an action has in DRY RUN. It holds no credential and talks to nothing: it is built with nothing
 * to talk to. If anything ever reaches it, it refuses with a fixed code and the action is recorded as failed.
 *
 * In dry run the Property room never asks the gateway to carry anything out (a yes is recorded and used up there
 * and then), so this should never be called. It exists so that, if some path did call it, nothing could leave.
 */
export function createDryRunConnector(what: string): Connector & { readonly dryRun: true; readonly calls: number } {
  let calls = 0;
  return {
    dryRun: true,
    get calls() { return calls; },
    async execute() {
      calls += 1;
      throw new ControlError("dry_run", `dry run: ${what} is not connected to anything, so nothing was sent`);
    },
  };
}
