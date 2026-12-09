use super::{has_catalog_schema_version, init_db, DbError, DbResult};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use std::path::Path;

const SCHEMA: &str = "10";

// Creation is only called on a lease-owned, unpublished temporary path.
pub fn create(path: &Path) -> DbResult<Connection> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    let conn = init_db(path)?;
    conn.execute_batch(
        "BEGIN IMMEDIATE;
        CREATE TABLE enrolled_state (
            singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
            format INTEGER NOT NULL CHECK (format = 1),
            proof TEXT NOT NULL,
            fence TEXT
        ) STRICT;
        INSERT INTO enrolled_state VALUES (1, 1, '{}', NULL);
        CREATE TABLE enrolled_branches (
            project_id TEXT NOT NULL,
            catalog_key TEXT NOT NULL UNIQUE,
            evidence TEXT NOT NULL,
            PRIMARY KEY (project_id, catalog_key)
        ) STRICT;
        CREATE TABLE enrolled_files (
            project_id TEXT NOT NULL,
            catalog_key TEXT NOT NULL,
            canonical_path TEXT NOT NULL,
            source_sha256 TEXT,
            evidence TEXT NOT NULL,
            PRIMARY KEY (project_id, catalog_key, canonical_path),
            FOREIGN KEY (project_id, catalog_key) REFERENCES enrolled_branches ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE enrolled_attempts (
            project_id TEXT NOT NULL,
            catalog_key TEXT NOT NULL,
            canonical_path TEXT NOT NULL,
            source_sha256 TEXT NOT NULL,
            chunk_id TEXT NOT NULL,
            evidence TEXT NOT NULL,
            PRIMARY KEY (project_id, catalog_key, canonical_path, source_sha256, chunk_id),
            FOREIGN KEY (project_id, catalog_key, canonical_path) REFERENCES enrolled_files ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX enrolled_attempt_slots ON enrolled_attempts (chunk_id);
        CREATE TABLE enrolled_slots (
            chunk_id TEXT PRIMARY KEY NOT NULL REFERENCES chunks(chunk_id) ON DELETE CASCADE,
            evidence TEXT NOT NULL
        ) STRICT;
        CREATE TABLE enrolled_stage (
            epoch TEXT NOT NULL,
            canonical_path TEXT NOT NULL,
            evidence TEXT NOT NULL,
            PRIMARY KEY (epoch, canonical_path)
        ) STRICT;
        UPDATE metadata SET value = '10' WHERE key = 'schema_version';
        COMMIT;",
    )?;
    Ok(conn)
}

pub fn open(path: &Path, read_only: bool) -> DbResult<Connection> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let conn = Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    if !has_catalog_schema_version(&conn, SCHEMA)? {
        return Err(DbError::ReadOnlySchema(
            "expected enrolled schema 10".into(),
        ));
    }
    let format: i64 = conn.query_row(
        "SELECT format FROM enrolled_state WHERE singleton = 1",
        [],
        |row| row.get(0),
    )?;
    if format != 1 {
        return Err(DbError::ReadOnlySchema(
            "expected enrolled evidence format 1".into(),
        ));
    }
    // Resolve every required table and column before any writer is admitted.
    for sql in [
        "SELECT proof, fence FROM enrolled_state WHERE singleton = 1",
        "SELECT project_id, catalog_key, evidence FROM enrolled_branches LIMIT 0",
        "SELECT project_id, catalog_key, canonical_path, source_sha256, evidence FROM enrolled_files LIMIT 0",
        "SELECT project_id, catalog_key, canonical_path, source_sha256, chunk_id, evidence FROM enrolled_attempts LIMIT 0",
        "SELECT chunk_id, evidence FROM enrolled_slots LIMIT 0",
        "SELECT epoch, canonical_path, evidence FROM enrolled_stage LIMIT 0",
    ] {
        conn.prepare(sql)?;
    }
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    if read_only {
        conn.execute_batch("PRAGMA query_only = ON;")?;
    }
    Ok(conn)
}

#[napi_derive::napi(object)]
pub struct State {
    pub proof: String,
    pub fence: Option<String>,
}

pub fn state(conn: &Connection) -> DbResult<State> {
    Ok(conn.query_row(
        "SELECT proof, fence FROM enrolled_state WHERE singleton = 1",
        [],
        |row| {
            Ok(State {
                proof: row.get(0)?,
                fence: row.get(1)?,
            })
        },
    )?)
}

// Both the fence transition and promotion compare the complete old record.
// A rollback to old backing still installs a new observation epoch in proof.
pub fn transition(conn: &Connection, before: State, after: State) -> DbResult<bool> {
    Ok(conn.execute(
        "UPDATE enrolled_state SET proof = ?3, fence = ?4 WHERE singleton = 1 AND proof = ?1 AND fence IS ?2",
        params![before.proof, before.fence, after.proof, after.fence],
    )? == 1)
}

#[napi_derive::napi(object)]
pub struct FileEvidence {
    pub canonical_path: String,
    pub source_sha256: Option<String>,
    pub evidence: String,
}

#[napi_derive::napi(object)]
pub struct AttemptEvidence {
    pub canonical_path: String,
    pub source_sha256: String,
    pub chunk_id: String,
    pub evidence: String,
}

#[napi_derive::napi(object)]
pub struct ScopedEvidence {
    pub branch: Option<String>,
    pub files: Vec<FileEvidence>,
    pub attempts: Vec<AttemptEvidence>,
}

