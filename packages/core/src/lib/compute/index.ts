/** First-party external compute: the job lifecycle behind `brain compute` and `brain_compute_*`. */
export { createComputeService } from "./service.js";
export type {
  ComputeService,
  ComputeHealthReport,
  ComputeCollection,
  ComputeReconcileReport,
} from "./service.js";
export type {
  ComputeApproval,
  ComputeBudget,
  ComputeCaller,
  ComputeClock,
  ComputeJobResult,
  ComputeJobView,
  ComputePlan,
  ComputeRefusal,
  ComputeRunRequest,
  ComputeServiceOptions,
} from "./types.js";
