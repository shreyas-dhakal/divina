import type { Anchors, PromiseRecord } from "@divina/spec";

export interface FindingRequest {
  promiseIds: string[];
}

export interface ImpactRequest {
  promiseIds: string[];
  proposed?: Record<string, NonNullable<PromiseRecord["value"]>>;
}

export interface DecisionRequest {
  kind: string;
  promiseId: string;
  findingId?: string;
  summary: string;
  proposedChange?: Partial<PromiseRecord>;
}

export interface SyncPushRequest {
  repoSha: string;
  anchors: Record<string, Anchors>;
}

/** Hosted operations reserved for later milestones. */
export class HostedClient {
  async reportFinding(_request: FindingRequest): Promise<never> {
    throw new Error("HostedClient.reportFinding is not implemented yet");
  }

  async getImpact(_request: ImpactRequest): Promise<never> {
    throw new Error("HostedClient.getImpact is not implemented yet");
  }

  async requestDecision(_request: DecisionRequest): Promise<never> {
    throw new Error("HostedClient.requestDecision is not implemented yet");
  }

  async getDecision(_id: string): Promise<never> {
    throw new Error("HostedClient.getDecision is not implemented yet");
  }

  async syncPush(_request: SyncPushRequest): Promise<never> {
    throw new Error("HostedClient.syncPush is not implemented yet");
  }
}
