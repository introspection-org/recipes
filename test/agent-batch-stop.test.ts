/** Stopping a batch takes every row queued for a session slot out of the queue before awaiting any close. */

import { describe, expect, it } from "vitest";
import { oneSlotController, startRows } from "./helpers/one-slot.js";

describe("a stopping batch", () => {
  it("starts no queued row when an active row finishes while the first queued close is pending", async () => {
    let releaseClose!: () => void;
    const closing = new Promise<void>((resolve) => (releaseClose = resolve));
    const fleet = oneSlotController({ afterClose: () => closing });
    const { batches, batch_id } = startRows(fleet.controller, [
      "row-1",
      "row-2",
      "row-3",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const stopping = batches.stopNow(batch_id, 0);
    void fleet.freeSlot();
    releaseClose();
    await stopping;
    expect(fleet.startedLate).toEqual([]);
  });
});
