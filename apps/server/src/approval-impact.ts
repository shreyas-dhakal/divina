import { suppressCount } from "./impact.js";

export type ApprovalImpactCounts = { inScope: number; withContractTerms: number; withCommitments: number };

export function exposeApprovalImpact(counts: ApprovalImpactCounts | null, mode: string, floor: number) {
  if (mode !== "counts" || counts === null) return null;
  return {
    inScope: suppressCount(counts.inScope, floor),
    withContractTerms: suppressCount(counts.withContractTerms, floor),
    withCommitments: suppressCount(counts.withCommitments, floor),
  };
}
