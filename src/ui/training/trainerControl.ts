/**
 * Trigger + observe training runs on Kubernetes.
 *
 * A manual run is a Job created from the `gst-trainer` CronJob's `jobTemplate`
 * — exactly what `kubectl create job --from=cronjob/gst-trainer` does. Status
 * comes from listing trainer Jobs by label. The worker's `gst-worker` KSA needs
 * the RBAC in deploy/rbac-trainer-trigger.yaml.
 *
 * The control logic sits behind the narrow `K8sBatch` port so it unit-tests
 * without a cluster; `createKubeBatch` is the thin @kubernetes/client-node
 * adapter (integration-only, like the GCS/Pub/Sub clients).
 */
import {
  BatchV1Api,
  KubeConfig,
  type V1Job,
  type V1JobSpec,
} from "@kubernetes/client-node";

export interface TrainingRun {
  readonly name: string;
  readonly active: boolean;
  readonly succeeded: boolean;
  readonly failed: boolean;
  readonly startTime: string | null;
  readonly completionTime: string | null;
}

export interface TrainerControl {
  /** Create a manual training Job from the CronJob template. */
  createRun(): Promise<{ name: string }>;
  /** Recent runs, most-recent-first. */
  listRuns(limit?: number): Promise<TrainingRun[]>;
}

/** Trainer Job status fields we read — keeps the @kubernetes types out of the core. */
export interface RawJobStatus {
  readonly name: string;
  readonly startTime?: string | null;
  readonly completionTime?: string | null;
  readonly active?: number;
  readonly succeeded?: number;
  readonly failed?: number;
}

/** Narrow port over the batch API the control needs. */
export interface K8sBatch {
  /** The CronJob's `spec.jobTemplate.spec` (copied into the manual Job). */
  getCronJobJobTemplateSpec(cronjobName: string): Promise<unknown>;
  createTrainerJob(name: string, jobSpec: unknown): Promise<void>;
  listTrainerJobs(): Promise<RawJobStatus[]>;
}

export const TRAINER_LABELS: Record<string, string> = {
  app: "gmail-smart-tagging",
  component: "trainer",
};
const TRAINER_SELECTOR = "app=gmail-smart-tagging,component=trainer";

export function mapRun(r: RawJobStatus): TrainingRun {
  return {
    name: r.name,
    active: (r.active ?? 0) > 0,
    succeeded: (r.succeeded ?? 0) > 0,
    failed: (r.failed ?? 0) > 0,
    startTime: r.startTime ?? null,
    completionTime: r.completionTime ?? null,
  };
}

export class TrainerControlImpl implements TrainerControl {
  constructor(
    private readonly batch: K8sBatch,
    private readonly cronjobName: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** DNS-1123-safe manual Job name derived from the timestamp. */
  private manualJobName(): string {
    const stamp = this.now().toISOString().replace(/[:.]/g, "-").toLowerCase();
    return `${this.cronjobName}-manual-${stamp}`;
  }

  async createRun(): Promise<{ name: string }> {
    const jobSpec = await this.batch.getCronJobJobTemplateSpec(this.cronjobName);
    const name = this.manualJobName();
    await this.batch.createTrainerJob(name, jobSpec);
    return { name };
  }

  async listRuns(limit = 10): Promise<TrainingRun[]> {
    const raws = await this.batch.listTrainerJobs();
    return raws
      .map(mapRun)
      .sort((a, b) => (b.startTime ?? "").localeCompare(a.startTime ?? ""))
      .slice(0, limit);
  }
}

/** Build the real @kubernetes/client-node batch port (in-cluster auth). */
export function createKubeBatch(namespace: string): K8sBatch {
  const kc = new KubeConfig();
  kc.loadFromCluster();
  const api = kc.makeApiClient(BatchV1Api);

  return {
    async getCronJobJobTemplateSpec(cronjobName) {
      const cj = await api.readNamespacedCronJob({ name: cronjobName, namespace });
      return cj.spec?.jobTemplate?.spec;
    },
    async createTrainerJob(name, jobSpec) {
      const body: V1Job = {
        apiVersion: "batch/v1",
        kind: "Job",
        metadata: { name, labels: TRAINER_LABELS },
        spec: jobSpec as V1JobSpec,
      };
      await api.createNamespacedJob({ namespace, body });
    },
    async listTrainerJobs() {
      const list = await api.listNamespacedJob({ namespace, labelSelector: TRAINER_SELECTOR });
      return (list.items ?? []).map((j) => ({
        name: j.metadata?.name ?? "",
        startTime: j.status?.startTime ? new Date(j.status.startTime).toISOString() : null,
        completionTime: j.status?.completionTime
          ? new Date(j.status.completionTime).toISOString()
          : null,
        active: j.status?.active,
        succeeded: j.status?.succeeded,
        failed: j.status?.failed,
      }));
    },
  };
}
