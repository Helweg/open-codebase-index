import { native } from "./binding.js";

export class InvertedIndex {
  private inner: any;

  constructor(indexPath: string) {
    this.inner = new native.InvertedIndex(indexPath);
  }

  load(): void {
    this.inner.load();
  }

  validateSnapshotVersion(): void {
    this.inner.validateSnapshotVersion();
  }

  save(destination?: string): void {
    this.inner.save(destination);
  }

  serialize(): string {
    return this.inner.serialize();
  }

  deserialize(json: string): void {
    this.inner.deserialize(json);
  }

  addChunk(chunkId: string, content: string): void {
    this.inner.addChunk(chunkId, content);
  }

  removeChunk(chunkId: string): boolean {
    return this.inner.removeChunk(chunkId);
  }

  search(query: string, limit?: number): Map<string, number> {
    const results = this.inner.search(query, limit ?? 100);
    const map = new Map<string, number>();
    for (const r of results) {
      map.set(r.chunkId, r.score);
    }
    return map;
  }

  matches(expected: InvertedIndex): boolean {
    return this.inner.matches(expected.inner);
  }

  searchScoped(query: string, limit: number, ids: string[]): Map<string, number> {
    const results: Array<{ chunkId: string; score: number }> = this.inner.searchScoped(query, limit, ids);
    return new Map(results.map(({ chunkId, score }) => [chunkId, score]));
  }

  hasChunk(chunkId: string): boolean {
    return this.inner.hasChunk(chunkId);
  }

  hasCurrentTokenizer(chunkIds?: string[]): boolean {
    return this.inner.hasCurrentTokenizer(chunkIds);
  }

  outdatedTokenizerChunkIds(chunkIds?: string[]): string[] {
    return this.inner.outdatedTokenizerChunkIds(chunkIds);
  }

  clear(): void {
    this.inner.clear();
  }

  getDocumentCount(): number {
    return this.inner.documentCount();
  }
}
