// Compatibility shim re-exporting generic Duo workflow symbols for legacy callers.
export {
  WORKFLOW_MODE_DUO,
  LEGACY_WORKFLOW_MODE_AGY_CODEX,
  isDuoWorkflowMode,
  resolveSessionModeForProfile,
  extractLastJsonCandidate,
  parseLeadAction,
  parseVerificationVerdict,
  buildLeadPrompt,
  buildLeadParseCorrectionPrompt,
  buildBuilderPrompt,
  normalizeDuoWorkflowConfig,
  DuoWorkflowRunner,
  DuoWorkflowRunner as AgyCodexWorkflowRunner,
} from './duo-workflow.mjs';

export { WORKFLOW_MODE_DUO as WORKFLOW_MODE_AGY_CODEX } from './duo-workflow.mjs';
