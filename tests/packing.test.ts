import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  estimateWait,
  packLoads,
  passedOverParties,
  projectedLoads,
  seatsUsed,
} from "../src/packing.ts";

function party(id: string, size: number) {
  return { id, size };
}

describe("6-seat carriage packing", () => {
  it("packs a party of 2 and a party of 4 onto one carriage", () => {
    const loads = packLoads([party("a", 2), party("b", 4)]);
    assert.deepEqual(loads.map((load) => load.map((item) => item.id)), [["a", "b"]]);
    assert.equal(seatsUsed(loads[0]), 6);
  });

  it("packs parties of 3, 2, and 1 onto one carriage", () => {
    const loads = packLoads([party("a", 3), party("b", 2), party("c", 1)]);
    assert.deepEqual(loads.map((load) => load.map((item) => item.id)), [["a", "b", "c"]]);
    assert.equal(seatsUsed(loads[0]), 6);
  });

  it("fills open seats from later in line when the next party does not fit", () => {
    const loads = packLoads([
      party("four", 4),
      party("three", 3),
      party("two", 2),
    ]);
    assert.deepEqual(loads.map((load) => load.map((item) => item.id)), [
      ["four", "two"],
      ["three"],
    ]);
    const skipped = passedOverParties(
      [party("four", 4), party("three", 3), party("two", 2)],
      ["four", "two"],
    );
    assert.deepEqual(skipped.map((item) => item.id), ["three"]);
  });

  it("keeps a party of 5 with a later single and holds the party of 2", () => {
    const loads = packLoads([party("a", 5), party("b", 2), party("c", 1)]);
    assert.deepEqual(loads.map((load) => load.map((item) => item.id)), [
      ["a", "c"],
      ["b"],
    ]);
  });

  it("splits seven solo riders across two rides", () => {
    const loads = packLoads(Array.from({ length: 7 }, (_, index) => party(String(index + 1), 1)));
    assert.equal(loads.length, 2);
    assert.equal(seatsUsed(loads[0]), 6);
    assert.equal(seatsUsed(loads[1]), 1);
  });

  it("lets a volunteer pin a manual load and pack everyone else after it", () => {
    const waiting = [party("a", 4), party("b", 3), party("c", 2)];
    const projected = projectedLoads(waiting, "manual", ["b", "c"]);
    assert.deepEqual(projected.loads.map((load) => load.map((item) => item.id)), [["b", "c"], ["a"]]);
    assert.deepEqual(projected.nextIds, ["b", "c"]);
  });
});

describe("wait estimates", () => {
  it("treats the next carriage as up next when the carriage is waiting", () => {
    assert.deepEqual(estimateWait(0, "available", 0, 10), {
      ridesAhead: 0,
      minutes: 0,
      upNext: true,
    });
  });

  it("adds the ride in progress and a full cycle for each load ahead", () => {
    assert.deepEqual(estimateWait(2, "out", 4, 10), {
      ridesAhead: 2,
      minutes: 24,
      upNext: false,
    });
  });

  it("counts the group boarding now as the ride in front of everyone still waiting", () => {
    assert.deepEqual(estimateWait(0, "boarding", 0, 10), {
      ridesAhead: 1,
      minutes: 10,
      upNext: false,
    });
  });
});
