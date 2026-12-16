export interface FileInput {
  path: string;
  content: string;
}

export interface CodeChunk {
  content: string;
  startLine: number;
  startCol?: number;
  endLine: number;
  endCol?: number;
  chunkType: ChunkType;
  name?: string;
  language: string;
  documentLocation?: DocumentLocation;
}

export interface DocumentLocation {
  kind: "pdf";
  pageStart: number;
  pageEnd: number;
}

export type ChunkType =
  | "function"
  | "class"
  | "method"
  | "singleton_method"
  | "interface"
  | "type"
  | "enum"
  | "struct"
  | "impl"
  | "trait"
  | "module"
  | "import"
  | "export"
  | "comment"
  | "element"
  | "other";

export interface ParsedFile {
  path: string;
  chunks: CodeChunk[];
  symbols: ParsedSymbol[];
  hash: string;
  parseFailed?: boolean;
  testSyntax?: TestSyntaxData;
  moduleSyntax?: ModuleSyntaxData;
}

export interface TestSyntaxData {
  valid: boolean;
  containers: TestContainerData[];
}

export interface ModuleSyntaxData {
  valid: boolean;
  bindings: ModuleBindingData[];
  calls: ModuleCallData[];
  exports: ModuleExportData[];
  starExports: string[];
}

export interface ModuleBindingData {
  name: string;
  kind: string;
  declarationKind: string;
  scopeId: number;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  callable: boolean;
  constructable: boolean;
  mutated: boolean;
  source?: string;
  importedName?: string;
  importLine?: number;
  importCol?: number;
}

export interface ModuleCallData {
  name: string;
  line: number;
  column: number;
  callType: CallType;
  bindingIndex?: number;
  qualifier?: string;
  constructorOwner?: {
    startLine: number;
    startCol: number;
    endLine: number;
    endCol: number;
  };
}

export interface ModuleExportData {
  exportedName: string;
  kind: "local" | "reexport" | "root";
  localName?: string;
  source?: string;
  importedName?: string;
}

export interface TestContainerData {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  startByte: number;
  endByte: number;
  bodyStartLine: number;
  bodyStartCol: number;
  bodyEndLine: number;
  bodyEndCol: number;
}

export interface ParsedSymbol {
  name: string;
  kind: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  language: string;
}

export type Confidence = "Direct" | "Inferred";

export type CallType = "Call" | "MethodCall" | "Constructor" | "Import" | "Inherits" | "Implements";

export interface CallSiteData {
  calleeName: string;
  line: number;
  column: number;
  callType: CallType;
  confidence: Confidence;
}

export interface ApiRouteUsageData {
  method: string;
  path: string;
  handlerName?: string;
  handlerStartLine: number;
  handlerEndLine: number;
  line: number;
  column: number;
}

export interface ApiFetchUsageData {
  method: string;
  path: string;
  line: number;
  column: number;
}

export interface ApiUsageExtractionData {
  routes: ApiRouteUsageData[];
  fetches: ApiFetchUsageData[];
}

export interface SymbolData {
  id: string;
  filePath: string;
  name: string;
  kind: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  language: string;
}

export interface CallEdgeData {
  id: string;
  fromSymbolId: string;
  fromSymbolName?: string;
  fromSymbolFilePath?: string;
  targetName: string;
  toSymbolId?: string;
  callType: string;
  confidence: string;
  line: number;
  col: number;
  isResolved: boolean;
}

export interface PathHopData {
  symbolId: string;
  symbolName: string;
  filePath: string;
  line: number;
  callType: string;
}

export interface ReachabilityData {
  symbolId: string;
  symbolName: string;
  filePath: string;
  depth: number;
}

export interface CommunityData {
  symbolId: string;
  symbolName: string;
  filePath: string;
  communityId: number;
  communityLabel: string;
  crossCommunityConnections: number;
}

export interface CommunityRelationshipData {
  fromSymbolId: string;
  fromSymbolName: string;
  fromFilePath: string;
  toSymbolId: string;
  toSymbolName: string;
  toFilePath: string;
}

export interface CommunityCouplingData {
  communityA: number;
  communityB: number;
  count: number;
  relationships?: CommunityRelationshipData[];
  representativeRelationships?: CommunityRelationshipData[];
}

export interface CentralityData {
  symbolId: string;
  symbolName: string;
  filePath: string;
  callerCount: number;
  calleeCount: number;
  totalConnections: number;
}

export interface SearchResult {
  id: string;
  score: number;
  metadata: ChunkMetadata;
}

export interface ChunkMetadata {
  filePath: string;
  startLine: number;
  endLine: number;
  chunkType: ChunkType;
  name?: string;
  language: string;
  hash: string;
  documentLocation?: DocumentLocation;
  sourceText?: string;
  blameSha?: string;
  blameAuthor?: string;
  blameAuthorEmail?: string;
  blameCommittedAt?: number;
  blameSummary?: string;
}

export interface DynamicBatchOptions {
  maxBatchTokens?: number;
  maxBatchItems?: number;
}

export interface KeywordSearchResult {
  chunkId: string;
  score: number;
}

export interface ChunkData {
  chunkId: string;
  contentHash: string;
  filePath: string;
  startLine: number;
  endLine: number;
  nodeType?: string;
  name?: string;
  language: string;
  documentKind?: string;
  pageStart?: number;
  pageEnd?: number;
  sourceText?: string;
  blameSha?: string;
  blameAuthor?: string;
  blameAuthorEmail?: string;
  blameCommittedAt?: number;
  blameSummary?: string;
}

export interface BranchCatalogRows {
  branch: string;
  branchChunks: number;
  branchSymbols: number;
  branchCallEdges: number;
  branchCallEdgesStale: number;
}

export interface BranchCatalogPrune {
  branches: BranchCatalogRows[];
  metadata: number;
}

export interface BranchDelta {
  added: string[];
  removed: string[];
}

export interface IndexPresence {
  hasChunks: boolean;
  hasSymbols: boolean;
  hasEmbeddings: boolean;
}

export interface OrphanGcCounts {
  embeddingCount: number;
  chunkCount: number;
}

export interface DatabaseStats {
  embeddingCount: number;
  chunkCount: number;
  branchChunkCount: number;
  branchCount: number;
  symbolCount: number;
  callEdgeCount: number;
}
