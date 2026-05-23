import { describe, expect, it, vi } from "vitest";

import {
  mapRun,
  TrainerControlImpl,
  type K8sBatch,
  type RawJobStatus,
} from "../../src/ui/training/trainerControl.js";

describe("mapRun", () => {
  it("derives boolean phase flags and passes timestamps through", () => {
    expect(
      mapRun({ name: "j1", active: 1, startTime: "2026-05-23T00:00:00Z" }),
    ).toEqual({
      name: "j1",
      active: true,
      succeeded: false,
      failed: false,
      startTime: "2026-05-23T00:00:00Z",
      completionTime: null,
    });

    expect(
      mapRun({ name: "j2", succeeded: 1, startTime: "x", completionTime: "y" }),
    ).toMatchObject({ active: false, succeeded: true, failed: false, completionTime: "y" });

    expect(mapRun({ name: "j3", failed: 1 })).toMatchObject({ failed: true, startTime: null });
  });
});

function fakeBatch(overrides: Partial<K8sBatch> = {}): K8sBatch {
  return {
    getCronJobJobTemplateSpec: async () => ({ template: { spec: {} } }),
    createTrainerJob: vi.fn(async () => {}),
    listTrainerJobs: async () => [],
    ...overrides,
  };
}

describe("TrainerControlImpl", () => {
  const fixedNow = () => new Date("2026-05-23T10:30:00.000Z");

  it("createRun reads the cronjob template and creates a labelled manual Job", async () => {
    const createTrainerJob = vi.fn(async () => {});
    const jobSpec = { template: { spec: { containers: [] } } };
    const batch = fakeBatch({ getCronJobJobTemplateSpec: async () => jobSpec, createTrainerJob });

    const control = new TrainerControlImpl(batch, "gst-trainer", fixedNow);
    const { name } = await control.createRun();

    expect(name).toBe("gst-trainer-manual-2026-05-23t10-30-00-000z");
    expect(createTrainerJob).toHaveBeenCalledWith(name, jobSpec);
  });

  it("listRuns maps, sorts most-recent-first, and limits", async () => {
    const raws: RawJobStatus[] = [
      { name: "old", startTime: "2026-05-20T00:00:00Z", succeeded: 1 },
      { name: "new", startTime: "2026-05-23T00:00:00Z", active: 1 },
      { name: "mid", startTime: "2026-05-21T00:00:00Z", failed: 1 },
    ];
    const control = new TrainerControlImpl(fakeBatch({ listTrainerJobs: async () => raws }), "gst-trainer");

    const runs = await control.listRuns(2);
    expect(runs.map((r) => r.name)).toEqual(["new", "mid"]);
    expect(runs[0]).toMatchObject({ active: true });
  });
});