pub fn scoped(conn: &Connection, project: &str, catalog: &str) -> DbResult<ScopedEvidence> {
    let branch = conn
        .query_row(
            "SELECT evidence FROM enrolled_branches WHERE project_id = ?1 AND catalog_key = ?2",
            params![project, catalog],
            |row| row.get(0),
        )
        .optional()?;
    let mut files_stmt = conn.prepare_cached("SELECT canonical_path, source_sha256, evidence FROM enrolled_files WHERE project_id = ?1 AND catalog_key = ?2 ORDER BY canonical_path")?;
    let files = files_stmt
        .query_map(params![project, catalog], |row| {
            Ok(FileEvidence {
                canonical_path: row.get(0)?,
                source_sha256: row.get(1)?,
                evidence: row.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let mut attempts_stmt = conn.prepare_cached("SELECT canonical_path, source_sha256, chunk_id, evidence FROM enrolled_attempts WHERE project_id = ?1 AND catalog_key = ?2 ORDER BY canonical_path, source_sha256, chunk_id")?;
    let attempts = attempts_stmt
        .query_map(params![project, catalog], |row| {
            Ok(AttemptEvidence {
                canonical_path: row.get(0)?,
                source_sha256: row.get(1)?,
                chunk_id: row.get(2)?,
                evidence: row.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(ScopedEvidence {
        branch,
        files,
        attempts,
    })
}

pub fn replace_scope(
    conn: &Connection,
    project: &str,
    catalog: &str,
    scope: ScopedEvidence,
) -> DbResult<()> {
    if conn.is_autocommit() {
        return Err(DbError::TransactionState(
            "enrolled scope promotion requires a transaction".into(),
        ));
    }
    conn.execute(
        "DELETE FROM enrolled_branches WHERE project_id = ?1 AND catalog_key = ?2",
        params![project, catalog],
    )?;
    if let Some(branch) = scope.branch {
        conn.execute(
            "INSERT INTO enrolled_branches VALUES (?1, ?2, ?3)",
            params![project, catalog, branch],
        )?;
    }
    let mut files =
        conn.prepare_cached("INSERT INTO enrolled_files VALUES (?1, ?2, ?3, ?4, ?5)")?;
    for file in scope.files {
        files.execute(params![
            project,
            catalog,
            file.canonical_path,
            file.source_sha256,
            file.evidence
        ])?;
    }
    let mut attempts =
        conn.prepare_cached("INSERT INTO enrolled_attempts VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?;
    for attempt in scope.attempts {
        attempts.execute(params![
            project,
            catalog,
            attempt.canonical_path,
            attempt.source_sha256,
            attempt.chunk_id,
            attempt.evidence
        ])?;
    }
    Ok(())
}

pub fn sibling_attempts(
    conn: &Connection,
    project: &str,
    catalog: &str,
    id: &str,
) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare_cached("SELECT evidence FROM enrolled_attempts WHERE chunk_id = ?3 AND (project_id <> ?1 OR catalog_key <> ?2)")?;
    let rows = stmt.query_map(params![project, catalog, id], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn slot(conn: &Connection, id: &str) -> DbResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT evidence FROM enrolled_slots WHERE chunk_id = ?1",
            [id],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn insert_slot(conn: &Connection, id: &str, evidence: &str) -> DbResult<()> {
    conn.execute(
        "INSERT INTO enrolled_slots VALUES (?1, ?2)",
        params![id, evidence],
    )?;
    Ok(())
}

pub fn has_model_evidence(conn: &Connection) -> DbResult<bool> {
    // A branch sealed with zero selected files does not hold model-dependent evidence.
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM enrolled_files)
             OR EXISTS(SELECT 1 FROM enrolled_attempts)
             OR EXISTS(SELECT 1 FROM enrolled_stage)
             OR EXISTS(SELECT 1 FROM enrolled_slots)
             OR EXISTS(SELECT 1 FROM embeddings)
             OR EXISTS(SELECT 1 FROM chunks)
             OR EXISTS(SELECT 1 FROM branch_chunks)
             OR EXISTS(SELECT 1 FROM symbols)
             OR EXISTS(SELECT 1 FROM branch_symbols)
             OR EXISTS(SELECT 1 FROM call_edges)",
        [],
        |row| row.get(0),
    )?)
}

pub fn collect_slots(conn: &Connection) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare_cached(
        "SELECT chunk_id FROM enrolled_slots s WHERE NOT EXISTS (SELECT 1 FROM branch_chunks b WHERE b.chunk_id = s.chunk_id)
         AND NOT EXISTS (SELECT 1 FROM enrolled_attempts a WHERE a.chunk_id = s.chunk_id) ORDER BY chunk_id",
    )?;
    let rows = stmt.query_map([], |row| row.get(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub fn checkpoint(
    conn: &Connection,
    epoch: &str,
    canonical_path: &str,
    evidence: &str,
) -> DbResult<()> {
    conn.execute("INSERT INTO enrolled_stage VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE SET evidence = excluded.evidence", params![epoch, canonical_path, evidence])?;
    Ok(())
}

pub fn read_checkpoint(
    conn: &Connection,
    epoch: &str,
    canonical_path: &str,
) -> DbResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT evidence FROM enrolled_stage WHERE epoch = ?1 AND canonical_path = ?2",
            params![epoch, canonical_path],
            |row| row.get(0),
        )
        .optional()?)
}

pub fn clear_checkpoints(conn: &Connection) -> DbResult<()> {
    conn.execute("DELETE FROM enrolled_stage", [])?;
    Ok(())
}
