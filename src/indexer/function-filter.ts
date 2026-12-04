import type { Database } from "../native/database.js";
import type { ChunkMetadata, SymbolData } from "../native/types.js";
import type { RankedCandidate } from "./search-ranking.js";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { native } from "../native/binding.js";

// A merged chunk keeps its leading kind. Only the Python and JS/TS kinds
// that can retain a wrapper's fragments need provisional source verification.
const JS_WRAPPER_PROOF_KINDS = {
  export_statement: true,
  method_definition: true,
  class_declaration: true,
  interface_declaration: true,
  type_alias_declaration: true,
  enum_declaration: true,
  lexical_declaration: true,
  expression_statement: true,
  if_statement: true,
  for_statement: true,
  return_statement: true,
  try_statement: true,
  while_statement: true,
  statement_block: true,
  for_in_statement: true,
};

function needsFunctionProof(kind: string, language: string): boolean {
  switch (language) {
    case "typescript":
    case "tsx":
    case "javascript":
    case "jsx":
      return Object.hasOwn(JS_WRAPPER_PROOF_KINDS, kind);
    case "python":
      return kind === "decorated_definition" || kind === "class_definition";
    default:
      return false;
  }
}

// Provisional candidates still need a syntax-bearing prefix with indexed bytes.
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
      // Other grammars reuse this kind for methods (including GDScript's
      // implicit script class). Python symbol hits also need ownership checks.
      return metadata.language === "python" || metadata.language === "bash"
        || metadata.language === "c" || metadata.language === "php";
    default:
      return needsFunctionProof(kind, metadata.language);
  }
}

export async function readRegularSource(sourcePath: string): Promise<string> {
  // Opening a FIFO for reading without O_NONBLOCK can hang before fstat.
  const file = await open(sourcePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error("Source is not a regular file");
    return await file.readFile("utf8");
  } finally {
    await file.close();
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
    const source = await readRegularSource(sourcePath).catch(() => undefined);
    if (source === undefined) return NO_FUNCTION_WRAPPERS;

    const proofs: Array<{ headerCount: number; chunkKeys: string[] }> =
      native.getFunctionWrapperChunkProofs(sourcePath, source);
    if (proofs.length === 0) return NO_FUNCTION_WRAPPERS;

    const indexed = new Set<string>();
    for (const chunk of this.database.getChunksByFile(storedPath)) {
      if (chunk.nodeType && (!this.branchChunkIds || this.branchChunkIds.has(chunk.chunkId))) {
        indexed.add(wrapperKey(chunk.nodeType, chunk.startLine, chunk.endLine, chunk.contentHash));
      }
    }

    const keys = new Set<string>();
    for (const { headerCount, chunkKeys } of proofs) {
      if (chunkKeys.every((key, index) => index >= headerCount || indexed.has(key))) {
        for (const key of chunkKeys) {
          if (indexed.has(key)) keys.add(key);
        }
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
      if (needsFunctionProof(metadata.chunkType, metadata.language) && !this.keysByFile.has(metadata.filePath)) {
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
      return !needsFunctionProof(kind, metadata.language)
        || this.keysByFile.get(metadata.filePath)?.has(
          wrapperKey(kind, metadata.startLine, metadata.endLine, metadata.hash),
        );
    });
  }
}
