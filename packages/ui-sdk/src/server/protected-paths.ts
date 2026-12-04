/** Shared host protection tiers; core policy validation and worker mounts use one list. */
export {
  PROTECTED_TIER_A,
  PROTECTED_TIER_B,
  PROTECTED_ENV_PREFIX,
  isEnvName,
  protectedPaths,
} from "@schlessera/brain-common/internal/protected-paths";
