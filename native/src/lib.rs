#![deny(clippy::all)]

mod api_usage_extractor;
mod bindings;
mod call_extractor;
mod chunker;
mod community;
mod db;
mod hasher;
mod inverted_index;
mod markup;
mod module_syntax;
mod parser;
mod store;
mod types;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::path::PathBuf;

pub use bindings::database::*;
pub use chunker::*;
pub use hasher::*;
pub use inverted_index::*;
pub use module_syntax::*;
pub use parser::*;
pub use store::*;
pub use types::*;

/// Default lines-per-chunk window used when a napi caller omits the argument
/// (undefined -> None). The config layer always supplies a value, so this only
/// covers direct native callers and tests. Must stay in sync with
/// `getDefaultIndexingConfig().linesPerChunk` in src/config/defaults.ts.
const DEFAULT_LINES_PER_CHUNK: u32 = 30;

#[napi]
pub fn parse_file(
    file_path: String,
    content: String,
    lines_per_chunk: Option<u32>,
) -> Result<Vec<CodeChunk>> {
    parser::parse_file_internal(
        &file_path,
        &content,
        lines_per_chunk.unwrap_or(DEFAULT_LINES_PER_CHUNK) as usize,
    )
    .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_file_as_text(
    file_path: String,
    content: String,
    lines_per_chunk: Option<u32>,
) -> Result<Vec<CodeChunk>> {
    parser::parse_file_as_text_internal(
        &file_path,
        &content,
        lines_per_chunk.unwrap_or(DEFAULT_LINES_PER_CHUNK) as usize,
    )
    .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn parse_files(
    files: Vec<FileInput>,
    lines_per_chunk: Option<u32>,
    max_markup_chunks: Option<u32>,
    include_test_syntax: Option<bool>,
    include_module_syntax: Option<bool>,
) -> Result<Vec<ParsedFile>> {
    parser::parse_files_parallel(
        files,
        lines_per_chunk.unwrap_or(DEFAULT_LINES_PER_CHUNK) as usize,
        max_markup_chunks.map(|value| value as usize),
        include_test_syntax.unwrap_or(false),
        include_module_syntax.unwrap_or(false),
    )
    .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi(object)]
pub struct IndexedFunctionChunk {
    pub kind: String,
    pub name: Option<String>,
    pub start_line: u32,
    pub end_line: u32,
    pub hash: String,
    pub source: Option<String>,
    pub embedding_text: Option<String>,
}

#[napi(object)]
pub struct IndexedFunctionWitness {
    pub id: String,
    pub prefix: String,
    pub start_line: u32,
    pub end_line: u32,
}

#[napi(object)]
pub struct IndexedFunctionSnapshot {
    pub rows: Vec<u32>,
    pub witnesses: Vec<IndexedFunctionWitness>,
}

#[napi(object)]
pub struct IndexedFunctionReplayInput {
    pub file_path: String,
    pub chunks: Vec<IndexedFunctionChunk>,
    pub snapshot: IndexedFunctionSnapshot,
}

#[napi(object)]
pub struct IndexedFunctionProof {
    pub keys: Vec<String>,
    pub replay_budget_exhausted: bool,
}

/// One private replay meter per search or similarity request.
#[napi]
#[derive(Default)]
pub struct IndexedFunctionReplay {
    replay: parser::FunctionReplay,
}

#[napi]
impl IndexedFunctionReplay {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn queue(
        &mut self,
        file_path: String,
        chunks: Vec<IndexedFunctionChunk>,
        snapshots: Vec<IndexedFunctionSnapshot>,
        source: Option<String>,
    ) -> Result<()> {
        let result = self
            .replay
            .queue(file_path, chunks, snapshots, source.as_deref());
        if result.is_err() {
            self.replay.discard();
        }
        result.map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn finish(
        &mut self,
        env: Env,
        reload: Function<'_, (u32, u32), Option<IndexedFunctionReplayInput>>,
    ) -> Result<Vec<IndexedFunctionProof>> {
        let mut callback_error = None;
        let result = self.replay.finish(|file, snapshot| {
            // Release transient JS handles for each catalog reload, rather
            // than keeping every reloaded input alive until finish returns.
            env.run_in_scope(|| reload.call((file, snapshot)))
                .map_err(|error| {
                    callback_error = Some(error);
                    anyhow::anyhow!("could not reload the indexed function snapshot")
                })
        });
        if let Some(error) = callback_error {
            return Err(error);
        }
        result.map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn pending_high_water(&self) -> u32 {
        self.replay.pending_high_water()
    }

    #[napi]
    pub fn pending_bytes(&self) -> u32 {
        self.replay.pending_bytes()
    }

    #[napi]
    pub fn discard(&mut self) {
        self.replay.discard();
    }
}

#[napi]
pub fn hash_content(content: String) -> String {
    hasher::xxhash_content(&content)
}

#[napi]
pub fn hash_file(file_path: String) -> Result<String> {
    hasher::xxhash_file(&file_path).map_err(|e| Error::from_reason(e.to_string()))
}

#[napi]
pub fn extract_calls(content: String, language: String) -> Result<Vec<CallSiteData>> {
    call_extractor::extract_calls(&content, &language)
        .map(|sites| {
            sites
                .into_iter()
                .map(|s| CallSiteData {
                    callee_name: s.callee_name,
                    line: s.line,
                    column: s.column,
                    call_type: format!("{:?}", s.call_type),
                    confidence: format!("{:?}", s.confidence),
                })
                .collect()
        })
        .map_err(|e| Error::from_reason(e.to_string()))
}

#[napi(object)]
pub struct ApiRouteUsageData {
    pub method: String,
    pub path: String,
    pub handler_name: Option<String>,
    pub handler_start_line: u32,
    pub handler_end_line: u32,
    pub line: u32,
    pub column: u32,
}

#[napi(object)]
pub struct ApiFetchUsageData {
    pub method: String,
    pub path: String,
    pub line: u32,
    pub column: u32,
}

#[napi(object)]
pub struct ApiUsageExtractionData {
    pub routes: Vec<ApiRouteUsageData>,
    pub fetches: Vec<ApiFetchUsageData>,
}

#[napi]
pub fn extract_api_usages(content: String, language: String) -> Result<ApiUsageExtractionData> {
    api_usage_extractor::extract_api_usages(&content, &language)
        .map(|result| ApiUsageExtractionData {
            routes: result
                .routes
                .into_iter()
                .map(|route| ApiRouteUsageData {
                    method: route.method,
                    path: route.path,
                    handler_name: route.handler_name,
                    handler_start_line: route.handler_start_line,
                    handler_end_line: route.handler_end_line,
                    line: route.line,
                    column: route.column,
                })
                .collect(),
            fetches: result
                .fetches
                .into_iter()
                .map(|fetch| ApiFetchUsageData {
                    method: fetch.method,
                    path: fetch.path,
                    line: fetch.line,
                    column: fetch.column,
                })
                .collect(),
        })
        .map_err(|error| Error::from_reason(error.to_string()))
}

#[napi]
pub struct VectorStore {
    inner: store::VectorStoreInner,
}

#[napi]
impl VectorStore {
    #[napi(constructor)]
    pub fn new(index_path: String, dimensions: u32) -> Result<Self> {
        let inner = store::VectorStoreInner::new(PathBuf::from(index_path), dimensions as usize)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(Self { inner })
    }

    #[napi]
    pub fn add(&mut self, id: String, vector: Vec<f64>, metadata: String) -> Result<()> {
        let vector_f32: Vec<f32> = vector.iter().map(|&x| x as f32).collect();
        self.inner
            .add(&id, &vector_f32, &metadata)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn add_batch(
        &mut self,
        ids: Vec<String>,
        vectors: Vec<Vec<f64>>,
        metadata: Vec<String>,
    ) -> Result<()> {
        let vectors_f32: Vec<Vec<f32>> = vectors
            .iter()
            .map(|v| v.iter().map(|&x| x as f32).collect())
            .collect();
        self.inner
            .add_batch(&ids, &vectors_f32, &metadata)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn search(&self, query_vector: Vec<f64>, limit: u32) -> Result<Vec<SearchResult>> {
        let query_f32: Vec<f32> = query_vector.iter().map(|&x| x as f32).collect();
        self.inner
            .search(&query_f32, limit as usize)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn search_filtered(
        &self,
        query_vector: Vec<f64>,
        limit: u32,
        allowed_ids: Vec<String>,
    ) -> Result<Vec<SearchResult>> {
        let query_f32: Vec<f32> = query_vector.iter().map(|&x| x as f32).collect();
        self.inner
            .search_filtered(&query_f32, limit as usize, &allowed_ids)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn remove(&mut self, id: String) -> Result<bool> {
        self.inner
            .remove(&id)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn get_vector(&self, id: String) -> Result<Option<Float32Array>> {
        self.inner
            .get_vector(&id)
            .map(|vector| vector.map(Float32Array::from))
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn retain_excluding(&mut self, ids: Vec<String>) -> Result<()> {
        self.inner
            .retain_excluding(&ids)
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn save(&mut self) -> Result<()> {
        self.inner
            .save()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn load(&mut self) -> Result<()> {
        self.inner
            .load()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn load_strict(&mut self) -> Result<()> {
        self.inner
            .load_strict()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn has_fingerprint(&self) -> bool {
        self.inner.has_fingerprint()
    }

    #[napi]
    pub fn count(&self) -> u32 {
        self.inner.count() as u32
    }

    #[napi]
    pub fn clear(&mut self) -> Result<()> {
        self.inner
            .clear()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn get_all_keys(&self) -> Vec<String> {
        self.inner.get_all_keys()
    }

    #[napi]
    pub fn get_all_metadata(&self) -> Vec<KeyMetadataPair> {
        self.inner
            .get_all_metadata()
            .into_iter()
            .map(|(key, metadata)| KeyMetadataPair { key, metadata })
            .collect()
    }

    #[napi]
    pub fn get_metadata(&self, id: String) -> Option<String> {
        self.inner.get_metadata(&id)
    }

    #[napi]
    pub fn get_metadata_batch(&self, ids: Vec<String>) -> Vec<KeyMetadataPair> {
        self.inner
            .get_metadata_batch(&ids)
            .into_iter()
            .map(|(key, metadata)| KeyMetadataPair { key, metadata })
            .collect()
    }
}

#[napi(object)]
pub struct FileInput {
    pub path: String,
    pub content: String,
}

#[napi(object)]
pub struct ParsedFile {
    pub path: String,
    pub chunks: Vec<CodeChunk>,
    pub symbols: Vec<ParsedSymbol>,
    pub hash: String,
    pub parse_failed: bool,
    pub test_syntax: Option<TestSyntaxData>,
    pub module_syntax: Option<ModuleSyntaxData>,
}

#[napi(object)]
#[derive(Default)]
pub struct TestSyntaxData {
    pub valid: bool,
    pub containers: Vec<TestContainerData>,
}

#[napi(object)]
pub struct TestContainerData {
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub start_byte: u32,
    pub end_byte: u32,
    pub body_start_line: u32,
    pub body_start_col: u32,
    pub body_end_line: u32,
    pub body_end_col: u32,
}

#[napi(object)]
pub struct ParsedSymbol {
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub language: String,
}

#[napi(object)]
pub struct CodeChunk {
    pub content: String,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub chunk_type: String,
    pub name: Option<String>,
    pub language: String,
}

#[napi(object)]
pub struct SearchResult {
    pub id: String,
    pub score: f64,
    pub metadata: String,
}

#[napi(object)]
pub struct KeyMetadataPair {
    pub key: String,
    pub metadata: String,
}

#[napi(object)]
pub struct CallSiteData {
    pub callee_name: String,
    pub line: u32,
    pub column: u32,
    pub call_type: String,
    pub confidence: String,
}

#[napi(object)]
pub struct SymbolData {
    pub id: String,
    pub file_path: String,
    pub name: String,
    pub kind: String,
    pub start_line: u32,
    pub start_col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub language: String,
}

#[napi(object)]
pub struct CallEdgeData {
    pub id: String,
    pub from_symbol_id: String,
    pub from_symbol_name: Option<String>,
    pub from_symbol_file_path: Option<String>,
    pub target_name: String,
    pub to_symbol_id: Option<String>,
    pub call_type: String,
    pub confidence: String,
    pub line: u32,
    pub col: u32,
    pub is_resolved: bool,
}

#[napi(object)]
pub struct ReachabilityData {
    pub symbol_id: String,
    pub symbol_name: String,
    pub file_path: String,
    pub depth: u32,
}

#[napi(object)]
pub struct CommunityData {
    pub symbol_id: String,
    pub symbol_name: String,
    pub file_path: String,
    pub community_id: u32,
    pub community_label: String,
    pub cross_community_connections: u32,
}

#[napi(object)]
pub struct CommunityRelationshipData {
    pub from_symbol_id: String,
    pub from_symbol_name: String,
    pub from_file_path: String,
    pub to_symbol_id: String,
    pub to_symbol_name: String,
    pub to_file_path: String,
}

#[napi(object)]
pub struct CommunityCouplingData {
    pub community_a: u32,
    pub community_b: u32,
    pub count: u32,
    pub representative_relationships: Vec<CommunityRelationshipData>,
}

#[napi(object)]
pub struct CentralityData {
    pub symbol_id: String,
    pub symbol_name: String,
    pub file_path: String,
    pub caller_count: u32,
    pub callee_count: u32,
    pub total_connections: u32,
}

#[napi(object)]
pub struct KeywordSearchResult {
    pub chunk_id: String,
    pub score: f64,
}

fn keyword_index_error(error: anyhow::Error) -> Error {
    let status = if error.is::<inverted_index::UnsupportedTokenizerVersionError>() {
        napi::Status::InvalidArg
    } else {
        napi::Status::GenericFailure
    };
    Error::new(status, error.to_string())
}

#[napi]
pub struct InvertedIndex {
    inner: inverted_index::InvertedIndexInner,
}

#[napi]
impl InvertedIndex {
    #[napi(constructor)]
    pub fn new(index_path: String) -> Self {
        let inner = inverted_index::InvertedIndexInner::new(PathBuf::from(index_path));
        Self { inner }
    }

    #[napi]
    pub fn load(&mut self) -> Result<()> {
        self.inner.load().map_err(keyword_index_error)
    }

    #[napi]
    pub fn validate_snapshot_version(&self) -> Result<()> {
        self.inner
            .validate_snapshot_version()
            .map_err(keyword_index_error)
    }

    #[napi]
    pub fn save(&self, destination: Option<String>) -> Result<()> {
        let result = match destination {
            Some(destination) => self.inner.save_to(std::path::Path::new(&destination)),
            None => self.inner.save(),
        };
        result.map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn add_chunk(&mut self, chunk_id: String, content: String) {
        self.inner.add_chunk(&chunk_id, &content);
    }

    #[napi]
    pub fn remove_chunk(&mut self, chunk_id: String) -> bool {
        self.inner.remove_chunk(&chunk_id)
    }

    #[napi]
    pub fn search(&self, query: String, limit: Option<u32>) -> Vec<KeywordSearchResult> {
        let results = self.inner.search(&query);
        let limit = limit.unwrap_or(100) as usize;
        results
            .into_iter()
            .take(limit)
            .map(|(chunk_id, score)| KeywordSearchResult { chunk_id, score })
            .collect()
    }

    #[napi]
    pub fn has_chunk(&self, chunk_id: String) -> bool {
        self.inner.has_chunk(&chunk_id)
    }

    #[napi]
    pub fn has_current_tokenizer(&self, chunk_ids: Option<Vec<String>>) -> bool {
        self.inner.has_current_tokenizer(chunk_ids.as_deref())
    }

    #[napi]
    pub fn outdated_tokenizer_chunk_ids(&self, chunk_ids: Option<Vec<String>>) -> Vec<String> {
        self.inner
            .outdated_tokenizer_chunk_ids(chunk_ids.as_deref())
    }

    #[napi]
    pub fn clear(&mut self) {
        self.inner.clear();
    }

    #[napi]
    pub fn document_count(&self) -> u32 {
        self.inner.document_count() as u32
    }

    #[napi]
    pub fn serialize(&self) -> Result<String> {
        self.inner
            .serialize()
            .map_err(|e| Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn deserialize(&mut self, json: String) -> Result<()> {
        self.inner.deserialize(&json).map_err(keyword_index_error)
    }
}
