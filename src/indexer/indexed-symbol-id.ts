import { hashContent } from "../native/parsing.js";

interface DeclarationBounds {
  name: string;
  kind: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export function indexedSymbolIdPrefix(filePath: string, declaration: DeclarationBounds): string {
  const { name, kind, startLine, startCol, endLine, endCol } = declaration;
  // Historical namespace, shared across languages. The salt is the hash of
  // the exact parser input, not the discovery hash or the declaration bytes.
  return `structural-js:shared:${filePath}:${name}:${kind}:${startLine}:${startCol}:${endLine}:${endCol}:`;
}

export function indexedSymbolId(filePath: string, declaration: DeclarationBounds, sourceHash: string): string {
  return `sym_${hashContent(indexedSymbolIdPrefix(filePath, declaration) + sourceHash)}`;
}
