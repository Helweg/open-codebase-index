use crate::{hasher::xxhash_file, SearchResult};
use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use usearch::{new_index, Index, IndexOptions, MetricKind, ScalarKind};
use xxhash_rust::xxh3::{xxh3_64, Xxh3};

// The usearch loader accepts trailing bytes. Embedding the metadata digest here
// makes the vector artifact carry the other half of the publication binding.
const METADATA_BINDING_PREFIX: &[u8] = b"\nOCBI_METADATA_XXH3:";
const METADATA_BINDING_SUFFIX: &[u8] = b"\n";
const METADATA_BINDING_HEX_LEN: usize = 16;

// A publication is one immutable generation directory holding the vector file
// and its metadata, named by a pointer file that is replaced with one rename.
// `<store>` is the path the store was opened with:
//   <store>.pointer.json                          the current generation
//   <store>.generations/<id>/vectors              usearch index plus trailer
//   <store>.generations/<id>/vectors.meta.json    keys and chunk metadata
//   <store>.generations/<id>/pointer.pending      its pointer, until it is published
//   <store>.generations/.staging-<id>/            a generation being written
//   <store>.generations/.removed-<id>/            a generation `clear` is removing
// Publishing renames a generation's `pointer.pending` to the pointer, so the
// one rename that makes it current also leaves its directory without one: a
// generation directory without `pointer.pending` has been published.
// A store without a pointer and without a published generation is read from
// the layout older releases wrote, `<store>` and `<store>.meta.json`, and
// moves to generations on its next save.
const POINTER_SUFFIX: &str = ".pointer.json";
const GENERATIONS_SUFFIX: &str = ".generations";
const STAGING_PREFIX: &str = ".staging-";
const PENDING_POINTER_FILE: &str = "pointer.pending";
const REMOVED_PREFIX: &str = ".removed-";
const GENERATION_VECTOR_FILE: &str = "vectors";
const GENERATION_METADATA_FILE: &str = "vectors.meta.json";
const PUBLICATION_FORMAT: &str = "ocbi-vector-publication";
const PUBLICATION_VERSION: u32 = 1;
const LOAD_ATTEMPTS: usize = 4;
const FINGERPRINT_MISMATCH: &str =
    "Vector fingerprint mismatch: vectors and vectors.meta.json do not belong to the same publication";

static GENERATION_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Deserialize, Default)]
struct StoredMetadata {
    id_to_key: HashMap<u64, String>,
    key_to_id: HashMap<String, u64>,
    metadata: HashMap<String, String>,
    next_id: u64,
    #[serde(default)]
    vector_fingerprint: Option<String>,
}

/// The pointer file's content: which generation is current and what its files must hash to.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublicationManifest {
    pub format: String,
    pub version: u32,
    pub generation: String,
    pub vector_bytes: u64,
    pub vector_fingerprint: String,
    pub metadata_bytes: u64,
    pub metadata_fingerprint: String,
    pub metadata_binding: String,
    pub vector_count: u64,
    pub dimensions: u64,
    #[serde(default)]
    pub previous_generation: Option<String>,
    pub published_at_ms: u64,
}

/// A failure that stays true until the publication on disk is replaced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IntegrityFailure {
    /// `pointer`, `vectors` or `metadata`.
    pub artifact: &'static str,
    /// A stable code such as `trailer-missing` or `fingerprint-mismatch`.
    pub reason: &'static str,
    pub path: String,
    pub detail: String,
}

enum LoadError {
    /// The publication on disk is broken.
    Integrity(IntegrityFailure),
    /// Anything a retry or a writer can change: an active legacy writer, an I/O error.
    Other(anyhow::Error),
}

impl From<anyhow::Error> for LoadError {
    fn from(error: anyhow::Error) -> Self {
        LoadError::Other(error)
    }
}

type LoadResult<T> = std::result::Result<T, LoadError>;

struct LoadedPublication {
    index: Index,
    stored: StoredMetadata,
}

/// A complete generation on disk that no pointer names yet.
pub struct StagedGeneration {
    pub manifest: PublicationManifest,
    pub directory: PathBuf,
}

pub struct VectorStoreInner {
    index: Index,
    index_path: PathBuf,
    metadata_path: PathBuf,
    stored: StoredMetadata,
    dimensions: usize,
    last_integrity_failure: Option<IntegrityFailure>,
}

fn integrity(
    artifact: &'static str,
    reason: &'static str,
    path: &Path,
    detail: impl Into<String>,
) -> LoadError {
    LoadError::Integrity(IntegrityFailure {
        artifact,
        reason,
        path: path.to_string_lossy().into_owned(),
        detail: detail.into(),
    })
}

/// A missing file is a broken publication; any other I/O error may pass.
fn io_load_error(
    artifact: &'static str,
    path: &Path,
    error: io::Error,
    missing_detail: &str,
) -> LoadError {
    if error.kind() == io::ErrorKind::NotFound {
        integrity(artifact, "missing", path, missing_detail)
    } else {
        LoadError::Other(anyhow!("Could not read {}: {}", path.display(), error))
    }
}

fn append_to_file_name(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    name.push(suffix);
    path.with_file_name(name)
}

