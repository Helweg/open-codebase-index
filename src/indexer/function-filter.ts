import type { Database } from "../native/database.js";
import type { ChunkMetadata, SymbolData } from "../native/types.js";
import type { RankedCandidate } from "./search-ranking.js";
import { readFile } from "node:fs/promises";
import { native } from "../native/binding.js";

function isFunctionWrapper(kind: string): boolean {
  return kind === "export_statement" || kind === "decorated_definition";
}

// Wrappers pass the metadata check provisionally; the query-local filter
// below verifies their indexed identity against the original syntax.
export function matchesChunkType(metadata: ChunkMetadata, requested: string): boolean {
  const kind: string = metadata.chunkType;
  if (kind === requested) return true;
  if (requested !== "function") return false;

  switch (kind) {
    case "function_declaration":
    case "function_item":
    case "arrow_function":
      return true;
    case "function_definition":
      // These grammars also use this kind for out-of-line methods.
      return metadata.language !== "cpp" && metadata.language !== "metal";
    default:
      return isFunctionWrapper(kind);
  }
}

function wrapperKey(kind: string, startLine: number, endLine: number, hash: string): string {
  return `${kind}:${startLine}:${endLine}:${hash}`;
}

const NO_FUNCTION_WRAPPERS: ReadonlySet<string> = new Set();

export class FunctionWrapperFilter {
  private readonly keysByFile = new Map<string, ReadonlySet<string>>();
  private readonly pythonSymbolsByFile = new Map<string, SymbolData[]>();

  constructor(
    private readonly resolveSourcePath: (storedPath: string) => string,
    private readonly database: Database,
    private readonly branchChunkIds: ReadonlySet<string> | null,
    private readonly branchSymbolIds: ReadonlySet<string> | null = null,
  ) {}

  private async loadKeys(storedPath: string): Promise<ReadonlySet<string>> {
    const sourcePath = this.resolveSourcePath(storedPath);
    const source = await readFile(sourcePath, "utf8").catch(() => undefined);
    if (source === undefined) return NO_FUNCTION_WRAPPERS;

    const proofs: Array<{ headerCount: number; chunkKeys: string[] }> =
      native.getFunctionWrapperChunkProofs(sourcePath, source);
    if (proofs.length === 0) return NO_FUNCTION_WRAPPERS;

    const indexed = new Set<string>();
    for (const chunk of this.database.getChunksByFile(storedPath)) {
      if (chunk.nodeType && isFunctionWrapper(chunk.nodeType)
        && (!this.branchChunkIds || this.branchChunkIds.has(chunk.chunkId))) {
        indexed.add(wrapperKey(chunk.nodeType, chunk.startLine, chunk.endLine, chunk.contentHash));
      }
    }

    const keys = new Set<string>();
    for (const { headerCount, chunkKeys } of proofs) {
      if (chunkKeys.every((key, index) => index >= headerCount || indexed.has(key))) {
        for (const key of chunkKeys) keys.add(key);
      }
    }
    return keys;
  }

  private isFreePythonFunction(id: string, filePath: string): boolean {
    let symbols = this.pythonSymbolsByFile.get(filePath);
    if (!symbols) {
      symbols = this.database.getSymbolsByFile(filePath);
      this.pythonSymbolsByFile.set(filePath, symbols);
    }

    const declaration = symbols.find((symbol) => symbol.id === id);
    if (!declaration) return false;
    return !symbols.some((owner) =>
      owner.id !== id
      && (owner.kind === "class_definition" || owner.kind === "function_definition")
      && (!this.branchSymbolIds || this.branchSymbolIds.has(owner.id))
      && (owner.startLine < declaration.startLine
        || (owner.startLine === declaration.startLine && owner.startCol < declaration.startCol))
      && (owner.endLine > declaration.endLine
        || (owner.endLine === declaration.endLine && owner.endCol >= declaration.endCol)));
  }

  async filter(candidates: RankedCandidate[]): Promise<RankedCandidate[]> {
    let filesToRead: Set<string> | undefined;
    for (const { metadata } of candidates) {
      if (isFunctionWrapper(metadata.chunkType) && !this.keysByFile.has(metadata.filePath)) {
        (filesToRead ??= new Set()).add(metadata.filePath);
      }
    }
    if (filesToRead) {
      await Promise.all([...filesToRead].map(async (storedPath) => {
        this.keysByFile.set(storedPath, await this.loadKeys(storedPath));
      }));
    }
    return candidates.filter(({ id, metadata }) => {
      const kind: string = metadata.chunkType;
      // Symbol-only candidates can contain declarations that chunk traversal
      // skipped. Python's indexed enclosing declarations distinguish methods
      // and nested definitions from free functions without requiring source.
      if (id === metadata.hash
        && (kind === "function_definition" || kind === "function_item")) {
        return kind === "function_definition" && metadata.language === "python"
          && this.isFreePythonFunction(id, metadata.filePath);
      }
      return !isFunctionWrapper(kind)
        || this.keysByFile.get(metadata.filePath)?.has(
          wrapperKey(kind, metadata.startLine, metadata.endLine, metadata.hash),
        );
    });
  }
}
