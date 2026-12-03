declare module '@webfuse/archify' {
  export const SCHEMAS_DIR: string;

  export interface ArchifyDiagnostic {
    code?: string;
    message?: string;
    subject?: Record<string, unknown>;
    supportedFixes?: string[];
  }

  export class PrPackError extends Error {
    readonly code?: string;
    readonly diagnostics?: ArchifyDiagnostic[];
    constructor(message: string, diagnostics?: ArchifyDiagnostic[]);
  }

  export interface PrPackPreflightFile {
    category: string;
    path: string;
    additions: number;
    deletions: number;
  }

  export interface PrPackPreflightStats {
    filesChanged: number;
    additions: number;
    deletions: number;
  }

  export interface PrPackPreflightResult {
    stats?: PrPackPreflightStats;
    materiality?: {
      shouldOffer: boolean;
      reasons?: string[];
    };
    files?: PrPackPreflightFile[];
  }

  export interface PrPackPreflightOptions {
    repoRoot: string;
    base: string;
    head: string;
    globalRulesFile?: boolean;
  }

  export interface PrPackBuildOptions {
    outDir: string;
    platform?: string;
    html?: boolean;
    animateFlow?: boolean;
    repoRoot?: string;
  }

  export interface PrPackBuiltSvgPair {
    light?: string;
    dark?: string;
  }

  export interface PrPackBuiltAsset {
    path: string;
    sha256?: string;
  }

  export interface PrPackBuiltView {
    id: string;
    title: string;
    collapsed?: boolean;
    storyOnly?: boolean;
    svgs?: PrPackBuiltSvgPair;
  }

  export interface PrPackBuiltStory {
    id?: string;
    title?: string;
    steps?: number;
    svgs?: PrPackBuiltSvgPair;
  }

  export interface PrPackBuildResult {
    assets?: PrPackBuiltAsset[];
    views?: PrPackBuiltView[];
    story?: PrPackBuiltStory | null;
  }

  export function preflightPrPack(options: PrPackPreflightOptions): PrPackPreflightResult;
  export function buildPrPack(manifestPath: string, options: PrPackBuildOptions): Promise<PrPackBuildResult>;
}