fn sync_dir(path: &Path) -> io::Result<()> {
    // Directories cannot be opened for syncing on Windows; the rename is still atomic there.
    #[cfg(unix)]
    {
        fs::File::open(path)?.sync_all()?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn read_tail(path: &Path, length: usize) -> io::Result<Option<Vec<u8>>> {
    let mut file = fs::File::open(path)?;
    if file.metadata()?.len() < length as u64 {
        return Ok(None);
    }
    file.seek(SeekFrom::End(-(length as i64)))?;
    let mut tail = vec![0; length];
    file.read_exact(&mut tail)?;
    Ok(Some(tail))
}

fn is_generation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn new_generation_id() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let counter = GENERATION_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut hasher = Xxh3::new();
    hasher.update(&now.as_nanos().to_le_bytes());
    hasher.update(&std::process::id().to_le_bytes());
    hasher.update(&counter.to_le_bytes());
    hasher.update(&(&counter as *const u64 as usize).to_le_bytes());
    format!(
        "{:013x}-{:x}-{:016x}",
        now.as_millis(),
        std::process::id(),
        hasher.digest()
    )
}

fn create_vector_index(dimensions: usize) -> Result<Index> {
    let options = IndexOptions {
        dimensions,
        metric: MetricKind::Cos,
        quantization: ScalarKind::F16,
        connectivity: 16,
        expansion_add: 128,
        expansion_search: 64,
        multi: false,
    };
    Ok(new_index(&options)?)
}

impl VectorStoreInner {
    fn update_fingerprint_bytes(hasher: &mut Xxh3, value: &[u8]) {
        hasher.update(&(value.len() as u64).to_le_bytes());
        hasher.update(value);
    }

    fn metadata_binding(stored: &StoredMetadata) -> String {
        let mut hasher = Xxh3::new();

        let mut id_to_key: Vec<_> = stored.id_to_key.iter().collect();
        id_to_key.sort_unstable_by_key(|(id, _)| **id);
        Self::update_fingerprint_bytes(&mut hasher, b"id_to_key");
        hasher.update(&(id_to_key.len() as u64).to_le_bytes());
        for (id, key) in id_to_key {
            hasher.update(&id.to_le_bytes());
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
        }

        let mut key_to_id: Vec<_> = stored.key_to_id.iter().collect();
        key_to_id.sort_unstable_by_key(|(key, _)| *key);
        Self::update_fingerprint_bytes(&mut hasher, b"key_to_id");
        hasher.update(&(key_to_id.len() as u64).to_le_bytes());
        for (key, id) in key_to_id {
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            hasher.update(&id.to_le_bytes());
        }

        let mut metadata: Vec<_> = stored.metadata.iter().collect();
        metadata.sort_unstable_by_key(|(key, _)| *key);
        Self::update_fingerprint_bytes(&mut hasher, b"metadata");
        hasher.update(&(metadata.len() as u64).to_le_bytes());
        for (key, value) in metadata {
            Self::update_fingerprint_bytes(&mut hasher, key.as_bytes());
            Self::update_fingerprint_bytes(&mut hasher, value.as_bytes());
        }

        Self::update_fingerprint_bytes(&mut hasher, b"next_id");
        hasher.update(&stored.next_id.to_le_bytes());
        format!("{:016x}", hasher.digest())
    }

    fn append_metadata_binding(index_path: &Path, binding: &str) -> Result<()> {
        let mut index_file = fs::OpenOptions::new().append(true).open(index_path)?;
        index_file.write_all(METADATA_BINDING_PREFIX)?;
        index_file.write_all(binding.as_bytes())?;
        index_file.write_all(METADATA_BINDING_SUFFIX)?;
        index_file.sync_all()?;
        Ok(())
    }

    fn binding_trailer(binding: &str) -> Vec<u8> {
        [
            METADATA_BINDING_PREFIX,
            binding.as_bytes(),
            METADATA_BINDING_SUFFIX,
        ]
        .concat()
    }

    /// Whether the file ends with a well-formed trailer, whatever binding it carries.
    fn has_binding_trailer(index_path: &Path) -> io::Result<bool> {
        let length = METADATA_BINDING_PREFIX.len()
            + METADATA_BINDING_HEX_LEN
            + METADATA_BINDING_SUFFIX.len();
        let Some(tail) = read_tail(index_path, length)? else {
            return Ok(false);
        };
        let hex = &tail[METADATA_BINDING_PREFIX.len()..length - METADATA_BINDING_SUFFIX.len()];
        Ok(tail.starts_with(METADATA_BINDING_PREFIX)
            && tail.ends_with(METADATA_BINDING_SUFFIX)
            && hex.iter().all(|byte| byte.is_ascii_hexdigit()))
    }

    /// Whether the file ends with the trailer for exactly this binding.
    fn ends_with_binding(index_path: &Path, binding: &str) -> io::Result<bool> {
        let expected = Self::binding_trailer(binding);
        Ok(read_tail(index_path, expected.len())?.is_some_and(|tail| tail == expected))
    }

    /// Whether a legacy metadata file declares a fingerprint, read from its last
    /// bytes: `vector_fingerprint` is the last field the serializer writes.
    fn legacy_metadata_declares_fingerprint(metadata_path: &Path) -> io::Result<bool> {
        const FIELD: &[u8] = b"\"vector_fingerprint\":\"";
        let length = FIELD.len() + METADATA_BINDING_HEX_LEN + 2;
        let Some(tail) = read_tail(metadata_path, length)? else {
            return Ok(false);
        };
        let hex = &tail[FIELD.len()..FIELD.len() + METADATA_BINDING_HEX_LEN];
        Ok(tail.starts_with(FIELD)
            && tail.ends_with(b"\"}")
            && hex.iter().all(|byte| byte.is_ascii_hexdigit()))
    }

    pub fn new(index_path: PathBuf, dimensions: usize) -> Result<Self> {
        let index = create_vector_index(dimensions)?;

        let metadata_path = index_path.with_extension("meta.json");

        let store = Self {
            index,
            index_path,
            metadata_path,
            stored: StoredMetadata::default(),
            dimensions,
            last_integrity_failure: None,
        };

        Ok(store)
    }

    fn pointer_path(&self) -> PathBuf {
        append_to_file_name(&self.index_path, POINTER_SUFFIX)
    }

    fn generations_path(&self) -> PathBuf {
        append_to_file_name(&self.index_path, GENERATIONS_SUFFIX)
    }

    /// Whether a generation of this store has been published. A store that has
    /// one and no pointer lost its pointer; it is not a store yet to publish.
    fn has_published_generation(&self) -> io::Result<bool> {
        let generations_path = self.generations_path();
        let entries = match fs::read_dir(&generations_path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name();
            if !name.to_str().is_some_and(is_generation_id) {
                continue;
            }
            match entry.file_type() {
                Ok(file_type) if file_type.is_dir() => {}
                Ok(_) => continue,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            }
            if !entry.path().join(PENDING_POINTER_FILE).try_exists()? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The generation the pointer names, if there is a pointer and it parses.
    /// A pointer that cannot be read is an error: it may name a generation.
    fn published_generation(pointer_path: &Path) -> io::Result<Option<String>> {
        Ok(Self::read_pointer_bytes(pointer_path)?
            .and_then(|bytes| serde_json::from_slice::<PublicationManifest>(&bytes).ok())
            .map(|manifest| manifest.generation))
    }

    pub fn add(&mut self, key: &str, vector: &[f32], metadata: &str) -> Result<()> {
        if vector.len() != self.dimensions {
            return Err(anyhow!(
                "Vector dimension mismatch: expected {}, got {}",
                self.dimensions,
                vector.len()
            ));
        }

        if let Some(&existing_id) = self.stored.key_to_id.get(key) {
            self.index.remove(existing_id)?;
            self.stored.id_to_key.remove(&existing_id);
        }

        let id = self.stored.next_id;
        self.stored.next_id += 1;

        if self.index.capacity() <= self.index.size() {
            let new_capacity = std::cmp::max(self.index.capacity() * 2, 1024);
            self.index.reserve(new_capacity)?;
        }

        self.index.add(id, vector)?;

        self.stored.id_to_key.insert(id, key.to_string());
        self.stored.key_to_id.insert(key.to_string(), id);
        self.stored
            .metadata
            .insert(key.to_string(), metadata.to_string());

        Ok(())
    }

    pub fn add_batch(
        &mut self,
        keys: &[String],
        vectors: &[Vec<f32>],
        metadata: &[String],
    ) -> Result<()> {
        if keys.len() != vectors.len() || keys.len() != metadata.len() {
            return Err(anyhow!("Mismatched batch sizes"));
        }

        let batch_size = keys.len();
        if batch_size == 0 {
            return Ok(());
        }

        let mut duplicate_keys = HashSet::new();
        let mut unique_keys = HashSet::with_capacity(batch_size);
        for key in keys {
            if !unique_keys.insert(key.as_str()) {
                duplicate_keys.insert(key.as_str());
            }
        }
        if !duplicate_keys.is_empty() {
            let mut duplicate_keys = duplicate_keys.into_iter().collect::<Vec<_>>();
            duplicate_keys.sort_unstable();
            return Err(anyhow!(
                "Duplicate vector store keys in batch: {}",
                duplicate_keys.join(", ")
            ));
        }

        for (i, vector) in vectors.iter().enumerate() {
            if vector.len() != self.dimensions {
                return Err(anyhow!(
                    "Vector {} dimension mismatch: expected {}, got {}",
                    i,
                    self.dimensions,
                    vector.len()
                ));
            }
        }

        let existing_ids: Vec<u64> = keys
            .iter()
            .filter_map(|key| self.stored.key_to_id.get(key).copied())
            .collect();

        for id in existing_ids {
            self.index.remove(id)?;
            if let Some(key) = self.stored.id_to_key.remove(&id) {
                self.stored.key_to_id.remove(&key);
            }
        }

        let current_size = self.index.size();
        let needed_capacity = current_size + batch_size;
        if self.index.capacity() < needed_capacity {
            let new_capacity = std::cmp::max(self.index.capacity() * 2, needed_capacity);
            self.index.reserve(new_capacity)?;
        }

        let start_id = self.stored.next_id;
        let mut failure_count = 0usize;

        for (i, vector) in vectors.iter().enumerate() {
            let id = start_id + i as u64;
            if self.index.add(id, vector).is_err() {
                failure_count += 1;
            }
        }

        if failure_count > 0 {
            return Err(anyhow!("Failed to add {} vectors to index", failure_count));
        }

        for (i, key) in keys.iter().enumerate() {
            let id = start_id + i as u64;
            self.stored.id_to_key.insert(id, key.clone());
            self.stored.key_to_id.insert(key.clone(), id);
            self.stored
                .metadata
                .insert(key.clone(), metadata[i].clone());
        }
        self.stored.next_id = start_id + batch_size as u64;

        Ok(())
    }

    pub fn search(&self, query_vector: &[f32], limit: usize) -> Result<Vec<SearchResult>> {
        self.search_with_allowed_keys(query_vector, limit, None)
    }

    pub fn search_filtered(
        &self,
        query_vector: &[f32],
        limit: usize,
        allowed_keys: &[String],
    ) -> Result<Vec<SearchResult>> {
        let allowed_ids = allowed_keys
            .iter()
            .filter_map(|key| self.stored.key_to_id.get(key).copied())
            .collect::<HashSet<_>>();
        if allowed_ids.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }

        self.search_with_allowed_keys(query_vector, limit, Some(&allowed_ids))
    }

    fn search_with_allowed_keys(
        &self,
        query_vector: &[f32],
        limit: usize,
        allowed_ids: Option<&HashSet<u64>>,
    ) -> Result<Vec<SearchResult>> {
        if query_vector.len() != self.dimensions {
            return Err(anyhow!(
                "Query vector dimension mismatch: expected {}, got {}",
                self.dimensions,
                query_vector.len()
            ));
        }

        let results = match allowed_ids {
            Some(ids) => self
                .index
                .filtered_search(query_vector, limit, |id| ids.contains(&id))?,
            None => self.index.search(query_vector, limit)?,
        };

        let mut search_results = Vec::with_capacity(results.keys.len());

        for (i, &id) in results.keys.iter().enumerate() {
            if let Some(key) = self.stored.id_to_key.get(&id) {
                let metadata = self.stored.metadata.get(key).cloned().unwrap_or_default();

                let score = 1.0 - results.distances[i] as f64;

                search_results.push(SearchResult {
                    id: key.clone(),
                    score,
                    metadata,
                });
            }
        }

        Ok(search_results)
    }

    pub fn remove(&mut self, key: &str) -> Result<bool> {
        if let Some(&id) = self.stored.key_to_id.get(key) {
            self.index.remove(id)?;
            self.stored.id_to_key.remove(&id);
            self.stored.key_to_id.remove(key);
            self.stored.metadata.remove(key);
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Publishes the in-memory store as a new generation: stages the complete
    /// vector file and metadata, checks and syncs them, then replaces the pointer
    /// with one rename. A failure before the rename leaves the previous
    /// publication current.
    pub fn save(&mut self) -> Result<()> {
        self.validate_structure()?;
        let staged = self.stage_generation()?;
        if let Err(error) = self.publish_staged(&staged) {
            let _ = fs::remove_dir_all(&staged.directory);
            self.stored.vector_fingerprint = None;
            return Err(error);
        }
        self.remove_superseded_publications(&staged.manifest);
        Ok(())
    }

    /// Writes a complete generation that no pointer names yet.
    pub fn stage_generation(&mut self) -> Result<StagedGeneration> {
        let generation = new_generation_id();
        let generations_path = self.generations_path();
        fs::create_dir_all(&generations_path)?;
        let directory = generations_path.join(format!("{STAGING_PREFIX}{generation}"));
        fs::create_dir(&directory)?;

        let previous_fingerprint = self.stored.vector_fingerprint.take();
        match self.write_generation(&directory, generation) {
            Ok(manifest) => Ok(StagedGeneration {
                manifest,
                directory,
            }),
            Err(error) => {
                let _ = fs::remove_dir_all(&directory);
                self.stored.vector_fingerprint = previous_fingerprint;
                Err(error)
            }
        }
    }

    fn write_generation(
        &mut self,
        directory: &Path,
        generation: String,
    ) -> Result<PublicationManifest> {
        let vector_path = directory.join(GENERATION_VECTOR_FILE);
        let metadata_path = directory.join(GENERATION_METADATA_FILE);
        let vector_path_str = vector_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", vector_path))?;

        self.index.save(vector_path_str)?;
        let metadata_binding = Self::metadata_binding(&self.stored);
        Self::append_metadata_binding(&vector_path, &metadata_binding)?;
        let vector_fingerprint = xxhash_file(vector_path_str)?;

        // The metadata repeats the fingerprint, so a generation's two files are
        // also a valid pair in the layout older releases read.
        self.stored.vector_fingerprint = Some(vector_fingerprint.clone());
        let metadata_json = serde_json::to_vec(&self.stored)?;
        let metadata_fingerprint = format!("{:016x}", xxh3_64(&metadata_json));
        let mut metadata_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&metadata_path)?;
        metadata_file.write_all(&metadata_json)?;
        metadata_file.sync_all()?;
        drop(metadata_file);

        let manifest = PublicationManifest {
            format: PUBLICATION_FORMAT.to_string(),
            version: PUBLICATION_VERSION,
            generation,
            vector_bytes: fs::metadata(&vector_path)?.len(),
            vector_fingerprint,
            metadata_bytes: metadata_json.len() as u64,
            metadata_fingerprint,
            metadata_binding,
            vector_count: self.index.size() as u64,
            dimensions: self.dimensions as u64,
            previous_generation: None,
            published_at_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };

        // Read the staged files back before any pointer can name them.
        match Self::verify_generation_files(directory, &manifest) {
            Ok(_) => {}
            Err(LoadError::Integrity(failure)) => {
                return Err(anyhow!(
                    "Staged vector generation failed verification: {}",
                    failure.detail
                ));
            }
            Err(LoadError::Other(error)) => {
                return Err(error.context("Staged vector generation could not be verified"));
            }
        }
        sync_dir(directory)?;
        sync_dir(&self.generations_path())?;
        Ok(manifest)
    }

    /// Makes a staged generation current by replacing the pointer with one rename.
    /// The pointer is written inside the generation first and renamed out of it,
    /// so the generation shows whether it was published without any second write.
    pub fn publish_staged(&mut self, staged: &StagedGeneration) -> Result<()> {
        let pointer_path = self.pointer_path();
        let mut manifest = staged.manifest.clone();
        let directory = self.generations_path().join(&manifest.generation);
        let published = (|| -> Result<()> {
            self.refuse_publication_of_another_release()?;
            // The generation this one replaces is kept by the next cleanup, so
            // a pointer that cannot be read stops the publication.
            manifest.previous_generation = Self::published_generation(&pointer_path)
                .map_err(|error| anyhow!("Could not read {}: {}", pointer_path.display(), error))?
                .filter(|previous| is_generation_id(previous) && *previous != manifest.generation);
            let mut pointer_file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(staged.directory.join(PENDING_POINTER_FILE))?;
            pointer_file.write_all(&serde_json::to_vec(&manifest)?)?;
            pointer_file.write_all(b"\n")?;
            pointer_file.sync_all()?;
            drop(pointer_file);
            sync_dir(&staged.directory)?;
            // From here the directory is a generation, unpublished while it holds its pointer.
            fs::rename(&staged.directory, &directory)?;
            sync_dir(&self.generations_path())?;
            fs::rename(directory.join(PENDING_POINTER_FILE), &pointer_path)?;
            Ok(())
        })();
        if let Err(error) = published {
            if Self::published_generation(&pointer_path)
                .ok()
                .flatten()
                .as_deref()
                != Some(staged.manifest.generation.as_str())
            {
                let _ = fs::remove_dir_all(&staged.directory);
                let _ = fs::remove_dir_all(&directory);
                return Err(error);
            }
        }
        // The rename is already visible; a failed directory sync only weakens durability.
        if let Some(parent) = pointer_path.parent() {
            let _ = sync_dir(parent);
        }
        let _ = sync_dir(&directory);
        Ok(())
    }

    /// Keeps the current publication and the one before it, and removes the rest.
    /// Failures are left for the next save: the publication is already current.
    fn remove_superseded_publications(&self, current: &PublicationManifest) {
        let pointer_path = self.pointer_path();
        let published = Self::read_pointer_bytes(&pointer_path)
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<PublicationManifest>(&bytes).ok());
        let Some(published) =
            published.filter(|manifest| manifest.generation == current.generation)
        else {
            return;
        };

        if let Ok(entries) = fs::read_dir(self.generations_path()) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let keep = name.to_str().is_some_and(|name| {
                    name == published.generation
                        || published.previous_generation.as_deref() == Some(name)
                });
                if !keep && fs::remove_dir_all(entry.path()).is_err() {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }

        // The legacy pair is the previous publication of a store's first
        // generation only; once a generation precedes the current one it is older
        // than both.
        if published.previous_generation.is_some() {
            let _ = fs::remove_file(&self.metadata_path);
            if self.index_path.is_file() {
                let _ = fs::remove_file(&self.index_path);
            }
        }
    }

    pub fn load(&mut self) -> Result<()> {
        self.load_with_fingerprint_requirement(false)
    }

    pub fn load_strict(&mut self) -> Result<()> {
        self.load_with_fingerprint_requirement(true)
    }

    /// The broken artifact the last failed load found, if the failure was one
    /// that stays true until the publication is replaced.
    pub fn integrity_failure(&self) -> Option<&IntegrityFailure> {
        self.last_integrity_failure.as_ref()
    }

    fn load_with_fingerprint_requirement(&mut self, require_fingerprint: bool) -> Result<()> {
        self.last_integrity_failure = None;
        match self.load_publication(require_fingerprint) {
            Ok(Some(loaded)) => {
                self.index = loaded.index;
                self.stored = loaded.stored;
                Ok(())
            }
            Ok(None) => {
                self.index = create_vector_index(self.dimensions)?;
                self.stored = StoredMetadata::default();
                Ok(())
            }
            Err(LoadError::Integrity(failure)) => {
                let message = failure.detail.clone();
                self.last_integrity_failure = Some(failure);
                Err(anyhow!(message))
            }
            Err(LoadError::Other(error)) => Err(error),
        }
    }

    fn read_pointer_bytes(pointer_path: &Path) -> io::Result<Option<Vec<u8>>> {
        match fs::read(pointer_path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Loads the publication the pointer names, or the legacy pair when there is
    /// no pointer. A publication that completes during the load supersedes what
    /// was read, so the load starts over from the new pointer.
    fn load_publication(&self, require_fingerprint: bool) -> LoadResult<Option<LoadedPublication>> {
        let pointer_path = self.pointer_path();
        let read_pointer = || {
            Self::read_pointer_bytes(&pointer_path).map_err(|error| {
                LoadError::Other(anyhow!(
                    "Could not read {}: {}",
                    pointer_path.display(),
                    error
                ))
            })
        };

        let mut pointer = read_pointer()?;
        for attempt in 0..LOAD_ATTEMPTS {
            let result = match &pointer {
                Some(bytes) => self.load_generation(&pointer_path, bytes).map(Some),
                // A pointer outranks the legacy pair for good: once one was
                // published, the pair is at best an older publication.
                None if self.has_published_generation().map_err(|error| {
                    LoadError::Other(anyhow!(
                        "Could not read {}: {}",
                        self.generations_path().display(),
                        error
                    ))
                })? =>
                {
                    Err(integrity(
                        "pointer",
                        "missing",
                        &pointer_path,
                        "Vector publication pointer is missing from a store that has published generations"
                            .to_string(),
                    ))
                }
                None => self.load_legacy(require_fingerprint),
            };
            let pointer_after = read_pointer()?;
            if pointer_after == pointer {
                return result;
            }
            if attempt + 1 == LOAD_ATTEMPTS {
                // Each attempt read a complete generation or failed against one
                // that was being replaced; only the first is an answer.
                return match result {
                    Ok(loaded) => Ok(loaded),
                    Err(_) => Err(LoadError::Other(anyhow!(
                        "Vector publication changed while it was being loaded; retry after the active writer finishes"
                    ))),
                };
            }
            pointer = pointer_after;
        }
        unreachable!("the last load attempt returns")
    }

    /// The error for a pointer of this format in another version, which
    /// another release wrote.
    fn pointer_of_another_release(
        pointer_path: &Path,
        value: &serde_json::Value,
    ) -> Option<anyhow::Error> {
        let format = value.get("format").and_then(serde_json::Value::as_str);
        let version = value.get("version").and_then(serde_json::Value::as_u64);
        if format != Some(PUBLICATION_FORMAT) || version == Some(u64::from(PUBLICATION_VERSION)) {
            return None;
        }
        Some(anyhow!(
            "Vector publication pointer {} has version {}; this release reads version {}. Use the release that wrote it",
            pointer_path.display(),
            version.map_or_else(|| "unknown".to_string(), |version| version.to_string()),
            PUBLICATION_VERSION
        ))
    }

    /// Stops a writer at a store another release published: this release cannot
    /// read that publication, so it neither replaces nor removes it. A pointer
    /// that does not parse at all is a broken one, which a writer may replace.
    fn refuse_publication_of_another_release(&self) -> Result<()> {
        let pointer_path = self.pointer_path();
        let Some(bytes) = Self::read_pointer_bytes(&pointer_path)
            .map_err(|error| anyhow!("Could not read {}: {}", pointer_path.display(), error))?
        else {
            return Ok(());
        };
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(value) => {
                Self::pointer_of_another_release(&pointer_path, &value).map_or(Ok(()), Err)
            }
            Err(_) => Ok(()),
        }
    }

    fn parse_pointer(pointer_path: &Path, bytes: &[u8]) -> LoadResult<PublicationManifest> {
        let unparseable = |error: serde_json::Error| {
            integrity(
                "pointer",
                "unparseable",
                pointer_path,
                format!("Vector publication pointer is not valid: {error}"),
            )
        };
        let value: serde_json::Value = serde_json::from_slice(bytes).map_err(unparseable)?;

        // A pointer of this format in another version was written by another
        // release. It is not broken, and a repair by this release must not
        // replace it, so it is no integrity failure.
        if let Some(error) = Self::pointer_of_another_release(pointer_path, &value) {
            return Err(LoadError::Other(error));
        }

        let manifest: PublicationManifest = serde_json::from_value(value).map_err(unparseable)?;
        if manifest.format != PUBLICATION_FORMAT {
            return Err(integrity(
                "pointer",
                "unparseable",
                pointer_path,
                format!(
                    "Vector publication pointer has format {}; this release reads {}",
                    manifest.format, PUBLICATION_FORMAT
                ),
            ));
        }
        if !is_generation_id(&manifest.generation) {
            return Err(integrity(
                "pointer",
                "invalid-generation",
                pointer_path,
                "Vector publication pointer names an invalid generation",
            ));
        }
        Ok(manifest)
    }

    /// Checks a generation's files against its manifest, cheapest checks first:
    /// sizes, the trailer, the metadata digest, and only then the digest of the
    /// whole vector file.
    fn verify_generation_files(
        directory: &Path,
        manifest: &PublicationManifest,
    ) -> LoadResult<Vec<u8>> {
        let vector_path = directory.join(GENERATION_VECTOR_FILE);
        let metadata_path = directory.join(GENERATION_METADATA_FILE);

        let vector_bytes = fs::metadata(&vector_path)
            .map_err(|error| {
                io_load_error(
                    "vectors",
                    &vector_path,
                    error,
                    "Vector publication is incomplete: the current generation has no vectors file",
                )
            })?
            .len();
        if vector_bytes != manifest.vector_bytes {
            return Err(integrity(
                "vectors",
                "size-mismatch",
                &vector_path,
                format!(
                    "{FINGERPRINT_MISMATCH}: the vectors file has {vector_bytes} bytes, the publication recorded {}",
                    manifest.vector_bytes
                ),
            ));
        }
        let metadata_bytes = fs::metadata(&metadata_path)
            .map_err(|error| {
                io_load_error(
                    "metadata",
                    &metadata_path,
                    error,
                    "Vector publication is incomplete: the current generation has no vectors.meta.json file",
                )
            })?
            .len();
        if metadata_bytes != manifest.metadata_bytes {
            return Err(integrity(
                "metadata",
                "size-mismatch",
                &metadata_path,
                format!(
                    "{FINGERPRINT_MISMATCH}: vectors.meta.json has {metadata_bytes} bytes, the publication recorded {}",
                    manifest.metadata_bytes
                ),
            ));
        }

        let has_trailer = Self::ends_with_binding(&vector_path, &manifest.metadata_binding)
            .map_err(|error| {
                io_load_error(
                    "vectors",
                    &vector_path,
                    error,
                    "Vector publication is incomplete: the current generation has no vectors file",
                )
            })?;
        if !has_trailer {
            return Err(integrity(
                "vectors",
                "trailer-mismatch",
                &vector_path,
                format!("{FINGERPRINT_MISMATCH}: the vectors file does not end with this publication's metadata trailer"),
            ));
        }

        let metadata_json = fs::read(&metadata_path).map_err(|error| {
            io_load_error(
                "metadata",
                &metadata_path,
                error,
                "Vector publication is incomplete: the current generation has no vectors.meta.json file",
            )
        })?;
        if format!("{:016x}", xxh3_64(&metadata_json)) != manifest.metadata_fingerprint {
            return Err(integrity(
                "metadata",
                "fingerprint-mismatch",
                &metadata_path,
                format!("{FINGERPRINT_MISMATCH}: vectors.meta.json does not match the digest the publication recorded"),
            ));
        }

        let vector_path_str = vector_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", vector_path))?;
        let vector_fingerprint =
            xxhash_file(vector_path_str).map_err(|error| match error.downcast::<io::Error>() {
                Ok(error) => io_load_error(
                    "vectors",
                    &vector_path,
                    error,
                    "Vector publication is incomplete: the current generation has no vectors file",
                ),
                Err(error) => LoadError::Other(error),
            })?;
        if vector_fingerprint != manifest.vector_fingerprint {
            return Err(integrity(
                "vectors",
                "fingerprint-mismatch",
                &vector_path,
                format!("{FINGERPRINT_MISMATCH}: the vectors file does not match the digest the publication recorded"),
            ));
        }
        Ok(metadata_json)
    }

    fn load_generation(
        &self,
        pointer_path: &Path,
        pointer: &[u8],
    ) -> LoadResult<LoadedPublication> {
        let manifest = Self::parse_pointer(pointer_path, pointer)?;
        let directory = self.generations_path().join(&manifest.generation);
        let metadata_json = Self::verify_generation_files(&directory, &manifest)?;
        let metadata_path = directory.join(GENERATION_METADATA_FILE);
        let stored: StoredMetadata = serde_json::from_slice(&metadata_json).map_err(|error| {
            integrity(
                "metadata",
                "unparseable",
                &metadata_path,
                format!("Vector metadata is not valid: {error}"),
            )
        })?;

        // A generation's files never change once a pointer names them, so one
        // digest before loading is enough.
        let vector_path = directory.join(GENERATION_VECTOR_FILE);
        let vector_path_str = vector_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", vector_path))?;
        let index = create_vector_index(self.dimensions)?;
        index.load(vector_path_str).map_err(|error| {
            LoadError::Other(anyhow!(
                "Could not load {}: {}",
                vector_path.display(),
                error
            ))
        })?;
        Self::validate_structure_parts(&index, &stored).map_err(|error| {
            integrity(
                "metadata",
                "structure-mismatch",
                &metadata_path,
                error.to_string(),
            )
        })?;
        Ok(LoadedPublication { index, stored })
    }

    /// Loads the pair older releases wrote in place. Their saves are not atomic,
    /// so the files are compared again after the load.
    fn load_legacy(&self, require_fingerprint: bool) -> LoadResult<Option<LoadedPublication>> {
        const MISSING_FINGERPRINT: &str = "Missing vector fingerprint: a leased writer must publish this legacy vector pair before readers can load it";
        const INCOMPLETE: &str =
            "Incomplete vector publication: vectors and vectors.meta.json must both exist";

        // A file that cannot be examined is not a file that is not there.
        let exists = |path: &Path| {
            path.try_exists().map_err(|error| {
                LoadError::Other(anyhow!("Could not read {}: {}", path.display(), error))
            })
        };
        let index_exists = exists(&self.index_path)?;
        let metadata_exists = exists(&self.metadata_path)?;
        if index_exists != metadata_exists {
            return Err(if index_exists {
                integrity("metadata", "missing", &self.metadata_path, INCOMPLETE)
            } else {
                integrity("vectors", "missing", &self.index_path, INCOMPLETE)
            });
        }
        if !index_exists {
            if require_fingerprint {
                return Err(LoadError::Other(anyhow!(MISSING_FINGERPRINT)));
            }
            return Ok(None);
        }

        // An interrupted save leaves a vectors file with no trailer beside
        // metadata that expects one. Two short reads find that before the
        // metadata is parsed or the vectors hashed.
        let declares_fingerprint = Self::legacy_metadata_declares_fingerprint(&self.metadata_path)
            .map_err(|error| io_load_error("metadata", &self.metadata_path, error, INCOMPLETE))?;
        if declares_fingerprint {
            let has_trailer = Self::has_binding_trailer(&self.index_path)
                .map_err(|error| io_load_error("vectors", &self.index_path, error, INCOMPLETE))?;
            if !has_trailer {
                return Err(integrity(
                    "vectors",
                    "trailer-missing",
                    &self.index_path,
                    format!("{FINGERPRINT_MISMATCH}: the vectors file does not end with a metadata trailer, as after a save that stopped before it finished"),
                ));
            }
        }

        let metadata_json = fs::read_to_string(&self.metadata_path)
            .map_err(|error| io_load_error("metadata", &self.metadata_path, error, INCOMPLETE))?;
        let stored: StoredMetadata = serde_json::from_str(&metadata_json).map_err(|error| {
            integrity(
                "metadata",
                "unparseable",
                &self.metadata_path,
                format!("Vector metadata is not valid: {error}"),
            )
        })?;

        // Structural validation cannot prove that an unfingerprinted legacy pair is
        // semantically matched. A leased writer may only establish a new baseline,
        // while readers require an existing fingerprint.
        if stored.vector_fingerprint.is_none() && require_fingerprint {
            return Err(LoadError::Other(anyhow!(MISSING_FINGERPRINT)));
        }

        let index_path_str = self
            .index_path
            .to_str()
            .ok_or_else(|| anyhow!("Index path contains invalid UTF-8: {:?}", self.index_path))?;
        if stored.vector_fingerprint.is_some() {
            let binding = Self::metadata_binding(&stored);
            let bound = Self::ends_with_binding(&self.index_path, &binding)
                .map_err(|error| io_load_error("vectors", &self.index_path, error, INCOMPLETE))?;
            if !bound {
                return Err(integrity(
                    "vectors",
                    "trailer-mismatch",
                    &self.index_path,
                    format!("{FINGERPRINT_MISMATCH}: the vectors file carries the trailer of other metadata"),
                ));
            }
        }
        let vector_fingerprint_before = xxhash_file(index_path_str)?;
        if let Some(expected) = stored.vector_fingerprint.as_deref() {
            if vector_fingerprint_before != expected {
                return Err(integrity(
                    "vectors",
                    "fingerprint-mismatch",
                    &self.index_path,
                    format!("{FINGERPRINT_MISMATCH}: the vectors file does not match the digest vectors.meta.json recorded"),
                ));
            }
        }

        let index = create_vector_index(self.dimensions)?;
        index.load(index_path_str).map_err(|error| {
            LoadError::Other(anyhow!(
                "Could not load {}: {}",
                self.index_path.display(),
                error
            ))
        })?;

        let vector_fingerprint_after = xxhash_file(index_path_str)?;
        if vector_fingerprint_before != vector_fingerprint_after {
            return Err(LoadError::Other(anyhow!(
                "Vector publication changed while it was being loaded; retry after the active writer finishes"
            )));
        }
        let metadata_after = fs::read_to_string(&self.metadata_path)
            .map_err(|error| io_load_error("metadata", &self.metadata_path, error, INCOMPLETE))?;
        if metadata_after != metadata_json {
            return Err(LoadError::Other(anyhow!(
                "Vector metadata changed while it was being loaded; retry after the active writer finishes"
            )));
        }

        Self::validate_structure_parts(&index, &stored).map_err(|error| {
            integrity(
                "metadata",
                "structure-mismatch",
                &self.metadata_path,
                error.to_string(),
            )
        })?;
        Ok(Some(LoadedPublication { index, stored }))
    }

    fn validate_structure(&self) -> Result<()> {
        Self::validate_structure_parts(&self.index, &self.stored)
    }

    fn validate_structure_parts(index: &Index, stored: &StoredMetadata) -> Result<()> {
        let vector_count = index.size();
        let id_count = stored.id_to_key.len();
        let key_count = stored.key_to_id.len();
        let metadata_count = stored.metadata.len();
        if vector_count != id_count || id_count != key_count || key_count != metadata_count {
            return Err(anyhow!(
                "Vector store structure mismatch: vectors={}, ids={}, keys={}, metadata={}",
                vector_count,
                id_count,
                key_count,
                metadata_count
            ));
        }

        for (&id, key) in &stored.id_to_key {
            if stored.key_to_id.get(key) != Some(&id) {
                return Err(anyhow!(
                    "Vector store structure mismatch: key '{}' does not map back to ID {}",
                    key,
                    id
                ));
            }
            if !index.contains(id) {
                return Err(anyhow!(
                    "Vector store structure mismatch: vector ID {} is missing from the index",
                    id
                ));
            }
            if !stored.metadata.contains_key(key) {
                return Err(anyhow!(
                    "Vector store structure mismatch: metadata is missing for key '{}'",
                    key
                ));
            }
        }

        if let Some(max_id) = stored.id_to_key.keys().max() {
            if stored.next_id <= *max_id {
                return Err(anyhow!(
                    "Vector store structure mismatch: next ID {} is not greater than persisted ID {}",
                    stored.next_id,
                    max_id
                ));
            }
        }

        Ok(())
    }

    pub fn has_fingerprint(&self) -> bool {
        self.stored.vector_fingerprint.is_some()
    }

    pub fn count(&self) -> usize {
        self.stored.key_to_id.len()
    }

    /// Empties the in-memory store and leaves the publication on disk as it is.
    pub fn reset(&mut self) -> Result<()> {
        self.index = create_vector_index(self.dimensions)?;
        self.stored = StoredMetadata::default();
        Ok(())
    }

    /// Empties the store and removes its publication. Stopped or failed
    /// anywhere, it leaves the publication whole or the store without one.
    pub fn clear(&mut self) -> Result<()> {
        self.refuse_publication_of_another_release()?;
        self.reset()?;

        // A published generation without a pointer reads as a store that lost
        // its pointer, so each generation is marked unpublished before the
        // pointer goes: the pointer still reads until then, and nothing after.
        // Whatever cannot be listed or marked stops the clear before it removes
        // anything.
        let generations_path = self.generations_path();
        let mut generations: Vec<(PathBuf, PathBuf)> = Vec::new();
        match fs::read_dir(&generations_path) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    let name = entry.file_name();
                    let Some(name) = name.to_str().filter(|name| is_generation_id(name)) else {
                        continue;
                    };
                    if entry.file_type()?.is_dir() {
                        generations.push((
                            entry.path(),
                            generations_path.join(format!("{REMOVED_PREFIX}{name}")),
                        ));
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        for (generation, _) in &generations {
            fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(generation.join(PENDING_POINTER_FILE))?
                .sync_all()?;
        }

        // A pointer outranks the legacy pair, so the pair goes first: removing
        // the pointer first would bring a stale pair back if this stopped here.
        // A pair that is itself the publication goes file by file, as the
        // releases that wrote it removed it.
        let remove_file = |path: &Path| match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        };
        match fs::metadata(&self.index_path) {
            Ok(metadata) if metadata.is_file() => remove_file(&self.index_path)?,
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        remove_file(&self.metadata_path)?;
        remove_file(&self.pointer_path())?;

        // Each generation leaves under a name no reader takes for one, so a
        // removal that stops part-way never leaves one that reads as published.
        for (generation, removed) in &generations {
            match fs::remove_dir_all(removed) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            fs::rename(generation, removed)?;
        }
        match fs::remove_dir_all(&generations_path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        Ok(())
    }

    pub fn get_all_keys(&self) -> Vec<String> {
        self.stored.key_to_id.keys().cloned().collect()
    }

    pub fn get_all_metadata(&self) -> Vec<(String, String)> {
        self.stored
            .metadata
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    }

    /// Get metadata for a single key. O(1) lookup.
    pub fn get_metadata(&self, key: &str) -> Option<String> {
        self.stored.metadata.get(key).cloned()
    }

    /// Get metadata for multiple keys. More efficient than calling get_metadata in a loop
    /// when you need metadata for many specific keys (avoids cloning unused entries).
    pub fn get_metadata_batch(&self, keys: &[String]) -> Vec<(String, String)> {
        keys.iter()
            .filter_map(|k| self.stored.metadata.get(k).map(|v| (k.clone(), v.clone())))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_vector_store_basic() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");

        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store
            .add("vec1", &[1.0, 0.0, 0.0], r#"{"file": "a.ts"}"#)
            .unwrap();
        store
            .add("vec2", &[0.0, 1.0, 0.0], r#"{"file": "b.ts"}"#)
            .unwrap();
        store
            .add("vec3", &[0.0, 0.0, 1.0], r#"{"file": "c.ts"}"#)
            .unwrap();

        assert_eq!(store.count(), 3);

        let results = store.search(&[1.0, 0.0, 0.0], 2).unwrap();
        assert!(!results.is_empty());
        assert_eq!(results[0].id, "vec1");
    }

    #[test]
    fn test_vector_store_filtered_search() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");
        let mut store = VectorStoreInner::new(index_path, 3).unwrap();

        store.add("closest", &[1.0, 0.0, 0.0], "meta1").unwrap();
        store.add("allowed", &[0.0, 1.0, 0.0], "meta2").unwrap();

        let results = store
            .search_filtered(&[1.0, 0.0, 0.0], 1, &["allowed".to_string()])
            .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].id, "allowed");
        assert!(store
            .search_filtered(&[1.0, 0.0, 0.0], 1, &[])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_vector_store_persistence() {
        let dir = tempdir().unwrap();
        let index_path = dir.path().join("test.usearch");

        {
            let mut store = VectorStoreInner::new(index_path.clone(), 3).unwrap();
            store
                .add("vec1", &[1.0, 0.0, 0.0], r#"{"file": "a.ts"}"#)
                .unwrap();
            store.save().unwrap();
        }

        {
            let mut store = VectorStoreInner::new(index_path, 3).unwrap();
            store.load().unwrap();
            assert_eq!(store.count(), 1);
        }
    }

    fn store_at(dir: &Path) -> VectorStoreInner {
        VectorStoreInner::new(dir.join("vectors"), 3).unwrap()
    }

    fn pointer_of(dir: &Path) -> PublicationManifest {
        serde_json::from_slice(&fs::read(dir.join("vectors.pointer.json")).unwrap()).unwrap()
    }

    fn generation_dirs(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir.join("vectors.generations"))
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    fn current_generation_file(dir: &Path, name: &str) -> PathBuf {
        dir.join("vectors.generations")
            .join(pointer_of(dir).generation)
            .join(name)
    }

    /// Writes the pair the way releases before generations did: in place, vectors first.
    fn write_legacy_pair(store: &mut VectorStoreInner) {
        store.stored.vector_fingerprint = None;
        let index_path = store.index_path.to_str().unwrap().to_string();
        store.index.save(&index_path).unwrap();
        let binding = VectorStoreInner::metadata_binding(&store.stored);
        VectorStoreInner::append_metadata_binding(&store.index_path, &binding).unwrap();
        store.stored.vector_fingerprint = Some(xxhash_file(&index_path).unwrap());
        fs::write(
            &store.metadata_path,
            serde_json::to_string(&store.stored).unwrap(),
        )
        .unwrap();
    }

    fn load_failure(dir: &Path) -> IntegrityFailure {
        let mut reader = store_at(dir);
        assert!(reader.load_strict().is_err());
        reader
            .integrity_failure()
            .cloned()
            .expect("the load should report a broken artifact")
    }

    #[test]
    fn save_publishes_a_generation_behind_one_pointer() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
        store.save().unwrap();

        assert!(!dir.path().join("vectors").exists());
        assert!(!dir.path().join("vectors.meta.json").exists());
        let manifest = pointer_of(dir.path());
        assert_eq!(manifest.format, PUBLICATION_FORMAT);
        assert_eq!(manifest.vector_count, 1);
        assert_eq!(manifest.previous_generation, None);
        assert_eq!(
            generation_dirs(dir.path()),
            vec![manifest.generation.clone()]
        );

        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 1);
        assert!(reader.has_fingerprint());
        assert_eq!(reader.get_metadata("a").as_deref(), Some("meta-a"));
    }

    #[test]
    fn keeps_the_previous_generation_until_the_next_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let first = pointer_of(dir.path()).generation;

        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        store.save().unwrap();
        let second = pointer_of(dir.path());
        assert_eq!(second.previous_generation.as_deref(), Some(first.as_str()));
        let mut expected = vec![first.clone(), second.generation.clone()];
        expected.sort();
        assert_eq!(generation_dirs(dir.path()), expected);

        store.add("c", &[0.0, 0.0, 1.0], "c").unwrap();
        store.save().unwrap();
        let third = pointer_of(dir.path());
        let mut expected = vec![second.generation.clone(), third.generation.clone()];
        expected.sort();
        assert_eq!(generation_dirs(dir.path()), expected);
    }

    #[test]
    fn loads_a_legacy_pair_and_moves_it_to_generations_on_the_next_save() {
        let dir = tempdir().unwrap();
        let mut legacy = store_at(dir.path());
        legacy.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        write_legacy_pair(&mut legacy);
        let legacy_vectors = fs::read(dir.path().join("vectors")).unwrap();

        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 1);
        assert!(!dir.path().join("vectors.pointer.json").exists());
        assert_eq!(
            fs::read(dir.path().join("vectors")).unwrap(),
            legacy_vectors
        );

        let mut writer = store_at(dir.path());
        writer.load().unwrap();
        writer.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        writer.save().unwrap();
        // The legacy pair is the first generation's previous publication.
        assert_eq!(
            fs::read(dir.path().join("vectors")).unwrap(),
            legacy_vectors
        );
        assert_eq!(pointer_of(dir.path()).previous_generation, None);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 2);

        writer.add("c", &[0.0, 0.0, 1.0], "c").unwrap();
        writer.save().unwrap();
        assert!(!dir.path().join("vectors").exists());
        assert!(!dir.path().join("vectors.meta.json").exists());
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 3);
    }

    #[test]
    fn a_pointer_outranks_a_legacy_pair() {
        let dir = tempdir().unwrap();
        let mut legacy = store_at(dir.path());
        legacy.add("old", &[1.0, 0.0, 0.0], "old").unwrap();
        write_legacy_pair(&mut legacy);

        let mut writer = store_at(dir.path());
        writer.add("new", &[0.0, 1.0, 0.0], "new").unwrap();
        writer.save().unwrap();

        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["new".to_string()]);
    }

    #[test]
    fn a_generation_is_a_valid_legacy_pair() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();

        let legacy_dir = tempdir().unwrap();
        fs::copy(
            current_generation_file(dir.path(), GENERATION_VECTOR_FILE),
            legacy_dir.path().join("vectors"),
        )
        .unwrap();
        fs::copy(
            current_generation_file(dir.path(), GENERATION_METADATA_FILE),
            legacy_dir.path().join("vectors.meta.json"),
        )
        .unwrap();
        let mut reader = store_at(legacy_dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 1);
    }

    #[test]
    fn a_save_interrupted_before_the_pointer_swap_leaves_the_previous_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let published = pointer_of(dir.path());

        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        let staged = store.stage_generation().unwrap();
        assert!(staged.directory.exists());
        // A generation cut short while its vectors were written.
        let torn = dir.path().join("vectors.generations").join(".staging-torn");
        fs::create_dir(&torn).unwrap();
        fs::write(torn.join(GENERATION_VECTOR_FILE), b"partial").unwrap();
        drop(store);

        assert_eq!(pointer_of(dir.path()), published);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["a".to_string()]);

        // The next save removes what the interrupted ones left.
        let mut writer = store_at(dir.path());
        writer.load().unwrap();
        writer.add("c", &[0.0, 0.0, 1.0], "c").unwrap();
        writer.save().unwrap();
        let current = pointer_of(dir.path());
        let mut expected = vec![published.generation.clone(), current.generation.clone()];
        expected.sort();
        assert_eq!(generation_dirs(dir.path()), expected);
        assert_eq!(current.previous_generation, Some(published.generation));
    }

    #[test]
    fn a_save_interrupted_after_the_pointer_swap_leaves_the_new_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let first = pointer_of(dir.path()).generation;
        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        store.save().unwrap();
        let second = pointer_of(dir.path()).generation;

        store.add("c", &[0.0, 0.0, 1.0], "c").unwrap();
        let staged = store.stage_generation().unwrap();
        store.publish_staged(&staged).unwrap();
        // Stopped here: nothing removed the generations this publication superseded.
        drop(store);
        assert_eq!(generation_dirs(dir.path()).len(), 3);

        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 3);
        assert_eq!(
            pointer_of(dir.path()).previous_generation,
            Some(second.clone())
        );

        let mut writer = store_at(dir.path());
        writer.load().unwrap();
        writer.add("d", &[1.0, 1.0, 0.0], "d").unwrap();
        writer.save().unwrap();
        let dirs = generation_dirs(dir.path());
        assert_eq!(dirs.len(), 2);
        assert!(!dirs.contains(&first));
        assert!(!dirs.contains(&second));
    }

    #[test]
    fn a_failed_publication_keeps_the_previous_one_and_removes_its_staging() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let published = pointer_of(dir.path());

        // A directory where the pointer's temporary file goes makes the swap fail.
        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        let pointer = dir.path().join("vectors.pointer.json");
        let pointer_bytes = fs::read(&pointer).unwrap();
        fs::remove_file(&pointer).unwrap();
        fs::create_dir(&pointer).unwrap();
        fs::write(pointer.join("occupied"), b"").unwrap();
        assert!(store.save().is_err());
        fs::remove_dir_all(&pointer).unwrap();
        fs::write(&pointer, pointer_bytes).unwrap();

        assert_eq!(
            generation_dirs(dir.path()),
            vec![published.generation.clone()]
        );
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["a".to_string()]);
    }

    #[test]
    fn reports_the_broken_artifact_of_a_generation() {
        let cases: Vec<(&str, &str, Box<dyn Fn(&Path)>)> = vec![
            (
                "vectors",
                "size-mismatch",
                Box::new(|dir: &Path| {
                    let path = current_generation_file(dir, GENERATION_VECTOR_FILE);
                    let bytes = fs::read(&path).unwrap();
                    fs::write(&path, &bytes[..bytes.len() - 5]).unwrap();
                }),
            ),
            (
                "vectors",
                "trailer-mismatch",
                Box::new(|dir: &Path| {
                    let path = current_generation_file(dir, GENERATION_VECTOR_FILE);
                    let mut bytes = fs::read(&path).unwrap();
                    let length = bytes.len();
                    bytes[length - 2] = if bytes[length - 2] == b'0' {
                        b'1'
                    } else {
                        b'0'
                    };
                    fs::write(&path, bytes).unwrap();
                }),
            ),
            (
                "vectors",
                "fingerprint-mismatch",
                Box::new(|dir: &Path| {
                    let path = current_generation_file(dir, GENERATION_VECTOR_FILE);
                    let mut bytes = fs::read(&path).unwrap();
                    bytes[0] ^= 0xff;
                    fs::write(&path, bytes).unwrap();
                }),
            ),
            (
                "vectors",
                "missing",
                Box::new(|dir: &Path| {
                    fs::remove_file(current_generation_file(dir, GENERATION_VECTOR_FILE)).unwrap();
                }),
            ),
            (
                "metadata",
                "size-mismatch",
                Box::new(|dir: &Path| {
                    let path = current_generation_file(dir, GENERATION_METADATA_FILE);
                    let mut bytes = fs::read(&path).unwrap();
                    bytes.push(b' ');
                    fs::write(&path, bytes).unwrap();
                }),
            ),
            (
                "metadata",
                "fingerprint-mismatch",
                Box::new(|dir: &Path| {
                    let path = current_generation_file(dir, GENERATION_METADATA_FILE);
                    let text = fs::read_to_string(&path).unwrap();
                    fs::write(&path, text.replace("meta-a", "meta-b")).unwrap();
                }),
            ),
            (
                "metadata",
                "missing",
                Box::new(|dir: &Path| {
                    fs::remove_file(current_generation_file(dir, GENERATION_METADATA_FILE))
                        .unwrap();
                }),
            ),
            (
                "pointer",
                "unparseable",
                Box::new(|dir: &Path| {
                    fs::write(dir.join("vectors.pointer.json"), b"{").unwrap();
                }),
            ),
            (
                "pointer",
                "invalid-generation",
                Box::new(|dir: &Path| {
                    let mut manifest = pointer_of(dir);
                    manifest.generation = "../elsewhere".to_string();
                    fs::write(
                        dir.join("vectors.pointer.json"),
                        serde_json::to_vec(&manifest).unwrap(),
                    )
                    .unwrap();
                }),
            ),
        ];

        for (artifact, reason, damage) in cases {
            let dir = tempdir().unwrap();
            let mut store = store_at(dir.path());
            store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
            store.save().unwrap();
            damage(dir.path());

            let failure = load_failure(dir.path());
            assert_eq!((failure.artifact, failure.reason), (artifact, reason));
            // A writer's load refuses the same publication.
            let mut writer = store_at(dir.path());
            assert!(writer.load().is_err());
            assert_eq!(writer.integrity_failure(), Some(&failure));
        }
    }

    #[test]
    fn finds_a_legacy_save_that_stopped_before_its_trailer_without_parsing_metadata() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        write_legacy_pair(&mut store);

        // The next in-place save rewrote the vectors and stopped before the
        // trailer and the metadata.
        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        store
            .index
            .save(dir.path().join("vectors").to_str().unwrap())
            .unwrap();
        // Only the end of the metadata is read: its body is not valid JSON here.
        let metadata_path = dir.path().join("vectors.meta.json");
        let metadata = fs::read_to_string(&metadata_path).unwrap();
        fs::write(&metadata_path, metadata.replacen("{", "{{{", 1)).unwrap();

        let failure = load_failure(dir.path());
        assert_eq!(
            (failure.artifact, failure.reason),
            ("vectors", "trailer-missing")
        );
        assert!(failure.detail.starts_with(FINGERPRINT_MISMATCH));
    }

    #[test]
    fn reports_the_broken_artifact_of_a_legacy_pair() {
        let build = |dir: &Path| {
            let mut store = store_at(dir);
            store.add("a", &[1.0, 0.0, 0.0], "meta-a").unwrap();
            write_legacy_pair(&mut store);
        };

        let dir = tempdir().unwrap();
        build(dir.path());
        fs::remove_file(dir.path().join("vectors.meta.json")).unwrap();
        let failure = load_failure(dir.path());
        assert_eq!((failure.artifact, failure.reason), ("metadata", "missing"));

        let dir = tempdir().unwrap();
        build(dir.path());
        fs::remove_file(dir.path().join("vectors")).unwrap();
        let failure = load_failure(dir.path());
        assert_eq!((failure.artifact, failure.reason), ("vectors", "missing"));

        // Metadata of another publication: the trailer names other metadata.
        let dir = tempdir().unwrap();
        build(dir.path());
        let metadata_path = dir.path().join("vectors.meta.json");
        let metadata = fs::read_to_string(&metadata_path).unwrap();
        fs::write(&metadata_path, metadata.replace("meta-a", "meta-b")).unwrap();
        let failure = load_failure(dir.path());
        assert_eq!(
            (failure.artifact, failure.reason),
            ("vectors", "trailer-mismatch")
        );

        let dir = tempdir().unwrap();
        build(dir.path());
        let vectors_path = dir.path().join("vectors");
        let mut bytes = fs::read(&vectors_path).unwrap();
        bytes[0] ^= 0xff;
        fs::write(&vectors_path, bytes).unwrap();
        let failure = load_failure(dir.path());
        assert_eq!(
            (failure.artifact, failure.reason),
            ("vectors", "fingerprint-mismatch")
        );
    }

    #[test]
    fn a_missing_publication_is_not_an_integrity_failure() {
        let dir = tempdir().unwrap();
        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);
    }

    #[test]
    fn a_first_save_interrupted_before_its_pointer_is_no_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        let staged = store.stage_generation().unwrap();
        assert!(staged.directory.exists());
        drop(store);

        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);

        // The same holds over a legacy pair: the staged generation changes nothing.
        let mut legacy = store_at(dir.path());
        legacy.add("old", &[0.0, 1.0, 0.0], "old").unwrap();
        write_legacy_pair(&mut legacy);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["old".to_string()]);
    }

    /// What a publication leaves when it stops between its two renames: the
    /// generation under its name, still holding the pointer it was staged with.
    fn stop_before_the_pointer_rename(store: &mut VectorStoreInner) -> PathBuf {
        let staged = store.stage_generation().unwrap();
        fs::write(
            staged.directory.join(PENDING_POINTER_FILE),
            serde_json::to_vec(&staged.manifest).unwrap(),
        )
        .unwrap();
        let directory = store.generations_path().join(&staged.manifest.generation);
        fs::rename(&staged.directory, &directory).unwrap();
        directory
    }

    #[test]
    fn a_first_publication_stopped_before_its_pointer_rename_is_no_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        let unpublished = stop_before_the_pointer_rename(&mut store);
        drop(store);

        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);

        // Over a legacy pair the pair is still the publication.
        let mut legacy = store_at(dir.path());
        legacy.add("old", &[0.0, 1.0, 0.0], "old").unwrap();
        write_legacy_pair(&mut legacy);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["old".to_string()]);

        // The next save publishes and removes what the stopped one left.
        reader.add("new", &[0.0, 0.0, 1.0], "new").unwrap();
        reader.save().unwrap();
        assert!(!unpublished.exists());
        assert_eq!(
            generation_dirs(dir.path()),
            vec![pointer_of(dir.path()).generation]
        );
    }

    #[test]
    fn the_pointer_rename_alone_marks_a_generation_published() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let generation = pointer_of(dir.path()).generation;
        let directory = dir.path().join("vectors.generations").join(&generation);

        // A first save leaves the pointer, the generation's two files and nothing else.
        assert_eq!(generation_dirs(dir.path()), vec![generation]);
        let mut files: Vec<String> = fs::read_dir(&directory)
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        files.sort();
        assert_eq!(
            files,
            vec![GENERATION_VECTOR_FILE, GENERATION_METADATA_FILE]
        );

        let pointer_path = dir.path().join("vectors.pointer.json");
        fs::remove_file(&pointer_path).unwrap();
        let failure = load_failure(dir.path());
        assert_eq!((failure.artifact, failure.reason), ("pointer", "missing"));
        assert_eq!(failure.path, pointer_path.to_string_lossy());

        // A later publication that stopped before its rename does not hide the loss.
        let mut writer = store_at(dir.path());
        writer.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        stop_before_the_pointer_rename(&mut writer);
        let failure = load_failure(dir.path());
        assert_eq!((failure.artifact, failure.reason), ("pointer", "missing"));
    }

    #[test]
    fn a_publication_that_cannot_stage_its_pointer_changes_nothing() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        let staged = store.stage_generation().unwrap();
        // The pointer's place inside the generation is taken, so it cannot be written.
        fs::create_dir(staged.directory.join(PENDING_POINTER_FILE)).unwrap();
        assert!(store.publish_staged(&staged).is_err());
        drop(store);

        assert!(!dir.path().join("vectors.pointer.json").exists());
        assert!(generation_dirs(dir.path()).is_empty());
        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
    }

    #[test]
    fn a_clear_stopped_anywhere_leaves_the_publication_or_none() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        store.save().unwrap();
        drop(store);

        // Stopped after the generations were marked unpublished: the pointer still reads.
        for generation in generation_dirs(dir.path()) {
            fs::write(
                dir.path()
                    .join("vectors.generations")
                    .join(generation)
                    .join(PENDING_POINTER_FILE),
                b"",
            )
            .unwrap();
        }
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 2);

        // Stopped after the pointer went: no publication, and nothing reported broken.
        fs::remove_file(dir.path().join("vectors.pointer.json")).unwrap();
        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);

        // A clear run again finishes the removal.
        reader.clear().unwrap();
        assert!(!dir.path().join("vectors.generations").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_clear_that_fails_leaves_the_publication_or_none() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let pointer_path = dir.path().join("vectors.pointer.json");
        let pointer = fs::read(&pointer_path).unwrap();
        let generations = dir.path().join("vectors.generations");
        let restrict = |mode: u32| {
            fs::set_permissions(&generations, fs::Permissions::from_mode(mode)).unwrap();
        };

        // Traversable, so the pointer still reads, but not listable: the clear
        // cannot see what it would remove, and removes nothing.
        restrict(0o311);
        if fs::read_dir(&generations).is_ok() {
            // Permissions do not bind this user: nothing to observe.
            restrict(0o755);
            return;
        }
        let cleared = store_at(dir.path()).clear();
        restrict(0o755);
        assert!(cleared.is_err());
        assert_eq!(fs::read(&pointer_path).unwrap(), pointer);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["a".to_string()]);

        // Listable but not writable: the clear fails while it removes the
        // generations, after the pointer went. What is left is no publication.
        restrict(0o555);
        let cleared = store_at(dir.path()).clear();
        restrict(0o755);
        assert!(cleared.is_err());
        assert!(!pointer_path.exists());
        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);

        store_at(dir.path()).clear().unwrap();
        assert!(!generations.exists());
    }

    #[test]
    fn a_clear_that_stops_while_it_removes_generations_leaves_no_publication() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let generation = pointer_of(dir.path()).generation;
        let generations = dir.path().join("vectors.generations");

        // What a clear leaves when it stops after moving a generation aside: under
        // that name even a directory without its pending pointer is no publication.
        fs::remove_file(dir.path().join("vectors.pointer.json")).unwrap();
        fs::rename(
            generations.join(&generation),
            generations.join(format!("{REMOVED_PREFIX}{generation}")),
        )
        .unwrap();
        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert_eq!(reader.integrity_failure(), None);
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);

        // A clear run again finishes, and a save after it publishes as on a new store.
        reader.clear().unwrap();
        assert!(!generations.exists());
        reader.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        reader.save().unwrap();
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["b".to_string()]);
    }

    #[test]
    fn a_published_store_without_its_pointer_is_broken_not_empty() {
        let dir = tempdir().unwrap();
        let mut legacy = store_at(dir.path());
        legacy.add("old", &[1.0, 0.0, 0.0], "old").unwrap();
        write_legacy_pair(&mut legacy);
        let mut store = store_at(dir.path());
        store.load().unwrap();
        store.add("new", &[0.0, 1.0, 0.0], "new").unwrap();
        store.save().unwrap();
        let pointer_path = dir.path().join("vectors.pointer.json");
        let pointer = fs::read(&pointer_path).unwrap();

        // The legacy pair is still there as the previous publication, and must not come back.
        assert!(dir.path().join("vectors").is_file());
        fs::remove_file(&pointer_path).unwrap();
        for strict in [false, true] {
            let mut reader = store_at(dir.path());
            let result = if strict {
                reader.load_strict()
            } else {
                reader.load()
            };
            assert!(result.is_err());
            let failure = reader.integrity_failure().unwrap();
            assert_eq!((failure.artifact, failure.reason), ("pointer", "missing"));
            assert_eq!(failure.path, pointer_path.to_string_lossy());
        }

        // The pointer put back is the publication again.
        fs::write(&pointer_path, &pointer).unwrap();
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 2);

        // A save over the missing pointer publishes anew.
        fs::remove_file(&pointer_path).unwrap();
        let mut writer = store_at(dir.path());
        writer.add("rebuilt", &[0.0, 0.0, 1.0], "rebuilt").unwrap();
        writer.save().unwrap();
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["rebuilt".to_string()]);
        assert_eq!(
            generation_dirs(dir.path()),
            vec![pointer_of(dir.path()).generation]
        );
    }

    #[test]
    fn a_pointer_of_another_version_is_unreadable_but_not_broken() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();

        // A later release may add fields this one cannot name, so the pointer
        // is rewritten as loose JSON rather than through the manifest type.
        let pointer_path = dir.path().join("vectors.pointer.json");
        let mut pointer: serde_json::Value =
            serde_json::from_slice(&fs::read(&pointer_path).unwrap()).unwrap();
        pointer["version"] = serde_json::json!(PUBLICATION_VERSION + 1);
        pointer.as_object_mut().unwrap().remove("vectorBytes");
        fs::write(&pointer_path, serde_json::to_vec(&pointer).unwrap()).unwrap();

        let mut reader = store_at(dir.path());
        let error = reader.load_strict().unwrap_err().to_string();
        assert!(error.contains("this release reads version 1"), "{error}");
        assert_eq!(reader.integrity_failure(), None);
        assert!(reader.load().is_err());
        assert_eq!(reader.integrity_failure(), None);
    }

    #[test]
    fn no_writer_replaces_or_removes_a_pointer_of_another_version() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let generations = generation_dirs(dir.path());

        let pointer_path = dir.path().join("vectors.pointer.json");
        let mut pointer: serde_json::Value =
            serde_json::from_slice(&fs::read(&pointer_path).unwrap()).unwrap();
        pointer["version"] = serde_json::json!(PUBLICATION_VERSION + 1);
        fs::write(&pointer_path, serde_json::to_vec(&pointer).unwrap()).unwrap();
        let published = fs::read(&pointer_path).unwrap();
        let untouched = |dir: &Path| {
            assert_eq!(
                fs::read(dir.join("vectors.pointer.json")).unwrap(),
                published
            );
            assert_eq!(generation_dirs(dir), generations);
            let generation = dir.join("vectors.generations").join(&generations[0]);
            assert!(generation.join("vectors").is_file());
            assert!(!generation.join(PENDING_POINTER_FILE).exists());
            assert_eq!(
                fs::read_dir(dir.join("vectors.generations"))
                    .unwrap()
                    .count(),
                1
            );
        };

        // An empty store published over it, as a reset does.
        let error = store_at(dir.path()).save().unwrap_err().to_string();
        assert!(error.contains("Use the release that wrote it"), "{error}");
        untouched(dir.path());

        let mut writer = store_at(dir.path());
        writer.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        let staged = writer.stage_generation().unwrap();
        let error = writer.publish_staged(&staged).unwrap_err().to_string();
        assert!(error.contains("Use the release that wrote it"), "{error}");
        untouched(dir.path());

        let error = store_at(dir.path()).clear().unwrap_err().to_string();
        assert!(error.contains("Use the release that wrote it"), "{error}");
        untouched(dir.path());
    }

    #[test]
    fn a_pointer_that_does_not_parse_is_replaced_by_the_next_save() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        fs::write(dir.path().join("vectors.pointer.json"), b"{ not json").unwrap();

        let mut writer = store_at(dir.path());
        writer.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        writer.save().unwrap();

        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.get_all_keys(), vec!["b".to_string()]);
    }

    #[test]
    fn a_successful_load_forgets_the_last_failure() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let vectors = current_generation_file(dir.path(), GENERATION_VECTOR_FILE);
        let good = fs::read(&vectors).unwrap();
        fs::write(&vectors, &good[..good.len() - 1]).unwrap();

        let mut reader = store_at(dir.path());
        assert!(reader.load_strict().is_err());
        assert!(reader.integrity_failure().is_some());
        fs::write(&vectors, good).unwrap();
        reader.load_strict().unwrap();
        assert_eq!(reader.integrity_failure(), None);
    }

    #[test]
    fn reset_keeps_the_publication_and_clear_removes_it() {
        let dir = tempdir().unwrap();
        let mut legacy = store_at(dir.path());
        legacy.add("old", &[1.0, 0.0, 0.0], "old").unwrap();
        write_legacy_pair(&mut legacy);
        let mut store = store_at(dir.path());
        store.load().unwrap();
        store.save().unwrap();

        store.reset().unwrap();
        assert_eq!(store.count(), 0);
        let mut reader = store_at(dir.path());
        reader.load_strict().unwrap();
        assert_eq!(reader.count(), 1);

        store.clear().unwrap();
        for name in [
            "vectors",
            "vectors.meta.json",
            "vectors.pointer.json",
            "vectors.generations",
        ] {
            assert!(!dir.path().join(name).exists(), "{name} should be removed");
        }
        let mut reader = store_at(dir.path());
        reader.load().unwrap();
        assert_eq!(reader.count(), 0);
    }

    #[test]
    fn a_reader_follows_a_pointer_that_moved_during_its_load() {
        let dir = tempdir().unwrap();
        let mut store = store_at(dir.path());
        store.add("a", &[1.0, 0.0, 0.0], "a").unwrap();
        store.save().unwrap();
        let first_pointer = fs::read(dir.path().join("vectors.pointer.json")).unwrap();
        let first_manifest = pointer_of(dir.path());
        store.add("b", &[0.0, 1.0, 0.0], "b").unwrap();
        store.save().unwrap();
        store.add("c", &[0.0, 0.0, 1.0], "c").unwrap();
        store.save().unwrap();

        // The reader read the first pointer, then two publications removed its generation.
        let reader = store_at(dir.path());
        let stale =
            reader.load_generation(&dir.path().join("vectors.pointer.json"), &first_pointer);
        assert!(matches!(
            stale,
            Err(LoadError::Integrity(IntegrityFailure {
                reason: "missing",
                ..
            }))
        ));
        assert!(!dir
            .path()
            .join("vectors.generations")
            .join(first_manifest.generation)
            .exists());
        let loaded = reader.load_publication(true).ok().flatten().unwrap();
        assert_eq!(loaded.stored.key_to_id.len(), 3);
    }
}
