import {
  computeSemanticVersionHash,
  DEFAULT_SEMANTIC_ADAPTER_VERSION,
  DEFAULT_SEMANTIC_NORMALIZATION_VERSION,
  SEMANTIC_CONTRACT_VERSION,
  type SemanticSubprocessDiagnostic,
  type SemanticSubprocessRequest,
  SemanticSubprocessRequestSchema,
  type SemanticSubprocessResponse,
  SemanticSubprocessResponseSchema,
  type SemanticVersionInfo,
} from '@forgelens/contracts';
import ts from 'typescript';

export const MAX_SEMANTIC_STDIN_BYTES = 32 * 1024 * 1024;

export {
  type SemanticSubprocessDiagnostic,
  type SemanticSubprocessRequest,
  SemanticSubprocessRequestSchema,
  type SemanticSubprocessResponse,
  SemanticSubprocessResponseSchema,
};

export function getSemanticAdapterVersionInfo(): SemanticVersionInfo {
  const components = {
    semanticContractVersion: SEMANTIC_CONTRACT_VERSION,
    semanticAdapterVersion: DEFAULT_SEMANTIC_ADAPTER_VERSION,
    semanticNormalizationVersion: DEFAULT_SEMANTIC_NORMALIZATION_VERSION,
    typescriptVersion: ts.version,
  };
  return {
    ...components,
    semanticVersionHash: computeSemanticVersionHash(components),
  };
}
